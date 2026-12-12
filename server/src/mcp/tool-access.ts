import { SCOPE_PERMISSIONS, type Permission } from "@gangway/shared/permissions";
import { can, type Actor } from "../auth/actor.ts";
import { OAUTH_SCOPES, type OAuthScope } from "../oauth/scopes.ts";

// Any one of a tool's permissions lets it be called; the first is the one a refusal names.
export const TOOL_PERMISSIONS = {
  deploy: ["previews.deploy", "previews.deploy_static"],
  status: ["previews.read", "previews.read_own"],
  logs: ["logs.read", "previews.read_own"],
  destroy: ["previews.destroy", "previews.destroy_own"],
  catalog: ["previews.read", "previews.read_own"],
  project: ["repos.manage"],
  connect_project: ["repos.manage"],
  theme: ["artifacts.manage"],
  set_theme: ["artifacts.manage"],
  secrets: ["previews.secrets", "repos.secrets"],
  set_secrets: ["previews.secrets", "repos.secrets"],
  domains: ["previews.domain", "repos.domains", "domains.manage"],
  set_domains: ["previews.domain", "repos.domains", "domains.manage"],
  share: ["previews.share"],
  extend: ["previews.extend", "previews.update", "previews.update_own"],
} as const satisfies Record<string, readonly Permission[]>;
export type ToolName = keyof typeof TOOL_PERMISSIONS;
export function toolScope(tool: ToolName): OAuthScope | null {
  for (const permission of TOOL_PERMISSIONS[tool]) {
    const scope = OAUTH_SCOPES.find((s) => SCOPE_PERMISSIONS[s].includes(permission));
    if (scope !== undefined) {
      return scope;
    }
  }
  return null;
}

// ChatGPT reads `securitySchemes` in a tool's `_meta` to learn that the tool needs a sign-in and
// which scope its consent screen shows; other clients pass over it.
export function listed<T extends object>(tool: ToolName, spec: T) {
  const scope = toolScope(tool);
  return {
    ...spec,
    _meta: { securitySchemes: [{ type: "oauth2", scopes: scope === null ? [] : [scope] }] },
  };
}

export const REDEPLOY_PERMISSION: Permission = "previews.update";
export const REDEPLOY_OWN_PERMISSION: Permission = "previews.update_own";

export class MissingPermission extends Error {
  readonly permission: Permission;
  constructor(permission: Permission, why?: string) {
    const reason = why ? `: ${why}` : "";
    super(`this credential lacks the "${permission}" permission${reason}`);
    this.permission = permission;
  }
}

export function need(actor: Actor, ...ps: readonly [Permission, ...Permission[]]): void {
  if (!ps.some((p) => can(actor, p))) {
    throw new MissingPermission(ps[0]);
  }
}
