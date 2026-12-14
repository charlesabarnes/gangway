// A one-use URL an agent PUTs a dotenv file to, so secret values reach gangway without passing
// through the agent's conversation. Held in memory only, never on disk, and gone once used.
import { randomBytes } from "node:crypto";
import { must } from "@gangway/shared/must";
import { actorId, type Actor } from "../auth/actor.ts";
import { AppError, conflict, notFound, unprocessable } from "../errors.ts";
import { ENV_NAME_RE } from "../secrets/secrets.ts";
import { compareCodeUnits } from "../util/compare.ts";

const TTL_MS = 10 * 60_000;
export const MAX_SECRET_UPLOAD_BYTES = 64 * 1024;
const MAX_PER_OWNER = 3;
const MAX_PER_ORG = 5;
const MAX_PENDING = 500;
const ID = /^[A-Za-z0-9_-]{43}$/;
const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t" };

type Slot = {
  owner: string;
  orgId: string;
  expiresAt: number;
  values: Record<string, string> | null;
};

export type SecretUploadIssued = { id: string; url: string; expiresAt: number };

/** KEY=value lines; `export`, comments, blank lines and single or double quotes as in .env. */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  // A while, not a for: a quoted value moves i on to the line it closes on.
  let i = -1;
  while (++i < lines.length) {
    const line = must(lines[i], "a line").trim();
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    const m = /^(?:export\s+)?([^=\s]+)\s*=\s*(\S.*)?$/.exec(line);
    if (!m) {
      throw unprocessable(`line ${i + 1} is not NAME=value`);
    }
    const name = must(m[1], "a variable name");
    if (!ENV_NAME_RE.test(name)) {
      throw unprocessable(`line ${i + 1}: "${name}" is not a valid environment variable name`);
    }
    const value = m[2] ?? "";
    const q = value[0];
    if (q === '"' || q === "'") {
      // A quoted value may run over several lines, up to its closing quote.
      const quoted = readQuoted(lines, i, value.slice(1), q);
      i = quoted.last;
      out[name] = quoted.value;
    } else {
      out[name] = value.replace(/\s#.*$/, "").trim();
    }
  }
  return out;
}

/** The value after an opening quote on lines[i], up to its closing quote; and the line it ends on. */
function readQuoted(
  lines: string[],
  i: number,
  first: string,
  q: string,
): { value: string; last: number } {
  let body = first;
  let last = i;
  while (!endsQuoted(body, q) && last + 1 < lines.length) {
    body += `\n${lines[++last]}`;
  }
  if (!endsQuoted(body, q)) {
    throw unprocessable(`line ${last + 1}: the ${q} quote is not closed`);
  }
  body = body.trimEnd().slice(0, -1);
  const value =
    q === '"' ? body.replace(/\\(["\\nrt$])/g, (_, c: string) => ESCAPES[c] ?? c) : body;
  return { value, last };
}

function endsQuoted(body: string, q: string): boolean {
  const t = body.trimEnd();
  if (!t.endsWith(q)) {
    return false;
  }
  let backslashes = 0;
  for (let j = t.length - 2; j >= 0 && t[j] === "\\"; j--) {
    backslashes++;
  }
  return q === "'" || backslashes % 2 === 0;
}

export class SecretUploads {
  readonly #url: (id: string) => string;
  readonly #now: () => number;
  readonly #slots = new Map<string, Slot>();

  constructor(o: { url: (id: string) => string; now?: () => number }) {
    this.#url = o.url;
    this.#now = o.now ?? Date.now;
  }

  #sweep(): void {
    const now = this.#now();
    for (const [id, s] of this.#slots) {
      if (s.expiresAt <= now) {
        this.#slots.delete(id);
      }
    }
  }

  issue(actor: Actor): SecretUploadIssued {
    this.#sweep();
    const owner = actorId(actor);
    const held = [...this.#slots.values()].filter((s) => s.orgId === actor.orgId);
    if (held.filter((s) => s.owner === owner).length >= MAX_PER_OWNER) {
      throw new AppError(
        "rate_limited",
        `${MAX_PER_OWNER} secret uploads are already waiting for this credential; use them or let them expire`,
      );
    }
    if (held.length >= MAX_PER_ORG) {
      throw new AppError(
        "rate_limited",
        `${MAX_PER_ORG} secret uploads are already waiting for this org; use them or let them expire`,
      );
    }
    if (this.#slots.size >= MAX_PENDING) {
      throw new AppError("rate_limited", "too many secret uploads are waiting; try again soon");
    }
    const id = randomBytes(32).toString("base64url");
    const expiresAt = this.#now() + TTL_MS;
    this.#slots.set(id, { owner, orgId: actor.orgId, expiresAt, values: null });
    return { id, url: this.#url(id), expiresAt };
  }

  /** Parses the body at once; only the names are ever answered. */
  async receive(id: string, body: ReadableStream<Uint8Array> | null): Promise<string[]> {
    this.#sweep();
    const slot = ID.test(id) ? this.#slots.get(id) : undefined;
    if (!slot) {
      throw notFound('no such secret upload, or it expired; ask for a new one with upload: "new"');
    }
    if (slot.values !== null) {
      throw conflict("this secret upload was already used");
    }
    if (!body) {
      throw unprocessable("send the dotenv file as the request body");
    }
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of body) {
      bytes += chunk.byteLength;
      if (bytes > MAX_SECRET_UPLOAD_BYTES) {
        throw new AppError("payload_too_large", `at most ${MAX_SECRET_UPLOAD_BYTES} bytes`);
      }
      chunks.push(chunk);
    }
    const values = parseDotenv(Buffer.concat(chunks).toString("utf8"));
    if (Object.keys(values).length === 0) {
      throw unprocessable("the file holds no NAME=value lines");
    }
    slot.values = values;
    return Object.keys(values).sort(compareCodeUnits);
  }

  /** The values, once: the slot is gone after this. */
  take(id: string, actor: Actor): Record<string, string> {
    this.#sweep();
    const slot = ID.test(id) ? this.#slots.get(id) : undefined;
    if (slot?.owner !== actorId(actor)) {
      throw notFound("no such secret upload for this credential, or it expired; ask for a new one");
    }
    if (slot.values === null) {
      throw conflict(`nothing has been sent yet; PUT the file to ${this.#url(id)} first`);
    }
    this.#slots.delete(id);
    return slot.values;
  }
}
