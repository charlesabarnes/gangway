import { must } from "@gangway/shared/must";
import type { User } from "@gangway/shared/domain";
import type { OrgMember, OrgState } from "@gangway/shared/orgs-api";
import { ADMIN_ROLE_ID } from "@gangway/shared/permissions";
import type { Db } from "../types.ts";
import { bool, num } from "./mappers.ts";

// Sessions, tokens and grants join users and map the owner with these too.
export const USER_COLUMNS = "id, email, role_id, disabled, invited, created_at";
export type UserRow = {
  id: string;
  email: string;
  role_id: string;
  disabled: number;
  invited: number;
  created_at: number;
};

export const rowToUser = (r: UserRow): User => ({
  id: r.id,
  email: r.email,
  roleId: r.role_id,
  disabled: bool(r.disabled),
  invited: bool(r.invited),
  createdAt: new Date(r.created_at),
});

export type UserCredentials = { hash: string; salt: string };

export type Membership = {
  org: { id: string; slug: string; name: string; home: boolean; state: OrgState };
  role: { id: string; name: string; kind: string | null };
};

type MemberRow = {
  id: string;
  email: string;
  disabled: number;
  invited: number;
  role_id: string;
  role_name: string | null;
  role_kind: string | null;
  created_at: number;
};

type MembershipRow = {
  id: string;
  slug: string;
  name: string;
  home: number;
  state: OrgState;
  role_id: string;
  role_name: string | null;
  role_kind: string | null;
};

export type CreateUser = {
  id: string;
  email: string;
  roleId: string;
  invited?: boolean;
  ssoOnly?: boolean;
  /** The org the person belongs to, with roleId as their role there; the home org if absent. */
  orgId?: string;
} & UserCredentials;

// Emails arrive trimmed and lowercased; the UNIQUE column has no NOCASE collation.
export class UsersRepo {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  create(u: CreateUser): User {
    this.#db.transaction(() => {
      this.#insert(u);
    });
    return must(this.get(u.id), "the user just saved");
  }

  #insert(u: CreateUser): void {
    this.#db.run(
      `INSERT INTO users (id, email, password_hash, password_salt, role_id, disabled, invited, sso_only, created_at)
       VALUES ($id, $email, $hash, $salt, $role, 0, $invited, $ssoOnly, $now)`,
      {
        id: u.id,
        email: u.email,
        hash: u.hash,
        salt: u.salt,
        role: u.roleId,
        invited: num(u.invited === true),
        ssoOnly: num(u.ssoOnly === true),
        now: this.#now(),
      },
    );
    this.#db.run(
      `INSERT INTO memberships (org_id, user_id, role_id, created_at)
       VALUES (COALESCE($org, (SELECT id FROM orgs WHERE home = 1)), $id, $role, $now)`,
      { id: u.id, role: u.roleId, org: u.orgId ?? null, now: this.#now() },
    );
  }

  get(id: string): User | undefined {
    const r = this.#db.get(`SELECT ${USER_COLUMNS} FROM users WHERE id = $id`, { id }) as
      UserRow | undefined;
    return r ? rowToUser(r) : undefined;
  }

  getByEmail(email: string): User | undefined {
    const r = this.#db.get(`SELECT ${USER_COLUMNS} FROM users WHERE email = $email`, {
      email,
    }) as UserRow | undefined;
    return r ? rowToUser(r) : undefined;
  }

  credentials(id: string): UserCredentials | undefined {
    const r = this.#db.get("SELECT password_hash, password_salt FROM users WHERE id = $id", {
      id,
    }) as { password_hash: string; password_salt: string } | undefined;
    return r ? { hash: r.password_hash, salt: r.password_salt } : undefined;
  }

  /** The home org's people; someone who signed up into an org of their own is not one. */
  list(): User[] {
    return (
      this.#db.query(
        `SELECT ${USER_COLUMNS} FROM users
          WHERE id IN (SELECT user_id FROM memberships WHERE org_id = (SELECT id FROM orgs WHERE home = 1))
          ORDER BY created_at, id`,
      ) as UserRow[]
    ).map(rowToUser);
  }

  orgsOf(id: string): string[] {
    return (
      this.#db.query(
        `SELECT m.org_id FROM memberships m JOIN orgs o ON o.id = m.org_id
          WHERE m.user_id = $id ORDER BY o.home DESC, m.created_at, m.org_id`,
        { id },
      ) as { org_id: string }[]
    ).map((r) => r.org_id);
  }

  /** How many people are in an org. */
  memberCount(orgId: string): number {
    return (
      this.#db.get("SELECT count(*) AS n FROM memberships WHERE org_id = $orgId", { orgId }) as {
        n: number;
      }
    ).n;
  }

  roleIn(orgId: string, userId: string): string | undefined {
    const r = this.#db.get(
      "SELECT role_id FROM memberships WHERE org_id = $orgId AND user_id = $userId",
      { orgId, userId },
    ) as { role_id: string } | undefined;
    return r?.role_id;
  }

  addMember(orgId: string, userId: string, roleId: string): void {
    this.#db.run(
      "INSERT INTO memberships (org_id, user_id, role_id, created_at) VALUES ($orgId, $userId, $roleId, $now)",
      { orgId, userId, roleId, now: this.#now() },
    );
  }

  setMemberRole(orgId: string, userId: string, roleId: string): void {
    this.#db.run(
      "UPDATE memberships SET role_id = $roleId WHERE org_id = $orgId AND user_id = $userId",
      { orgId, userId, roleId },
    );
  }

  /** Ends the membership and every credential the person held in that org. */
  removeMember(orgId: string, userId: string): void {
    const who = { orgId, userId };
    this.#db.transaction(() => {
      this.#db.run("DELETE FROM memberships WHERE org_id = $orgId AND user_id = $userId", who);
      this.#db.run("DELETE FROM sessions WHERE user_id = $userId AND org_id = $orgId", who);
      for (const table of ["api_tokens", "oauth_grants"]) {
        this.#db.run(
          `UPDATE ${table} SET revoked_at = $now
            WHERE user_id = $userId AND org_id = $orgId AND revoked_at IS NULL`,
          { ...who, now: this.#now() },
        );
      }
    });
  }

  adminsIn(orgId: string, exceptUserId: string): number {
    const row = this.#db.get(
      `SELECT COUNT(*) AS n FROM memberships m JOIN users u ON u.id = m.user_id
         JOIN roles r ON r.id = m.role_id
        WHERE m.org_id = $orgId AND r.kind = 'admin' AND u.disabled = 0 AND m.user_id != $except`,
      { orgId, except: exceptUserId },
    ) as { n: number } | undefined;
    return must(row, "a count row").n;
  }

  /** An org's people, each with their role there rather than in the home org. */
  membersOf(orgId: string): OrgMember[] {
    return (
      this.#db.query(
        `SELECT u.id, u.email, u.disabled, u.invited, m.role_id, r.name AS role_name,
                r.kind AS role_kind, m.created_at
           FROM memberships m JOIN users u ON u.id = m.user_id
           LEFT JOIN roles r ON r.id = m.role_id
          WHERE m.org_id = $orgId ORDER BY m.created_at, u.id`,
        { orgId },
      ) as MemberRow[]
    ).map((r) => ({
      id: r.id,
      email: r.email,
      role: { id: r.role_id, name: r.role_name ?? r.role_id, kind: r.role_kind },
      disabled: r.disabled === 1,
      invited: r.invited === 1,
      joinedAt: r.created_at,
    }));
  }

  /** The orgs someone belongs to, home first, with their role in each. */
  memberships(id: string): Membership[] {
    return (
      this.#db.query(
        `SELECT o.id, o.slug, o.name, o.home, o.state, m.role_id, r.name AS role_name,
                r.kind AS role_kind
           FROM memberships m JOIN orgs o ON o.id = m.org_id
           LEFT JOIN roles r ON r.id = m.role_id
          WHERE m.user_id = $id ORDER BY o.home DESC, m.created_at, m.org_id`,
        { id },
      ) as MembershipRow[]
    ).map((r) => ({
      org: { id: r.id, slug: r.slug, name: r.name, home: r.home === 1, state: r.state },
      role: { id: r.role_id, name: r.role_name ?? r.role_id, kind: r.role_kind },
    }));
  }

  count(): number {
    return must(
      this.#db.get("SELECT COUNT(*) AS n FROM users") as { n: number } | undefined,
      "a count row",
    ).n;
  }

  joinHome(id: string, roleId: string): User {
    this.#db.transaction(() => {
      this.#db.run("UPDATE users SET role_id = $r WHERE id = $id", { id, r: roleId });
      this.#db.run(
        `INSERT INTO memberships (org_id, user_id, role_id, created_at)
         VALUES ((SELECT id FROM orgs WHERE home = 1), $id, $r, $now)`,
        { id, r: roleId, now: this.#now() },
      );
    });
    return must(this.get(id), "the user just added");
  }

  update(id: string, patch: { roleId?: string; disabled?: boolean }): User | undefined {
    const roleId = patch.roleId;
    if (roleId !== undefined) {
      // users.role_id mirrors the home membership; both change together or neither does.
      this.#db.transaction(() => {
        this.#db.run("UPDATE users SET role_id = $r WHERE id = $id", { id, r: roleId });
        this.#db.run(
          "UPDATE memberships SET role_id = $r WHERE user_id = $id AND org_id = (SELECT id FROM orgs WHERE home = 1)",
          { id, r: roleId },
        );
      });
    }
    if (patch.disabled !== undefined) {
      this.#db.run("UPDATE users SET disabled = $d WHERE id = $id", { id, d: num(patch.disabled) });
    }
    return this.get(id);
  }

  /** Signs in only through the identity provider, so no emailed link may set a password. */
  isSsoOnly(id: string): boolean {
    const r = this.#db.get("SELECT sso_only FROM users WHERE id = $id", { id }) as
      { sso_only: number } | undefined;
    return r?.sso_only === 1;
  }

  /** Also ends an invitation, and SSO-only: the account now has a password someone chose. */
  setPassword(id: string, c: UserCredentials): void {
    this.#db.run(
      "UPDATE users SET password_hash = $hash, password_salt = $salt, invited = 0, sso_only = 0 WHERE id = $id",
      {
        id,
        hash: c.hash,
        salt: c.salt,
      },
    );
  }

  /** An invited account that signs in through its identity provider has accepted the invitation. */
  clearInvited(id: string): void {
    this.#db.run("UPDATE users SET invited = 0 WHERE id = $id", { id });
  }

  countActiveAdmins(exceptId?: string): number {
    const row = this.#db.get(
      "SELECT COUNT(*) AS n FROM users WHERE role_id = $admin AND disabled = 0 AND id != $except",
      { admin: ADMIN_ROLE_ID, except: exceptId ?? "" },
    ) as { n: number } | undefined;
    return must(row, "a count row").n;
  }
}
