import { must } from "@gangway/shared/must";
import type { OAuthGrant, User } from "@gangway/shared/domain";
import type { Scope, SecretTargets } from "@gangway/shared/permissions";
import type { Db } from "../types.ts";
import { parseTargets } from "./mappers.ts";
import { rowToUser, type UserRow } from "./users.ts";
import { orgFilter } from "../../tenancy/scope.ts";

type GrantRow = {
  id: string;
  user_id: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  scopes: string;
  secret_targets: string | null;
  resource: string;
  access_expires_at: number;
  refresh_expires_at: number;
  absolute_expires_at: number;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
};
const COLUMNS =
  "id, user_id, client_id, client_name, redirect_uri, scopes, secret_targets, resource, access_expires_at, refresh_expires_at, absolute_expires_at, created_at, last_used_at, revoked_at";
const cols = (alias: string) =>
  COLUMNS.split(", ")
    .map((c) => `${alias}.${c}`)
    .join(", ");

const toGrant = (r: GrantRow): OAuthGrant => ({
  id: r.id,
  userId: r.user_id,
  clientId: r.client_id,
  clientName: r.client_name,
  redirectUri: r.redirect_uri,
  scopes: JSON.parse(r.scopes) as Scope[],
  secretTargets: parseTargets(r.secret_targets),
  createdAt: new Date(r.created_at),
  lastUsedAt: r.last_used_at === null ? null : new Date(r.last_used_at),
  expiresAt: new Date(r.absolute_expires_at),
  revokedAt: r.revoked_at === null ? null : new Date(r.revoked_at),
});

export type GrantRecord = {
  grant: OAuthGrant;
  resource: string;
  accessExpiresAt: number;
  refreshExpiresAt: number;
  owner: User;
  orgId: string;
};

export type CreateGrant = {
  id: string;
  userId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  scopes: readonly Scope[];
  secretTargets?: SecretTargets | null | undefined;
  resource: string;
  accessHash: string;
  accessExpiresAt: number;
  refreshHash: string;
  refreshExpiresAt: number;
  absoluteExpiresAt: number;
  orgId: string;
};

type Joined = GrantRow & {
  org_id: string;
  u_id: string;
  u_email: string;
  u_role_id: string;
  u_disabled: number;
  u_invited: number;
  u_created_at: number;
};
const JOIN = `SELECT ${cols("g")}, g.org_id AS org_id, u.id AS u_id, u.email AS u_email, m.role_id AS u_role_id, u.disabled AS u_disabled, u.invited AS u_invited, u.created_at AS u_created_at
                FROM oauth_grants g JOIN users u ON u.id = g.user_id
                JOIN memberships m ON m.user_id = g.user_id AND m.org_id = g.org_id`;

const toRecord = (r: Joined): GrantRecord => {
  const owner: UserRow = {
    id: r.u_id,
    email: r.u_email,
    role_id: r.u_role_id,
    disabled: r.u_disabled,
    invited: r.u_invited,
    created_at: r.u_created_at,
  };
  return {
    grant: toGrant(r),
    resource: r.resource,
    accessExpiresAt: r.access_expires_at,
    refreshExpiresAt: r.refresh_expires_at,
    owner: rowToUser(owner),
    orgId: r.org_id,
  };
};

export class OAuthGrantsRepo {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  create(g: CreateGrant): OAuthGrant {
    this.#db.run(
      `INSERT INTO oauth_grants (id, user_id, client_id, client_name, redirect_uri, scopes, secret_targets, resource, access_hash, access_expires_at,
                                 refresh_hash, refresh_expires_at, absolute_expires_at, created_at, org_id)
       VALUES ($id, $user, $client, $name, $redirect, $scopes, $targets, $resource, $ah, $aexp, $rh, $rexp, $abs, $now, $org)`,
      {
        id: g.id,
        user: g.userId,
        client: g.clientId,
        name: g.clientName,
        redirect: g.redirectUri,
        scopes: JSON.stringify(g.scopes),
        targets: g.secretTargets ? JSON.stringify(g.secretTargets) : null,
        resource: g.resource,
        ah: g.accessHash,
        aexp: g.accessExpiresAt,
        rh: g.refreshHash,
        rexp: g.refreshExpiresAt,
        abs: g.absoluteExpiresAt,
        now: this.#now(),
        org: g.orgId,
      },
    );
    return must(this.get(g.id), "the grant just saved");
  }

  get(id: string): OAuthGrant | undefined {
    const o = orgFilter();
    const r = this.#db.get(`SELECT ${COLUMNS} FROM oauth_grants WHERE id = $id AND ${o.sql}`, {
      id,
      ...o.params,
    }) as GrantRow | undefined;
    return r ? toGrant(r) : undefined;
  }

  findByAccess(hash: string, now: number = this.#now()): GrantRecord | undefined {
    const r = this.#db.get(
      `${JOIN} WHERE g.access_hash = $hash AND g.revoked_at IS NULL AND g.access_expires_at > $now AND u.disabled = 0`,
      { hash, now },
    ) as Joined | undefined;
    return r ? toRecord(r) : undefined;
  }

  findByRefresh(hash: string): GrantRecord | undefined {
    const r = this.#db.get(`${JOIN} WHERE g.refresh_hash = $hash AND g.revoked_at IS NULL`, {
      hash,
    }) as Joined | undefined;
    return r ? toRecord(r) : undefined;
  }

  findByPreviousRefresh(hash: string): { grant: OAuthGrant; rotatedAt: number | null } | undefined {
    const r = this.#db.get(
      `SELECT ${cols("g")}, r.retired_at AS retired_at FROM oauth_refresh_retired r
         JOIN oauth_grants g ON g.id = r.grant_id WHERE r.hash = $hash`,
      { hash },
    ) as (GrantRow & { retired_at: number }) | undefined;
    return r ? { grant: toGrant(r), rotatedAt: r.retired_at } : undefined;
  }

  // Conditional on the current refresh token, so exactly one of two concurrent refreshes wins.
  rotate(
    id: string,
    from: string,
    next: {
      accessHash: string;
      accessExpiresAt: number;
      refreshHash: string;
      refreshExpiresAt: number;
    },
  ): boolean {
    const now = this.#now();
    return this.#db.transaction(() => {
      const won =
        this.#db.run(
          `UPDATE oauth_grants SET access_hash = $ah, access_expires_at = $aexp, prev_refresh_hash = refresh_hash, refresh_hash = $rh,
                                 refresh_expires_at = $rexp, last_used_at = $now, rotated_at = $now
          WHERE id = $id AND refresh_hash = $from AND revoked_at IS NULL`,
          {
            id,
            from,
            ah: next.accessHash,
            aexp: next.accessExpiresAt,
            rh: next.refreshHash,
            rexp: next.refreshExpiresAt,
            now,
          },
        ).changes > 0;
      if (won) {
        this.#db.run(
          "INSERT OR IGNORE INTO oauth_refresh_retired (hash, grant_id, retired_at) VALUES ($from, $id, $now)",
          { from, id, now },
        );
      }
      return won;
    });
  }

  touch(id: string, staleBefore: number, now: number = this.#now()): void {
    this.#db.run(
      "UPDATE oauth_grants SET last_used_at = $now WHERE id = $id AND (last_used_at IS NULL OR last_used_at < $stale)",
      { id, now, stale: staleBefore },
    );
  }

  listForUser(userId: string): OAuthGrant[] {
    return (
      this.#db.query(
        `SELECT ${COLUMNS} FROM oauth_grants WHERE user_id = $u AND revoked_at IS NULL AND ${orgFilter().sql} ORDER BY created_at DESC, id`,
        { u: userId, ...orgFilter().params },
      ) as GrantRow[]
    ).map(toGrant);
  }

  listAll(): OAuthGrant[] {
    return (
      this.#db.query(
        `SELECT ${COLUMNS} FROM oauth_grants WHERE revoked_at IS NULL AND ${orgFilter().sql} ORDER BY created_at DESC, id`,
        orgFilter().params,
      ) as GrantRow[]
    ).map(toGrant);
  }

  revoke(id: string, now: number = this.#now()): boolean {
    return (
      this.#db.run(
        "UPDATE oauth_grants SET revoked_at = $now WHERE id = $id AND revoked_at IS NULL",
        { id, now },
      ).changes > 0
    );
  }

  ownerIn(orgId: string, userId: string): boolean {
    const row = this.#db.get(
      `SELECT 1 AS ok FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.org_id = $orgId AND m.user_id = $userId AND u.disabled = 0`,
      { orgId, userId },
    );
    return row != null;
  }

  revokeAllFor(userId: string, now: number = this.#now()): number {
    return this.#db.run(
      "UPDATE oauth_grants SET revoked_at = $now WHERE user_id = $u AND revoked_at IS NULL",
      { u: userId, now },
    ).changes;
  }

  purge(before: number): number {
    this.#db.run(
      `DELETE FROM oauth_refresh_retired WHERE grant_id IN (SELECT id FROM oauth_grants
         WHERE absolute_expires_at < $b OR (revoked_at IS NOT NULL AND revoked_at < $b))`,
      { b: before },
    );
    return this.#db.run(
      "DELETE FROM oauth_grants WHERE absolute_expires_at < $b OR (revoked_at IS NOT NULL AND revoked_at < $b)",
      { b: before },
    ).changes;
  }
}
