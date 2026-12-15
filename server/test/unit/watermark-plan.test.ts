import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { watermarkFor, type NetworkDeps } from "../../src/boot/network.ts";
import { tokenActor } from "../../src/auth/actor.ts";
import { checkWatermarkAllowed, KEEPS_WATERMARK } from "../../src/previews/watermark.ts";
import type { RouteEntry } from "../../src/routing/table.ts";
import { MemorySettingsStore, SETTINGS, Settings } from "../../src/settings.ts";
import { MemoryOrgSettingsStore } from "../../src/settings-org.ts";
import { API, WHOAMI } from "../helpers/boot-e2e.ts";
import { tempDir } from "../helpers/db.ts";
import { bootWithFakeDaemon, client } from "../helpers/fake-daemon.ts";
import { freePort } from "../helpers/free-port.ts";

const kept = { orgLimits: (org: string) => (org === "free" ? { removeWatermark: false } : {}) };

describe("a plan that keeps the watermark", () => {
  test("refuses the choice to switch it off, and no other choice", () => {
    const free = tokenActor("t", ["admin"], "free");
    expect(() => {
      checkWatermarkAllowed(free, "off", kept);
    }).toThrow(KEEPS_WATERMARK);
    for (const choice of ["on", "inherit", undefined] as const) {
      checkWatermarkAllowed(free, choice, kept);
    }
    checkWatermarkAllowed(tokenActor("t", ["admin"], "paid"), "off", kept);
    checkWatermarkAllowed(free, "off");
  });

  test("marks every page of the org with gangway's own link, whatever was chosen before", () => {
    const settings = new Settings({}, new MemorySettingsStore(), {
      store: new MemoryOrgSettingsStore(),
      home: "home",
      ofPreview: (id) => (id === "pf" ? "free" : "paid"),
    });
    for (const org of ["free", "paid"]) {
      settings.set(SETTINGS.previewWatermark, false, org);
      settings.set(SETTINGS.previewWatermarkLink, "https://mine.example.com", org);
    }
    const ctx = { ...kept, previews: { watermarkOf: () => false } };
    const w = watermarkFor({ ctx, settings } as unknown as NetworkDeps);
    const at = (previewId: string) => ({ hostname: "x.example.com", previewId }) as RouteEntry;
    expect(w.mode(at("pf"))).toBe("mark");
    expect(w.script("mark", at("pf"))).toContain("https://gangway.sh");
    expect(w.script("mark", at("pf"))).not.toContain("mine.example.com");
    expect(w.mode(at("pp"))).toBeNull();
    expect(w.script("mark", at("pp"))).toContain("mine.example.com");
  });
});

const send = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

test("such a plan refuses every way to switch it off; a plan change lifts it", async () => {
  const dir = tempDir();
  const running = await bootWithFakeDaemon(dir, await freePort());
  try {
    const admin = client(running);
    const home = (path: string, init?: RequestInit) => admin(API, path, init);
    const made = await home("/v1/operator/orgs", send("POST", { slug: "other", name: "Other" }));
    const orgId = ((await made.json()) as { org: { id: string } }).org.id;
    const minted = await home("/v1/tokens", send("POST", { name: "other-org", scopes: ["admin"] }));
    const { secret } = (await minted.json()) as { secret: string };
    const db = new Database(join(dir, "gangway.db"));
    db.query("UPDATE api_tokens SET org_id = ? WHERE name = 'other-org'").run(orgId);
    db.close();
    const other = (path: string, init: RequestInit = send("GET")) =>
      admin(API, path, {
        ...init,
        headers: { ...send("GET").headers, authorization: `Bearer ${secret}` },
      });
    const plan = (limits: unknown) =>
      home(`/v1/operator/orgs/${orgId}/limits`, send("PUT", { limits }));
    const shows = async () =>
      (
        (await (await other("/v1/settings")).json()) as {
          settings: { key: string; value: unknown }[];
        }
      ).settings.find((s) => s.key === "previews.watermark")?.value;

    expect((await plan({ removeWatermark: false })).status).toBe(200);
    const deployed = await other(
      "/v1/previews?wait=true",
      send("POST", { name: "app", visibility: "public", source: WHOAMI }),
    );
    const { preview } = (await deployed.json()) as { preview: { id: string } };

    const refused = [
      await other(`/v1/previews/${preview.id}/watermark`, send("PUT", { watermark: "off" })),
      await other("/v1/settings", send("PUT", { values: { "previews.watermark": false } })),
      await other(
        "/v1/previews",
        send("POST", { name: "b", visibility: "public", source: WHOAMI, watermark: "off" }),
      ),
    ];
    for (const res of refused) {
      expect(res.status).toBe(403);
      expect(JSON.stringify(await res.json())).toContain("keeps the gangway watermark");
    }
    expect(await shows()).toBe(true);

    expect((await plan({})).status).toBe(200);
    expect(await shows()).toBe(false);
    const now = await other(
      `/v1/previews/${preview.id}/watermark`,
      send("PUT", { watermark: "off" }),
    );
    expect(now.status).toBe(200);
  } finally {
    await running.stop();
  }
});
