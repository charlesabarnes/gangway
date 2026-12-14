import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { API, WHOAMI } from "../helpers/boot-e2e.ts";
import { tempDir } from "../helpers/db.ts";
import { bootWithFakeDaemon, client } from "../helpers/fake-daemon.ts";
import { freePort } from "../helpers/free-port.ts";

type Call = (path: string, init?: RequestInit) => Promise<Response>;
type Held = { slept: string[]; failed: string[]; pending: string[] };

const send = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

async function otherOrg() {
  const dir = tempDir();
  const running = await bootWithFakeDaemon(dir, await freePort());
  const admin = client(running);
  const home: Call = (path, init) => admin(API, path, init);
  const made = await home("/v1/operator/orgs", send("POST", { slug: "other", name: "Other" }));
  const otherId = ((await made.json()) as { org: { id: string } }).org.id;
  const minted = await home("/v1/tokens", send("POST", { name: "other-org", scopes: ["admin"] }));
  const { secret } = (await minted.json()) as { secret: string };
  const db = new Database(join(dir, "gangway.db"));
  db.query("UPDATE api_tokens SET org_id = ? WHERE name = 'other-org'").run(otherId);
  db.close();
  const other: Call = (path, init) =>
    admin(API, path, {
      ...init,
      headers: { ...send("GET").headers, authorization: `Bearer ${secret}` },
    });
  const limit = async (limits: unknown) => {
    const res = await home(`/v1/operator/orgs/${otherId}/limits`, send("PUT", { limits }));
    expect(res.status).toBe(200);
    return (await res.json()) as Held;
  };
  const deploy = async (name: string) => {
    const res = await other(
      "/v1/previews?wait=true",
      send("POST", { name, visibility: "public", source: WHOAMI }),
    );
    expect(res.status).toBe(201);
    const { preview } = (await res.json()) as { preview: { id: string; urls: { url: string }[] } };
    return { id: preview.id, host: new URL(preview.urls[0]!.url).hostname };
  };
  const stateOf = async (id: string) =>
    ((await (await other(`/v1/previews/${id}`)).json()) as { preview: { state: string } }).preview
      .state;
  return { limit, deploy, stateOf, visit: (host: string) => admin(host, "/") };
}

test("a plan that stops running containers sleeps the org's apps and keeps them asleep", async () => {
  const { limit, deploy, stateOf, visit } = await otherOrg();
  const app = await deploy("app");
  expect((await visit(app.host)).status).toBe(200);

  expect(await limit({ containers: false })).toMatchObject({ slept: [app.id], failed: [] });
  expect(await stateOf(app.id)).toBe("asleep");
  const paused = await visit(app.host);
  expect(paused.status).toBe(403);
  expect(await paused.text()).toContain("This preview is paused");
  expect(await stateOf(app.id)).toBe("asleep");

  expect(await limit({ containers: true })).toMatchObject({ slept: [], failed: [] });
  expect((await visit(app.host)).status).toBe(200);
  expect(await stateOf(app.id)).toBe("awake");
});

test("a plan cannot name a preview domain the server does not answer for", async () => {
  const dir = tempDir();
  const running = await bootWithFakeDaemon(dir, await freePort());
  try {
    const admin = client(running);
    const made = await admin(API, "/v1/operator/orgs", send("POST", { slug: "dom", name: "Dom" }));
    const id = ((await made.json()) as { org: { id: string } }).org.id;
    const put = (previewDomain: string) =>
      admin(API, `/v1/operator/orgs/${id}/limits`, send("PUT", { limits: { previewDomain } }));
    const refused = await put("nowhere.example");
    expect(refused.status).toBe(422);
    const { options } = (await refused.json()) as { options: string[] };
    expect(options.length).toBeGreaterThan(0);
    expect((await put(options[0]!)).status).toBe(200);
  } finally {
    await running.stop();
  }
});
