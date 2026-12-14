import type { Db } from "../types.ts";

// Children before what they point at; previews take their builds, routes and events with them.
const ORG_ROWS = [
  "idempotency_keys WHERE preview_id IN (SELECT id FROM previews WHERE org_id = $org)",
  "idempotency_keys WHERE token_id IN (SELECT id FROM api_tokens WHERE org_id = $org)",
  "domains WHERE org_id = $org",
  "previews WHERE org_id = $org",
  "projects WHERE org_id = $org",
  "api_tokens WHERE org_id = $org",
  "oauth_grants WHERE org_id = $org",
  "sessions WHERE org_id = $org",
  "artifact_templates WHERE org_id = $org",
  "artifact_themes WHERE org_id = $org",
  "templates WHERE org_id = $org",
  "events WHERE org_id = $org",
  "audit WHERE org_id = $org",
  "memberships WHERE org_id = $org",
  "org_invites WHERE org_id = $org",
  "roles WHERE org_id = $org",
  "orgs WHERE id = $org AND home = 0",
];

/** Every row an org owns; call it inside a transaction, once nothing of the org still runs. */
export function eraseOrgRows(db: Db, org: string): void {
  db.run("UPDATE hosts SET org_id = NULL WHERE org_id = $org AND removed_at IS NOT NULL", { org });
  // users.role_id mirrors a membership: one left pointing at this org's roles moves to another.
  db.run(
    `UPDATE users SET role_id = COALESCE(
         (SELECT m.role_id FROM memberships m WHERE m.user_id = users.id AND m.org_id <> $org
           ORDER BY m.created_at LIMIT 1),
         (SELECT r.id FROM roles r JOIN orgs o ON o.id = r.org_id
           WHERE o.home = 1 AND r.kind = 'viewer'),
         role_id)
      WHERE role_id IN (SELECT id FROM roles WHERE org_id = $org)`,
    { org },
  );
  for (const rows of ORG_ROWS) {
    db.run(`DELETE FROM ${rows}`, { org });
  }
}

type Mention = {
  seq: number;
  target: string | null;
  actor_name: string | null;
  old_json: string | null;
  new_json: string | null;
};

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function eraseUserRows(db: Db, user: { id: string; email: string }): void {
  db.run("DELETE FROM org_invites WHERE email = $email OR accepted_by = $id", user);
  db.run("DELETE FROM users WHERE id = $id", { id: user.id });
  const needle = JSON.stringify(user.email).slice(1, -1);
  const rows = db.query(
    `SELECT seq, target, actor_name, old_json, new_json FROM audit
      WHERE instr(lower(coalesce(target, '') || coalesce(actor_name, '') ||
                        coalesce(old_json, '') || coalesce(new_json, '')), lower($needle)) > 0`,
    { needle },
  ) as Mention[];
  const email = new RegExp(`(?<![\\w.%+-])${literal(user.email)}(?!\\.?[\\w-])`, "gi");
  const scrub = (v: string | null) => v?.replaceAll(email, user.id) ?? null;
  const scrubJson = (v: string | null) =>
    v === null
      ? null
      : JSON.stringify(JSON.parse(v, (_k, x: unknown) => (typeof x === "string" ? scrub(x) : x)));
  for (const r of rows) {
    db.run(
      `UPDATE audit SET target = $target, actor_name = $name, old_json = $old, new_json = $new
        WHERE seq = $seq`,
      {
        seq: r.seq,
        target: scrub(r.target),
        name: scrub(r.actor_name),
        old: scrubJson(r.old_json),
        new: scrubJson(r.new_json),
      },
    );
  }
}

export function hostsOnlyFor(db: Db, org: string): string[] {
  return (
    db.query("SELECT id FROM hosts WHERE org_id = $org AND removed_at IS NULL", { org }) as {
      id: string;
    }[]
  ).map((r) => r.id);
}
