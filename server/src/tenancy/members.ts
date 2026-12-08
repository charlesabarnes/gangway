import type { OrgMember } from "@gangway/shared/orgs-api";
import { must } from "@gangway/shared/must";
import type { Permission } from "@gangway/shared/permissions";
import type { AuditSink } from "../audit/audit.ts";
import { beyond, type Actor } from "../auth/actor.ts";
import type { OrgsRepo } from "../db/repos/orgs.ts";
import type { RolesRepo } from "../db/repos/roles.ts";
import type { UsersRepo } from "../db/repos/users.ts";
import type { Db } from "../db/types.ts";
import { conflict, forbidden, notFound, unprocessable } from "../errors.ts";

export type PermissionsOf = (roleId: string) => ReadonlySet<Permission>;

export const HOME_PEOPLE =
  "the home org's people are added, disabled and re-roled under Users, not here";

/** Nobody gives, or manages someone with, a role that holds more than they do. */
export function refuseBeyond(actor: Actor, roleId: string, permissionsOf: PermissionsOf): void {
  if (beyond(actor, permissionsOf(roleId)).length > 0) {
    throw forbidden(
      "that role holds permissions you do not, so you cannot give it or manage someone who has it",
    );
  }
}

export type OrgMembersDeps = {
  db: Pick<Db, "transaction">;
  users: Pick<
    UsersRepo,
    "roleIn" | "removeMember" | "setMemberRole" | "adminsIn" | "membersOf" | "get"
  >;
  roles: Pick<RolesRepo, "namesIn">;
  orgs: Pick<OrgsRepo, "get">;
  permissionsOf: PermissionsOf;
  audit: AuditSink;
  onRemoved?: ((orgId: string, userId: string) => void) | undefined;
};

const LAST_ADMIN = "this is the org's last enabled admin; make someone else an admin first";

export class OrgMembers {
  readonly #d: OrgMembersDeps;

  constructor(d: OrgMembersDeps) {
    this.#d = d;
  }

  #managed(actor: Actor, userId: string): string {
    const roleId = this.#d.users.roleIn(actor.orgId, userId);
    if (roleId === undefined) {
      throw notFound(`no such member: ${userId}`);
    }
    if (this.#d.orgs.get(actor.orgId)?.home) {
      throw conflict(HOME_PEOPLE);
    }
    refuseBeyond(actor, roleId, this.#d.permissionsOf);
    return roleId;
  }

  #lastAdmin(orgId: string, userId: string): boolean {
    const { users } = this.#d;
    return users.adminsIn(orgId, "") === 1 && users.adminsIn(orgId, userId) === 0;
  }

  remove(actor: Actor, userId: string): void {
    const { db, users, audit } = this.#d;
    this.#managed(actor, userId);
    const roleId = db.transaction(() => {
      const roleId = this.#managed(actor, userId);
      if (this.#lastAdmin(actor.orgId, userId)) {
        throw conflict(LAST_ADMIN);
      }
      users.removeMember(actor.orgId, userId);
      return roleId;
    });
    this.#d.onRemoved?.(actor.orgId, userId);
    audit.record(actor, "org.member.removed", userId, {
      old: { email: users.get(userId)?.email, roleId },
    });
  }

  setRole(actor: Actor, userId: string, roleId: string): OrgMember {
    const { db, users, roles, audit } = this.#d;
    const check = (): string => {
      const before = this.#managed(actor, userId);
      const role = roles.namesIn(actor.orgId).find((r) => r.id === roleId);
      if (!role) {
        throw unprocessable(`no such role: ${roleId}`);
      }
      refuseBeyond(actor, roleId, this.#d.permissionsOf);
      if (role.kind !== "admin" && this.#lastAdmin(actor.orgId, userId)) {
        throw conflict(LAST_ADMIN);
      }
      return before;
    };
    check();
    const before = db.transaction(() => {
      const before = check();
      users.setMemberRole(actor.orgId, userId, roleId);
      return before;
    });
    audit.record(actor, "org.member.role", userId, {
      old: { roleId: before },
      new: { roleId },
    });
    return must(
      users.membersOf(actor.orgId).find((m) => m.id === userId),
      "the member just changed",
    );
  }
}
