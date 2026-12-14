import { must } from "@gangway/shared/must";
import { unmap } from "../net/trusted-proxy.ts";

export type LimiterOptions = {
  ipMax?: number;
  ipWindowMs?: number;
  emailFree?: number;
  emailBaseLockMs?: number;
  emailMaxLockMs?: number;
  forgetAfterMs?: number;
  maxKeys?: number;
};

export type LimiterVerdict =
  { ok: true } | { ok: false; retryAfterSec: number; reason: "ip" | "email" };

type EmailState = { failures: number; lockedUntil: number; lastFailure: number };

const MIN = 60_000;

// IPv6 is keyed by /64, since keying the full address hands an attacker 2^64 fresh counters.
export function sourceKey(raw: string): string {
  const ip = unmap(raw);
  if (!ip.includes(":")) {
    return ip;
  }
  const [head = "", tail = ""] = must(ip.toLowerCase().split("%")[0], "an address").split("::");
  const h = head === "" ? [] : head.split(":");
  const t = tail === "" ? [] : tail.split(":");
  const groups = ip.includes("::")
    ? [...h, ...new Array<string>(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t]
    : h;
  const [hi, lo] = [parseInt(groups[6] ?? "", 16), parseInt(groups[7] ?? "", 16)];
  if (groups.length === 8 && groups[5] === "ffff" && groups.slice(0, 5).every((g) => +g === 0)) {
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

/** At most `max` events per source in any `windowMs`; sources kept in a Bounded map. */
export class WindowLimiter {
  readonly #max: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #hits: Bounded<number[]>;
  constructor(o: { max: number; windowMs: number; now?: () => number; maxKeys?: number }) {
    this.#max = o.max;
    this.#windowMs = o.windowMs;
    this.#now = o.now ?? Date.now;
    this.#hits = new Bounded(o.maxKeys ?? 10_000);
  }
  allow(ip: string): boolean {
    const key = sourceKey(ip);
    const now = this.#now();
    const recent = (this.#hits.get(key) ?? []).filter((t) => now - t < this.#windowMs);
    const ok = recent.length < this.#max;
    this.#hits.set(key, ok ? [...recent, now] : recent);
    return ok;
  }
}

/** A map that forgets its oldest key past max, so an attacker cannot grow it without bound. */
export class Bounded<V> {
  readonly #max: number;
  readonly #map = new Map<string, V>();
  readonly #keep: (v: V) => boolean;
  constructor(max: number, keep: (v: V) => boolean = () => false) {
    this.#max = max;
    this.#keep = keep;
  }
  get(k: string): V | undefined {
    return this.#map.get(k);
  }
  set(k: string, v: V): void {
    this.#map.delete(k);
    this.#map.set(k, v);
    if (this.#map.size <= this.#max) {
      return;
    }
    const hard = this.#map.size > this.#max * 2;
    for (const [key, value] of this.#map) {
      if (key !== k && (hard || !this.#keep(value))) {
        this.#map.delete(key);
        return;
      }
    }
  }
  delete(k: string): void {
    this.#map.delete(k);
  }
  get size(): number {
    return this.#map.size;
  }
}

export class FailureCeiling {
  readonly #max: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #failures: Bounded<number[]>;

  constructor(o: { max: number; windowMs: number; now?: () => number; maxKeys?: number }) {
    this.#max = o.max;
    this.#windowMs = o.windowMs;
    this.#now = o.now ?? Date.now;
    this.#failures = new Bounded(o.maxKeys ?? 10_000, (f) => f.length >= this.#max);
  }

  #recent(key: string, now: number): number[] {
    return (this.#failures.get(key) ?? []).filter((t) => t > now - this.#windowMs);
  }

  retryAfterSec(key: string): number | null {
    const now = this.#now();
    const recent = this.#recent(key, now);
    if (recent.length < this.#max) {
      return null;
    }
    return Math.max(1, Math.ceil(((recent[0] ?? now) + this.#windowMs - now) / 1000));
  }

  fail(key: string): void {
    const now = this.#now();
    this.#failures.set(key, [...this.#recent(key, now), now].slice(-this.#max));
  }
}

export class LoginLimiter {
  readonly #o: Required<LimiterOptions>;
  readonly #now: () => number;
  readonly #ips: Bounded<number[]>;
  readonly #emails: Bounded<EmailState>;

  constructor(o: LimiterOptions = {}, now: () => number = Date.now) {
    this.#o = {
      ipMax: o.ipMax ?? 10,
      ipWindowMs: o.ipWindowMs ?? 15 * MIN,
      emailFree: o.emailFree ?? 5,
      emailBaseLockMs: o.emailBaseLockMs ?? MIN,
      emailMaxLockMs: o.emailMaxLockMs ?? 15 * MIN,
      forgetAfterMs: o.forgetAfterMs ?? 60 * MIN,
      maxKeys: o.maxKeys ?? 10_000,
    };
    this.#now = now;
    // Separate bounds, so spraying many addresses cannot evict an account's lock.
    this.#ips = new Bounded(this.#o.maxKeys);
    this.#emails = new Bounded(this.#o.maxKeys, (e) => e.lockedUntil > this.#now());
  }

  #recent(ip: string, now: number): number[] {
    return (this.#ips.get(sourceKey(ip)) ?? []).filter((t) => t > now - this.#o.ipWindowMs);
  }

  check(ip: string, email: string): LimiterVerdict {
    const now = this.#now();
    const sec = (until: number) => Math.max(1, Math.ceil((until - now) / 1000));

    const e = this.#emails.get(email);
    if (e && e.lockedUntil > now) {
      return { ok: false, retryAfterSec: sec(e.lockedUntil), reason: "email" };
    }

    const recent = this.#recent(ip, now);
    if (recent.length >= this.#o.ipMax) {
      const oldest = recent[0] ?? now;
      return { ok: false, retryAfterSec: sec(oldest + this.#o.ipWindowMs), reason: "ip" };
    }
    return { ok: true };
  }

  fail(ip: string, email: string): void {
    const now = this.#now();
    this.#ips.set(sourceKey(ip), [...this.#recent(ip, now), now].slice(-this.#o.ipMax));

    const prev = this.#emails.get(email);
    const failures =
      (prev && prev.lastFailure > now - this.#o.forgetAfterMs ? prev.failures : 0) + 1;
    const over = failures - this.#o.emailFree;
    const lock =
      over < 0 ? 0 : Math.min(this.#o.emailMaxLockMs, this.#o.emailBaseLockMs * 2 ** over);
    this.#emails.set(email, { failures, lockedUntil: now + lock, lastFailure: now });
  }

  // Clearing the source too would let one valid login reset its counter between guesses at another account.
  succeed(email: string): void {
    this.#emails.delete(email);
  }

  get trackedKeys(): { ips: number; emails: number } {
    return { ips: this.#ips.size, emails: this.#emails.size };
  }
}
