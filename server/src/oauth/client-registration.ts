import { randomBytes } from "node:crypto";
import { must } from "@gangway/shared/must";
import type { OAuthClientsRepo } from "../db/repos/oauth-clients.ts";
import {
  ClientMetadataError,
  cleanClientName,
  redirectProblem,
  type ClientMetadata,
  type ClientMetadataStore,
} from "./client-metadata.ts";

/** Every client_id gangway issues starts with this; anything else is a metadata document URL. */
export const REGISTERED_PREFIX = "gwc_";

const MAX_CLIENTS = 5_000;
const UNUSED_FOR_MS = 86_400_000;
const IDLE_FOR_MS = 30 * 86_400_000;
const GRANT_TYPES = ["authorization_code", "refresh_token"];
export type RegistrationErrorCode = "invalid_redirect_uri" | "invalid_client_metadata";

export class RegistrationError extends Error {
  readonly code: RegistrationErrorCode | "temporarily_unavailable";

  constructor(code: RegistrationErrorCode | "temporarily_unavailable", message: string) {
    super(message);
    this.code = code;
  }
}

export type RegistrationResponse = {
  client_id: string;
  client_id_issued_at: number;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: "none";
};

function checkRedirect(raw: unknown): string {
  const problem = redirectProblem(raw);
  if (problem) {
    throw new RegistrationError("invalid_redirect_uri", problem);
  }
  return raw as string;
}

function subsetOf(value: unknown, allowed: readonly string[], field: string): void {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && allowed.includes(v))) {
    throw new RegistrationError(
      "invalid_client_metadata",
      `${field} may only list ${allowed.join(", ")}`,
    );
  }
}

/**
 * Reads an RFC 7591 registration. Only public clients are issued: a client that asks for a
 * secret-based token_endpoint_auth_method is registered as "none" and told so in the answer.
 */
export function parseRegistration(body: unknown): { clientName: string; redirectUris: string[] } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new RegistrationError(
      "invalid_client_metadata",
      "send the client metadata as a JSON object",
    );
  }
  const d = body as Record<string, unknown>;
  const uris = d["redirect_uris"];
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 20) {
    throw new RegistrationError("invalid_redirect_uri", "redirect_uris needs 1 to 20 URLs");
  }
  const redirectUris = [...new Set(uris.map(checkRedirect))];
  subsetOf(d["grant_types"], GRANT_TYPES, "grant_types");
  subsetOf(d["response_types"], ["code"], "response_types");
  const name = typeof d["client_name"] === "string" ? cleanClientName(d["client_name"]) : "";
  return {
    clientName:
      name || new URL(must(redirectUris[0], "a redirect URI")).hostname || "An MCP client",
    redirectUris,
  };
}

export class ClientRegistry {
  readonly #repo: OAuthClientsRepo;
  readonly #now: () => number;
  readonly #max: number;

  constructor(repo: OAuthClientsRepo, now: () => number = Date.now, max = MAX_CLIENTS) {
    this.#repo = repo;
    this.#now = now;
    this.#max = max;
  }

  register(body: unknown): RegistrationResponse {
    const { clientName, redirectUris } = parseRegistration(body);
    const now = this.#now();
    if (this.#repo.count() >= this.#max) {
      this.#repo.purgeUnused(now - UNUSED_FOR_MS);
      this.#repo.purgeIdle(now - IDLE_FOR_MS);
      if (this.#repo.count() >= this.#max && !this.#repo.evictOldestUnused()) {
        throw new RegistrationError(
          "temporarily_unavailable",
          "too many registered clients; try again later",
        );
      }
    }
    const id = `${REGISTERED_PREFIX}${randomBytes(24).toString("base64url")}`;
    this.#repo.create({ id, clientName, redirectUris, createdAt: now });
    return {
      client_id: id,
      client_id_issued_at: Math.floor(now / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: GRANT_TYPES,
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  get(clientId: string): ClientMetadata {
    const c = this.#repo.get(clientId);
    if (!c) {
      throw new ClientMetadataError("no client is registered with that client_id");
    }
    return {
      clientId: c.id,
      clientName: c.clientName,
      redirectUris: c.redirectUris,
      registered: true,
    };
  }

  approved(clientId: string): boolean {
    return this.#repo.touch(clientId, this.#now());
  }

  purgeUnused(): number {
    return this.#repo.purgeUnused(this.#now() - UNUSED_FOR_MS);
  }
}

/** Finds a client by either route: a gwc_ id this server issued, or a metadata document URL. */
export function clientResolver(
  registry: ClientRegistry,
  documents: Pick<ClientMetadataStore, "get">,
): Pick<ClientMetadataStore, "get"> {
  return {
    get: async (clientId) =>
      clientId.startsWith(REGISTERED_PREFIX) ? registry.get(clientId) : documents.get(clientId),
  };
}
