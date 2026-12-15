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
  "vary",
  "x-content-type-options",
];

export type SsoFrontDeps = {
  issuer: () => string | null;
  front: () => { issuer: string; secret: string } | null;
  fetch?: typeof fetch;
};

const bare = (url: string): string => (url.endsWith("/") ? bare(url.slice(0, -1)) : url);

export const frontShows = (issuer: string | null, front: { issuer: string } | null): boolean =>
  issuer !== null && front !== null && bare(issuer) === bare(front.issuer);

function targetOf(issuer: string, at: URL): URL | null {
  const base = new URL(issuer);
  const target = new URL(
    `${bare(base.href)}${at.pathname.slice(SSO_FRONT_PATH.length)}${at.search}`,
  );
  return target.origin === base.origin ? target : null;
}

async function capped(req: Request): Promise<Uint8Array | null> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY || req.body === null) {
    return req.body === null ? new Uint8Array() : null;
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = (req.body as ReadableStream<Uint8Array>).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.byteLength;
  }
  return all;
}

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
    const front = d.front();
    const issuer = d.issuer();
    if (c.env.surface !== "app" || front === null || issuer === null) {
      return c.notFound();
    }
    const target =
      bare(issuer) === bare(front.issuer) ? targetOf(front.issuer, new URL(c.req.url)) : null;
    if (target === null) {
      return c.notFound();
    }
    const body = c.req.method === "POST" ? await capped(c.req.raw) : undefined;
    if (body === null) {
      return c.text("too large", 413);
    }
    let res: Response;
    try {
      res = await (d.fetch ?? fetch)(target, {
        method: c.req.method,
        headers: outgoing(c.req.raw, front.secret, c.env.clientIp),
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
