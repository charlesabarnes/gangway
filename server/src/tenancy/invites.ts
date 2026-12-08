import { randomBytes } from "node:crypto";
import type {
  OrgInvite,
  OrgInviteCreated,
  OrgInviteList,
  OrgJoined,
} from "@gangway/shared/orgs-api";
import type { AuditSink } from "../audit/audit.ts";
import { actorId, type Actor } from "../auth/actor.ts";
import { WindowLimiter } from "../auth/limiter.ts";
import type { InviteRecord, OrgInvitesRepo } from "../db/repos/org-invites.ts";
import type { OrgsRepo } from "../db/repos/orgs.ts";
import type { RolesRepo } from "../db/repos/roles.ts";
import type { UsersRepo } from "../db/repos/users.ts";
import type { Db } from "../db/types.ts";
import {
  conflict,
  errorMessage,
  forbidden,
  notFound,
  rateLimited,
  unprocessable,
} from "../errors.ts";
import type { Mailer } from "../mail/mailer.ts";
import { sha256 } from "../util/hash.ts";
import { ulid } from "../util/ulid.ts";
import { backs, stillBacks } from "./invite-authority.ts";
import { SUSPENDED } from "./limits.ts";
import { HOME_PEOPLE, refuseBeyond, type PermissionsOf } from "./members.ts";

const HOUR = 3_600_000;
export const INVITE_TTL_MS = 7 * 24 * HOUR;

export type OrgInvitesDeps = {
  db: Pick<Db, "transaction">;
  invites: OrgInvitesRepo;
  users: Pick<UsersRepo, "get" | "getByEmail" | "roleIn" | "memberCount" | "addMember">;
  roles: Pick<RolesRepo, "namesIn">;
  orgs: Pick<OrgsRepo, "get" | "limitsOf">;
  permissionsOf: PermissionsOf;
  suspended: (orgId: string) => boolean;
  mailer: Pick<Mailer, "configured" | "send">;
  appOrigin: () => string;
  audit: AuditSink;
  /** Caps invitations per org, so no org sprays mail through this server. */
  limiter?: WindowLimiter | undefined;
  now?: () => number;
};

// One answer for a wrong, used, expired or revoked link and for the wrong person holding it.
const GONE = "that invitation is not valid for this account, has expired or was already used";

const NO_LONGER =
  "you no longer manage this org's people, or no longer hold that role's permissions";

const hashOf = (token: string) => sha256(token, "hex");

const wire = ({ orgId: _, ...invite }: InviteRecord): OrgInvite => invite;

export class OrgInvites {
  readonly #d: OrgInvitesDeps;
  readonly #now: () => number;
  readonly #limiter: WindowLimiter;

  constructor(d: OrgInvitesDeps) {
    this.#d = d;
    this.#now = d.now ?? Date.now;
    this.#limiter = d.limiter ?? new WindowLimiter({ max: 20, windowMs: HOUR, now: this.#now });
  }

  list(orgId: string): OrgInviteList {
    return {
      invites: this.#d.invites.open(orgId).map(wire),
      roles: this.#d.roles.namesIn(orgId),
    };
  }

  #admitSeats(orgId: string, taken: number): void {
    const max = this.#d.orgs.limitsOf(orgId)?.limits.maxMembers;
    if (max !== undefined && taken > max) {
      throw conflict(
        `this org's plan allows ${max} people, counting open invitations; remove one first`,
      );
    }
  }

  async create(actor: Actor, input: { email: string; roleId: string }): Promise<OrgInviteCreated> {
    const { db, invites, users, roles, orgs, audit } = this.#d;
    const orgId = actor.orgId;
    const org = orgs.get(orgId);
    if (!org) {
      throw notFound("no such org");
    }
    if (org.home) {
      throw conflict(HOME_PEOPLE);
    }
    if (this.#d.suspended(orgId)) {
      throw forbidden(SUSPENDED);
    }
    const admit = () => {
      if (!roles.namesIn(orgId).some((r) => r.id === input.roleId)) {
        throw unprocessable(`no such role: ${input.roleId}`);
      }
      refuseBeyond(actor, input.roleId, this.#d.permissionsOf);
    };
    admit();
    if (!this.#limiter.allow(orgId)) {
      throw rateLimited(600, "this org has sent many invitations; try again later");
    }
    const token = randomBytes(32).toString("base64url");
    const invite = db.transaction(() => {
      admit();
      if (!stillBacks(this.#d, actor, input.roleId)) {
        throw forbidden(NO_LONGER);
      }
      const known = users.getByEmail(input.email);
      if (known && users.roleIn(orgId, known.id) !== undefined) {
        throw conflict("that person is already in this org");
      }
      this.#admitSeats(orgId, users.memberCount(orgId) + invites.openCount(orgId, input.email) + 1);
      return invites.create({
        id: ulid(this.#now()),
        orgId,
        email: input.email,
        roleId: input.roleId,
        tokenHash: hashOf(token),
        invitedBy: actorId(actor),
        expiresAt: this.#now() + INVITE_TTL_MS,
      });
    });
    audit.record(actor, "org.invite.created", invite.id, {
      new: { email: invite.email, roleId: invite.role.id },
    });
    const link = `${this.#d.appOrigin()}/invite#${token}`;
    const mail = await this.#mail(actor, invite, org.name, link);
    return { invite: wire(invite), link, mail };
  }

  async #mail(
    actor: Actor,
    invite: InviteRecord,
    orgName: string,
    link: string,
  ): Promise<OrgInviteCreated["mail"]> {
    const { mailer, users } = this.#d;
    if (!mailer.configured) {
      return null;
    }
    const host = new URL(this.#d.appOrigin()).host;
    const name = orgName.replace(/\s+/g, " ");
    const inviter = actor.kind === "user" ? users.get(actor.userId)?.email : undefined;
    const send = mailer.send({
      to: invite.email,
      subject: `You're invited to ${name} on gangway at ${host}`,
      text: [
        `${inviter ?? "An admin"} invited you to ${name} on gangway at ${host}.`,
        "",
        "Sign in with this email address, then accept the invitation:",
        link,
        "",
        "The link works once, only for this address, and expires in 7 days.",
      ].join("\n"),
      purpose: "invite",
      link,
    });
    return send.then(
      () => ({ sent: true as const }),
      (e: unknown) => ({ sent: false as const, error: errorMessage(e) }),
    );
  }

  revoke(actor: Actor, id: string): void {
    const gone = this.#d.invites.revoke(actor.orgId, id);
    if (!gone) {
      throw notFound(`no such invitation: ${id}`);
    }
    this.#d.audit.record(actor, "org.invite.revoked", id, {
      old: { email: gone.email, roleId: gone.role.id },
    });
  }

  accept(actor: Actor, token: string): OrgJoined {
    const { db, invites, users, orgs, roles, audit } = this.#d;
    if (actor.kind !== "user") {
      throw forbidden("only a signed-in person accepts an invitation");
    }
    const joined = db.transaction(() => {
      const invite = invites.byTokenHash(hashOf(token));
      const person = users.get(actor.userId);
      const org = invite && orgs.get(invite.orgId);
      if (!invite || !org || !person || this.#d.suspended(org.id)) {
        throw notFound(GONE);
      }
      const sent = { orgId: org.id, invitedBy: invite.invitedBy, roleId: invite.role.id };
      if (person.email.toLowerCase() !== invite.email || !backs(this.#d, sent)) {
        throw notFound(GONE);
      }
      const had = users.roleIn(org.id, person.id);
      const member = had !== undefined;
      if (!member) {
        this.#admitSeats(org.id, users.memberCount(org.id) + invites.openCount(org.id));
      }
      if (!invites.accept(invite.id, person.id)) {
        throw notFound(GONE);
      }
      if (!member) {
        users.addMember(org.id, person.id, invite.role.id);
      }
      const kept = roles.namesIn(org.id).find((r) => r.id === had);
      return { invite, org, member, role: kept ?? invite.role };
    });
    const { invite, org, role } = joined;
    audit.record({ ...actor, orgId: org.id }, "org.invite.accepted", invite.id, {
      new: {
        email: invite.email,
        roleId: role.id,
        userId: actor.userId,
        ...(joined.member ? { alreadyMember: true } : {}),
      },
    });
    return { org: { id: org.id, slug: org.slug, name: org.name }, role };
  }
}
