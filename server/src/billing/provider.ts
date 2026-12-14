import {
  BillingOverviewSchema,
  BillingRedirectSchema,
  type BillingOverview,
} from "@gangway/shared/orgs-api";
import type { z } from "zod";
import { AppError, errorMessage } from "../errors.ts";
import type { Logger } from "../logger.ts";

export type BillingDeps = {
  api: () => string;
  token: () => string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  logger?: Logger | undefined;
};

export type PlanChange = { subject: string; plan?: string | undefined; returnUrl: string };

const TIMEOUT_MS = 8_000;
const MAX_REASON = 200;
const DOWN = "the billing service did not answer; try again in a moment";
const GARBLED = "the billing service sent an answer gangway does not understand";

const failed = (message: string) => new AppError("bad_gateway", message);

export const isBillingFailure = (e: unknown): e is AppError =>
  e instanceof AppError && e.code === "bad_gateway";

export class Billing {
  readonly #d: BillingDeps;
  readonly #fetch: NonNullable<BillingDeps["fetch"]>;

  constructor(d: BillingDeps) {
    this.#d = d;
    this.#fetch = d.fetch ?? ((url, init) => fetch(url, init));
  }

  get on(): boolean {
    return this.#d.api() !== "" && this.#d.token() !== "";
  }

  overview(orgId: string, subject: string): Promise<BillingOverview> {
    const query = new URLSearchParams({ subject }).toString();
    return this.#call(orgId, `billing?${query}`, { method: "GET" }, BillingOverviewSchema);
  }

  async planUrl(orgId: string, change: PlanChange): Promise<string> {
    const init = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(change),
    };
    return (await this.#call(orgId, "plan", init, BillingRedirectSchema)).url;
  }

  async #call<S extends z.ZodType>(
    orgId: string,
    path: string,
    init: RequestInit,
    schema: S,
  ): Promise<z.infer<S>> {
    const warn = (reason: string) =>
      this.#d.logger?.warn("billing provider failed", { orgId, reason });
    let res: Response;
    let body: unknown;
    try {
      res = await this.#send(orgId, path, init);
      body = await res.json().catch(() => null);
    } catch (e) {
      warn(this.#clean(errorMessage(e)));
      throw failed(DOWN);
    }
    if (!res.ok) {
      const reason = this.#reason(body);
      warn(`status ${res.status}${reason === null ? "" : `: ${reason}`}`);
      throw failed(
        reason !== null && res.status < 500 ? `the billing service refused that: ${reason}` : DOWN,
      );
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      warn("an answer of the wrong shape");
      throw failed(GARBLED);
    }
    return parsed.data;
  }

  #send(orgId: string, path: string, init: RequestInit): Promise<Response> {
    const base = this.#d.api().replace(/\/+$/, "");
    return this.#fetch(`${base}/orgs/${encodeURIComponent(orgId)}/${path}`, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        accept: "application/json",
        authorization: `Bearer ${this.#d.token()}`,
      },
      redirect: "error",
      signal: AbortSignal.timeout(this.#d.timeoutMs ?? TIMEOUT_MS),
    });
  }

  #reason(body: unknown): string | null {
    const error = (body as { error?: unknown } | null)?.error;
    return typeof error === "string" && error.trim() !== ""
      ? this.#clean(error.trim()).slice(0, MAX_REASON)
      : null;
  }

  #clean(text: string): string {
    const token = this.#d.token();
    return token === "" ? text : text.replaceAll(token, "[redacted]");
  }
}
