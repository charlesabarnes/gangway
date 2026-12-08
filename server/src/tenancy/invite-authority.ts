import type { Permission } from "@gangway/shared/permissions";
import {
  actorId,
  beyond,
  credentialPermissions,
  OAUTH_TOKEN_PREFIX,
  type Actor,
} from "../auth/actor.ts";
import type { InviteCredential, OrgInvitesRepo } from "../db/repos/org-invites.ts";
import type { UsersRepo } from "../db/repos/users.ts";
import type { PermissionsOf } from "./members.ts";

export type AuthorityDeps = {
  invites: Pick<OrgInvitesRepo, "tokenBehind" | "grantBehind">;
  users: Pick<UsersRepo, "get" | "roleIn">;
  permissionsOf: PermissionsOf;
};

const NOTHING: ReadonlySet<Permission> = new Set();

function credential(d: AuthorityDeps, orgId: string, id: string): InviteCredential | undefined {
  return id.startsWith(OAUTH_TOKEN_PREFIX)
    ? d.invites.grantBehind(orgId, id.slice(OAUTH_TOKEN_PREFIX.length))
    : d.invites.tokenBehind(orgId, id);
}

function heldBy(d: AuthorityDeps, orgId: string, userId: string): ReadonlySet<Permission> {
  const roleId = d.users.roleIn(orgId, userId);
  const person = d.users.get(userId);
  return roleId === undefined || !person || person.disabled ? NOTHING : d.permissionsOf(roleId);
}

/** What the sender of an invite holds in the org now; nothing once they are gone or disabled. */
function heldNow(d: AuthorityDeps, orgId: string, invitedBy: string): ReadonlySet<Permission> {
  if (invitedBy.startsWith("user:")) {
    return heldBy(d, orgId, invitedBy.slice("user:".length));
  }
  const c = credential(d, orgId, invitedBy);
  if (!c) {
    return NOTHING;
  }
  if (c.ownerId !== null) {
    return heldBy(d, orgId, c.ownerId);
  }
  return c.live ? credentialPermissions(c.scopes, c.secretTargets) : NOTHING;
}

export type Sent = { orgId: string; invitedBy: string; roleId: string };

/** Whether the sender may still give that role: they manage members and hold all it holds. */
export function backs(d: AuthorityDeps, i: Sent): boolean {
  const held = heldNow(d, i.orgId, i.invitedBy);
  return (
    held.has("org.members") &&
    beyond({ orgId: i.orgId, permissions: held }, d.permissionsOf(i.roleId)).length === 0
  );
}

export function stillBacks(d: AuthorityDeps, actor: Actor, roleId: string): boolean {
  if (actor.kind === "token" && credential(d, actor.orgId, actor.tokenId)?.live !== true) {
    return false;
  }
  return backs(d, { orgId: actor.orgId, invitedBy: actorId(actor), roleId });
}
