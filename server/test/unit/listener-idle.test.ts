import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { createApp, surfaceHandler } from "../../src/app/app.ts";
import { McpSurface } from "../../src/app/mcp-surface.ts";
import { requirePermission } from "../../src/app/middleware/auth.ts";
import { sse, type SseMessage } from "../../src/app/sse.ts";
import { staticTokenVerifier } from "../../src/auth/actor.ts";
import { HOME_ORG_ID } from "../../src/db/repos/orgs.ts";
import { Uploads } from "../../src/mcp/uploads.ts";
import type { DispatchDeps } from "../../src/net/dispatch.ts";
import { DEFAULT_LIMITS } from "../../src/net/limits.ts";
import { startListener, type RunningListener } from "../../src/net/listener.ts";
import { NodeHttpUpstream } from "../../src/net/upstream.ts";
import type { RouteEntry } from "../../src/routing/table.ts";
import { CertStore } from "../../src/tls/certstore.ts";
import { createCa, issueLeaf } from "../../src/tls/selfsigned.ts";
import { freePort } from "../helpers/free-port.ts";
import { silentLogger } from "../helpers/logger.ts";
import { ACTOR } from "../helpers/preview-context.ts";

// Bun checks idle sockets every four seconds, so a one-second timeout has fired well before this.
const PAST_TIMEOUT_MS = 5_500;
const BASE = "idle.test.invalid";
const PREVIEW = `site.${BASE}`;
const TOKEN = "gw_idle_test_admin_token_0123456789a";
const AUTH = `authorization: Bearer ${TOKEN}`;

type Exchange = { text: string; closedAfterMs: number | null };
type Sent = { host: string; head: string[]; trickle?: string[]; end?: boolean };

let listener: RunningListener;
let upstream: ReturnType<typeof Bun.serve>;
let dir: string;
let uploads: Uploads;
let pushEvent: (m: SseMessage) => void = () => {};
const seen = { hookBytes: 0 };

/** One request over its own connection; `trickle` parts are written a second apart. */
function exchange(o: Sent, forMs = PAST_TIMEOUT_MS + 1_500): Promise<Exchange> {
  const started = Date.now();
  return new Promise((resolve) => {
    let text = "";
    let closedAfterMs: number | null = null;
    const s = tls.connect(
      {
        host: "127.0.0.1",
        port: listener.port,
        servername: o.host,
        // codeql[js/disabling-certificate-validation] The test talks to its own listener with a throwaway certificate.
        rejectUnauthorized: false,
      },
      () => {
        s.write(`${o.head.join("\r\n")}\r\nhost: ${o.host}\r\n\r\n`);
        (o.trickle ?? []).forEach((part, i) => {
          setTimeout(
            () => {
              if (!s.destroyed) {
                s.write(part);
              }
            },
            (i + 1) * 1_000,
          );
        });
      },
    );
    s.on("data", (d: Buffer) => (text += d.toString("latin1")));
    s.on("error", () => {});
    s.on("close", () => (closedAfterMs ??= Date.now() - started));
    setTimeout(() => {
      s.destroy();
      resolve({ text, closedAfterMs: closedAfterMs ?? null });
    }, forMs);
  });
}

const chunk = (text: string) => `${text.length.toString(16)}\r\n${text}\r\n`;

function controlApp() {
  const app = createApp({
    verifyToken: staticTokenVerifier(TOKEN, HOME_ORG_ID),
    logger: silentLogger(),
    v1: (api) => {
      api.get("/stream", requirePermission("previews.read"), (c) =>
        sse(
          c,
          (push) => {
            pushEvent = push;
            return () => {};
          },
          { heartbeatMs: 60_000 },
        ),
      );
      api.post("/work", requirePermission("previews.deploy"), async (c) => {
        await Bun.sleep(PAST_TIMEOUT_MS);
        return c.json({ worked: true });
      });
      api.get("/read", requirePermission("previews.read"), async (c) => {
        await Bun.sleep(PAST_TIMEOUT_MS);
        return c.json({ read: true });
      });
    },
    publicV1: (pub) => {
      pub.post("/public", async (c) => c.json({ bytes: (await c.req.text()).length }));
    },
  });
  return surfaceHandler(app, "app");
}

const entry = (port: number): RouteEntry => ({
  hostname: PREVIEW,
  previewId: "p1",
  hostId: "local",
  project: "gw-1",
  service: "web",
  containerPort: 3000,
  upstreamHost: "127.0.0.1",
  upstreamPort: port,
  primary: true,
  visibility: "public",
  password: { mode: "inherit" },
  passwordLogin: "inherit",
  state: "awake",
  site: false,
  inflight: 0,
  bytesInFlight: 0,
  lastSeenAt: 0,
});

let results: Record<string, Exchange>;

beforeAll(async () => {
  upstream = Bun.serve({
    port: await freePort(),
    hostname: "127.0.0.1",
    idleTimeout: 60,
    fetch: () => Bun.sleep(PAST_TIMEOUT_MS).then(() => new Response("from the preview")),
  });
  dir = mkdtempSync(join(tmpdir(), "gangway-idle-"));
  uploads = new Uploads({ dir, url: (id) => `https://mcp.${BASE}/uploads/${id}` });
  const mcp = new McpSurface({
    tools: {} as never,
    uploads,
    verifyToken: staticTokenVerifier(TOKEN, HOME_ORG_ID),
    logger: silentLogger(),
  });
  const route = entry(upstream.port ?? 0);
  const deps: DispatchDeps = {
    baseDomain: () => BASE,
    table: {
      lookup: (h: string) => (h === PREVIEW ? route : undefined),
    } as unknown as DispatchDeps["table"],
    upstream: new NodeHttpUpstream({
      dial: { dial: "direct" },
      limits: DEFAULT_LIMITS,
      timeoutMs: 20_000,
      publicPort: 8443,
    }),
    limits: DEFAULT_LIMITS,
    surfaceEnabled: () => true,
    handlers: {
      app: controlApp(),
      mcp: mcp.handler(),
      hooks: async (req) => {
        for await (const part of req.body ?? []) {
          seen.hookBytes += part.byteLength;
        }
        return new Response("hooked");
      },
    },
    clientIpFor: () => "10.9.9.9",
    publicPort: 8443,
  };
  const ca = await createCa();
  listener = startListener({
    hostname: "127.0.0.1",
    port: await freePort(),
    maxRequestBodySize: 64 * 1024 * 1024,
    idleTimeout: 1,
    certStore: new CertStore({ materials: [await issueLeaf(ca, [`*.${BASE}`, BASE])] }),
    deps,
  });

  const slot = uploads.issue(ACTOR);
  const slow = [...Array.from({ length: 5 }, () => chunk("tar bytes")), "0\r\n\r\n"];
  const chunkedPost = (path: string) => [`POST ${path} HTTP/1.1`, "transfer-encoding: chunked"];
  const chunkedPut = (path: string) => [`PUT ${path} HTTP/1.1`, "transfer-encoding: chunked"];
  setTimeout(() => {
    pushEvent({ id: "1", event: "tick", data: "after the timeout" });
  }, PAST_TIMEOUT_MS);
  const cases: Record<string, Sent> = {
    stream: { host: `app.${BASE}`, head: ["GET /v1/stream HTTP/1.1", AUTH] },
    work: { host: `app.${BASE}`, head: ["POST /v1/work HTTP/1.1", AUTH, "content-length: 0"] },
    read: { host: `app.${BASE}`, head: ["GET /v1/read HTTP/1.1", AUTH] },
    anonymous: { host: `app.${BASE}`, head: chunkedPost("/v1/public"), trickle: slow },
    hook: { host: `hooks.${BASE}`, head: chunkedPost("/github"), trickle: slow },
    preview: { host: PREVIEW, head: ["GET /slow HTTP/1.1"] },
    upload: { host: `mcp.${BASE}`, head: chunkedPut(`/uploads/${slot.id}`), trickle: slow },
    strayUpload: {
      host: `mcp.${BASE}`,
      head: chunkedPut(`/uploads/${"x".repeat(43)}`),
      trickle: slow.slice(0, 5),
    },
  };
  const names = Object.keys(cases);
  const done = await Promise.all(names.map((n) => exchange(cases[n] as Sent)));
  results = Object.fromEntries(names.map((n, i) => [n, done[i] as Exchange]));
}, 20_000);

afterAll(() => {
  listener.stop(true);
  void upstream.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test("an event stream outlives the idle timeout and still delivers", () => {
  expect(results["stream"]?.closedAfterMs).toBeNull();
  expect(results["stream"]?.text).toContain(": connected");
  expect(results["stream"]?.text).toContain("event: tick");
  expect(results["stream"]?.text).toContain("data: after the timeout");
});

test("a permitted change that works past the timeout is answered", () => {
  expect(results["work"]?.text).toContain("200 OK");
  expect(results["work"]?.text).toContain('{"worked":true}');
});

test("a proxied preview request that answers late is answered", () => {
  expect(results["preview"]?.text).toContain("from the preview");
});

test("an upload to a waiting slot may take longer than the timeout", () => {
  expect(results["upload"]?.text).toContain("201 Created");
  expect(results["upload"]?.text).toContain("received 45 bytes");
});

test("a read that stalls past the timeout is cut off unanswered", () => {
  expect(results["read"]?.text).toBe("");
  expect(results["read"]?.closedAfterMs).toBeLessThan(PAST_TIMEOUT_MS);
});

test("an anonymous body that trickles in is cut off before it ends", () => {
  expect(results["anonymous"]?.text).toBe("");
  expect(results["anonymous"]?.closedAfterMs).toBeLessThan(PAST_TIMEOUT_MS);
});

test("a trickled webhook body is cut off, and the handler never sees all of it", () => {
  expect(results["hook"]?.text).toBe("");
  expect(results["hook"]?.closedAfterMs).toBeLessThan(PAST_TIMEOUT_MS);
  expect(seen.hookBytes).toBeLessThan(45);
});

test("a trickled upload to a slot nobody was given is not kept open", () => {
  expect(results["strayUpload"]?.text).not.toContain("201");
  expect(results["strayUpload"]?.closedAfterMs).not.toBeNull();
});
