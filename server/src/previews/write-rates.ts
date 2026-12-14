import type { Actor } from "../auth/actor.ts";
import { Bounded } from "../auth/limiter.ts";
import { rateLimited } from "../errors.ts";

export type WriteLimits = { burst: number; perMinute: number };

type Bucket = { tokens: number; at: number };

export class WriteRates {
  readonly #limits: () => WriteLimits;
  readonly #now: () => number;
  readonly #buckets: Bounded<Bucket>;

  constructor(limits: () => WriteLimits, o: { now?: () => number; maxKeys?: number } = {}) {
    this.#limits = limits;
    this.#now = o.now ?? Date.now;
    this.#buckets = new Bounded(o.maxKeys ?? 10_000, (b) => this.#level(b) < this.#limits().burst);
  }

  #level(b: Bucket): number {
    const l = this.#limits();
    return Math.min(l.burst, b.tokens + ((this.#now() - b.at) * l.perMinute) / 60_000);
  }

  take(orgId: string): number | null {
    const l = this.#limits();
    if (l.burst <= 0 || l.perMinute <= 0) {
      return null;
    }
    const held = this.#buckets.get(orgId);
    const tokens = held ? this.#level(held) : l.burst;
    if (tokens < 1) {
      return Math.max(1, Math.ceil(((1 - tokens) * 60) / l.perMinute));
    }
    this.#buckets.set(orgId, { tokens: tokens - 1, at: this.#now() });
    return null;
  }

  get tracked(): number {
    return this.#buckets.size;
  }
}

export function admitWrite(ctx: { writeRates?: WriteRates | undefined }, actor: Actor): void {
  if (actor.kind === "forge") {
    return;
  }
  const wait = ctx.writeRates?.take(actor.orgId) ?? null;
  if (wait !== null) {
    throw rateLimited(wait, `this org is deploying and rebuilding too fast; try again in ${wait}s`);
  }
}
