import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { AppEnv } from "../../src/app/env.ts";
import { errorHandler } from "../../src/app/problem.ts";
import { previewRoutes } from "../../src/app/routes/previews.ts";
import { forgeActor, tokenActor } from "../../src/auth/actor.ts";
import { HOME_ORG_ID } from "../../src/db/repos/orgs.ts";
import { IdempotentDeploys } from "../../src/previews/idempotent.ts";
import { admitWrite, WriteRates, type WriteLimits } from "../../src/previews/write-rates.ts";
import { SETTINGS } from "../../src/settings.ts";
import { silentLogger } from "../helpers/logger.ts";
import { setupPreviewContext } from "../helpers/preview-context.ts";
import { deployFiles, edit, setupRuntimes } from "../helpers/runtimes-fixtures.ts";

const ACTOR = tokenActor("t-writes", ["admin"], HOME_ORG_ID);

function rates(l: Partial<WriteLimits> = {}, maxKeys?: number) {
  const clock = { now: 1_000_000 };
  const limits = { burst: 30, perMinute: 30, ...l };
  const r = new WriteRates(() => limits, {
    now: () => clock.now,
    ...(maxKeys === undefined ? {} : { maxKeys }),
  });
  return { r, clock, limits };
}

describe("write rates", () => {
  test("the defaults are a burst of 30 and one every two seconds", () => {
    expect(SETTINGS.limitsWritesOrgBurst.fallback).toBe(30);
    expect(SETTINGS.limitsWritesOrg.fallback).toBe(30);
    const { r, clock } = rates();
    for (let i = 0; i < 30; i++) {
      expect(r.take("org-a")).toBeNull();
    }
    expect(r.take("org-a")).toBe(2);
    clock.now += 1_000;
    expect(r.take("org-a")).toBe(1);
    clock.now += 1_000;
    expect(r.take("org-a")).toBeNull();
    expect(r.take("org-a")).toBe(2);
  });

  test("one org's flood leaves another org alone, the home org included", () => {
    const { r } = rates({ burst: 2 });
    expect(r.take(HOME_ORG_ID)).toBeNull();
    expect(r.take(HOME_ORG_ID)).toBeNull();
    expect(r.take(HOME_ORG_ID)).toBe(2);
    expect(r.take("org-b")).toBeNull();
  });

  test("a bucket never holds more than the burst, however long it rests", () => {
    const { r, clock } = rates({ burst: 3 });
    expect(r.take("org-a")).toBeNull();
    clock.now += 3_600_000;
    for (let i = 0; i < 3; i++) {
      expect(r.take("org-a")).toBeNull();
    }
    expect(r.take("org-a")).toBe(2);
  });

  test("0 for the burst or the rate turns the limit off", () => {
    for (const off of [{ burst: 0 }, { perMinute: 0 }]) {
      const { r } = rates(off);
      for (let i = 0; i < 100; i++) {
        expect(r.take("org-a")).toBeNull();
      }
      expect(r.tracked).toBe(0);
    }
  });

  test("the map is bounded, and many new orgs do not free a drained one", () => {
    const { r } = rates({ burst: 1 }, 8);
    expect(r.take("drained")).toBeNull();
    for (let i = 0; i < 15; i++) {
      r.take(`org-${i}`);
    }
    expect(r.tracked).toBeLessThanOrEqual(16);
    expect(r.take("drained")).toBe(2);
    for (let i = 15; i < 200; i++) {
      r.take(`org-${i}`);
    }
    expect(r.tracked).toBeLessThanOrEqual(17);
  });

  test("a forge webhook is not counted or refused; everything else is", () => {
    const { r } = rates({ burst: 1 });
    const ctx = { writeRates: r };
    admitWrite(ctx, ACTOR);
    expect(() => {
      admitWrite(ctx, ACTOR);
    }).toThrow(/too fast; try again in 2s/);
    admitWrite(ctx, forgeActor("github", "octocat", HOME_ORG_ID));
    admitWrite({}, ACTOR);
  });
});

describe("deploys and rebuilds share the org's bucket", () => {
  const WHOAMI = { kind: "image", image: "traefik/whoami:v1.10", port: 80 };

  test("a deploy past the burst is a 429 with retry-after, over /v1", async () => {
    const s = setupPreviewContext();
    const clock = { now: 1_000_000 };
    s.ctx.writeRates = new WriteRates(() => ({ burst: 2, perMinute: 30 }), {
      now: () => clock.now,
    });
    const app = new Hono<AppEnv>();
    app.onError(errorHandler(silentLogger()));
    app.use(async (c, next) => {
      c.set("requestId", "r");
      c.set("actor", ACTOR);
      return next();
    });
    previewRoutes(app, s.ctx, new IdempotentDeploys(s.ctx, null as never));
    const post = (name: string) =>
      app.request("/previews?wait=true", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, visibility: "public", source: WHOAMI }),
      });
    expect((await post("one")).status).toBe(201);
    expect((await post("two")).status).toBe(201);
    const third = await post("three");
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).toBe("2");
    expect(await third.json()).toMatchObject({ status: 429, retryAfter: 2 });
    expect(s.previews.list({}).length).toBe(2);
    clock.now += 2_000;
    expect((await post("four")).status).toBe(201);
  });

  test("a rebuild spends from the same bucket as the deploy before it", async () => {
    const s = setupRuntimes();
    s.ctx.writeRates = new WriteRates(() => ({ burst: 2, perMinute: 30 }), { now: () => 5 });
    const p = await (await deployFiles(s, { "index.ts": "v1" }, "bun", "edit")).done;
    expect((await edit(s, p.id, { "index.ts": "v2" })).outcome).toBe("succeeded");
    const builds = s.fake.builds;
    await expect(edit(s, p.id, { "index.ts": "v3" })).rejects.toMatchObject({
      status: 429,
      headers: { "retry-after": "2" },
    });
    await expect(deployFiles(s, { "index.ts": "v1" }, "bun", "more")).rejects.toMatchObject({
      status: 429,
    });
    expect(s.fake.builds).toBe(builds);
    expect(s.ctx.inflight.has(p.id)).toBe(false);
  });
});
