import { must } from "@gangway/shared/must";
import type { OrgInvite } from "@gangway/shared/orgs-api";
import type { Scope, SecretTargets } from "@gangway/shared/permissions";
import type { Db } from "../types.ts";
import { parseTargets } from "./mappers.ts";

export type InviteRecord = OrgInvite & { orgId: string };

export type CreateInvite = {
  id: string;
  orgId: string;
  email: string;
  roleId: string;
  tokenHash: string;
  invitedBy: string;
  expiresAt: number;
};

export type InviteCredential = {
  ownerId: string | null;
  live: boolean;
  scopes: Scope[];
  secretTargets: SecretTargets | null;
};

type Row = {
  id: string;
  org_id: string;
  email: string;
  role_id: string;
  role_name: string | null;
  role_kind: string | null;
  invited_by: string;
  created_at: number;
  expires_at: number;
};

const SELECT = `SELECT i.id, i.org_id, i.email, i.role_id, r.name AS role_name, r.kind AS role_kind,
                       i.invited_by, i.created_at, i.expires_at
                  FROM org_invites i LEFT JOIN roles r ON r.id = i.role_id
                 WHERE i.accepted_at IS NULL AND i.expires_at > $now`;

const toInvite = (r: Row): InviteRecord => ({
  id: r.id,
  orgId: r.org_id,
  email: r.email,
  role: { id: r.role_id, name: r.role_name ?? r.role_id, kind: r.role_kind },
  invitedBy: r.invited_by,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
});

// Every query names its org itself; only the token lookup spans orgs, and the token is the proof.
export class OrgInvitesRepo {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /** Replaces the open invite the org already has for that address, if any. */
  create(i: CreateInvite): InviteRecord {
    const now = this.#now();
    this.#db.transaction(() => {
      this.#db.run(
        "DELETE FROM org_invites WHERE org_id = $orgId AND email = $email AND accepted_at IS NULL",
        { orgId: i.orgId, email: i.email },
      );
      this.#db.run(
        `INSERT INTO org_invites (id, org_id, email, role_id, token_hash, invited_by, created_at, expires_at)
         VALUES ($id, $orgId, $email, $roleId, $tokenHash, $invitedBy, $now, $expiresAt)`,
        { ...i, now },
      );
    });
    return must(this.byTokenHash(i.tokenHash), "the invite just saved");
  }

  /** Drops invitations that ran out before `before`, accepted or not, in every org. */
  purge(before: number): number {
    return this.#db.run("DELETE FROM org_invites WHERE expires_at < $before", { before }).changes;
  }

  open(orgId: string): InviteRecord[] {
    return (
      this.#db.query(`${SELECT} AND i.org_id = $orgId ORDER BY i.created_at, i.id`, {
        orgId,
        now: this.#now(),
      }) as Row[]
    ).map(toInvite);
  }

  openCount(orgId: string, exceptEmail = ""): number {
    const row = this.#db.get(
      `SELECT COUNT(*) AS n FROM org_invites
        WHERE org_id = $orgId AND accepted_at IS NULL AND expires_at > $now AND email != $except`,
      { orgId, now: this.#now(), except: exceptEmail },
    ) as { n: number } | undefined;
    return must(row, "a count row").n;
  }

  byTokenHash(tokenHash: string): InviteRecord | undefined {
    const r = this.#db.get(`${SELECT} AND i.token_hash = $tokenHash`, {
      tokenHash,
      now: this.#now(),
    }) as Row | undefined;
    return r ? toInvite(r) : undefined;
  }

  tokenBehind(orgId: string, id: string): InviteCredential | undefined {
    const r = this.#db.get(
      `SELECT user_id, scopes, secret_targets,
              revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $now) AS live
         FROM api_tokens WHERE id = $id AND org_id = $orgId`,
      { id, orgId, now: this.#now() },
    ) as
      | { user_id: string | null; scopes: string; secret_targets: string | null; live: number }
      | undefined;
    return (
      r && {
        ownerId: r.user_id,
        live: r.live === 1,
        scopes: JSON.parse(r.scopes) as Scope[],
        secretTargets: parseTargets(r.secret_targets),
      }
    );
  }

  grantBehind(orgId: string, id: string): InviteCredential | undefined {
    const r = this.#db.get(
      `SELECT user_id, revoked_at IS NULL AND absolute_expires_at > $now AS live
         FROM oauth_grants WHERE id = $id AND org_id = $orgId`,
      { id, orgId, now: this.#now() },
    ) as { user_id: string; live: number } | undefined;
    return r && { ownerId: r.user_id, live: r.live === 1, scopes: [], secretTargets: null };
  }

  revoke(orgId: string, id: string): InviteRecord | undefined {
    const r = this.#db.get(`${SELECT} AND i.org_id = $orgId AND i.id = $id`, {
      orgId,
      id,
      now: this.#now(),
    }) as Row | undefined;
    if (!r) {
      return undefined;
    }
    this.#db.run("DELETE FROM org_invites WHERE org_id = $orgId AND id = $id", { orgId, id });
    return toInvite(r);
  }

  accept(id: string, userId: string): boolean {
    const now = this.#now();
    return (
      this.#db.run(
        `UPDATE org_invites SET accepted_at = $now, accepted_by = $userId
          WHERE id = $id AND accepted_at IS NULL AND expires_at > $now`,
        { id, userId, now },
      ).changes > 0
    );
  }
}
