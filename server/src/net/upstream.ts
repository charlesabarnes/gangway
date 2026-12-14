import http from "node:http";
import type net from "node:net";
import type { RouteEntry } from "../routing/table.ts";
import { dialUpstream, type DialConfig } from "./dial.ts";
import { buildResponseHeaders, buildUpstreamHeaders, type ForwardContext } from "./headers.ts";
import { BodyTooLarge, capBody, type Limits } from "./limits.ts";

export type UpstreamOptions = {
  dial: DialConfig;
  limits: Limits;
  timeoutMs: number;
  publicPort: number;
  sharedDomains?: (() => readonly string[]) | undefined;
  noindex?: ((entry: RouteEntry) => boolean) | undefined;
};

export interface Upstream {
  readonly name: string;
  fetch(req: Request, entry: RouteEntry, ctx: { clientIp: string }): Promise<Response>;
}

function forwardContext(entry: RouteEntry, o: UpstreamOptions, clientIp: string): ForwardContext {
  return { clientHost: entry.hostname, clientIp, publicPort: o.publicPort };
}

// node:http rather than fetch: Bun's fetch decompresses but keeps Content-Encoding, and buffers streamed uploads.
function agentFor(o: UpstreamOptions): http.Agent {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  // @ts-expect-error -- createConnection is a documented Agent hook, loosely typed.
  agent.createConnection = (
    opts: { host: string; port: number },
    cb: (e: Error | null, s?: net.Socket) => void,
  ) => {
    dialUpstream({ host: opts.host, port: opts.port }, o.dial)
      .then((s) => {
        cb(null, s);
      })
      .catch((e) => {
        cb(e as Error);
      });
  };
  return agent;
}

export class NodeHttpUpstream implements Upstream {
  readonly name = "node-http";
  readonly #o: UpstreamOptions;
  readonly #agent: http.Agent;

  constructor(o: UpstreamOptions) {
    this.#o = o;
    this.#agent = agentFor(o);
  }

  fetch(req: Request, entry: RouteEntry, ctx: { clientIp: string }): Promise<Response> {
    const url = new URL(req.url);
    const headers = buildUpstreamHeaders(req, forwardContext(entry, this.#o, ctx.clientIp));
    const hdr: Record<string, string> = {};
    headers.forEach((v, k) => {
      hdr[k] = v;
    });

    return new Promise<Response>((resolve, reject) => {
      // Destroying a pooled socket surfaces ECONNRESET, so a timeout has to be tracked separately.
      let timedOut = false;
      const creq = http.request(
        {
          host: entry.upstreamHost,
          port: entry.upstreamPort,
          method: req.method,
          // Never normalize the path: collapsing // or decoding %2F breaks real apps.
          path: url.pathname + url.search,
          headers: hdr,
          agent: this.#agent,
        },
        (cres) => {
          resolve(toResponse(cres, entry, this.#o));
        },
      );

      creq.setTimeout(this.#o.timeoutMs, () => {
        timedOut = true;
        creq.destroy(new Error("UPSTREAM_TIMEOUT"));
      });
      creq.on("error", (e) => {
        reject(timedOut ? new UpstreamTimeout() : e);
      });
      req.signal.addEventListener("abort", () => creq.destroy(new Error("CLIENT_ABORTED")), {
        once: true,
      });

      if (req.body) {
        void sendBody(creq, capBody(req.body, this.#o.limits.maxBodyBytes, entry));
      } else {
        creq.end();
      }
    });
  }
}

function toResponse(
  cres: http.IncomingMessage,
  entry: RouteEntry,
  o: Pick<UpstreamOptions, "sharedDomains" | "noindex">,
): Response {
  const out = new Headers();
  for (const [k, v] of Object.entries(cres.headers)) {
    if (v === undefined) {
      continue;
    }
    if (Array.isArray(v) && k === "set-cookie") {
      for (const cookie of v) {
        out.append(k, cookie);
      }
      continue;
    }
    out.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      cres.on("data", (d: Buffer) => {
        c.enqueue(new Uint8Array(d));
      });
      cres.on("end", () => {
        try {
          c.close();
        } catch {}
      });
      cres.on("error", (e) => {
        try {
          c.error(e);
        } catch {}
      });
    },
    cancel() {
      cres.destroy();
    },
  });
  return new Response(cres.statusCode === 204 || cres.statusCode === 304 ? null : body, {
    status: cres.statusCode ?? 502,
    headers: buildResponseHeaders(out, {
      unlisted: o.noindex?.(entry) ?? entry.visibility === "unlisted",
      sharedDomains: o.sharedDomains,
    }),
  });
}

async function sendBody(creq: http.ClientRequest, body: ReadableStream<Uint8Array>): Promise<void> {
  const reader = body.getReader();
  const closed = new Promise<void>((r) => creq.once("close", r));
  void closed.then(() => reader.cancel().catch(() => undefined));
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || creq.destroyed) {
        break;
      }
      if (!creq.write(value)) {
        await Promise.race([new Promise((r) => creq.once("drain", r)), closed]);
      }
    }
    if (!creq.destroyed) {
      creq.end();
    }
  } catch (e) {
    creq.destroy(e as Error);
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

// Thrown values are unknown: anything, null included, may reach these checks.
function errorFields(e: unknown): { message: string; name: unknown } {
  if (typeof e !== "object" || e === null) {
    return { message: "", name: undefined };
  }
  const { message, name } = e as { message?: unknown; name?: unknown };
  return { message: typeof message === "string" ? message : "", name };
}

export function isBodyTooLarge(e: unknown): boolean {
  return e instanceof BodyTooLarge || errorFields(e).message.includes("BodyTooLarge");
}

class UpstreamTimeout extends Error {
  constructor() {
    super("UPSTREAM_TIMEOUT");
    this.name = "UpstreamTimeout";
  }
}

export function isTimeout(e: unknown): boolean {
  if (e instanceof UpstreamTimeout) {
    return true;
  }
  const { message: m, name } = errorFields(e);
  return m.includes("UPSTREAM_TIMEOUT") || m.includes("timed out") || name === "TimeoutError";
}

export class PerHostUpstream implements Upstream {
  readonly name = "per-host";
  readonly #make: (hostId: string) => Upstream | null;
  readonly #byHost = new Map<string, Upstream>();

  constructor(make: (hostId: string) => Upstream | null) {
    this.#make = make;
  }

  fetch(req: Request, entry: RouteEntry, ctx: { clientIp: string }): Promise<Response> {
    let upstream = this.#byHost.get(entry.hostId);
    if (!upstream) {
      const made = this.#make(entry.hostId);
      if (!made) {
        return Promise.reject(new Error(`no such host: ${entry.hostId}`));
      }
      upstream = made;
      this.#byHost.set(entry.hostId, upstream);
    }
    return upstream.fetch(req, entry, ctx);
  }
}
