import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { API, WHOAMI } from "../helpers/boot-e2e.ts";
import { tempDir } from "../helpers/db.ts";
import { bootWithFakeDaemon, client } from "../helpers/fake-daemon.ts";
import { freePort } from "../helpers/free-port.ts";

type Call = (path: string, init?: RequestInit) => Promise<Response>;
type Org = { id: string; as: Call };

const ISSUER = "https://id.example.com";
const BEA = "bea@example.com";

const send = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

async function server() {
  const dir = tempDir();
  const running = await bootWithFakeDaemon(dir, await freePort());
  const admin = client(running);
  const home: Call = (path, init) => admin(API, path, init);
  const sql = <T>(fn: (db: Database) => T): T => {
    const db = new Database(join(dir, "gangway.db"));
    try {
      db.run("PRAGMA foreign_keys = OFF");
      return fn(db);
    } finally {
      db.close();
    }
  };
  /** A new org, and calls made in it with a token that belongs to `userId`. */
  const org = async (slug: string, userId: string): Promise<Org> => {
    const made = await home("/v1/operator/orgs", send("POST", { slug, name: slug }));
    const { id } = ((await made.json()) as { org: { id: string } }).org;
    const minted = await home("/v1/tokens", send("POST", { name: slug, scopes: ["admin"] }));
    const { secret } = (await minted.json()) as { secret: string };
    join_(id, userId);
    sql((db) =>
      db
        .query("UPDATE api_tokens SET org_id = ?, user_id = ? WHERE name = ?")
        .run(id, userId, slug),
    );
    const as: Call = (path, init) =>
      admin(API, path, {
        ...init,
        headers: {
          ...(init?.headers as Record<string, string>),
          authorization: `Bearer ${secret}`,
        },
      });
    return { id, as };
  };
  const person = (id: string, email: string) =>
    sql((db) => {
      db.query(
        "INSERT INTO users (id, email, password_hash, password_salt, role_id, created_at) VALUES (?, ?, 'h', 's', 'viewer', 1)",
      ).run(id, email);
      db.query(
        "INSERT INTO user_identities (issuer, subject, user_id, created_at, last_used_at) VALUES (?, ?, ?, 1, 1)",
      ).run(ISSUER, `sub-${id}`, id);
    });
  const join_ = (orgId: string, userId: string) =>
    sql((db) => {
      const role = db
        .query("SELECT id FROM roles WHERE org_id = ? AND kind = 'admin'")
        .get(orgId) as { id: string };
      db.query(
        "INSERT INTO memberships (org_id, user_id, role_id, created_at) VALUES (?, ?, ?, 1)",
      ).run(orgId, userId, role.id);
      db.query("UPDATE users SET role_id = ? WHERE id = ? AND role_id = 'viewer'").run(
        role.id,
        userId,
      );
      db.query(
        "INSERT INTO sessions (id, user_id, created_at, expires_at, org_id) VALUES (?, ?, 1, 9e15, ?)",
      ).run(`s-${orgId}-${userId}`, userId, orgId);
    });
  const remove = (userId: string) => home(`/v1/operator/users/${userId}`, send("DELETE"));
  const visit = (h: string) => admin(h, "/");
  return { home, sql, org, person, join: join_, remove, visit, daemon: running.daemon };
}

async function deploy(as: Call, name: string) {
  const res = await as(
    "/v1/previews?wait=true",
    send("POST", { name, visibility: "public", source: WHOAMI }),
  );
  if (res.status !== 201) {
    throw new Error(`deploy ${name}: ${res.status} ${await res.text()}`);
  }
  const { preview } = (await res.json()) as { preview: { id: string; urls: { url: string }[] } };
  return { id: preview.id, host: new URL(preview.urls[0]!.url).hostname };
}

/** How many rows, in every table with that column, still name the value. */
function rowsNaming(db: Database, column: string, value: string, skip: string[] = []) {
  const tables = db
    .query(
      "SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c ON c.name = ? WHERE m.type = 'table'",
    )
    .all(column) as { name: string }[];
  const left: Record<string, number> = {};
  for (const { name } of tables.filter((t) => !skip.includes(t.name))) {
    const { n } = db
      .query(`SELECT count(*) AS n FROM "${name}" WHERE ${column} = ?`)
      .get(value) as { n: number };
    if (n > 0) {
      left[name] = n;
    }
  }
  return left;
}

test("deleting a person deletes the org only they are in, with all it holds", async () => {
  const s = await server();
  s.person("u-bea", BEA);
  const solo = await s.org("solo", "u-bea");
  const app = await deploy(solo.as, "app");
  expect((await s.visit(app.host)).status).toBe(200);
  expect((await solo.as("/v1/projects", send("POST", { name: "proj" }))).status).toBe(201);
  const limits = send("PUT", { limits: { containers: true } });
  expect((await s.home(`/v1/operator/orgs/${solo.id}/limits`, limits)).status).toBe(200);
  s.sql((db) => {
    db.query(
      "INSERT INTO org_invites (id, org_id, email, role_id, token_hash, invited_by, created_at, expires_at) SELECT 'i1', ?, 'cy@example.com', role_id, 'h1', 'u-bea', 1, 9e15 FROM memberships WHERE org_id = ?",
    ).run(solo.id, solo.id);
    db.query(
      "INSERT INTO org_settings (org_id, key, value_json, updated_at) VALUES (?, 'k', '1', 1)",
    ).run(solo.id);
  });

  expect(s.daemon.size).toBe(1);
  const res = await s.remove("u-bea");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    user: { id: "u-bea" },
    orgsDeleted: [{ id: solo.id, slug: "solo" }],
    orgsLeft: [],
    previewsDeleted: 1,
  });
  expect(s.daemon.size).toBe(0);

  expect((await s.visit(app.host)).status).not.toBe(200);
  expect((await s.home(`/v1/operator/orgs/${solo.id}`)).status).toBe(404);
  expect((await solo.as("/v1/previews")).status).toBe(401);
  s.sql((db) => {
    expect(rowsNaming(db, "org_id", solo.id)).toEqual({});
    expect(rowsNaming(db, "user_id", "u-bea")).toEqual({});
    expect(rowsNaming(db, "preview_id", app.id)).toEqual({});
    expect(db.query("SELECT id FROM orgs WHERE id = ?").all(solo.id)).toEqual([]);
    expect(db.query("SELECT id FROM users WHERE id = 'u-bea'").all()).toEqual([]);
    expect(db.query("SELECT id FROM previews WHERE id = ?").all(app.id)).toEqual([]);
    db.run("PRAGMA foreign_keys = ON");
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

test("an org with someone else in it is kept; only the membership goes", async () => {
  const s = await server();
  s.person("u-bea", BEA);
  s.person("u-cy", "cy@example.com");
  const solo = await s.org("solo", "u-bea");
  const team = await s.org("team", "u-cy");
  s.join(team.id, "u-bea");
  const kept = await deploy(team.as, "kept");

  const res = await s.remove("u-bea");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    user: { id: "u-bea" },
    orgsDeleted: [{ id: solo.id, slug: "solo" }],
    orgsLeft: [{ id: team.id, slug: "team", admins: 1 }],
    previewsDeleted: 0,
  });

  expect((await s.visit(kept.host)).status).toBe(200);
  expect((await team.as(`/v1/previews/${kept.id}`)).status).toBe(200);
  const members = (await (await s.home(`/v1/operator/orgs/${team.id}/members`)).json()) as {
    members: { id: string }[];
  };
  expect(members.members.map((m) => m.id)).toEqual(["u-cy"]);
  const seen = (await (await s.home(`/v1/operator/orgs/${team.id}`)).json()) as {
    org: { state: string };
  };
  expect(seen.org.state).toBe("active");
  s.sql((db) => {
    expect(rowsNaming(db, "user_id", "u-bea")).toEqual({});
    expect(rowsNaming(db, "user_id", "u-cy")).not.toEqual({});
  });
});

test("their sessions, identities and tokens go; no audit row keeps the email", async () => {
  const s = await server();
  s.person("u-bea", BEA);
  s.person("u-bee", `x${BEA}`);
  const solo = await s.org("solo", "u-bea");
  s.sql((db) => {
    db.query(
      "INSERT INTO audit (actor_type, action, target, new_json, created_at) VALUES ('system', 'auth.login.failed', ?, ?, 1), ('system', 'user.created', 'u-bee', ?, 1), ('system', 'org.suspended', 'o', ?, 1)",
    ).run(
      BEA.toUpperCase(),
      JSON.stringify({ email: BEA }),
      JSON.stringify({ email: `x${BEA}` }),
      JSON.stringify({ reason: `Contact:\n${BEA}` }),
    );
    db.query(
      "INSERT INTO org_invites (id, org_id, email, role_id, token_hash, invited_by, created_at, expires_at) VALUES ('i2', '00000000000000000000000000', ?, 'viewer', 'h2', 'x', 1, 9e15)",
    ).run(BEA);
  });
  const who = `/v1/operator/memberships?issuer=${encodeURIComponent(ISSUER)}&subject=sub-u-bea`;
  expect(await (await s.home(who)).json()).toMatchObject({ userId: "u-bea" });

  expect((await s.remove("u-bea")).status).toBe(200);

  expect(await (await s.home(who)).json()).toEqual({ userId: null, memberships: [] });
  expect((await solo.as("/v1/previews")).status).toBe(401);
  s.sql((db) => {
    for (const table of ["sessions", "user_identities", "api_tokens", "oauth_grants"]) {
      expect(db.query(`SELECT 1 FROM ${table} WHERE user_id = 'u-bea'`).all()).toEqual([]);
    }
    expect(db.query("SELECT id FROM org_invites WHERE email = ?").all(BEA)).toEqual([]);
    const audit = db.query("SELECT action, target, old_json, new_json FROM audit").all() as {
      action: string;
      target: string | null;
      old_json: string | null;
      new_json: string | null;
    }[];
    const text = audit.map((a) => `${a.target} ${a.old_json} ${a.new_json}`.toLowerCase());
    expect(text.filter((t) => t.replaceAll(`x${BEA}`, "").includes(BEA))).toEqual([]);
    expect(text.filter((t) => t.includes(`x${BEA}`))).toHaveLength(1);
    const deleted = audit.find((a) => a.action === "user.deleted");
    expect(deleted?.target).toBe("u-bea");
    expect(JSON.parse(deleted?.old_json ?? "{}")).toMatchObject({ orgsDeleted: [solo.id] });
  });
});

test("only the operator may delete a person, and never one of the home org's", async () => {
  const s = await server();
  s.person("u-bea", BEA);
  s.person("u-cy", "cy@example.com");
  await s.org("solo", "u-bea");
  const other = await s.org("other", "u-cy");

  expect((await other.as("/v1/operator/users/u-bea", send("DELETE"))).status).toBe(403);
  const read = await s.home("/v1/tokens", send("POST", { name: "reader", scopes: ["read"] }));
  const { secret } = (await read.json()) as { secret: string };
  const asReader = send("DELETE");
  asReader.headers = { authorization: `Bearer ${secret}` };
  expect((await s.home("/v1/operator/users/u-bea", asReader)).status).toBe(403);

  const added = await s.home(
    "/v1/users",
    send("POST", { email: "op@example.com", roleId: "member", password: "correct horse battery" }),
  );
  const { user } = (await added.json()) as { user: { id: string } };
  expect((await s.remove(user.id)).status).toBe(409);
  s.sql((db) => {
    const left = db.query("SELECT id, disabled FROM users ORDER BY id").all();
    expect(left).toContainEqual({ id: "u-bea", disabled: 0 });
    expect(left).toContainEqual({ id: user.id, disabled: 0 });
  });
});

test("a second call and an unknown user both answer 404", async () => {
  const s = await server();
  s.person("u-bea", BEA);
  await s.org("solo", "u-bea");

  expect((await s.remove("nobody")).status).toBe(404);
  expect((await s.remove("u-bea")).status).toBe(200);
  const again = await s.remove("u-bea");
  expect(again.status).toBe(404);
  expect(await again.json()).toMatchObject({ detail: "no such user: u-bea" });
});

test("a call that fails halfway locks the person out, and the same call finishes", async () => {
  const s = await server();
  s.person("u-bea", BEA);
  const solo = await s.org("solo", "u-bea");
  const two = await deploy(solo.as, "two");
  const host = s.sql((db) => {
    const { host_id } = db.query("SELECT host_id FROM previews WHERE id = ?").get(two.id) as {
      host_id: string;
    };
    db.query("UPDATE previews SET host_id = 'nowhere' WHERE id = ?").run(two.id);
    return host_id;
  });

  expect((await s.remove("u-bea")).status).toBe(500);
  expect((await solo.as("/v1/previews")).status).toBe(401);
  expect((await s.visit(two.host)).status).toBe(410);
  s.sql((db) => {
    expect(db.query("SELECT disabled FROM users WHERE id = 'u-bea'").get()).toEqual({
      disabled: 1,
    });
    expect(db.query("SELECT state FROM orgs WHERE id = ?").get(solo.id)).toEqual({
      state: "suspended",
    });
    db.query("UPDATE previews SET host_id = ? WHERE id = ?").run(host, two.id);
  });

  const res = await s.remove("u-bea");
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ orgsDeleted: [{ id: solo.id }], previewsDeleted: 1 });
  s.sql((db) => {
    expect(rowsNaming(db, "org_id", solo.id)).toEqual({});
    expect(db.query("SELECT id FROM users WHERE id = 'u-bea'").all()).toEqual([]);
  });
});

test("a destroy that stopped before its end is finished by the delete", async () => {
  const s = await server();
  s.person("u-bea", BEA);
  const solo = await s.org("solo", "u-bea");
  const stuck = await deploy(solo.as, "stuck");
  s.sql((db) => db.query("UPDATE previews SET state = 'destroying' WHERE id = ?").run(stuck.id));

  const res = await s.remove("u-bea");
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ previewsDeleted: 1 });
  expect((await s.visit(stuck.host)).status).not.toBe(200);
  s.sql((db) => expect(rowsNaming(db, "org_id", solo.id)).toEqual({}));
});

test("an org with nobody in it is deleted with all it holds", async () => {
  const s = await server();
  s.person("u-bea", BEA);
  const left = await s.org("left", "u-bea");
  const app = await deploy(left.as, "app");
  const gone = () => s.home(`/v1/operator/orgs/${left.id}`, send("DELETE"));

  const full = await gone();
  expect(full.status).toBe(409);
  expect(((await full.json()) as { detail: string }).detail).toContain("still has people");
  expect((await s.visit(app.host)).status).toBe(200);

  s.sql((db) => db.query("DELETE FROM memberships WHERE org_id = ?").run(left.id));
  const res = await gone();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ org: { id: left.id, slug: "left" }, previewsDeleted: 1 });
  expect(s.daemon.size).toBe(0);
  expect((await s.visit(app.host)).status).not.toBe(200);
  expect((await left.as("/v1/previews")).status).toBe(401);
  s.sql((db) => {
    expect(rowsNaming(db, "org_id", left.id)).toEqual({});
    expect(db.query("SELECT id FROM orgs WHERE id = ?").all(left.id)).toEqual([]);
    expect(db.query("SELECT id FROM users WHERE id = 'u-bea'").all()).toHaveLength(1);
    db.run("PRAGMA foreign_keys = ON");
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
  expect((await gone()).status).toBe(404);
  const again = await s.home("/v1/operator/orgs", send("POST", { slug: "left", name: "left" }));
  expect(again.status).toBe(201);
});

test("only the operator may delete an org, and never the home org", async () => {
  const s = await server();
  s.person("u-bea", BEA);
  const solo = await s.org("solo", "u-bea");
  const other = await s.home("/v1/operator/orgs", send("POST", { slug: "bare", name: "bare" }));
  const bare = ((await other.json()) as { org: { id: string } }).org.id;

  expect((await solo.as(`/v1/operator/orgs/${bare}`, send("DELETE"))).status).toBe(403);
  const orgs = (await (await s.home("/v1/operator/orgs")).json()) as {
    orgs: { id: string; home: boolean }[];
  };
  const home = orgs.orgs.find((o) => o.home)!;
  const res = await s.home(`/v1/operator/orgs/${home.id}`, send("DELETE"));
  expect(res.status).toBe(409);
  expect((await s.home(`/v1/operator/orgs/${bare}`, send("DELETE"))).status).toBe(200);
});

test("a locked person's sessions and tokens stop, and an unlock lets the token back in", async () => {
  const s = await server();
  s.person("u-bea", BEA);
  const solo = await s.org("solo", "u-bea");
  const app = await deploy(solo.as, "app");
  const lock = (how: string, id = "u-bea") =>
    s.home(`/v1/operator/users/${id}/${how}`, send("POST"));

  expect((await solo.as("/v1/previews")).status).toBe(200);
  const res = await lock("lock");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ user: { id: "u-bea", disabled: true } });
  expect((await lock("lock")).status).toBe(200);
  expect((await solo.as("/v1/previews")).status).toBe(401);
  expect((await s.visit(app.host)).status).toBe(200);
  s.sql((db) => {
    expect(db.query("SELECT id FROM sessions WHERE user_id = 'u-bea'").all()).toEqual([]);
    const actions = db
      .query("SELECT action FROM audit WHERE target = 'u-bea' ORDER BY seq")
      .all() as { action: string }[];
    expect(actions.map((a) => a.action)).toEqual(["user.locked"]);
  });

  s.sql((db) =>
    db
      .query(
        "INSERT INTO sessions (id, user_id, created_at, expires_at, org_id) VALUES ('late', 'u-bea', 1, 9e15, ?)",
      )
      .run(solo.id),
  );
  expect(await (await lock("unlock")).json()).toEqual({ user: { id: "u-bea", disabled: false } });
  s.sql((db) => {
    expect(db.query("SELECT id FROM sessions WHERE user_id = 'u-bea'").all()).toEqual([]);
  });
  expect((await solo.as("/v1/previews")).status).toBe(200);
  expect((await lock("lock", "nobody")).status).toBe(404);
});

test("only the operator may lock a person, and never one of the home org's", async () => {
  const s = await server();
  s.person("u-bea", BEA);
  s.person("u-cy", "cy@example.com");
  await s.org("solo", "u-bea");
  const other = await s.org("other", "u-cy");

  expect((await other.as("/v1/operator/users/u-bea/lock", send("POST"))).status).toBe(403);
  const added = await s.home(
    "/v1/users",
    send("POST", { email: "op@example.com", roleId: "member", password: "correct horse battery" }),
  );
  const { user } = (await added.json()) as { user: { id: string } };
  expect((await s.home(`/v1/operator/users/${user.id}/lock`, send("POST"))).status).toBe(409);
  s.sql((db) => {
    expect(db.query("SELECT disabled FROM users WHERE id = ?").get(user.id)).toEqual({
      disabled: 0,
    });
  });
});
