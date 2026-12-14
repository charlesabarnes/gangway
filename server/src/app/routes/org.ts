import type { Hono } from "hono";
import { servedByGangway, type Preview, type PreviewState } from "@gangway/shared/domain";
import type { OrgOverview, OrgUsage } from "@gangway/shared/orgs-api";
import type { OrgsRepo } from "../../db/repos/orgs.ts";
import type { UsersRepo } from "../../db/repos/users.ts";
import { can } from "../../auth/actor.ts";
import { notFound } from "../../errors.ts";
import { withOrg } from "../../tenancy/scope.ts";
import type { AppEnv } from "../env.ts";
import { requirePermission } from "../middleware/auth.ts";

export type OrgRouteDeps = {
  orgs: Pick<OrgsRepo, "get" | "limitsOf">;
  users: Pick<UsersRepo, "membersOf" | "memberCount">;
  previews: { list(f: { state: PreviewState[] }): Preview[] };
  bytesUsed: (orgId: string) => number;
  buildMsUsed: (orgId: string) => number;
  billingUrl: () => string;
  billingOn: () => boolean;
};

const LIVE: PreviewState[] = ["building", "starting", "awake", "asleep"];
const AWAKE = new Set<PreviewState>(["starting", "awake"]);

/** Read inside the org's own scope, so the operator asking from the home org sees this org's previews. */
export function usageOf(d: OrgRouteDeps, orgId: string): OrgUsage {
  const live = withOrg(orgId, () => d.previews.list({ state: LIVE }));
  const sites = live.filter(servedByGangway).length;
  return {
    sites,
    apps: live.length - sites,
    awake: live.filter((p) => !servedByGangway(p) && AWAKE.has(p.state)).length,
    storageBytes: d.bytesUsed(orgId),
    members: d.users.memberCount(orgId),
    buildMinutes: Math.ceil(d.buildMsUsed(orgId) / 60_000),
  };
}

/** The credential's own org, never one named in the URL: no id to guess. */
export function orgRoutes(api: Hono<AppEnv>, d: OrgRouteDeps): void {
  api.get("/org", requirePermission("org.read"), (c) => {
    const actor = c.get("actor");
    const { orgId } = actor;
    const org = d.orgs.get(orgId);
    if (!org) {
      throw notFound("no such org");
    }
    const limits = d.orgs.limitsOf(orgId);
    const body: OrgOverview = {
      org: { id: org.id, slug: org.slug, name: org.name, home: org.home, state: org.state },
      planLabel: limits?.planLabel ?? null,
      limits: limits?.limits ?? null,
      usage: usageOf(d, orgId),
      billingUrl: d.billingUrl() || null,
      billing: d.billingOn() && can(actor, "org.billing"),
    };
    return c.json(body);
  });

  api.get("/org/members", requirePermission("org.read"), (c) =>
    c.json({ members: d.users.membersOf(c.get("actor").orgId) }),
  );
}
