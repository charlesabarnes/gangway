import type { Hono } from "hono";
import { InviteAcceptSchema, InviteCreateSchema, MemberRoleSchema } from "@gangway/shared/orgs-api";
import { unauthorized } from "../../errors.ts";
import type { OrgInvites } from "../../tenancy/invites.ts";
import type { OrgMembers } from "../../tenancy/members.ts";
import type { AppEnv } from "../env.ts";
import { requirePermission, resolveActor, type AuthDeps } from "../middleware/auth.ts";
import { readJson } from "../problem.ts";

export type OrgMemberRouteDeps = {
  invites: Pick<OrgInvites, "create" | "list" | "revoke">;
  members: Pick<OrgMembers, "remove" | "setRole">;
};

/** The people of the credential's own org, never one named in the URL. */
export function orgMemberRoutes(api: Hono<AppEnv>, d: OrgMemberRouteDeps): void {
  api.get("/org/invites", requirePermission("org.members"), (c) => {
    c.header("cache-control", "no-store");
    return c.json(d.invites.list(c.get("actor").orgId));
  });

  api.post("/org/invites", requirePermission("org.members"), async (c) => {
    const input = InviteCreateSchema.parse(await readJson(c));
    c.header("cache-control", "no-store");
    return c.json(await d.invites.create(c.get("actor"), input), 201);
  });

  api.delete("/org/invites/:id", requirePermission("org.members"), (c) => {
    d.invites.revoke(c.get("actor"), c.req.param("id"));
    return c.body(null, 204);
  });

  api.patch("/org/members/:userId", requirePermission("org.members"), async (c) => {
    const { roleId } = MemberRoleSchema.parse(await readJson(c));
    return c.json({ member: d.members.setRole(c.get("actor"), c.req.param("userId"), roleId) });
  });

  api.delete("/org/members/:userId", requirePermission("org.members"), (c) => {
    d.members.remove(c.get("actor"), c.req.param("userId"));
    return c.body(null, 204);
  });
}

// Not behind a permission: the invitation itself is what lets its person in, whatever org and
// role their session holds now.
export function inviteAcceptRoute(
  pub: Hono<AppEnv>,
  d: { auth: AuthDeps; invites: Pick<OrgInvites, "accept"> },
): void {
  pub.post("/org/invites/accept", async (c) => {
    const actor = await resolveActor(c, d.auth);
    if (!actor) {
      throw unauthorized();
    }
    const { token } = InviteAcceptSchema.parse(await readJson(c));
    c.header("cache-control", "no-store");
    return c.json(d.invites.accept(actor, token));
  });
}
