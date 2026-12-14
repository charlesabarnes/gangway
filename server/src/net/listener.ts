import type { Server } from "bun";
import type { RouteEntry } from "../routing/table.ts";
import type { CertStore } from "../tls/certstore.ts";
import { dispatch, hostKind, type DispatchDeps } from "./dispatch.ts";
import { stripGangwayCookies } from "./gate.ts";
import { tooManyPage } from "./error-pages.ts";
import { isWebSocketUpgrade } from "./headers.ts";
import { onUntimed } from "./idle.ts";
import { normalizeHost } from "@gangway/shared/hostname";
import { wsRelay, type WsData } from "./ws-relay.ts";

const peers = new WeakMap<Request, string>();
export const clientIpOf = (req: Request): string => peers.get(req) ?? "";

export type ListenerOptions = {
  hostname: string;
  port: number;
  maxRequestBodySize: number;
  idleTimeout: number;
  certStore: CertStore;
  deps: DispatchDeps;
  onError?: (e: Error) => void;
};

export type RunningListener = {
  readonly port: number;
  readonly hostname: string;
  stop(closeActive?: boolean): void;
  pending(): { requests: number; webSockets: number };
  swapCerts(): void;
};

function socketEntry(req: Request, deps: DispatchDeps): RouteEntry | null {
  const host = normalizeHost(req.headers.get("host"));
  if (!host || hostKind(host, deps).kind !== "preview") {
    return null;
  }
  const entry = deps.table.lookup(host);
  if (entry?.state !== "awake") {
    return null;
  }
  if (deps.visibilityGate?.(entry, req)) {
    return null;
  }
  return deps.restricted?.(entry) && foreignSocketOrigin(req, entry.hostname) ? null : entry;
}

// No same-origin policy covers sockets: a sibling preview's page would ride the gate cookie.
function foreignSocketOrigin(req: Request, hostname: string): boolean {
  const origin = req.headers.get("origin");
  if (origin === null) {
    return false;
  }
  try {
    return normalizeHost(new URL(origin).host) !== hostname;
  } catch {
    return true;
  }
}

// A Response when the client is over its allowance, true once upgraded, false to dispatch it.
function upgradeToPreview(
  req: Request,
  server: Server<WsData>,
  deps: DispatchDeps,
): boolean | Response {
  const entry = socketEntry(req, deps);
  if (!entry) {
    return false;
  }
  const clientIp = deps.clientIpFor(req);
  const wait = deps.rates?.take(clientIp, entry.previewId);
  if (wait) {
    return tooManyPage(entry.hostname, wait);
  }
  const release = deps.rates ? deps.rates.openSocket(clientIp) : undefined;
  if (release === null) {
    return tooManyPage(entry.hostname, 60);
  }
  const url = new URL(req.url);
  const protocol = req.headers.get("sec-websocket-protocol")?.split(",")[0]?.trim();
  const data: WsData = {
    entry,
    path: url.pathname + url.search,
    protocol,
    cookie: stripGangwayCookies(req.headers.get("cookie")) ?? undefined,
    origin: req.headers.get("origin") ?? undefined,
    clientIp,
    port: deps.publicPort,
    release,
  };
  const upgraded = protocol
    ? server.upgrade(req, { data, headers: { "Sec-WebSocket-Protocol": protocol } })
    : server.upgrade(req, { data });
  if (!upgraded) {
    release?.();
  }
  return upgraded;
}

export function startListener(o: ListenerOptions): RunningListener {
  const serveOptions = () => ({
    hostname: o.hostname,
    port: o.port,
    // Needed by swapCerts.
    reusePort: true,
    tls: o.certStore.tlsConfig(),
    maxRequestBodySize: o.maxRequestBodySize,
    idleTimeout: o.idleTimeout,
    development: false,

    fetch(req: Request, server: Server<WsData>): Response | Promise<Response> | undefined {
      peers.set(req, server.requestIP(req)?.address ?? "");
      if (isWebSocketUpgrade(req)) {
        const upgraded = upgradeToPreview(req, server, o.deps);
        if (upgraded instanceof Response) {
          return upgraded;
        }
        if (upgraded) {
          return undefined;
        }
      }

      onUntimed(req, () => {
        server.timeout(req, 0);
      });
      return dispatch(req, o.deps);
    },

    websocket: wsRelay,

    error(e: Error): Response {
      o.onError?.(e);
      return new Response("internal error", { status: 500 });
    },
  });

  let server = Bun.serve<WsData>(serveOptions());

  return {
    get port() {
      return server.port ?? o.port;
    },
    get hostname() {
      return o.hostname;
    },

    // server.reload({ tls }) does not replace the certificate, so bind a second listener and drain the old one.
    swapCerts() {
      const old = server;
      server = Bun.serve<WsData>(serveOptions());
      void old.stop(false);
    },

    pending() {
      return { requests: server.pendingRequests, webSockets: server.pendingWebSockets };
    },

    stop(closeActive = true) {
      void server.stop(closeActive);
    },
  };
}
