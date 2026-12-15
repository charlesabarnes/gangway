import type { Hono } from "hono";
import {
  OrgCreateSchema,
  OrgLimitsChangeSchema,
  type OrgLimitsChange,
  SuspendSchema,
  TakedownSchema,
  type OperatorMember,
  type OperatorPreview,
  type OrgUsage,
} from "@gangway/shared/orgs-api";
import { actorId } from "../../auth/actor.ts";
import type { UserIdentitiesRepo } from "../../db/repos/user-identities.ts";
import type { UsersRepo } from "../../db/repos/users.ts";
import { badRequest, notFound, unprocessable } from "../../errors.ts";
import type { PreviewContext } from "../../previews/context.ts";
import { deleteOrg } from "../../tenancy/delete-org.ts";
import { deletePerson, type DeletePersonDeps } from "../../tenancy/delete-person.ts";
import { holdToLimits } from "../../tenancy/hold.ts";
import { lockPerson } from "../../tenancy/lock-person.ts";
import { changedAcrossOrgs } from "../../tenancy/operator-previews.ts";
import { createOrg, type OrgDeps } from "../../tenancy/orgs.ts";
import {
  liftTakedown,
  resumeOrg,
  suspendOrg,
  takeDown,
  type SuspendDeps,
} from "../../tenancy/suspend.ts";
import type { AppEnv } from "../env.ts";
import { readJson } from "../problem.ts";
import { requirePermission } from "../middleware/auth.ts";
import type { HostRouteDeps } from "./hosts.ts";
import { operatorHostRoutes } from "./operator-hosts.ts";

export type OperatorDeps = OrgDeps &
  Omit<SuspendDeps, "orgs" | "audit"> &
  Omit<DeletePersonDeps, "permissions"> &
  Pick<HostRouteDeps, "hosts" | "previews"> & {
    users: UsersRepo;
    identities: UserIdentitiesRepo;
    usage: (orgId: string) => OrgUsage;
    watermarkOff?: ((orgId: string) => void) | undefined;
  };

function changeLimits(d: OperatorDeps, orgId: string, req: OrgLimitsChange, by: string) {
  const before = d.orgs.limitsOf(orgId) ?? null;
  const label = req.planLabel === undefined ? (before?.planLabel ?? null) : req.planLabel;
  d.orgs.setLimits(orgId, label, req.limits, by);
  if (before?.limits.removeWatermark === false && req.limits.removeWatermark !== false) {
    d.watermarkOff?.(orgId);
  }
  return { before, after: d.orgs.limitsOf(orgId) ?? null };
}

const sinceOf = (raw: string | undefined): number | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  const since = Number(raw);
  if (!Number.isSafeInteger(since) || since < 0) {
    throw badRequest("changedSince is a time in milliseconds since 1970", { changedSince: raw });
  }
  return since;
};

/** The server's operator acting on orgs by id: never a tenant's route. */
// A plan cannot name a domain into being: the name would be dropped without a word.
function served<T extends { limits: { previewDomain?: string | undefined } }>(
  ctx: PreviewContext,
  req: T,
): T {
  const named = req.limits.previewDomain;
  const names = ctx.domains?.pinned() ?? [ctx.previewDomain()];
  if (named !== undefined && !names.includes(named)) {
    throw unprocessable(
      `previewDomain "${named}" is not a domain this server names previews under; it has ${names.join(", ")}`,
      { previewDomain: named, options: names },
    );
  }
  return req;
}

function personRoutes(api: Hono<AppEnv>, d: OperatorDeps): void {
  // What billing calls when someone closes their account; a second call finds nobody.
  api.delete("/operator/users/:id", requirePermission("instance.orgs"), async (c) =>
    c.json(await deletePerson(d, c.get("actor"), c.req.param("id"))),
  );

  api.post("/operator/users/:id/lock", requirePermission("instance.orgs"), (c) =>
    c.json(lockPerson(d, c.get("actor"), c.req.param("id"), true)),
  );

  api.post("/operator/users/:id/unlock", requirePermission("instance.orgs"), (c) =>
    c.json(lockPerson(d, c.get("actor"), c.req.param("id"), false)),
  );

  api.delete("/operator/orgs/:id", requirePermission("instance.orgs"), async (c) =>
    c.json(await deleteOrg(d, c.get("actor"), c.req.param("id"))),
  );
}

export function operatorRoutes(api: Hono<AppEnv>, d: OperatorDeps): void {
  orgAndPreviewRoutes(api, d);
  personRoutes(api, d);
  operatorHostRoutes(api, d);
}

function orgAndPreviewRoutes(api: Hono<AppEnv>, d: OperatorDeps): void {
  // With changedSince, only the orgs whose people or state changed after it: what seat billing reads.
  api.get("/operator/orgs", requirePermission("instance.orgs"), (c) =>
    c.json({ orgs: d.orgs.seats(sinceOf(c.req.query("changedSince"))) }),
  );

  api.post("/operator/orgs", requirePermission("instance.orgs"), async (c) => {
    const req = OrgCreateSchema.parse(await readJson(c));
    return c.json({ org: createOrg(d, c.get("actor"), req) }, 201);
  });

  const orgOf = (id: string) => {
    const org = d.orgs.get(id);
    if (!org) {
      throw notFound(`no such org: ${id}`);
    }
    return org;
  };

  api.get("/operator/orgs/:id", requirePermission("instance.orgs"), (c) => {
    const org = orgOf(c.req.param("id"));
    return c.json({ org, limits: d.orgs.limitsOf(org.id) ?? null, usage: d.usage(org.id) });
  });

  api.get("/operator/orgs/:id/members", requirePermission("instance.orgs"), (c) => {
    const org = orgOf(c.req.param("id"));
    const identities = d.identities.inOrg(org.id);
    const members: OperatorMember[] = d.users
      .membersOf(org.id)
      .map((m) => ({ ...m, identities: identities.get(m.id) ?? [] }));
    return c.json({ members });
  });

  // What a billing system calls when a plan changes; the same call twice changes nothing more.
  api.put("/operator/orgs/:id/limits", requirePermission("instance.orgs"), async (c) => {
    const org = orgOf(c.req.param("id"));
    const req = served(d.ctx, OrgLimitsChangeSchema.parse(await readJson(c)));
    const actor = c.get("actor");
    const { before, after } = changeLimits(d, org.id, req, actorId(actor));
    d.audit.record(actor, "org.limits", org.id, { old: before, new: after });
    return c.json({ org, limits: after, ...(await holdToLimits(d.ctx, org.id)) });
  });

  // Who a provider's subject is here and the orgs they are in: how billing finds the org to charge.
  api.get("/operator/memberships", requirePermission("instance.orgs"), (c) => {
    const issuer = c.req.query("issuer");
    const subject = c.req.query("subject");
    if (!issuer || !subject) {
      throw badRequest("name the identity provider's issuer and the person's subject there");
    }
    const userId = d.identities.userFor(issuer, subject) ?? null;
    return c.json({ userId, memberships: userId === null ? [] : d.users.memberships(userId) });
  });

  api.post("/operator/orgs/:id/suspend", requirePermission("instance.orgs"), async (c) => {
    const { reason } = SuspendSchema.parse(await readJson(c));
    return c.json(await suspendOrg(d, c.get("actor"), c.req.param("id"), reason));
  });

  api.post("/operator/orgs/:id/resume", requirePermission("instance.orgs"), (c) =>
    c.json({ org: resumeOrg(d, c.get("actor"), c.req.param("id")) }),
  );

  api.post("/operator/previews/:id/takedown", requirePermission("instance.orgs"), async (c) => {
    const how = TakedownSchema.parse(await readJson(c));
    return c.json(await takeDown(d, c.get("actor"), c.req.param("id"), how));
  });

  // Every org's previews changed since a point, for a scan that pages with the last one it read.
  api.get("/operator/previews", requirePermission("instance.orgs"), (c) => {
    const limit = Number(c.req.query("limit") ?? 200);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw badRequest("limit is a whole number from 1 to 500");
    }
    const since = sinceOf(c.req.query("changedSince")) ?? 0;
    const afterId = c.req.query("after") ?? "";
    const previews: OperatorPreview[] = changedAcrossOrgs(d.db, { since, afterId, limit }).map(
      (r) => ({
        ...r,
        hostnames: d.ctx.table.forPreview(r.id).map((e) => e.hostname),
      }),
    );
    return c.json({ previews });
  });

  api.get("/operator/takedowns", requirePermission("instance.orgs"), (c) =>
    c.json({ takedowns: d.takedowns.list() }),
  );

  api.delete("/operator/takedowns/:hostname", requirePermission("instance.orgs"), (c) =>
    c.json({ takedown: liftTakedown(d, c.get("actor"), c.req.param("hostname")) }),
  );
}
