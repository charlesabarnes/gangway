import type { Db } from "../types.ts";

/** Which account a provider's (issuer, subject) signs in to. */
export class UserIdentitiesRepo {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  userFor(issuer: string, subject: string): string | undefined {
    const r = this.#db.get(
      "SELECT user_id FROM user_identities WHERE issuer = $issuer AND subject = $subject",
      { issuer, subject },
    ) as { user_id: string } | undefined;
    return r?.user_id;
  }

  /** True when the account already signs in as some subject at this issuer. */
  hasIssuer(userId: string, issuer: string): boolean {
    return (
      this.#db.get(
        "SELECT 1 AS one FROM user_identities WHERE user_id = $userId AND issuer = $issuer",
        { userId, issuer },
      ) !== undefined
    );
  }

  subjectFor(userId: string, issuer: string): string | undefined {
    const r = this.#db.get(
      `SELECT subject FROM user_identities
        WHERE user_id = $userId AND rtrim(issuer, '/') = rtrim($issuer, '/')
        ORDER BY last_used_at DESC LIMIT 1`,
      { userId, issuer },
    ) as { subject: string } | undefined;
    return r?.subject;
  }

  /** Every member of the org's identities, keyed by user. */
  inOrg(orgId: string): Map<string, { issuer: string; subject: string }[]> {
    const rows = this.#db.query(
      `SELECT i.user_id, i.issuer, i.subject FROM user_identities i
         JOIN memberships m ON m.user_id = i.user_id
        WHERE m.org_id = $orgId ORDER BY i.created_at, i.issuer, i.subject`,
      { orgId },
    ) as { user_id: string; issuer: string; subject: string }[];
    const out = new Map<string, { issuer: string; subject: string }[]>();
    for (const r of rows) {
      out.set(r.user_id, [...(out.get(r.user_id) ?? []), { issuer: r.issuer, subject: r.subject }]);
    }
    return out;
  }

  link(issuer: string, subject: string, userId: string): void {
    const now = this.#now();
    this.#db.run(
      `INSERT INTO user_identities (issuer, subject, user_id, created_at, last_used_at)
       VALUES ($issuer, $subject, $userId, $now, $now)
       ON CONFLICT (issuer, subject) DO UPDATE SET last_used_at = $now`,
      { issuer, subject, userId, now },
    );
  }

  touch(issuer: string, subject: string): void {
    this.#db.run(
      "UPDATE user_identities SET last_used_at = $now WHERE issuer = $issuer AND subject = $subject",
      { issuer, subject, now: this.#now() },
    );
  }
}
