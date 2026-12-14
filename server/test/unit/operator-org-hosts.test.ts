import { networkInterfaces } from "node:os";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Preview } from "@gangway/shared/domain";
import { createApp, surfaceHandler } from "../../src/app/app.ts";
import { operatorHostRoutes } from "../../src/app/routes/operator-hosts.ts";
import { staticTokenVerifier } from "../../src/auth/actor.ts";
import { HOME_ORG_ID, OrgsRepo } from "../../src/db/repos/orgs.ts";
import { API } from "../helpers/boot-e2e.ts";
import { tempDb, tempDir } from "../helpers/db.ts";
import { bootWithFakeDaemon, client } from "../helpers/fake-daemon.ts";
import { freePort } from "../helpers/free-port.ts";
import { seededHosts } from "../helpers/hosts.ts";
import { silentLogger } from "../helpers/logger.ts";

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const pool = (o: Record<string, unknown> = {}) => ({
  name: "acme-1",
  dockerHost: "ssh://gangway:hunter2hunter2@10.0.0.5",
  capabilities: ["preview"],
  upstream: { address: "10.0.0.5" },
  ports: { rangeStart: 31000, rangeEnd: 31499 },
  ...o,
});

async function booted() {
  const dir = tempDir();
  const running = await bootWithFakeDaemon(dir, await freePort());
  const admin = client(running);
  const home = (path: string, init?: RequestInit) => admin(API, path, init);
  const as =
    (secret: string) =>
    (path: string, init: RequestInit = {}) =>
      admin(API, path, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          authorization: `Bearer ${secret}`,
        },
      });
  const mint = async (name: string, scope: string) => {
    const minted = await home("/v1/tokens", json("POST", { name, scopes: [scope] }));
    expect(minted.status).toBe(201);
    return ((await minted.json()) as { secret: string }).secret;
  };
  const operator = as(await mint("back-office", "operator"));
  const org = async (slug: string) => {
    const made = await operator("/v1/operator/orgs", json("POST", { slug, name: slug }));
    expect(made.status).toBe(201);
    return ((await made.json()) as { org: { id: string } }).org.id;
  };
  return { dir, home, operator, as, mint, acme: await org("acme"), bee: await org("bee") };
}

const statusOf = async (res: Promise<Response>) => (await res).status;

test("an operator token attaches, lists, drains, undrains and removes a host", async () => {
  const { operator, acme, bee } = await booted();
  const base = `/v1/operator/orgs/${acme}/hosts`;

  const made = await operator(`${base}/acme-1`, json("PUT", pool()));
  expect(made.status).toBe(201);
  const { host } = (await made.json()) as { host: Record<string, unknown> };
  expect(host).toMatchObject({ id: "acme-1", orgId: acme, managedBy: "api", draining: false });
  expect(JSON.stringify(host)).not.toContain("hunter2");
  expect(await statusOf(operator(`${base}/acme-1`, json("PUT", pool())))).toBe(200);

  const listed = await operator(base);
  expect(listed.status).toBe(200);
  const text = await listed.text();
  expect(text).not.toContain("hunter2");
  const { hosts } = JSON.parse(text) as { hosts: Record<string, unknown>[] };
  expect(hosts).toHaveLength(1);
  expect(hosts[0]).toMatchObject({
    id: "acme-1",
    draining: false,
    capacity: { memoryBytes: null, maxPreviews: null },
  });
  expect(typeof hosts[0]?.["state"]).toBe("string");
  const others = await operator(`/v1/operator/orgs/${bee}/hosts`);
  expect(await others.json()).toEqual({ hosts: [] });

  const drained = await operator(`${base}/acme-1/drain`, { method: "POST" });
  expect(drained.status).toBe(200);
  expect(await drained.json()).toMatchObject({ host: { draining: true }, previews: 0 });
  const undrained = await operator(`${base}/acme-1/drain`, { method: "DELETE" });
  expect(await undrained.json()).toMatchObject({ host: { draining: false } });

  expect(await statusOf(operator(`${base}/acme-1`, { method: "DELETE" }))).toBe(204);
  expect(await (await operator(base)).json()).toEqual({ hosts: [] });
  expect(await statusOf(operator(`${base}/acme-1`, { method: "DELETE" }))).toBe(404);

  const audit = await operator("/v1/audit?limit=50");
  const { entries } = (await audit.json()) as { entries: { action: string }[] };
  const actions = entries.map((e) => e.action).filter((a) => a.startsWith("host."));
  expect(actions.sort()).toEqual([
    "host.drained",
    "host.registered",
    "host.registered",
    "host.removed",
    "host.undrained",
  ]);
});

test("the org comes from the path and the host is reached over ssh only", async () => {
  const { operator, acme, bee } = await booted();
  const put = (body: unknown) =>
    statusOf(operator(`/v1/operator/orgs/${acme}/hosts/acme-1`, json("PUT", body)));
  expect(await put(pool({ orgId: bee }))).toBe(422);
  expect(await put(pool({ dockerHost: "unix:///var/run/docker.sock" }))).toBe(422);
  expect(await put(pool({ dockerHost: "/var/run/docker.sock" }))).toBe(422);
  expect(await put(pool({ dockerHost: "tcp://10.0.0.5:2375" }))).toBe(422);
  expect(await put(pool({ dockerHost: "not a url" }))).toBe(422);
  const at = (ssh: string, address: string, proxy?: string) =>
    put(pool({ dockerHost: `ssh://gangway@${ssh}`, upstream: { address, proxy, dial: "direct" } }));
  for (const local of ["127.0.0.1", "127.9.9.9", "0.0.0.0", "169.254.169.254", "[::1]"]) {
    expect(await at(local, "10.0.0.5")).toBe(422);
  }
  expect(await at("10.0.0.5", "127.0.0.1")).toBe(422);
  expect(await at("10.0.0.5", "::ffff:127.0.0.1")).toBe(422);
  expect(await at("localhost", "10.0.0.5")).toBe(422);
  const mine = Object.values(networkInterfaces())
    .flatMap((all) => all ?? [])
    .find((i) => i.family === "IPv4" && !i.internal);
  if (mine) {
    expect(await at("10.0.0.5", mine.address)).toBe(422);
    expect(await at(mine.address, "10.0.0.5")).toBe(422);
  }
  expect(await at("pool.example.com", "10.0.0.5")).toBe(422);
  expect(await at("10.0.0.5", "10.0.0.5", "socks5://10.0.0.7:1080")).toBe(422);
  expect(await put(pool({ orgId: acme }))).toBe(201);
  expect(await statusOf(operator("/v1/operator/orgs/nope/hosts"))).toBe(404);
  const bad = operator(`/v1/operator/orgs/${acme}/hosts/Bad.Id`, json("PUT", pool()));
  expect(await statusOf(bad)).toBe(400);
});

test("an operator token cannot touch a shared host or a config host", async () => {
  const { home, operator, acme } = await booted();
  const shared = pool({ name: "shared-1", dockerHost: "ssh://gangway@10.0.0.9" });
  expect(await statusOf(home("/v1/hosts/shared-1", json("PUT", shared)))).toBe(201);
  const base = `/v1/operator/orgs/${acme}/hosts`;
  const twin = pool({ name: "twin", dockerHost: "ssh://gangway@10.0.0.9" });
  expect(await statusOf(operator(`${base}/twin`, json("PUT", twin)))).toBe(422);
  const six = { dockerHost: "ssh://gangway@[2001:db8::5]", upstream: { address: "2001:db8::5" } };
  expect(await statusOf(home("/v1/hosts/six", json("PUT", pool({ name: "six", ...six }))))).toBe(
    201,
  );
  const long = pool({ name: "long", upstream: { address: "2001:0db8:0:0:0:0:0:5" } });
  expect(await statusOf(operator(`${base}/long`, json("PUT", long)))).toBe(422);
  expect(await statusOf(home("/v1/hosts/six", { method: "DELETE" }))).toBe(204);
  const tcp = { dockerHost: "tcp://10.0.0.20:2375", upstream: { address: "10.0.0.21" } };
  expect(await statusOf(home("/v1/hosts/tcp", json("PUT", pool({ name: "tcp", ...tcp }))))).toBe(
    201,
  );
  for (const address of ["10.0.0.20", "10.0.0.21"]) {
    const up = pool({ name: "up", upstream: { address } });
    expect(await statusOf(operator(`${base}/up`, json("PUT", up)))).toBe(422);
    const via = pool({ name: "via", dockerHost: `ssh://gangway@${address}` });
    expect(await statusOf(operator(`${base}/via`, json("PUT", via)))).toBe(422);
  }
  expect(await statusOf(home("/v1/hosts/tcp", { method: "DELETE" }))).toBe(204);
  const near = pool({ name: "near", upstream: { address: "10.0.0.9" } });
  expect(await statusOf(operator(`${base}/near`, json("PUT", near)))).toBe(422);
  for (const id of ["shared-1", "local"]) {
    expect(await statusOf(operator(`${base}/${id}`, json("PUT", pool())))).toBe(409);
    expect(await statusOf(operator(`${base}/${id}/drain`, { method: "POST" }))).toBe(404);
    expect(await statusOf(operator(`${base}/${id}/drain`, { method: "DELETE" }))).toBe(404);
    expect(await statusOf(operator(`${base}/${id}`, { method: "DELETE" }))).toBe(404);
  }
  const before = (await (await home("/v1/hosts")).json()) as { hosts: unknown[] };
  expect(before.hosts).toMatchObject([
    { id: "local", orgId: null, draining: false },
    { id: "shared-1", orgId: null, draining: false },
  ]);
  expect(await statusOf(home("/v1/hosts/shared-1", { method: "DELETE" }))).toBe(204);
  expect(await statusOf(operator(`${base}/shared-1`, json("PUT", pool())))).toBe(409);
  const after = (await (await home("/v1/hosts")).json()) as { hosts: unknown[] };
  expect(after.hosts).toMatchObject([{ id: "local", orgId: null }]);
});

test("an operator token cannot reach one org's host through another org's path", async () => {
  const { operator, acme, bee } = await booted();
  const mine = `/v1/operator/orgs/${bee}/hosts/bee-1`;
  expect(await statusOf(operator(mine, json("PUT", pool({ name: "bee-1" }))))).toBe(201);
  const wrong = `/v1/operator/orgs/${acme}/hosts/bee-1`;
  expect(await statusOf(operator(wrong, json("PUT", pool({ name: "bee-1" }))))).toBe(409);
  expect(await statusOf(operator(`${wrong}/drain`, { method: "POST" }))).toBe(404);
  expect(await statusOf(operator(`${wrong}/drain`, { method: "DELETE" }))).toBe(404);
  expect(await statusOf(operator(wrong, { method: "DELETE" }))).toBe(404);
  const still = await operator(`/v1/operator/orgs/${bee}/hosts`);
  expect(await still.json()).toMatchObject({
    hosts: [{ id: "bee-1", orgId: bee, draining: false }],
  });
});

test("the home org is refused as the target of every operator host route", async () => {
  const { home, operator } = await booted();
  const owned = pool({ name: "home-1", orgId: HOME_ORG_ID });
  expect(await statusOf(home("/v1/hosts/home-1", json("PUT", owned)))).toBe(201);
  const base = `/v1/operator/orgs/${HOME_ORG_ID}/hosts`;
  expect(await statusOf(operator(base))).toBe(409);
  expect(await statusOf(operator(`${base}/home-2`, json("PUT", pool())))).toBe(409);
  expect(await statusOf(operator(`${base}/home-1`, json("PUT", owned)))).toBe(409);
  expect(await statusOf(operator(`${base}/home-1/drain`, { method: "POST" }))).toBe(409);
  expect(await statusOf(operator(`${base}/home-1/drain`, { method: "DELETE" }))).toBe(409);
  expect(await statusOf(operator(`${base}/home-1`, { method: "DELETE" }))).toBe(409);
});

test("an org admin who is no operator gets 403; /v1/hosts refuses the operator", async () => {
  const { dir, operator, as, mint, acme } = await booted();
  const orgAdmin = as(await mint("org-admin", "admin"));
  const db = new Database(join(dir, "gangway.db"));
  db.query("UPDATE api_tokens SET org_id = ? WHERE name = 'org-admin'").run(acme);
  db.close();
  const base = `/v1/operator/orgs/${acme}/hosts`;
  expect(await statusOf(operator(`${base}/acme-1`, json("PUT", pool())))).toBe(201);
  expect(await statusOf(orgAdmin(base))).toBe(403);
  expect(await statusOf(orgAdmin(`${base}/acme-1`, json("PUT", pool())))).toBe(403);
  expect(await statusOf(orgAdmin(`${base}/acme-1/drain`, { method: "POST" }))).toBe(403);
  expect(await statusOf(orgAdmin(`${base}/acme-1/drain`, { method: "DELETE" }))).toBe(403);
  expect(await statusOf(orgAdmin(`${base}/acme-1`, { method: "DELETE" }))).toBe(403);

  expect(await statusOf(operator("/v1/hosts"))).toBe(403);
  expect(await statusOf(operator("/v1/hosts/acme-1", json("PUT", pool())))).toBe(403);
  expect(await statusOf(operator("/v1/hosts/acme-1/drain", { method: "POST" }))).toBe(403);
  expect(await statusOf(operator("/v1/hosts/acme-1/drain", { method: "DELETE" }))).toBe(403);
  expect(await statusOf(operator("/v1/hosts/acme-1", { method: "DELETE" }))).toBe(403);
});

test("an org's host that still runs previews is neither removed nor moved", async () => {
  const { db } = tempDb();
  const hosts = seededHosts(db);
  const orgs = new OrgsRepo(db);
  orgs.create({ id: "org-a", slug: "acme", name: "Acme" });
  const running: Preview[] = [];
  const token = "gw_test_admin_token_0123456789";
  const app = createApp({
    logger: silentLogger(),
    verifyToken: staticTokenVerifier(token, HOME_ORG_ID),
    v1: (api) =>
      operatorHostRoutes(api, {
        hosts,
        orgs,
        previews: { list: () => running },
        audit: { record: () => undefined },
      }),
  });
  const handler = surfaceHandler(app, "api");
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await handler(
      new Request(`https://api.preview.localhost/v1/operator/orgs/org-a/hosts${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      { clientIp: "::1" },
    );
    return res.status;
  };
  expect(await call("PUT", "/acme-1", pool())).toBe(201);
  running.push({ id: "p1", source: { kind: "image" } } as Preview);
  expect(await call("POST", "/acme-1/drain")).toBe(200);
  expect(await call("DELETE", "/acme-1")).toBe(409);
  expect(await call("PUT", "/acme-1", pool({ dockerHost: "ssh://gangway@10.0.0.6" }))).toBe(409);
  running.length = 0;
  expect(await call("DELETE", "/acme-1")).toBe(204);
  expect(hosts.list().map((h) => h.id)).toEqual(["local"]);
});
