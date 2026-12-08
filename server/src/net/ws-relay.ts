import type { ServerWebSocket } from "bun";
import type { RouteEntry } from "../routing/table.ts";

export type WsData = {
  entry: RouteEntry;
  path: string;
  protocol?: string | undefined;
  cookie?: string | undefined;
  origin?: string | undefined;
  clientIp?: string | undefined;
  port?: number | undefined;
  /** Counts the socket out of its client's allowance. */
  release?: (() => void) | undefined;
};

type Relay = { upstream: WebSocket; pending: (string | ArrayBuffer)[] };

const relays = new WeakMap<ServerWebSocket<WsData>, Relay>();

export const wsRelay = {
  maxPayloadLength: 16 * 1024 * 1024,
  idleTimeout: 300,

  open(ws: ServerWebSocket<WsData>) {
    const { entry, path, protocol, cookie, origin, clientIp, port } = ws.data;
    const url = `ws://${entry.upstreamHost}:${entry.upstreamPort}${path}`;
    const headers: Record<string, string> = {
      host: entry.hostname,
      "x-forwarded-host": entry.hostname,
      "x-forwarded-proto": "https",
      ...(cookie ? { cookie } : {}),
      ...(origin ? { origin } : {}),
      ...(clientIp ? { "x-forwarded-for": clientIp } : {}),
      ...(port ? { "x-forwarded-port": String(port) } : {}),
    };
    const upstream = new WebSocket(url, {
      headers,
      ...(protocol ? { protocols: [protocol] } : {}),
    });
    upstream.binaryType = "arraybuffer";

    const relay: Relay = { upstream, pending: [] };
    relays.set(ws, relay);

    upstream.onopen = () => {
      for (const m of relay.pending) {
        upstream.send(m);
      }
      relay.pending.length = 0;
    };
    upstream.onmessage = (ev) => {
      try {
        ws.send(ev.data as string | ArrayBuffer);
      } catch {}
    };
    upstream.onclose = (ev) => {
      try {
        ws.close(ev.code === 1005 ? 1000 : ev.code, ev.reason);
      } catch {}
    };
    upstream.onerror = () => {
      try {
        ws.close(1011, "upstream error");
      } catch {}
    };
  },

  message(ws: ServerWebSocket<WsData>, msg: string | Buffer) {
    const relay = relays.get(ws);
    if (!relay) {
      return;
    }
    const payload =
      typeof msg === "string"
        ? msg
        : msg.buffer.slice(msg.byteOffset, msg.byteOffset + msg.byteLength);
    if (relay.upstream.readyState === WebSocket.OPEN) {
      relay.upstream.send(payload);
    } else {
      relay.pending.push(payload as string | ArrayBuffer);
    }
  },

  close(ws: ServerWebSocket<WsData>, code: number, reason: string) {
    ws.data.release?.();
    const relay = relays.get(ws);
    if (!relay) {
      return;
    }
    // 1005 and 1006 are local-only close codes and may not be sent on the wire.
    const out = code === 1005 || code === 1006 ? 1000 : code;
    try {
      relay.upstream.close(out, reason);
    } catch {}
    relays.delete(ws);
  },
};
