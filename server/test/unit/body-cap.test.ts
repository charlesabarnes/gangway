import { describe, expect, test } from "bun:test";
import { createApp, surfaceHandler } from "../../src/app/app.ts";
import { readJson } from "../../src/app/problem.ts";
import { authRoutes } from "../../src/app/routes/auth.ts";
import { staticTokenVerifier } from "../../src/auth/actor.ts";
import { Bootstrap } from "../../src/auth/bootstrap.ts";
import { HOME_ORG_ID } from "../../src/db/repos/orgs.ts";
import { GitHubForge } from "../../src/forge/github/forge.ts";
import { Hooks } from "../../src/forge/hooks.ts";
import type { PrPreviews } from "../../src/forge/pr-previews.ts";
import { JSON_BODY_BYTES, LARGE_JSON_BODY_BYTES, readCapped } from "../../src/util/body.ts";
import { setupAccounts } from "../helpers/accounts.ts";
import { silentLogger } from "../helpers/logger.ts";
import { oauthOverHttp } from "../helpers/oauth.ts";

const CHUNK = 64 * 1024;
const MIB = 1024 * 1024;

/** A chunked body of `total` bytes with no content-length, counting what was pulled from it. */
function chunked(total: number) {
  let sent = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent >= total) {
        c.close();
        return;
      }
      sent += CHUNK;
      c.enqueue(new Uint8Array(CHUNK).fill(0x61));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { body, sent: () => sent, cancelled: () => cancelled };
}

const post = (
  url: string,
  body: string | ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
) => new Request(url, { method: "POST", body, headers, duplex: "half" });

describe("readCapped", () => {
  test("a body within the cap comes back whole, and no body is empty", async () => {
    const got = await readCapped(post("https://x/", "hello"), 5);
    expect(new TextDecoder().decode(got!)).toBe("hello");
    expect(await readCapped(new Request("https://x/"), 5)).toEqual(new Uint8Array());
  });

  test("a chunked body past the cap stops being read and is cancelled", async () => {
    const big = chunked(64 * MIB);
    expect(await readCapped(post("https://x/", big.body), MIB)).toBeNull();
    expect(big.sent()).toBeLessThanOrEqual(MIB + 2 * CHUNK);
    expect(big.cancelled()).toBe(true);
  });

  test("a declared length past the cap is refused before a byte is read", async () => {
    const big = chunked(64 * MIB);
    const req = post("https://x/", big.body, { "content-length": String(2 * MIB) });
    expect(await readCapped(req, MIB)).toBeNull();
    expect(big.sent()).toBeLessThanOrEqual(CHUNK);
  });
});

describe("readJson", () => {
  const ctx = (body: string | ReadableStream<Uint8Array>) => ({
    req: { raw: post("https://x/", body) },
  });

  test("JSON under the cap parses; text that is not JSON is a 400", async () => {
    expect(await readJson(ctx('{"a":1}'))).toEqual({ a: 1 });
    await expect(readJson(ctx("{nope"))).rejects.toMatchObject({ status: 400 });
    await expect(readJson(ctx(""))).rejects.toMatchObject({ status: 400 });
  });

  test("past 1 MiB it is a 413, and a route with the large cap still takes it", async () => {
    const doc = JSON.stringify({ text: "a".repeat(2 * MIB) });
    await expect(readJson(ctx(doc))).rejects.toMatchObject({ status: 413 });
    expect(await readJson(ctx(doc), LARGE_JSON_BODY_BYTES)).toMatchObject({});
    expect(JSON_BODY_BYTES).toBe(MIB);
  });
});

describe("routes that answer before sign-in", () => {
  function app() {
    const s = setupAccounts();
    const auth = {
      verifyToken: staticTokenVerifier("gw_body_cap_test_token_0123456789ab", HOME_ORG_ID),
      resolveSession: (secret: string) => s.sessions.resolve(secret)?.actor ?? null,
      originFor: (host: string) => `https://${host}`,
    };
    const made = createApp({
      ...auth,
      logger: silentLogger(),
      v1: () => {},
      publicV1: (pub) =>
        authRoutes(pub, {
          auth,
          accounts: s.accounts,
          bootstrap: new Bootstrap(() => s.users.count()),
          roles: s.roles,
          sessionMaxAgeSec: 60,
        }),
    });
    return surfaceHandler(made, "app");
  }
  const HOST = "app.preview.localhost:8443";
  const json = { host: HOST, origin: `https://${HOST}`, "content-type": "application/json" };

  for (const path of ["/v1/auth/login", "/v1/auth/password-reset", "/v1/auth/setup"]) {
    test(`${path} answers 413 to a chunked 64 MiB body without reading it`, async () => {
      const big = chunked(64 * MIB);
      const res = await app()(post(`https://${HOST}${path}`, big.body, json), { clientIp: "::1" });
      expect(res.status).toBe(413);
      expect(res.headers.get("content-type")).toBe("application/problem+json");
      expect(big.sent()).toBeLessThanOrEqual(MIB + 2 * CHUNK);
    });
  }

  test("login still reads an ordinary body", async () => {
    const body = JSON.stringify({ email: "nobody@example.com", password: "wrong-password-1" });
    const res = await app()(post(`https://${HOST}/v1/auth/login`, body, json), {
      clientIp: "::1",
    });
    expect(res.status).toBe(401);
  });
});

describe("the OAuth endpoints", () => {
  test("register and token stop a chunked body at 16 KiB with a 413", async () => {
    const h = await oauthOverHttp();
    for (const [path, type] of [
      ["/oauth/register", "application/json"],
      ["/oauth/token", "application/x-www-form-urlencoded"],
    ] as const) {
      const big = chunked(64 * MIB);
      const res = await h.call(h.appH, h.HOST, path, {
        method: "POST",
        body: big.body,
        headers: { "content-type": type },
        duplex: "half",
      });
      expect(res.status).toBe(413);
      expect(big.sent()).toBeLessThanOrEqual(16 * 1024 + 2 * CHUNK);
      expect(big.cancelled()).toBe(true);
    }
  });

  test("a registration within the cap is still issued", async () => {
    const h = await oauthOverHttp();
    const res = await h.call(h.appH, h.HOST, "/oauth/register", {
      method: "POST",
      body: JSON.stringify({ redirect_uris: ["http://localhost/callback"] }),
      headers: { "content-type": "application/json" },
    });
    expect(res.status).toBe(201);
  });
});

describe("the webhook endpoint", () => {
  test("a chunked delivery past 2 MiB is a 413 and is never verified or handled", async () => {
    let verified = 0;
    let handled = 0;
    const forge = new GitHubForge({ app: {} as never, webhookSecret: () => "s3cret" });
    const verify = forge.verify.bind(forge);
    forge.verify = (headers, raw) => {
      verified++;
      return verify(headers, raw);
    };
    const service = {
      handle: async () => {
        handled++;
        return { action: "ignored", reason: "fake" };
      },
    } as unknown as PrPreviews;
    const handler = new Hooks({ forge, service, logger: silentLogger() }).handler();
    const big = chunked(64 * MIB);
    const res = await handler(post("https://hooks.preview.localhost:8443/github", big.body), {
      clientIp: "140.82.115.1",
    });
    expect(res.status).toBe(413);
    expect(big.sent()).toBeLessThanOrEqual(2 * MIB + 2 * CHUNK);
    expect(big.cancelled()).toBe(true);
    expect([verified, handled]).toEqual([0, 0]);
  });
});
