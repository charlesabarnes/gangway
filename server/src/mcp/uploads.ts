import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import { actorId, type Actor } from "../auth/actor.ts";
import { AppError, conflict, notFound, unprocessable } from "../errors.ts";

const UPLOAD_TTL_MS = 15 * 60_000;
export const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
const MAX_PER_OWNER = 3;
const MAX_PER_ORG = 4;
const MAX_PENDING = 400;
const ID = /^[A-Za-z0-9_-]{43}$/;

type Slot = {
  id: string;
  owner: string;
  orgId: string;
  expiresAt: number;
  state: "waiting" | "receiving" | "received" | "taken";
  bytes: number;
  maxBytes: number;
  sha256: string;
};

export type Issued = { id: string; url: string; expiresAt: number; maxBytes: number };
export type Taken = {
  archive: ReadableStream<Uint8Array>;
  digest: string;
  bytes: number;
  done: () => Promise<void>;
};

export class Uploads {
  readonly #dir: string;
  readonly #url: (id: string) => string;
  readonly #now: () => number;
  readonly #maxBytes: number;
  readonly #admit: (actor: Actor) => void;
  readonly #room: (actor: Actor) => number | undefined;
  readonly #slots = new Map<string, Slot>();

  constructor(o: {
    dir: string;
    url: (id: string) => string;
    now?: () => number;
    maxBytes?: number;
    /** Throws when the actor may not upload at all, such as for a suspended org. */
    admit?: (actor: Actor) => void;
    room?: (actor: Actor) => number | undefined;
  }) {
    this.#dir = o.dir;
    this.#url = o.url;
    this.#now = o.now ?? Date.now;
    this.#maxBytes = o.maxBytes ?? MAX_UPLOAD_BYTES;
    this.#admit = o.admit ?? (() => {});
    this.#room = o.room ?? (() => undefined);
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    for (const f of readdirSync(this.#dir)) {
      rmSync(join(this.#dir, f), { force: true, recursive: true });
    }
  }

  #path(id: string): string {
    return join(this.#dir, `${id}.tar.gz`);
  }

  #sweep(): void {
    const now = this.#now();
    for (const s of this.#slots.values()) {
      if (s.expiresAt <= now && s.state !== "receiving" && s.state !== "taken") {
        this.#slots.delete(s.id);
        rmSync(this.#path(s.id), { force: true });
      }
    }
  }

  issue(actor: Actor): Issued {
    this.#admit(actor);
    this.#sweep();
    const owner = actorId(actor);
    const held = [...this.#slots.values()].filter(
      (s) => s.orgId === actor.orgId && s.state !== "taken",
    );
    if (held.filter((s) => s.owner === owner).length >= MAX_PER_OWNER) {
      throw new AppError(
        "rate_limited",
        `${MAX_PER_OWNER} uploads are already waiting for this credential; use or let them expire (${UPLOAD_TTL_MS / 60_000} min)`,
      );
    }
    if (held.length >= MAX_PER_ORG) {
      throw new AppError(
        "rate_limited",
        `${MAX_PER_ORG} uploads are already waiting for this org; use or let them expire (${UPLOAD_TTL_MS / 60_000} min)`,
      );
    }
    if (this.#slots.size >= MAX_PENDING) {
      throw new AppError(
        "rate_limited",
        "too many uploads are waiting on this server; try again in a few minutes",
      );
    }
    const maxBytes = this.#allowance(actor, held);
    const id = randomBytes(32).toString("base64url");
    const slot: Slot = {
      id,
      owner,
      orgId: actor.orgId,
      expiresAt: this.#now() + UPLOAD_TTL_MS,
      state: "waiting",
      bytes: 0,
      maxBytes,
      sha256: "",
    };
    this.#slots.set(id, slot);
    return { id, url: this.#url(id), expiresAt: slot.expiresAt, maxBytes };
  }

  #allowance(actor: Actor, held: Slot[]): number {
    const room = this.#room(actor);
    if (room === undefined) {
      return this.#maxBytes;
    }
    const reserved = held.reduce((n, s) => n + (s.state === "received" ? s.bytes : s.maxBytes), 0);
    if (room - reserved <= 0) {
      throw conflict(
        "this org's plan has no storage left for another upload; destroy a site, or use the uploads that are waiting or let them expire",
      );
    }
    return Math.min(this.#maxBytes, room - reserved);
  }

  waiting(id: string): boolean {
    const slot = this.#slots.get(id);
    return slot?.state === "waiting" && slot.expiresAt > this.#now();
  }

  async receive(
    id: string,
    body: ReadableStream<Uint8Array> | null,
    declaredLength?: number,
  ): Promise<{ bytes: number; sha256: string }> {
    this.#sweep();
    const slot = ID.test(id) ? this.#slots.get(id) : undefined;
    if (!slot || slot.expiresAt <= this.#now()) {
      throw notFound('no such upload, or it expired; ask deploy for a new one with upload: "new"');
    }
    if (slot.state !== "waiting") {
      throw conflict("this upload URL was already used; ask deploy for a new one");
    }
    if (!body) {
      throw unprocessable("send the tar.gz as the request body");
    }
    if (declaredLength !== undefined && declaredLength > slot.maxBytes) {
      throw new AppError("payload_too_large", `at most ${slot.maxBytes} bytes`);
    }
    slot.state = "receiving";
    const path = this.#path(id);
    const hash = createHash("sha256");
    let bytes = 0;
    const fh = await open(path, "wx", 0o600);
    try {
      for await (const chunk of body) {
        bytes += chunk.byteLength;
        if (bytes > slot.maxBytes) {
          throw new AppError("payload_too_large", `at most ${slot.maxBytes} bytes`);
        }
        hash.update(chunk);
        await fh.write(chunk);
      }
    } catch (e) {
      await fh.close();
      await rm(path, { force: true });
      slot.state = "waiting";
      throw e;
    }
    await fh.close();
    if (bytes === 0) {
      await rm(path, { force: true });
      slot.state = "waiting";
      throw unprocessable("the body was empty; send the tar.gz");
    }
    slot.state = "received";
    slot.bytes = bytes;
    slot.sha256 = hash.digest("hex");
    return { bytes, sha256: slot.sha256 };
  }

  take(id: string, actor: Actor): Taken {
    this.#sweep();
    const slot = ID.test(id) ? this.#slots.get(id) : undefined;
    if (slot?.owner !== actorId(actor)) {
      throw notFound(
        'no such upload for this credential, or it expired; ask for a new one with upload: "new"',
      );
    }
    if (slot.state === "waiting" || slot.state === "receiving") {
      throw conflict(
        `nothing has been sent to this upload yet; PUT the tar.gz to ${this.#url(id)} first`,
      );
    }
    if (slot.state === "taken") {
      throw conflict("this upload was already deployed; ask for a new one");
    }
    slot.state = "taken";
    const path = this.#path(id);
    return {
      archive: Bun.file(path).stream(),
      digest: `sha256:${slot.sha256}`,
      bytes: slot.bytes,
      done: async () => {
        this.#slots.delete(id);
        await rm(path, { force: true });
      },
    };
  }

  get pending(): number {
    return this.#slots.size;
  }
}
