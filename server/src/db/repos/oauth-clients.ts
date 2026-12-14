import { must } from "@gangway/shared/must";
import type { Db } from "../types.ts";

export type RegisteredClient = {
  id: string;
  clientName: string;
  redirectUris: string[];
  createdAt: number;
};

type Row = { id: string; client_name: string; redirect_uris: string; created_at: number };

export class OAuthClientsRepo {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  create(c: RegisteredClient): void {
    this.#db.run(
      `INSERT INTO oauth_clients (id, client_name, redirect_uris, created_at)
       VALUES ($id, $name, $uris, $at)`,
      { id: c.id, name: c.clientName, uris: JSON.stringify(c.redirectUris), at: c.createdAt },
    );
  }

  get(id: string): RegisteredClient | undefined {
    const r = this.#db.get(
      "SELECT id, client_name, redirect_uris, created_at FROM oauth_clients WHERE id = $id",
      { id },
    ) as Row | undefined;
    return r
      ? {
          id: r.id,
          clientName: r.client_name,
          redirectUris: JSON.parse(r.redirect_uris) as string[],
          createdAt: r.created_at,
        }
      : undefined;
  }

  touch(id: string, now: number): boolean {
    const done = this.#db.run("UPDATE oauth_clients SET last_used_at = $now WHERE id = $id", {
      id,
      now,
    });
    return done.changes > 0;
  }

  count(): number {
    return must(
      this.#db.get("SELECT count(*) AS n FROM oauth_clients") as { n: number } | undefined,
      "a count row",
    ).n;
  }

  /** Drops registrations made before `before` that never started an authorization. */
  purgeUnused(before: number): number {
    return this.#db.run(
      `DELETE FROM oauth_clients WHERE last_used_at IS NULL AND created_at < $before
         AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.id)`,
      { before },
    ).changes;
  }

  evictOldestUnused(): boolean {
    const done = this.#db.run(
      `DELETE FROM oauth_clients WHERE id = (
         SELECT c.id FROM oauth_clients c WHERE c.last_used_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = c.id)
          ORDER BY c.created_at, c.rowid LIMIT 1)`,
    );
    return done.changes > 0;
  }

  purgeIdle(before: number): number {
    return this.#db.run(
      `DELETE FROM oauth_clients WHERE last_used_at < $before
         AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.id)`,
      { before },
    ).changes;
  }
}
