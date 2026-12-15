import { expect, test } from "bun:test";
import { Hono } from "hono";
import type { AppEnv } from "../../src/app/env.ts";
import { ssoFrontRoutes } from "../../src/app/routes/sso-front.ts";

const SECRET = "s".repeat(40);
type Seen = { url: string; method: string; headers: Headers; body: string };

function setup(over: { issuer?: string | null; front?: string | null } = {}) {
  const seen: Seen[] = [];
  let answer = () => new Response("<p>hi</p>", { headers: { "content-type": "text/html" } });
  const app = new Hono<AppEnv>();
  ssoFrontRoutes(app, {
    issuer: () => (over.issuer === undefined ? "https://id.example.com/" : over.issuer),
    front: () =>
      over.front === null
        ? null
        : { issuer: over.front ?? "https://id.example.com", secret: SECRET },
    fetch: (async (url: URL, init: RequestInit) => {
      const body = init.body === undefined ? "" : new TextDecoder().decode(init.body as Uint8Array);
      const headers = new Headers(init.headers);
      seen.push({ url: String(url), method: init.method!, headers, body });
      expect(init.redirect).toBe("manual");
      return answer();
    }) as unknown as typeof fetch,
  });
  app.notFound((c) => c.text("nothing here", 404));
  const call = (path: string, init?: RequestInit, surface: "app" | "mcp" = "app") =>
    app.fetch(new Request(`https://app.example.com${path}`, init), {
      surface,
      clientIp: "203.0.113.9",
    });
  return { seen, call, answers: (fn: typeof answer) => (answer = fn) };
}

test("a page under /id is fetched from the sign-in provider and shown as this server's", async () => {
  const s = setup();
  const res = await s.call("/id/account/login?next=%2Fx", {
    headers: {
      cookie: "__Host-gw_session=mine; gwc_session=theirs; gw_oidc=state; gw-theme=dark",
      authorization: "Bearer gw_token",
      "user-agent": "browser",
      "x-gangway-client-ip": "10.0.0.1",
    },
  });
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("<p>hi</p>");
  expect(res.headers.get("content-type")).toBe("text/html");

  const [sent] = s.seen;
  expect(sent!.url).toBe("https://id.example.com/account/login?next=%2Fx");
  expect(sent!.headers.get("x-gangway-front")).toBe(SECRET);
  expect(sent!.headers.get("x-gangway-client-ip")).toBe("203.0.113.9");
  expect(sent!.headers.get("cookie")).toBe("gwc_session=theirs; gw-theme=dark");
  expect(sent!.headers.get("authorization")).toBeNull();
  expect(sent!.headers.get("user-agent")).toBe("browser");
});

test("a form goes on with its body, and the redirect and cookies come back", async () => {
  const s = setup();
  s.answers(() => {
    const headers = new Headers({ location: "https://app.example.com/id/oauth/authorize?x=1" });
    headers.append("set-cookie", "gwc_session=new; Path=/; HttpOnly");
    headers.append("set-cookie", "__Host-gw_session=planted; Path=/");
    headers.append("set-cookie", "gw_oidc=planted; Path=/");
    headers.set("x-internal", "kept back");
    return new Response(null, { status: 303, headers });
  });
  const res = await s.call("/id/account/login", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: "https://app.example.com",
    },
    body: "email=a%40b.c&password=p",
  });
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe("https://app.example.com/id/oauth/authorize?x=1");
  expect(res.headers.getSetCookie()).toEqual(["gwc_session=new; Path=/; HttpOnly"]);
  expect(res.headers.get("x-internal")).toBeNull();
  expect(s.seen[0]).toMatchObject({ method: "POST", body: "email=a%40b.c&password=p" });
  expect(s.seen[0]!.headers.get("origin")).toBe("https://app.example.com");
});

test("nothing goes to a provider the secret was not set for, or off the app", async () => {
  const off = [{ issuer: null }, { front: null }, { issuer: "https://other.example.com" }];
  for (const over of off) {
    const s = setup(over);
    expect((await s.call("/id/account/login")).status).toBe(404);
    expect(s.seen).toEqual([]);
  }
  const s = setup();
  expect((await s.call("/id/account/login", undefined, "mcp")).status).toBe(404);
  expect((await s.call("/id/account/login", { method: "DELETE" })).status).toBe(404);
  expect((await s.call("/identity")).status).toBe(404);
  expect(s.seen).toEqual([]);
});

test("a body past the limit is refused, and a provider that is down answers 502", async () => {
  const s = setup();
  const big = await s.call("/id/account/login", { method: "POST", body: "x".repeat(70_000) });
  expect(big.status).toBe(413);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(40_000));
    },
  });
  const endless = await s.call("/id/account/login", {
    method: "POST",
    body: stream,
    duplex: "half",
  });
  expect(endless.status).toBe(413);
  expect(s.seen).toEqual([]);
  expect((await s.call("/id//evil.example.com/x")).status).toBe(200);
  expect(s.seen.pop()!.url).toBe("https://id.example.com//evil.example.com/x");

  s.answers(() => {
    throw new Error("connection refused");
  });
  expect((await s.call("/id/account/login")).status).toBe(502);
});
