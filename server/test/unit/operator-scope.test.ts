import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { INSTANCE_PERMISSIONS, SCOPE_PERMISSIONS } from "@gangway/shared/permissions";
import { API } from "../helpers/boot-e2e.ts";
import { tempDir } from "../helpers/db.ts";
import { bootWithFakeDaemon, client } from "../helpers/fake-daemon.ts";
import { freePort } from "../helpers/free-port.ts";

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

async function booted() {
  const dir = tempDir();
  const running = await bootWithFakeDaemon(dir, await freePort());
  const admin = client(running);
  const home = (path: string, init?: RequestInit) => admin(API, path, init);
  const minted = await home(
    "/v1/tokens",
    json("POST", { name: "back-office", scopes: ["operator"] }),
  );
  expect(minted.status).toBe(201);
  const { secret } = (await minted.json()) as { secret: string };
  const operator = (path: string, init: RequestInit = {}) =>
    admin(API, path, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        authorization: `Bearer ${secret}`,
      },
    });
  return { dir, home, operator };
}

test("the operator scope is the orgs permission and audit read, nothing else", () => {
  expect([...SCOPE_PERMISSIONS.operator].sort()).toEqual(["audit.read", "instance.orgs"]);
  const instance = SCOPE_PERMISSIONS.operator.filter((p) => INSTANCE_PERMISSIONS.has(p));
  expect(instance).toEqual(["instance.orgs"]);
});

test("an operator token runs the operator API, the audit log and capabilities", async () => {
  const { operator } = await booted();
  const made = await operator("/v1/operator/orgs", json("POST", { slug: "acme", name: "Acme" }));
  expect(made.status).toBe(201);
  const { org } = (await made.json()) as { org: { id: string } };

  expect((await operator("/v1/operator/orgs")).status).toBe(200);
  expect((await operator(`/v1/operator/orgs/${org.id}`)).status).toBe(200);
  expect((await operator(`/v1/operator/orgs/${org.id}/members`)).status).toBe(200);
  expect((await operator("/v1/operator/memberships?issuer=i&subject=s")).status).toBe(200);
  expect((await operator("/v1/operator/previews")).status).toBe(200);
  expect((await operator("/v1/operator/takedowns")).status).toBe(200);
  const limited = await operator(
    `/v1/operator/orgs/${org.id}/limits`,
    json("PUT", { planLabel: "pro", limits: {} }),
  );
  expect(limited.status).toBe(200);
  const held = await operator(
    `/v1/operator/orgs/${org.id}/suspend`,
    json("POST", { reason: "unpaid" }),
  );
  expect(held.status).toBe(200);
  const resumed = await operator(`/v1/operator/orgs/${org.id}/resume`, { method: "POST" });
  expect(resumed.status).toBe(200);
  const gone = await operator("/v1/operator/users/nobody", { method: "DELETE" });
  expect(gone.status).not.toBe(403);
  expect(gone.status).not.toBe(401);

  const audit = await operator("/v1/audit?limit=50");
  expect(audit.status).toBe(200);
  const { entries } = (await audit.json()) as { entries: { action: string }[] };
  expect(entries.map((e) => e.action)).toContain("org.limits");
  expect((await operator("/v1/capabilities")).status).toBe(200);
});

test("an operator token is refused everything else the admin token can do", async () => {
  const { operator } = await booted();
  const refused: [string, RequestInit?][] = [
    ["/v1/settings"],
    ["/v1/settings", json("PUT", {})],
    ["/v1/hosts"],
    ["/v1/hosts/local", json("PUT", {})],
    ["/v1/previews"],
    ["/v1/previews", json("POST", { source: { kind: "image", image: "x", port: 80 } })],
    ["/v1/users"],
    ["/v1/roles"],
    ["/v1/surfaces"],
    ["/v1/tokens", json("POST", { name: "more", scopes: ["operator"] })],
    ["/v1/tokens?all=true"],
  ];
  for (const [path, init] of refused) {
    const method = init?.method ?? "GET";
    const res = await operator(path, init);
    expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 403`);
  }
});

test("an operator token held in another org is not an operator", async () => {
  const { dir, home, operator } = await booted();
  const made = await home("/v1/operator/orgs", json("POST", { slug: "other", name: "Other" }));
  const otherId = ((await made.json()) as { org: { id: string } }).org.id;
  expect((await operator("/v1/operator/orgs")).status).toBe(200);
  const db = new Database(join(dir, "gangway.db"));
  db.query("UPDATE api_tokens SET org_id = ? WHERE name = 'back-office'").run(otherId);
  db.close();
  expect((await operator("/v1/operator/orgs")).status).toBe(403);
  expect((await operator("/v1/capabilities")).status).toBe(403);
  expect((await operator("/v1/audit")).status).toBe(200);
});
