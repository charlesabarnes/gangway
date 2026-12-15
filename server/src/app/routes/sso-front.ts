import type { Hono } from "hono";
import type { AppEnv } from "../env.ts";

export const SSO_FRONT_PATH = "/id";
const MAX_BODY = 64 * 1024;
const TIMEOUT_MS = 15_000;
const OWN_COOKIE = /^(__Host-)?gw_/;
const SENT = ["accept", "accept-language", "content-type", "origin", "referer", "user-agent"];
const RETURNED = [
  "cache-control",
  "content-security-policy",
  "content-type",
  "location",
  "referrer-policy",
  "x-content-type-options",
];

export type SsoFrontDeps = {
  issuer: () => string | null;
  secret: () => string | undefined;
  fetch?: typeof fetch;
};

const theirs = (cookie: string): string =>
  cookie
    .split(/;\s*/)
    .filter((pair) => pair !== "" && !OWN_COOKIE.test(pair))
    .join("; ");

function outgoing(req: Request, secret: string, clientIp: string): Headers {
  const headers = new Headers({ "x-gangway-front": secret, "x-gangway-client-ip": clientIp });
  for (const name of SENT) {
    const value = req.headers.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  const cookie = theirs(req.headers.get("cookie") ?? "");
  if (cookie !== "") {
    headers.set("cookie", cookie);
  }
  return headers;
}

function incoming(res: Response): Headers {
  const headers = new Headers();
  for (const name of RETURNED) {
    const value = res.headers.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  for (const cookie of res.headers.getSetCookie()) {
    if (!OWN_COOKIE.test(cookie)) {
      headers.append("set-cookie", cookie);
    }
  }
  return headers;
}

export function ssoFrontRoutes(app: Hono<AppEnv>, d: SsoFrontDeps): void {
  app.on(["GET", "POST"], `${SSO_FRONT_PATH}/*`, async (c) => {
    const issuer = d.issuer();
    const secret = d.secret();
    if (c.env.surface !== "app" || issuer === null || secret === undefined) {
      return c.notFound();
    }
    const at = new URL(c.req.url);
    const target = `${issuer.replace(/\/+$/, "")}${at.pathname.slice(SSO_FRONT_PATH.length)}${at.search}`;
    let body: ArrayBuffer | undefined;
    if (c.req.method === "POST") {
      if (Number(c.req.header("content-length") ?? 0) > MAX_BODY) {
        return c.text("too large", 413);
      }
      body = await c.req.arrayBuffer();
      if (body.byteLength > MAX_BODY) {
        return c.text("too large", 413);
      }
    }
    let res: Response;
    try {
      res = await (d.fetch ?? fetch)(target, {
        method: c.req.method,
        headers: outgoing(c.req.raw, secret, c.env.clientIp),
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        ...(body === undefined ? {} : { body }),
      });
    } catch {
      return c.text("sign-in is not answering; try again in a moment", 502);
    }
    return new Response(res.body, { status: res.status, headers: incoming(res) });
  });
}
