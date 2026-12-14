import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { OrgLimits } from "@gangway/shared/orgs-api";
import { unindexedFor, type NetworkDeps } from "../../src/boot/network.ts";
import { DEFAULT_LIMITS } from "../../src/net/limits.ts";
import { NodeHttpUpstream } from "../../src/net/upstream.ts";
import type { RouteEntry } from "../../src/routing/table.ts";
import { freePort } from "../helpers/free-port.ts";

const ORG_OF: Record<string, string> = { free1: "free", free2: "free", paid1: "paid" };

/** Serving's view of two orgs: `free` is on a plan with random names, `paid` is not. */
function serving(limits: Record<string, OrgLimits | undefined> = {}) {
  const plans: Record<string, OrgLimits | undefined> = {
    free: { randomNames: true, storageBytes: 1000 },
    paid: { storageBytes: 1000 },
    ...limits,
  };
  const reads = { org: 0, limits: 0 };
  const clock = { at: 1_000_000 };
  const deps = {
    settings: {
      orgOfPreview: (id: string) => {
        reads.org++;
        return ORG_OF[id] ?? null;
      },
    },
    ctx: {
      orgLimits: (org: string) => {
        reads.limits++;
        return plans[org];
      },
    },
  } as unknown as Pick<NetworkDeps, "ctx" | "settings">;
  return { unindexed: unindexedFor(deps, () => clock.at), reads, clock, plans };
}

const entry = (previewId: string, visibility: RouteEntry["visibility"] = "public") =>
  ({ previewId, visibility, upstreamHost: "127.0.0.1" }) as RouteEntry;

describe("which previews are kept out of search engines", () => {
  test("every preview of a random-names plan, whatever its visibility", () => {
    const s = serving();
    expect(s.unindexed(entry("free1", "public"))).toBe(true);
    expect(s.unindexed(entry("free2", "private"))).toBe(true);
    expect(s.unindexed(entry("free1", "unlisted"))).toBe(true);
  });

  test("on any other plan only the unlisted ones, as before", () => {
    const s = serving();
    expect(s.unindexed(entry("paid1", "public"))).toBe(false);
    expect(s.unindexed(entry("paid1", "private"))).toBe(false);
    expect(s.unindexed(entry("paid1", "unlisted"))).toBe(true);
  });

  test("an org with no limits, and a preview with no org, are indexed as before", () => {
    const s = serving({ paid: undefined });
    expect(s.unindexed(entry("paid1"))).toBe(false);
    expect(s.unindexed(entry("nobody"))).toBe(false);
  });

  test("the plan is read once a minute per preview, not once per request", () => {
    const s = serving();
    for (let i = 0; i < 500; i++) {
      s.unindexed(entry("free1"));
      s.unindexed(entry("paid1"));
    }
    expect(s.reads).toEqual({ org: 2, limits: 2 });
    for (let i = 0; i < 500; i++) {
      s.unindexed(entry("paid1", "unlisted"));
    }
    expect(s.reads).toEqual({ org: 2, limits: 2 });
  });

  test("a plan change shows within a minute", () => {
    const s = serving();
    expect(s.unindexed(entry("free1"))).toBe(true);
    s.plans["free"] = { storageBytes: 5000 };
    s.clock.at += 59_000;
    expect(s.unindexed(entry("free1"))).toBe(true);
    s.clock.at += 2_000;
    expect(s.unindexed(entry("free1"))).toBe(false);
  });
});

describe("a proxied preview's responses", () => {
  let app: ReturnType<typeof Bun.serve>;
  beforeAll(async () => {
    app = Bun.serve({
      port: await freePort(),
      hostname: "127.0.0.1",
      fetch: () => new Response("hi", { headers: { "x-robots-tag": "all" } }),
    });
  });
  afterAll(() => {
    void app.stop(true);
  });

  const robots = async (
    previewId: string,
    visibility: RouteEntry["visibility"],
    noindex?: (e: RouteEntry) => boolean,
  ) => {
    const upstream = new NodeHttpUpstream({
      dial: { dial: "direct" },
      limits: DEFAULT_LIMITS,
      timeoutMs: 5_000,
      publicPort: 8443,
      noindex,
    });
    const res = await upstream.fetch(
      new Request("https://x.preview.example.com/"),
      { ...entry(previewId, visibility), upstreamPort: app.port ?? 0 },
      { clientIp: "10.0.0.1" },
    );
    await res.text();
    return res.headers.get("x-robots-tag");
  };

  test("carry noindex for a public preview of a random-names plan", async () => {
    const { unindexed } = serving();
    expect(await robots("free1", "public", unindexed)).toBe("noindex, nofollow");
    expect(await robots("paid1", "public", unindexed)).toBe("all");
    expect(await robots("paid1", "unlisted", unindexed)).toBe("noindex, nofollow");
  });

  test("follow the visibility alone when no plan is consulted", async () => {
    expect(await robots("free1", "public")).toBe("all");
    expect(await robots("free1", "unlisted")).toBe("noindex, nofollow");
  });
});
