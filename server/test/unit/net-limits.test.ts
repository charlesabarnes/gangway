import { describe, expect, test } from "bun:test";
import net from "node:net";
import { capBody, DEFAULT_LIMITS } from "../../src/net/limits.ts";
import { NodeHttpUpstream } from "../../src/net/upstream.ts";
import type { RouteEntry } from "../../src/routing/table.ts";

const entry = () => ({ bytesInFlight: 0 }) as RouteEntry;
const chunks = (count: number, size: number) => {
  let left = count;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (left-- > 0) {
        c.enqueue(new Uint8Array(size));
      } else {
        c.close();
      }
    },
  });
};

describe("capBody: bytes in flight", () => {
  test("a body read to its end is counted out again", async () => {
    const e = entry();
    await new Response(capBody(chunks(3, 100), 1_000, e)).arrayBuffer();
    expect(e.bytesInFlight).toBe(0);
  });

  test("an upload abandoned halfway is counted out again", async () => {
    const e = entry();
    const reader = capBody(chunks(3, 100), 1_000, e).getReader();
    await reader.read();
    expect(e.bytesInFlight).toBe(100);
    await reader.cancel();
    expect(e.bytesInFlight).toBe(0);
  });

  test("a body over the limit fails and is counted out again", async () => {
    const e = entry();
    const reader = capBody(chunks(3, 100), 150, e).getReader();
    await reader.read();
    await expect(reader.read()).rejects.toThrow("exceeds 150 bytes");
    expect(e.bytesInFlight).toBe(0);
  });
});

describe("an upload to an app that dies", () => {
  test("is counted out again, though the app stopped reading before it hung up", async () => {
    const sockets: net.Socket[] = [];
    const app = net.createServer((s) => {
      s.pause();
      sockets.push(s);
    });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    const { port } = app.address() as net.AddressInfo;
    const e = { bytesInFlight: 0, upstreamHost: "127.0.0.1", upstreamPort: port } as RouteEntry;
    const upstream = new NodeHttpUpstream({
      dial: { dial: "direct" },
      limits: { ...DEFAULT_LIMITS, maxBodyBytes: 1024 * 1024 * 1024 },
      timeoutMs: 10_000,
      publicPort: 443,
    });
    const req = new Request("http://app.test/upload", {
      method: "POST",
      body: chunks(100_000, 64 * 1024),
      duplex: "half",
    });
    const answer = upstream.fetch(req, e, { clientIp: "203.0.113.7" }).catch((x: unknown) => x);
    await Bun.sleep(300);
    expect(e.bytesInFlight).toBeGreaterThan(0);
    for (const s of sockets) {
      s.destroy();
    }
    expect(await answer).toBeInstanceOf(Error);
    await Bun.sleep(50);
    expect(e.bytesInFlight).toBe(0);
    app.close();
  });
});
