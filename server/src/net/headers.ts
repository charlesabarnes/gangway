import { stripGangwayCookies } from "./gate.ts";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
]);

function stripHopByHop(h: Headers): void {
  const named =
    h
      .get("connection")
      ?.split(",")
      .map((s) => s.trim().toLowerCase()) ?? [];
  for (const k of [...HOP_BY_HOP, ...named]) {
    h.delete(k);
  }
}

const FORWARDED = [
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-forwarded-port",
  "forwarded",
  "x-real-ip",
  "true-client-ip",
  "cf-connecting-ip",
];

export type ForwardContext = {
  clientHost: string;
  clientIp: string;
  publicPort: number;
  scheme?: "http" | "https";
};

// Keep the original Host, and strip client X-Forwarded-* before setting ours so visitors cannot spoof a trusted proxy.
export function buildUpstreamHeaders(req: Request, ctx: ForwardContext): Headers {
  const h = new Headers(req.headers);
  stripHopByHop(h);
  for (const k of FORWARDED) {
    h.delete(k);
  }

  const cookie = stripGangwayCookies(h.get("cookie"));
  if (cookie === null) {
    h.delete("cookie");
  } else {
    h.set("cookie", cookie);
  }

  h.set("host", ctx.clientHost);
  h.set("x-forwarded-for", ctx.clientIp);
  h.set("x-forwarded-proto", ctx.scheme ?? "https");
  h.set("x-forwarded-host", ctx.clientHost);
  h.set("x-forwarded-port", String(ctx.publicPort));
  return h;
}

// A Domain that spans other previews would let one preview plant a cookie on another.
export function hostOnlyCookie(cookie: string, shared: readonly string[]): string {
  const parts = cookie.split(";");
  const kept = parts.filter((part, i) => {
    const [name = "", value = ""] = part.split("=");
    if (i === 0 || name.trim().toLowerCase() !== "domain") {
      return true;
    }
    const domain = value.trim().toLowerCase().replace(/^\./, "").replace(/\.$/, "");
    return !shared.some((s) => s === domain || s.endsWith(`.${domain}`));
  });
  return kept.join(";");
}

export function buildResponseHeaders(
  src: Headers,
  opts: { unlisted: boolean; sharedDomains?: (() => readonly string[]) | undefined },
): Headers {
  const out = new Headers(src);
  stripHopByHop(out);
  const cookies = out.getSetCookie();
  if (opts.sharedDomains && cookies.some((c) => /;\s*domain\s*=/i.test(c))) {
    const shared = opts.sharedDomains();
    out.delete("set-cookie");
    for (const c of cookies) {
      out.append("set-cookie", hostOnlyCookie(c, shared));
    }
  }
  if (opts.unlisted) {
    out.set("x-robots-tag", "noindex, nofollow");
  }
  return out;
}

// A CDN honours these over cache-control, so they could still share a gated preview's responses.
const SHARED_CACHE_HEADERS = [
  "cdn-cache-control",
  "cloudflare-cdn-cache-control",
  "surrogate-control",
];

/** cache-control that only the visitor's own browser may act on (`no-store` alone yields to `must-understand`). */
export function privateCacheControl(value: string | null): string {
  const kept = (value ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter((d) => d !== "" && !/^(?:public|private\s*=.*|s-maxage\s*=.*)$/i.test(d));
  if (kept.some((d) => /^private$/i.test(d))) {
    return kept.join(", ");
  }
  return ["private", ...kept].join(", ");
}

/** The same response, marked so that a CDN or proxy between the visitor and gangway never stores it. */
export function keepFromSharedCaches(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("cache-control", privateCacheControl(headers.get("cache-control")));
  for (const h of SHARED_CACHE_HEADERS) {
    headers.delete(h);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export function isWebSocketUpgrade(req: Request): boolean {
  return req.headers.get("upgrade")?.toLowerCase() === "websocket";
}
