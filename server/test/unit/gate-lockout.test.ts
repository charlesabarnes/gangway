import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { FailureCeiling, LoginLimiter } from "../../src/auth/limiter.ts";
import { PreviewGate } from "../../src/net/gate.ts";
import { APP_ORIGIN, entry, HOST } from "../helpers/preview-password.ts";

const RIGHT = "correct horse";
const SHOP = entry({ mode: "own", hash: "h", salt: "s" });
const BLOG = entry(
  { mode: "own", hash: "h", salt: "s" },
  { previewId: "01BLOG0000000000000000000B" },
);
const ATTACKER = "198.51.100.4";
const VISITOR = "203.0.113.20";

/** The gate as boot wires it: ten free guesses per client and preview, and a ceiling per preview. */
function makeGate(ceilingMax = 300) {
  let now = 1_700_000_000_000;
  const clock = () => now;
  const verified = { count: 0 };
  const gate = new PreviewGate({
    key: randomBytes(32),
    appOrigin: () => APP_ORIGIN,
    now: clock,
    passwords: {
      verify: async (given) => {
        verified.count++;
        return given === RIGHT;
      },
    },
    limiter: new LoginLimiter({ emailFree: 10, ipMax: 1_000 }, clock),
    ceiling: new FailureCeiling({ max: ceilingMax, windowMs: 15 * 60_000, now: clock }),
  });
  const post = async (e: typeof SHOP, password: string, clientIp: string) =>
    (
      await gate.handle(
        e,
        new Request(`https://${HOST}/__gangway/password`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin: `https://${HOST}`,
          },
          body: new URLSearchParams({ password, to: "/" }).toString(),
        }),
        clientIp,
      )
    )?.status;
  const guess = async (e: typeof SHOP, clientIp: string, times: number) => {
    const seen: (number | undefined)[] = [];
    for (let i = 0; i < times; i++) {
      seen.push(await post(e, `wrong ${i}`, clientIp));
    }
    return seen;
  };
  return {
    post,
    guess,
    verified,
    tick: (ms: number) => {
      now += ms;
    },
  };
}

describe("wrong guesses at a preview's password", () => {
  test("lock out the client that made them, and nobody else", async () => {
    const t = makeGate();
    expect(new Set(await t.guess(SHOP, ATTACKER, 10))).toEqual(new Set([401]));
    expect(await t.post(SHOP, RIGHT, ATTACKER)).toBe(429);
    expect(await t.post(SHOP, RIGHT, VISITOR)).toBe(303);
    expect(await t.post(SHOP, "a slip of the finger", VISITOR)).toBe(401);
    expect(await t.post(SHOP, RIGHT, VISITOR)).toBe(303);
  });

  test("a locked-out client is refused before its guess is checked", async () => {
    const t = makeGate();
    await t.guess(SHOP, ATTACKER, 10);
    const before = t.verified.count;
    expect(await t.guess(SHOP, ATTACKER, 5)).toEqual([429, 429, 429, 429, 429]);
    expect(t.verified.count).toBe(before);
  });

  test("count per preview: a lock on one leaves the client free at another", async () => {
    const t = makeGate();
    await t.guess(SHOP, ATTACKER, 10);
    expect(await t.post(SHOP, RIGHT, ATTACKER)).toBe(429);
    expect(await t.post(BLOG, RIGHT, ATTACKER)).toBe(303);
  });

  test("count per /64, so one IPv6 host cannot walk its own prefix for fresh tries", async () => {
    const t = makeGate();
    for (let i = 0; i < 10; i++) {
      expect(await t.post(SHOP, "wrong", `2001:db8:1:2::${(i + 1).toString(16)}`)).toBe(401);
    }
    expect(await t.post(SHOP, RIGHT, "2001:db8:1:2::ffff")).toBe(429);
    expect(await t.post(SHOP, RIGHT, "2001:db8:1:3::1")).toBe(303);
  });

  test("the lock on a client lifts with time", async () => {
    const t = makeGate();
    await t.guess(SHOP, ATTACKER, 10);
    expect(await t.post(SHOP, RIGHT, ATTACKER)).toBe(429);
    t.tick(61_000);
    expect(await t.post(SHOP, RIGHT, ATTACKER)).toBe(303);
  });

  test("from many clients reach the preview's ceiling, which then stops everyone", async () => {
    const t = makeGate(30);
    for (let client = 0; client < 6; client++) {
      expect(new Set(await t.guess(SHOP, `198.51.100.${client}`, 5))).toEqual(new Set([401]));
    }
    expect(await t.post(SHOP, RIGHT, VISITOR)).toBe(429);
    expect(await t.post(BLOG, RIGHT, VISITOR)).toBe(303);
    t.tick(15 * 60_000 + 1_000);
    expect(await t.post(SHOP, RIGHT, VISITOR)).toBe(303);
  });

  test("ten clients at their own limit stay far below the ceiling boot sets", async () => {
    const t = makeGate();
    for (let client = 0; client < 10; client++) {
      await t.guess(SHOP, `198.51.100.${client}`, 10);
    }
    expect(await t.post(SHOP, RIGHT, VISITOR)).toBe(303);
  });
});

describe("FailureCeiling", () => {
  test("blocks a key at max failures in the window, and says for how long", () => {
    let now = 0;
    const c = new FailureCeiling({ max: 3, windowMs: 60_000, now: () => now });
    c.fail("p");
    now += 10_000;
    c.fail("p");
    expect(c.retryAfterSec("p")).toBeNull();
    c.fail("p");
    expect(c.retryAfterSec("p")).toBe(50);
    expect(c.retryAfterSec("q")).toBeNull();
    now += 50_001;
    expect(c.retryAfterSec("p")).toBeNull();
  });

  test("keeps a blocked key when other keys crowd the map", () => {
    const c = new FailureCeiling({ max: 2, windowMs: 60_000, now: () => 0, maxKeys: 4 });
    c.fail("blocked");
    c.fail("blocked");
    for (let i = 0; i < 6; i++) {
      c.fail(`other-${i}`);
    }
    expect(c.retryAfterSec("blocked")).toBe(60);
  });
});
