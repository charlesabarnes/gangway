import { randomBytes } from "node:crypto";
import type { User } from "@gangway/shared/domain";
import { must } from "@gangway/shared/must";
import { ADMIN_ROLE_ID, type Permission } from "@gangway/shared/permissions";
import type { AuditSink } from "../audit/audit.ts";
import type { RolesRepo } from "../db/repos/roles.ts";
import type { UserIdentitiesRepo } from "../db/repos/user-identities.ts";
import type { UsersRepo } from "../db/repos/users.ts";
import type { Db } from "../db/types.ts";
import {
  AppError,
  conflict,
  forbidden,
  notFound,
  rateLimited,
  unauthorized,
  unprocessable,
} from "../errors.ts";
import { ulid } from "../util/ulid.ts";
import { beyond, type Actor } from "./actor.ts";
import type { LoginLimiter } from "./limiter.ts";
import type { Passwords } from "./password.ts";
import type { Sessions } from "./sessions.ts";
import type { SsoIdentity } from "./sso.ts";
import type { Signup } from "../tenancy/signup.ts";

export type RequestMeta = { ip: string; userAgent: string | null };
export type LoggedIn = { user: User; secret: string };

export type AccountsDeps = {
  db: Pick<Db, "transaction">;
  users: UsersRepo;
  /** Needed only for sign-in through an identity provider. */
  identities?: UserIdentitiesRepo | undefined;
  roles: RolesRepo;
  sessions: Sessions;
  passwords: Passwords;
  limiter: LoginLimiter;
  audit: AuditSink;
  onCredentialsRevoked?: ((userId: string) => void) | undefined;
  onLinksStale?: ((userId: string) => void) | undefined;
  permissionsOf?: ((roleId: string) => ReadonlySet<Permission>) | undefined;
  /** Hosted: someone new the provider vouches for gets an org of their own. */
  signup?: Signup | undefined;
  now?: () => number;
};

const BAD_LOGIN = "wrong email or password";
const NO_ACCOUNT = "there is no account here for that sign-in; ask an admin to add you";
const BLOCKED_NOTE_EVERY_MS = 15 * 60_000;

export class Accounts {
  readonly #d: AccountsDeps;
  readonly #now: () => number;
  readonly #blockedNoted = new Map<string, number>();

  constructor(d: AccountsDeps) {
    this.#d = d;
    this.#now = d.now ?? Date.now;
  }

  #mayManage(actor: Actor, roleId: string): void {
    const missing = beyond(actor, this.#d.permissionsOf?.(roleId) ?? []);
    if (missing.length > 0) {
      throw forbidden(
        `the ${roleId} role holds permissions you do not, so you cannot give it or manage an account that has it`,
      );
    }
  }

  async login(email: string, password: string, meta: RequestMeta): Promise<LoggedIn> {
    const { users, passwords, limiter, audit, sessions } = this.#d;

    const verdict = limiter.check(meta.ip, email);
    if (!verdict.ok) {
      const key = verdict.reason === "ip" ? `ip:${meta.ip}` : `email:${email}`;
      const now = this.#now();
      if ((this.#blockedNoted.get(key) ?? 0) < now - BLOCKED_NOTE_EVERY_MS) {
        if (this.#blockedNoted.size > 10_000) {
          this.#blockedNoted.clear();
        }
        this.#blockedNoted.set(key, now);
        audit.record(null, "auth.login.blocked", email, {
          new: { ip: meta.ip, reason: verdict.reason, retryAfterSec: verdict.retryAfterSec },
        });
      }
      throw rateLimited(verdict.retryAfterSec, "too many failed logins; try again later");
    }

    const user = users.getByEmail(email);
    const usable = user && !user.disabled && !user.invited ? users.credentials(user.id) : undefined;
    const ok = usable
      ? await passwords.verify(password, usable)
      : await passwords.verifyDummy(password);
    if (!user || !usable || !ok) {
      limiter.fail(meta.ip, email);
      audit.record(null, "auth.login.failed", email, { new: { ip: meta.ip } });
      throw unauthorized(BAD_LOGIN);
    }

    limiter.succeed(email);
    if (passwords.needsRehash(usable.hash)) {
      users.setPassword(user.id, await passwords.hash(password));
    }
    const { secret, session } = sessions.issue(user.id, meta, users.orgsOf(user.id)[0]);
    audit.record(
      {
        kind: "user",
        userId: user.id,
        roleId: user.roleId,
        permissions: new Set(),
        sessionId: session.id,
        orgId: session.orgId,
      },
      "auth.login",
      user.id,
      { new: { ip: meta.ip } },
    );
    return { user, secret };
  }

  /** Signs in someone the provider vouched for: by (issuer, subject), else by verified email. */
  async ssoLogin(identity: SsoIdentity, meta: RequestMeta): Promise<LoggedIn> {
    const { users, identities, limiter, audit, sessions, db, signup } = this.#d;
    if (!identities) {
      throw new AppError("internal", "identity provider sign-in is not wired");
    }
    // Per address, like password logins: one person's failures never lock anyone else out.
    const key = `sso:${identity.email}`;
    const verdict = limiter.check(meta.ip, key);
    if (!verdict.ok) {
      throw rateLimited(verdict.retryAfterSec, "too many failed sign-ins; try again later");
    }
    const known = () => {
      const linked = identities.userFor(identity.issuer, identity.subject);
      return {
        linked,
        found: linked === undefined ? users.getByEmail(identity.email) : users.get(linked),
      };
    };
    // Hashed before the transaction, which cannot await: a password nobody knows.
    const credentials =
      signup?.allows(identity.issuer) && !known().found
        ? await this.#d.passwords.hash(randomBytes(32).toString("base64"))
        : null;
    const user = db.transaction(() => {
      const { linked, found } = known();
      if (!found && credentials && signup) {
        return { signedUp: signup.create(identity, credentials) };
      }
      if (!found || found.disabled) {
        return { refused: found ? ("disabled" as const) : ("unknown" as const) };
      }
      // Linked to another subject here: the email moved to someone else at the provider.
      if (linked === undefined && identities.hasIssuer(found.id, identity.issuer)) {
        return { refused: "subject-mismatch" as const };
      }
      identities.link(identity.issuer, identity.subject, found.id);
      if (found.invited) {
        users.clearInvited(found.id);
        this.#d.onLinksStale?.(found.id);
      }
      return { user: must(users.get(found.id), "the user just read") };
    });
    if ("refused" in user) {
      limiter.fail(meta.ip, key);
      audit.record(null, "auth.login.failed", identity.email, {
        new: { ip: meta.ip, method: "sso", reason: user.refused },
      });
      throw forbidden(NO_ACCOUNT);
    }
    if ("signedUp" in user) {
      signup?.created(user.signedUp);
    }
    const person = "signedUp" in user ? user.signedUp.user : user.user;
    limiter.succeed(key);
    const { secret, session } = sessions.issue(person.id, meta, users.orgsOf(person.id)[0]);
    audit.record(
      {
        kind: "user",
        userId: person.id,
        roleId: person.roleId,
        permissions: new Set(),
        sessionId: session.id,
        orgId: session.orgId,
      },
      "auth.login",
      person.id,
      { new: { ip: meta.ip, method: "sso", ...("signedUp" in user ? { signup: true } : {}) } },
    );
    return { user: person, secret };
  }

  /** Before a callback is checked: a source with too many failures waits. */
  ssoGate(meta: RequestMeta): void {
    const verdict = this.#d.limiter.check(meta.ip, `sso-callback:${meta.ip}`);
    if (!verdict.ok) {
      throw rateLimited(verdict.retryAfterSec, "too many failed sign-ins; try again later");
    }
  }

  /** A callback the provider's answer did not pass: counted against the source, and audited. */
  ssoFailed(meta: RequestMeta, reason: string): void {
    this.#d.limiter.fail(meta.ip, `sso-callback:${meta.ip}`);
    this.#d.audit.record(null, "auth.login.failed", null, {
      new: { ip: meta.ip, method: "sso", reason },
    });
  }

  async setupFirstAdmin(email: string, password: string, meta: RequestMeta): Promise<LoggedIn> {
    const { db, users, passwords, sessions, audit } = this.#d;
    // Db.transaction is synchronous, so hashing happens before it and nothing inside awaits.
    const credentials = await passwords.hash(password);
    const user = db.transaction(() => {
      if (users.count() > 0) {
        throw notFound("not found");
      }
      return users.create({ id: ulid(this.#now()), email, roleId: ADMIN_ROLE_ID, ...credentials });
    });
    const { secret } = sessions.issue(user.id, meta, users.orgsOf(user.id)[0]);
    audit.record(null, "auth.setup", user.id, {
      new: { email, roleId: ADMIN_ROLE_ID, ip: meta.ip },
    });
    return { user, secret };
  }

  listUsers(): User[] {
    return this.#d.users.list();
  }

  getUser(id: string): User | undefined {
    return this.#d.users.get(id);
  }

  /** The user, when they are a member of the actor's org; another org's people are not named. */
  memberFor(actor: Actor, id: string): User {
    const user = this.#d.users.get(id);
    if (!user || !this.#d.users.orgsOf(id).includes(actor.orgId)) {
      throw notFound(`no such user: ${id}`);
    }
    return user;
  }

  managedBy(actor: Actor, id: string): User {
    const user = this.memberFor(actor, id);
    this.#mayManage(actor, user.roleId);
    return user;
  }

  isSsoOnly(id: string): boolean {
    return this.#d.users.isSsoOnly(id);
  }

  /**
   * Without a password the account is invited: nobody can log in until its link is used. With
   * `sso`, it signs in only through the identity provider and is not waiting on anything.
   */
  async createUser(
    actor: Actor,
    input: { email: string; password?: string | undefined; roleId: string; sso?: boolean },
  ): Promise<User> {
    const { db, users, roles, passwords, audit } = this.#d;
    if (!roles.get(input.roleId)) {
      throw unprocessable(`no such role: ${input.roleId}`);
    }
    this.#mayManage(actor, input.roleId);
    const invited = input.password === undefined && input.sso !== true;
    // A random password nobody knows, so the NOT NULL columns hold a hash that never matches.
    const credentials = await passwords.hash(input.password ?? randomBytes(32).toString("base64"));
    const user = db.transaction(() => {
      this.#mayManage(actor, input.roleId);
      if (users.getByEmail(input.email)) {
        throw conflict("an account with that email already exists");
      }
      return users.create({
        id: ulid(this.#now()),
        email: input.email,
        roleId: input.roleId,
        invited,
        ssoOnly: input.sso === true,
        ...credentials,
      });
    });
    audit.record(actor, "user.created", user.id, {
      new: {
        email: user.email,
        roleId: user.roleId,
        ...(invited ? { invited } : {}),
        ...(input.sso === true ? { sso: true } : {}),
      },
    });
    return user;
  }

  async updateUser(
    actor: Actor,
    id: string,
    patch: { roleId?: string; disabled?: boolean; password?: string },
  ): Promise<User> {
    const { db, users, roles, passwords, sessions, audit } = this.#d;
    if (patch.roleId !== undefined && !roles.get(patch.roleId)) {
      throw unprocessable(`no such role: ${patch.roleId}`);
    }
    const check = (): User => {
      const user = this.managedBy(actor, id);
      if (patch.roleId !== undefined) {
        this.#mayManage(actor, patch.roleId);
      }
      return user;
    };
    check();
    const credentials =
      patch.password === undefined ? undefined : await passwords.hash(patch.password);

    const { before, after } = db.transaction(() => {
      // Again, now that nothing awaits: the account may have been promoted during the hash.
      const before = check();
      // Checked inside the transaction so two admins demoting each other cannot both succeed.
      const isAdminNow = before.roleId === ADMIN_ROLE_ID && !before.disabled;
      const stopsBeingOne =
        (patch.roleId !== undefined && patch.roleId !== ADMIN_ROLE_ID) || patch.disabled === true;
      if (isAdminNow && stopsBeingOne && users.countActiveAdmins(id) === 0) {
        throw conflict("this is the last enabled admin; promote or enable another admin first");
      }
      const orphaned =
        patch.disabled === true && !before.disabled ? this.#onlyAdminOf(id) : undefined;
      if (orphaned !== undefined) {
        throw conflict(
          `this is the last enabled admin of the org "${orphaned}"; make someone else an admin there first`,
        );
      }
      if (credentials) {
        users.setPassword(id, credentials);
      }
      const after = must(
        users.update(id, {
          ...(patch.roleId === undefined ? {} : { roleId: patch.roleId }),
          ...(patch.disabled === undefined ? {} : { disabled: patch.disabled }),
        }),
        "the user just read in this transaction",
      );
      return { before, after };
    });

    if (credentials || patch.disabled === true) {
      sessions.revokeAllFor(id);
      this.#d.onCredentialsRevoked?.(id);
    }
    audit.record(actor, "user.updated", id, {
      old: { roleId: before.roleId, disabled: before.disabled },
      new: {
        roleId: after.roleId,
        disabled: after.disabled,
        ...(credentials ? { passwordReset: true } : {}),
      },
    });
    return after;
  }

  #onlyAdminOf(id: string): string | undefined {
    const { users } = this.#d;
    return users
      .memberships(id)
      .find((m) => !m.org.home && m.role.kind === "admin" && users.adminsIn(m.org.id, id) === 0)
      ?.org.slug;
  }

  async changeOwnPassword(
    actor: Actor,
    current: string,
    next: string,
    meta: RequestMeta,
  ): Promise<void> {
    const { users, passwords, limiter, sessions, audit } = this.#d;
    if (actor.kind !== "user") {
      throw forbidden("only a logged-in user can change their own password");
    }
    const user = users.get(actor.userId);
    const stored = user ? users.credentials(user.id) : undefined;
    if (!user || !stored) {
      throw unauthorized();
    }

    const verdict = limiter.check(meta.ip, user.email);
    if (!verdict.ok) {
      throw rateLimited(verdict.retryAfterSec);
    }
    if (!(await passwords.verify(current, stored))) {
      limiter.fail(meta.ip, user.email);
      throw new AppError("forbidden", "the current password is wrong");
    }
    const credentials = await passwords.hash(next);
    this.#d.db.transaction(() => {
      users.setPassword(user.id, credentials);
      this.#d.onLinksStale?.(user.id);
    });
    sessions.revokeAllFor(user.id, actor.sessionId);
    audit.record(actor, "auth.password.changed", user.id);
  }

  logout(actor: Actor): void {
    if (actor.kind !== "user") {
      return;
    }
    this.#d.sessions.revoke(actor.sessionId);
    this.#d.audit.record(actor, "auth.logout", actor.userId);
  }
}
