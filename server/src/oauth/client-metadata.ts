import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { must } from "@gangway/shared/must";
import { SingleFlight } from "../util/async.ts";

export type ClientMetadata = {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  /** Registered at /oauth/register rather than published at a URL, so its name is its own claim. */
  registered?: boolean;
};

export class ClientMetadataError extends Error {}

const MAX_BYTES = 64 * 1024;
const TIMEOUT_MS = 5_000;
const MIN_TTL_MS = 5 * 60_000;
const MAX_TTL_MS = 24 * 3_600_000;
const MAX_CACHE = 500;

// Schemes a redirect may never use, whatever the client says; a private-use scheme such as
// cursor:// or a reverse-domain one is fine (RFC 8252 §7.1).
const BLOCKED_SCHEMES = new Set([
  "javascript:",
  "data:",
  "file:",
  "vbscript:",
  "about:",
  "blob:",
  "ftp:",
  "ws:",
  "wss:",
]);

export function redirectProblem(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) {
    return "each redirect_uri is a string URL";
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `${raw} is not an absolute URL`;
  }
  if (u.hash) {
    return `${raw} has a fragment`;
  }
  if (BLOCKED_SCHEMES.has(u.protocol)) {
    return `${u.protocol} redirects are refused`;
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol === "http:" && !loopback) {
    return `${raw}: plain http is only for localhost, 127.0.0.1 or [::1]`;
  }
  return null;
}

const PRIVATE = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8], // NOSONAR a special-use range this blocks
  ["100.64.0.0", 10], // NOSONAR a special-use range this blocks
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // NOSONAR a special-use range this blocks
  ["172.16.0.0", 12], // NOSONAR a special-use range this blocks
  ["192.0.0.0", 24], // NOSONAR a special-use range this blocks
  ["192.0.2.0", 24],
  ["192.168.0.0", 16], // NOSONAR a special-use range this blocks
  ["198.18.0.0", 15], // NOSONAR a special-use range this blocks
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // NOSONAR a special-use range this blocks
  ["240.0.0.0", 4], // NOSONAR a special-use range this blocks
] as const) {
  PRIVATE.addSubnet(net, bits, "ipv4");
}
for (const [net, bits] of [
  // Not ::ffff:0:0/96, which BlockList matches against every IPv4 address; mapped addresses are unwrapped below.
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96], // NOSONAR a special-use range this blocks
  ["100::", 64], // NOSONAR a special-use range this blocks
  ["2001:db8::", 32],
  ["fc00::", 7], // NOSONAR a special-use range this blocks
  ["fe80::", 10], // NOSONAR a special-use range this blocks
  ["ff00::", 8], // NOSONAR a special-use range this blocks
] as const) {
  PRIVATE.addSubnet(net, bits, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) {
    return false;
  }
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) {
    return !PRIVATE.check(must(mapped[1], "a mapped IPv4 address"), "ipv4");
  }
  return !PRIVATE.check(address, family === 6 ? "ipv6" : "ipv4");
}

export function checkClientIdUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ClientMetadataError("client_id is not a URL");
  }
  if (u.protocol !== "https:") {
    throw new ClientMetadataError("client_id must be an https URL");
  }
  if (u.port !== "" && u.port !== "443") {
    throw new ClientMetadataError("client_id must use the default https port");
  }
  if (u.username || u.password) {
    throw new ClientMetadataError("client_id must not carry credentials");
  }
  if (u.hash) {
    throw new ClientMetadataError("client_id must not have a fragment");
  }
  if (u.pathname === "/" || u.pathname === "") {
    throw new ClientMetadataError("client_id must have a path");
  }
  if (u.href !== raw) {
    throw new ClientMetadataError("client_id must be a normalized URL");
  }
  if (isIP(u.hostname.replace(/^\[|\]$/g, "")) !== 0) {
    throw new ClientMetadataError("client_id must name a host, not an address");
  }
  return u;
}

// Checked at connect time so DNS rebinding cannot reach private addresses.
const safeLookup: typeof dnsLookup = ((
  hostname: string,
  options: unknown,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number,
  ) => void,
) => {
  dnsLookup(hostname, { all: true }, (err, addresses) => {
    if (err) {
      callback(err, "", 0);
      return;
    }
    const list = addresses;
    const [first] = list;
    const bad = list.find((a) => !isPublicAddress(a.address));
    if (!first || bad) {
      callback(
        Object.assign(new Error("refusing to fetch client metadata from a non-public address"), {
          code: "EACCES",
        }),
        "",
        0,
      );
      return;
    }
    const wantsAll =
      typeof options === "object" &&
      options !== null &&
      (options as { all?: boolean }).all === true;
    if (wantsAll) {
      callback(null, list);
      return;
    }
    callback(null, first.address, first.family);
  });
}) as typeof dnsLookup;

export type Fetched = { status: number; contentType: string; cacheControl: string; body: string };
export type DocumentFetcher = (url: URL) => Promise<Fetched>;

export const fetchDocument: DocumentFetcher = (url) =>
  new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: "GET",
        lookup: safeLookup,
        timeout: TIMEOUT_MS,
        headers: { accept: "application/json", "user-agent": "gangway (OAuth client metadata)" },
      },
      (res) => {
        let size = 0;
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > MAX_BYTES) {
            req.destroy(new ClientMetadataError("client metadata document is larger than 64 KiB"));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            contentType: String(res.headers["content-type"] ?? ""),
            cacheControl: String(res.headers["cache-control"] ?? ""),
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    const tooSlow = () =>
      req.destroy(new ClientMetadataError("client metadata document took longer than 5 s"));
    const deadline = setTimeout(tooSlow, TIMEOUT_MS);
    req.on("timeout", tooSlow);
    req.on("close", () => {
      clearTimeout(deadline);
    });
    req.on("error", reject);
    req.end();
  });

function ttlOf(cacheControl: string): number {
  const cc = cacheControl.toLowerCase();
  if (/\bno-store\b|\bno-cache\b/.test(cc)) {
    return MIN_TTL_MS;
  }
  const m = /\bmax-age=(\d+)/.exec(cc);
  const ms = m ? Number(m[1]) * 1000 : MIN_TTL_MS;
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, ms));
}

export function parseDocument(url: string, f: Fetched): ClientMetadata {
  if (f.status !== 200) {
    throw new ClientMetadataError(`client metadata document answered ${f.status}`);
  }
  if (!/^application\/(?:[\w.+-]*\+)?json\b/i.test(f.contentType)) {
    throw new ClientMetadataError("client metadata document is not JSON");
  }
  let doc: unknown;
  try {
    doc = JSON.parse(f.body);
  } catch {
    throw new ClientMetadataError("client metadata document is not valid JSON");
  }
  if (!doc || typeof doc !== "object") {
    throw new ClientMetadataError("client metadata document is not an object");
  }
  const d = doc as Record<string, unknown>;
  if (d["client_id"] !== url) {
    throw new ClientMetadataError("client metadata document's client_id does not match its URL");
  }
  const uris = d["redirect_uris"];
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 20) {
    throw new ClientMetadataError("client metadata document has no usable redirect_uris");
  }
  const problem = uris.map(redirectProblem).find((p) => p !== null);
  if (problem) {
    throw new ClientMetadataError(
      `client metadata document has a redirect_uri that is refused: ${problem}`,
    );
  }
  const method = d["token_endpoint_auth_method"];
  // ChatGPT declares private_key_jwt but also lists "none" here, so it can still act as a public client.
  const alsoPublic =
    Array.isArray(d["token_endpoint_auth_methods_supported"]) &&
    d["token_endpoint_auth_methods_supported"].includes("none");
  if (method !== undefined && method !== "none" && !alsoPublic) {
    throw new ClientMetadataError(
      `token_endpoint_auth_method ${JSON.stringify(method)} is not supported; gangway serves public clients only`,
    );
  }
  const clientName =
    (typeof d["client_name"] === "string" ? cleanClientName(d["client_name"]) : "") ||
    new URL(url).hostname;
  return { clientId: url, clientName, redirectUris: uris as string[] };
}

/** A client's own name, without control or direction-changing characters, at most 80 long. */
export function cleanClientName(raw: string): string {
  return raw
    .trim()
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .slice(0, 80);
}

export class ClientMetadataStore {
  readonly #fetch: DocumentFetcher;
  readonly #now: () => number;
  readonly #cache = new Map<string, { doc: ClientMetadata; until: number }>();
  readonly #flight = new SingleFlight<ClientMetadata>();

  constructor(o: { fetch?: DocumentFetcher; now?: () => number } = {}) {
    this.#fetch = o.fetch ?? fetchDocument;
    this.#now = o.now ?? Date.now;
  }

  async get(clientId: string): Promise<ClientMetadata> {
    const url = checkClientIdUrl(clientId);
    const hit = this.#cache.get(clientId);
    if (hit && hit.until > this.#now()) {
      return hit.doc;
    }
    return this.#flight.run(clientId, async () => {
      let fetched: Fetched;
      try {
        fetched = await this.#fetch(url);
      } catch (err) {
        throw err instanceof ClientMetadataError
          ? err
          : new ClientMetadataError(
              `could not fetch the client metadata document: ${(err as Error).message}`,
            );
      }
      const doc = parseDocument(clientId, fetched);
      const oldest = this.#cache.keys().next();
      if (this.#cache.size >= MAX_CACHE && !oldest.done) {
        this.#cache.delete(oldest.value);
      }
      this.#cache.set(clientId, { doc, until: this.#now() + ttlOf(fetched.cacheControl) });
      return doc;
    });
  }
}

export function redirectAllowed(requested: string, registered: readonly string[]): boolean {
  if (registered.includes(requested)) {
    return true;
  }
  let r: URL;
  try {
    r = new URL(requested);
  } catch {
    return false;
  }
  const loopback = (u: URL) =>
    u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (!loopback(r)) {
    return false;
  }
  return registered.some((raw) => {
    try {
      const g = new URL(raw);
      return (
        loopback(g) &&
        g.hostname === r.hostname &&
        g.pathname === r.pathname &&
        g.search === r.search
      );
    } catch {
      return false;
    }
  });
}
