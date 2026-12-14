import type { Context, Hono } from "hono";
import { BillingPlanSchema } from "@gangway/shared/orgs-api";
import type { Actor } from "../../auth/actor.ts";
import { isBillingFailure, type Billing } from "../../billing/provider.ts";
import { conflict, notFound } from "../../errors.ts";
import type { AppEnv } from "../env.ts";
import { requirePermission } from "../middleware/auth.ts";
import { problemResponse, readJson } from "../problem.ts";

export type OrgBillingRouteDeps = {
  billing: Pick<Billing, "on" | "overview" | "planUrl">;
  subjectOf: (userId: string) => string | undefined;
  appOrigin: () => string;
};

const NO_IDENTITY =
  "the plan is managed by a person signed in through this server's sign-in provider; sign in that way and try again";

function subjectFor(d: OrgBillingRouteDeps, actor: Actor): string {
  if (!d.billing.on) {
    throw notFound("billing is not set up on this server");
  }
  const subject = actor.kind === "user" ? d.subjectOf(actor.userId) : undefined;
  if (subject === undefined) {
    throw conflict(NO_IDENTITY);
  }
  return subject;
}

async function answer(c: Context<AppEnv>, ask: () => Promise<object>): Promise<Response> {
  c.header("cache-control", "no-store");
  try {
    return c.json(await ask());
  } catch (e) {
    if (isBillingFailure(e)) {
      return problemResponse(c, e, { "cache-control": "no-store" });
    }
    throw e;
  }
}

export function orgBillingRoutes(api: Hono<AppEnv>, d: OrgBillingRouteDeps): void {
  api.get("/org/billing", requirePermission("org.billing"), (c) => {
    const actor = c.get("actor");
    const subject = subjectFor(d, actor);
    return answer(c, () => d.billing.overview(actor.orgId, subject));
  });

  api.post("/org/billing/plan", requirePermission("org.billing"), async (c) => {
    const actor = c.get("actor");
    const { plan } = BillingPlanSchema.parse(await readJson(c));
    const subject = subjectFor(d, actor);
    const returnUrl = `${d.appOrigin()}/org?billing=done`;
    return answer(c, async () => ({
      url: await d.billing.planUrl(actor.orgId, { subject, plan, returnUrl }),
    }));
  });
}
