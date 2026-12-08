import type { RouteEntry } from "../routing/table.ts";

export type Limits = {
  maxInflight: number;
  maxBodyBytes: number;
  maxBytesInFlight: number;
};

export const DEFAULT_LIMITS: Limits = {
  maxInflight: 64,
  maxBodyBytes: 512 * 1024 * 1024,
  maxBytesInFlight: 1024 * 1024 * 1024,
};

export class BodyTooLarge extends Error {
  constructor(limit: number) {
    super(`request body exceeds ${limit} bytes`);
    this.name = "BodyTooLarge";
  }
}

export function tryAcquire(entry: RouteEntry, limits: Limits): boolean {
  if (entry.inflight >= limits.maxInflight) {
    return false;
  }
  if (entry.bytesInFlight >= limits.maxBytesInFlight) {
    return false;
  }
  entry.inflight++;
  return true;
}

export function release(entry: RouteEntry): void {
  if (entry.inflight > 0) {
    entry.inflight--;
  }
}

export function capBody(
  body: ReadableStream<Uint8Array>,
  max: number,
  entry?: RouteEntry,
): ReadableStream<Uint8Array> {
  let seen = 0;
  let counted = true;
  // Once, however the body ends: an aborted upload that stayed counted leaves the preview "busy" for good.
  const uncount = () => {
    if (counted && entry) {
      entry.bytesInFlight = Math.max(0, entry.bytesInFlight - seen);
    }
    counted = false;
  };
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          uncount();
          ctrl.close();
          return;
        }
        seen += value.byteLength;
        if (entry) {
          entry.bytesInFlight += value.byteLength;
        }
        if (seen > max) {
          uncount();
          void reader.cancel().catch(() => undefined);
          ctrl.error(new BodyTooLarge(max));
          return;
        }
        ctrl.enqueue(value);
      } catch (e) {
        uncount();
        ctrl.error(e);
      }
    },
    cancel(reason) {
      uncount();
      return reader.cancel(reason);
    },
  });
}
