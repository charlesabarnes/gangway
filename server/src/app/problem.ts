import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { ZodError } from "zod";
import type { Actor } from "../auth/actor.ts";
import { AppError, badRequest, type ErrorCode } from "../errors.ts";
import type { Logger } from "../logger.ts";
import { JSON_BODY_BYTES, readCapped } from "../util/body.ts";
import type { AppEnv } from "./env.ts";

const CODE_FOR_STATUS: Record<number, ErrorCode> = {
  400: "bad_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "payload_too_large",
  422: "unprocessable",
  429: "rate_limited",
  502: "bad_gateway",
  503: "unavailable",
  504: "upstream_timeout",
};

export function problemResponse(
  c: Context<AppEnv>,
  err: AppError,
  headers: Record<string, string> = {},
): Response {
  const body = { ...err.toProblem(new URL(c.req.url).pathname), requestId: c.get("requestId") };
  return new Response(JSON.stringify(body), {
    status: err.status,
    headers: { "content-type": "application/problem+json", ...err.headers, ...headers },
  });
}

function toAppError(e: unknown): AppError | null {
  if (e instanceof AppError) {
    return e;
  }
  if (e instanceof ZodError) {
    return new AppError("unprocessable", "request validation failed", {
      issues: e.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }
  if (e instanceof HTTPException) {
    const code = CODE_FOR_STATUS[e.status];
    if (code) {
      return new AppError(code, e.message || code.replaceAll("_", " "));
    }
  }
  return null;
}

export function errorHandler(logger: Logger) {
  return (e: unknown, c: Context<AppEnv>): Response => {
    const known = toAppError(e);
    if (known && known.status < 500) {
      return problemResponse(c, known);
    }
    const signedIn = (c.get("actor") as Actor | undefined) !== undefined;
    logger.error("unhandled request error", {
      requestId: c.get("requestId"),
      method: c.req.method,
      path: new URL(c.req.url).pathname,
      err: e,
    });
    if (known?.tellCaller && signedIn) {
      return problemResponse(c, known);
    }
    const shown = known
      ? new AppError(known.code, known.code.replaceAll("_", " "))
      : new AppError("internal", "internal error");
    return problemResponse(c, shown);
  };
}

export async function readJson(
  c: { req: { raw: Request } },
  max = JSON_BODY_BYTES,
): Promise<unknown> {
  const bytes = await readCapped(c.req.raw, max);
  if (!bytes) {
    throw new AppError("payload_too_large", `the request body is larger than ${max} bytes`);
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw badRequest("the request body is not JSON");
  }
}
