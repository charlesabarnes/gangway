import { describe, expect, test } from "bun:test";
import { capBody } from "../../src/net/limits.ts";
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
