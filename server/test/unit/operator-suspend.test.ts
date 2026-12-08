import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { API, WHOAMI } from "../helpers/boot-e2e.ts";
import { tempDir } from "../helpers/db.ts";
import { bootWithFakeDaemon, client } from "../helpers/fake-daemon.ts";
import { freePort } from "../helpers/free-port.ts";

type Call = (path: string, init?: RequestInit) => Promise<Response>;

const send = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

async function twoOrgs(dir = tempDir()) {
  const running = await bootWithFakeDaemon(dir, await freePort());
  const admin = client(running);
  const home: Call = (path, init) => admin(API, path, init);
  const made = await home("/v1/operator/orgs", send("POST", { slug: "other", name: "Other" }));
  expect(made.status).toBe(201);
  const otherId = ((await made.json()) as { org: { id: string } }).org.id;
  const minted = await home("/v1/tokens", send("POST", { name: "other-org", scopes: ["admin"] }));
  const { secret } = (await minted.json()) as { secret: string };
  const db = new Database(join(dir, "gangway.db"));
  db.query("UPDATE api_tokens SET org_id = ? WHERE name = 'other-org'").run(otherId);
  db.close();
  const other: Call = (path, init) =>
    admin(API, path, {
      ...init,
      headers: { ...(init?.headers as Record<string, string>), authorization: `Bearer ${secret}` },
    });
  const visit = (host: string) => admin(host, "/");
  return { running, dir, home, other, otherId, visit };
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

test("a suspended org's previews answer 410 and stay unchanged until resumed", async () => {
  const { home, other, otherId, visit } = await twoOrgs();
  const site = await deploy(other, "site");
  expect((await visit(site.host)).status).toBe(200);

  const res = await home(`/v1/operator/orgs/${otherId}/suspend`, send("POST", { reason: "spam" }));
  expect(res.status).toBe(200);
  const body = (await res.json()) as { org: { state: string }; slept: string[] };
  expect(body.org.state).toBe("suspended");
  expect(body.slept).toEqual([site.id]);

  expect((await visit(site.host)).status).toBe(410);
  const again = await other(
    "/v1/previews?wait=true",
    send("POST", { name: "more", visibility: "public", source: WHOAMI }),
  );
  expect(again.status).toBe(403);
  expect((await other(`/v1/previews/${site.id}/ttl`, send("PUT", { extend: "7d" }))).status).toBe(
    403,
  );
  expect((await other(`/v1/previews/${site.id}`, send("PATCH", { title: "x" }))).status).toBe(403);
  expect((await other("/v1/projects", send("POST", { name: "more" }))).status).toBe(403);
  expect((await other("/v1/tokens", send("POST", { name: "t", scopes: ["read"] }))).status).toBe(
    403,
  );
  const plan = send("POST", { paths: ["index.html"], files: {} });
  expect((await other("/v1/runtimes/plan", plan)).status).toBe(200);
  // Members still read what they have.
  expect((await other(`/v1/previews/${site.id}`)).status).toBe(200);

  const audit = (await (await home("/v1/audit?limit=10")).json()) as {
    entries: { action: string; target: string }[];
  };
  expect(audit.entries.map((e) => e.action)).toContain("org.suspended");

  const resumed = await home(`/v1/operator/orgs/${otherId}/resume`, send("POST"));
  expect(((await resumed.json()) as { org: { state: string } }).org.state).toBe("active");
  expect((await visit(site.host)).status).toBe(200);
});

test("the home org cannot be suspended, and nobody outside it may suspend", async () => {
  const { home, other, otherId } = await twoOrgs();
  const orgs = (await (await home("/v1/operator/orgs")).json()) as {
    orgs: { id: string; home: boolean }[];
  };
  const homeId = orgs.orgs.find((o) => o.home)!.id;
  const reason = send("POST", { reason: "test" });
  expect((await home(`/v1/operator/orgs/${homeId}/suspend`, reason)).status).toBe(409);
  expect((await home("/v1/operator/orgs/nope/suspend", reason)).status).toBe(404);
  expect((await home(`/v1/operator/orgs/${otherId}/suspend`, send("POST", {}))).status).toBe(422);
  expect((await other(`/v1/operator/orgs/${otherId}/suspend`, reason)).status).toBe(403);
});

test("suspension outlives a restart", async () => {
  const dir = tempDir();
  const first = await twoOrgs(dir);
  const site = await deploy(first.other, "site");
  await first.home(`/v1/operator/orgs/${first.otherId}/suspend`, send("POST", { reason: "x" }));
  await first.running.stop();

  const running = await bootWithFakeDaemon(dir, await freePort());
  const admin = client(running);
  expect((await admin(site.host, "/")).status).toBe(410);
});

test("a taken-down preview is destroyed and its hostname answers 410 until lifted", async () => {
  const { home, other, visit } = await twoOrgs();
  const site = await deploy(other, "site");

  const res = await home(
    `/v1/operator/previews/${site.id}/takedown`,
    send("POST", { reason: "phishing" }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { destroyed: boolean; takedowns: { hostname: string }[] };
  expect(body.destroyed).toBe(true);
  expect(body.takedowns.map((t) => t.hostname)).toEqual([site.host]);
  expect((await visit(site.host)).status).toBe(410);
  expect((await other(`/v1/previews/${site.id}`)).status).toBe(200);

  // The same name deployed again stays dark.
  await deploy(other, "site");
  expect((await visit(site.host)).status).toBe(410);

  const listed = (await (await home("/v1/operator/takedowns")).json()) as {
    takedowns: { hostname: string; reason: string }[];
  };
  expect(listed.takedowns).toMatchObject([{ hostname: site.host, reason: "phishing" }]);
  expect((await other("/v1/operator/takedowns")).status).toBe(403);

  const lifted = await home(`/v1/operator/takedowns/${site.host}`, send("DELETE"));
  expect(lifted.status).toBe(200);
  expect((await visit(site.host)).status).toBe(200);
  expect((await home(`/v1/operator/takedowns/${site.host}`, send("DELETE"))).status).toBe(404);
  expect(
    (await home("/v1/operator/previews/nope/takedown", send("POST", { reason: "x" }))).status,
  ).toBe(404);
});

test("the operator reads the usage of the org it names, not of its own", async () => {
  const { home, other, otherId } = await twoOrgs();
  await deploy(other, "site");
  type Seen = { usage: { sites: number; apps: number } };
  const theirs = (await (await home(`/v1/operator/orgs/${otherId}`)).json()) as Seen;
  expect(theirs.usage.sites + theirs.usage.apps).toBe(1);
  const own = (await (await other("/v1/org")).json()) as Seen;
  expect(theirs.usage).toEqual(own.usage);
  const mine = (await (await home("/v1/org")).json()) as Seen;
  expect(mine.usage.sites + mine.usage.apps).toBe(0);
});

test("a kept takedown blocks the preview, and lifting it serves the same preview again", async () => {
  const { home, other, visit } = await twoOrgs();
  const site = await deploy(other, "site");
  const res = await home(
    `/v1/operator/previews/${site.id}/takedown`,
    send("POST", { reason: "flagged", keep: true }),
  );
  expect(await res.json()).toMatchObject({
    destroyed: false,
    slept: true,
    takedowns: [{ hostname: site.host }],
  });
  expect((await visit(site.host)).status).toBe(410);
  const kept = (await (await other(`/v1/previews/${site.id}`)).json()) as { state: string };
  expect(kept.state).not.toBe("destroyed");
  await home(`/v1/operator/takedowns/${site.host}`, send("DELETE"));
  expect((await visit(site.host)).status).toBe(200);
});

test("the operator lists every org's previews changed since a point", async () => {
  const { home, other, otherId } = await twoOrgs();
  const a = await deploy(other, "one");
  type Listed = {
    previews: { id: string; orgId: string; hostnames: string[]; updatedAt: number }[];
  };
  const all = (await (await home("/v1/operator/previews?limit=1")).json()) as Listed;
  expect(all.previews).toMatchObject([{ id: a.id, orgId: otherId, hostnames: [a.host] }]);
  const at = all.previews[0]!.updatedAt;
  const list = async (q: string) =>
    ((await (await home(`/v1/operator/previews?${q}`)).json()) as Listed).previews.map((p) => p.id);
  expect(await list(`changedSince=${at - 1}`)).toEqual([a.id]);
  expect(await list(`changedSince=${at}`)).toEqual([a.id]);
  expect(await list(`changedSince=${at}&after=${a.id}`)).toEqual([]);
  expect(await list(`changedSince=${at + 1}`)).toEqual([]);
  expect((await home("/v1/operator/previews?limit=0")).status).toBe(400);
  expect((await other("/v1/operator/previews")).status).toBe(403);
});

test("the operator's preview list pages through each preview once, in order", async () => {
  const { home, other, dir } = await twoOrgs();
  const a = await deploy(other, "one");
  const db = new Database(join(dir, "gangway.db"));
  const at = (db.query("SELECT updated_at AS at FROM previews").get() as { at: number }).at;
  for (const [id, when] of [
    ["zz-same", at],
    ["aa-later", at + 5],
  ] as const) {
    db.run("CREATE TEMP TABLE one AS SELECT * FROM previews WHERE id = ?", [a.id]);
    db.run("UPDATE one SET id = ?, project = ?, updated_at = ?", [id, id, when]);
    db.run("INSERT INTO previews SELECT * FROM one");
    db.run("DROP TABLE one");
  }
  db.close();
  type Listed = { previews: { id: string; updatedAt: number }[] };
  const seen: string[] = [];
  let q = "limit=1";
  for (let i = 0; i < 5; i++) {
    const page = (await (await home(`/v1/operator/previews?${q}`)).json()) as Listed;
    const last = page.previews[0];
    if (!last) {
      break;
    }
    seen.push(last.id);
    q = `limit=1&changedSince=${last.updatedAt}&after=${last.id}`;
  }
  expect(seen).toEqual([a.id, "zz-same", "aa-later"]);
});

test("changedSince lists the orgs whose people or state changed, with how many people", async () => {
  const { home, otherId, dir } = await twoOrgs();
  type Seats = { orgs: { id: string; members: number }[] };
  const all = (await (await home("/v1/operator/orgs")).json()) as Seats;
  expect(all.orgs.find((o) => o.id === otherId)?.members).toBe(0);

  const since = Date.now();
  await Bun.sleep(5);
  const none = (await (await home(`/v1/operator/orgs?changedSince=${since}`)).json()) as Seats;
  expect(none.orgs).toEqual([]);

  const db = new Database(join(dir, "gangway.db"));
  const role = db
    .query("SELECT id FROM roles WHERE org_id = ? AND kind = 'member'")
    .get(otherId) as {
    id: string;
  };
  db.run(
    "INSERT INTO users (id, email, password_hash, password_salt, role_id, created_at) VALUES ('u9', 'ann@example.com', 'h', 's', 'viewer', 1)",
  );
  db.query(
    "INSERT INTO memberships (org_id, user_id, role_id, created_at) VALUES (?, 'u9', ?, 1)",
  ).run(otherId, role.id);
  db.close();
  const changed = (await (await home(`/v1/operator/orgs?changedSince=${since}`)).json()) as Seats;
  expect(changed.orgs.map((o) => [o.id, o.members])).toEqual([[otherId, 1]]);

  // Suspending is a change too, even with nobody joining or leaving.
  const beforeSuspend = Date.now();
  await Bun.sleep(5);
  expect(
    (await home(`/v1/operator/orgs/${otherId}/suspend`, send("POST", { reason: "spam" }))).status,
  ).toBe(200);
  const suspended = (await (
    await home(`/v1/operator/orgs?changedSince=${beforeSuspend}`)
  ).json()) as Seats;
  expect(suspended.orgs.map((o) => o.id)).toEqual([otherId]);

  expect((await home("/v1/operator/orgs?changedSince=soon")).status).toBe(400);
});
