// Never rename an id: grants reference it.
export const PERMISSIONS = [
  {
    id: "previews.read",
    feature: "previews",
    description: "List previews and see their detail, URLs and builds",
  },
  {
    id: "previews.read_own",
    feature: "previews",
    description: "List and see previews you deployed, and their logs",
  },
  {
    id: "previews.deploy",
    feature: "previews",
    description: "Deploy any preview, including apps that run in a container",
  },
  {
    id: "previews.deploy_static",
    feature: "previews",
    description: "Deploy artifacts and static sites that gangway serves itself, with no container",
  },
  { id: "previews.destroy", feature: "previews", description: "Destroy any preview" },
  {
    id: "previews.destroy_own",
    feature: "previews",
    description: "Destroy previews you deployed",
  },
  {
    id: "previews.update",
    feature: "previews",
    description: "Change a preview's uploaded source and rebuild it at the same URL",
  },
  {
    id: "previews.update_own",
    feature: "previews",
    description: "Rebuild previews you deployed, at the same URL",
  },
  {
    id: "previews.watermark",
    feature: "previews",
    description: "Switch the gangway watermark on or off for a preview or repository",
  },
  {
    id: "previews.domain",
    feature: "previews",
    description: "Choose the domain of a preview you may change, and claim hostnames for it",
  },
  {
    id: "previews.share",
    feature: "previews",
    description: "Give a preview a public link through a Cloudflare quick tunnel, and end it",
  },
  {
    id: "previews.extend",
    feature: "previews",
    description: "Extend how long a preview you may change lives, or keep it forever",
  },
  {
    id: "previews.data",
    feature: "previews",
    description: "Browse and query a preview's add-on databases (every query is audited)",
  },
  {
    id: "previews.view_private",
    feature: "previews",
    description: "Open previews whose visibility is private",
  },
  {
    id: "previews.skip_password",
    feature: "previews",
    description: "Open password-protected previews by being signed in, without the password",
  },
  {
    id: "previews.secrets",
    feature: "previews",
    description: "Set secrets on previews you may rebuild (values are never shown)",
  },
  {
    id: "logs.read",
    feature: "logs",
    description: "Read and follow preview build and runtime logs",
  },
  { id: "events.read", feature: "events", description: "Follow the global state stream" },
  {
    id: "hosts.read",
    feature: "hosts",
    description: "See registered Docker hosts and their state",
  },
  { id: "hosts.manage", feature: "hosts", description: "Register, edit and remove Docker hosts" },
  {
    id: "tokens.manage_own",
    feature: "tokens",
    description: "Create and revoke your own API tokens",
  },
  {
    id: "tokens.manage_all",
    feature: "tokens",
    description: "See and revoke every user's API tokens",
  },
  { id: "users.read", feature: "users", description: "See accounts and their roles" },
  {
    id: "users.manage",
    feature: "users",
    description: "Create, disable and re-role accounts; reset passwords",
  },
  {
    id: "roles.read",
    feature: "roles",
    description: "See roles and the permissions each one grants",
  },
  { id: "roles.manage", feature: "roles", description: "Change which permissions a role grants" },
  { id: "audit.read", feature: "audit", description: "Read the audit log" },
  { id: "settings.read", feature: "settings", description: "See server settings" },
  { id: "settings.write", feature: "settings", description: "Change server settings" },
  {
    id: "settings.org_read",
    feature: "settings",
    description: "See this org's own settings: default templates, preview passwords, the watermark",
  },
  {
    id: "settings.org_write",
    feature: "settings",
    description:
      "Change this org's own settings: default templates, preview passwords, the watermark",
  },
  {
    id: "surfaces.manage",
    feature: "settings",
    description: "Enable and disable the UI and MCP surfaces",
  },
  {
    id: "domains.manage",
    feature: "settings",
    description: "Add and remove the server's preview domains",
  },
  { id: "github.manage", feature: "github", description: "Connect the GitHub App" },
  {
    id: "repos.manage",
    feature: "repos",
    description: "Tune a repository: its slug, template, overrides and fork policy",
  },
  {
    id: "repos.secrets",
    feature: "repos",
    description: "Set secrets, global and per repository (values are never shown)",
  },
  {
    id: "repos.domains",
    feature: "repos",
    description:
      "Choose a repository's domain, claim domains for it and pick its production preview",
  },
  {
    id: "templates.manage",
    feature: "templates",
    description: "Create, edit and delete templates",
  },
  {
    id: "artifacts.manage",
    feature: "artifacts",
    description: "Create, edit and delete artifact themes and templates",
  },
  {
    id: "apps.read",
    feature: "apps",
    description: "See the system app catalog and what is installed",
  },
  { id: "apps.install", feature: "apps", description: "Install and uninstall system apps" },
  { id: "jobs.claim", feature: "jobs", description: "Create and claim ephemeral jobs" },
  { id: "instance.orgs", feature: "orgs", description: "Create orgs and see them all" },
  {
    id: "org.read",
    feature: "orgs",
    description: "See your own org: its members, plan, limits and usage",
  },
  {
    id: "org.members",
    feature: "orgs",
    description: "Invite people to your own org, remove them and change their roles there",
  },
  {
    id: "org.billing",
    feature: "orgs",
    description: "See your own org's plan and what it costs, change it and cancel it",
  },
] as const satisfies readonly { id: string; feature: string; description: string }[];

export type Permission = (typeof PERMISSIONS)[number]["id"];

export const ALL_PERMISSIONS: readonly Permission[] = PERMISSIONS.map((p) => p.id);

const KNOWN: ReadonlySet<string> = new Set(ALL_PERMISSIONS);

/** What acts on the whole server, so only the home org may hold it, whatever a role grants. */
export const INSTANCE_PERMISSIONS: ReadonlySet<Permission> = new Set<Permission>([
  "hosts.read",
  "hosts.manage",
  "users.read",
  "users.manage",
  "roles.read",
  "roles.manage",
  "settings.read",
  "settings.write",
  "surfaces.manage",
  "github.manage",
  "templates.manage",
  "artifacts.manage",
  "apps.read",
  "apps.install",
  "jobs.claim",
  "instance.orgs",
]);
export const isPermission = (s: string): s is Permission => KNOWN.has(s);

export const SCOPES = [
  "read",
  "deploy",
  "update",
  "artifacts",
  "projects",
  "themes",
  "secrets",
  "operator",
  "admin",
] as const;
export type Scope = (typeof SCOPES)[number];

const READ: readonly Permission[] = ["previews.read", "logs.read", "events.read", "hosts.read"];

export const SCOPE_PERMISSIONS: Record<Scope, readonly Permission[]> = {
  read: READ,
  deploy: [
    ...READ,
    "previews.deploy",
    "previews.destroy_own",
    "previews.update_own",
    "previews.watermark",
    "previews.domain",
    "previews.share",
    "previews.extend",
  ],
  update: ["previews.update"],
  // For an agent you do not trust with a container: it sees and touches only what it deployed.
  artifacts: [
    "previews.read_own",
    "previews.deploy_static",
    "previews.update_own",
    "previews.destroy_own",
    "previews.watermark",
    "previews.domain",
    "previews.share",
    "previews.extend",
  ],
  // Connecting a repository for pull-request previews, e.g. from an agent's setup skill.
  projects: ["previews.read", "repos.manage", "repos.domains"],
  // Making and changing artifact themes, and choosing the server's default, e.g. from a brand.
  themes: ["artifacts.manage"],
  // Write-only: set and unset secrets, list their names; values are never shown. Narrowed by
  // the credential's secret targets, which may add repos.secrets (see targetPermissions).
  secrets: ["previews.secrets"],
  operator: ["instance.orgs", "audit.read"],
  admin: ALL_PERMISSIONS,
};

export type BuiltinRole = "admin" | "member" | "viewer";
export const ADMIN_ROLE_ID: BuiltinRole = "admin";

export const DEFAULT_ROLE_PERMISSIONS: Record<
  Exclude<BuiltinRole, "admin">,
  readonly Permission[]
> = {
  member: [
    ...READ,
    "previews.read_own",
    "previews.deploy",
    "previews.deploy_static",
    "previews.destroy",
    "previews.destroy_own",
    "previews.update_own",
    "previews.watermark",
    "previews.domain",
    "previews.share",
    "previews.extend",
    "previews.secrets",
    "previews.view_private",
    "previews.skip_password",
    "tokens.manage_own",
  ],
  viewer: [...READ, "previews.read_own", "previews.view_private", "previews.skip_password"],
};

/**
 * Where a credential with the secrets scope may set them: previews it deployed or any it may
 * rebuild, these projects (by id) or all, and the org's own. Absent means not narrowed.
 */
export type SecretTargets = {
  previews: "own" | "all";
  projects: "all" | string[];
  org: boolean;
};
export const DEFAULT_SECRET_TARGETS: SecretTargets = { previews: "own", projects: [], org: false };

/** What secret targets add beyond the secrets scope's bundle: project and org secrets. */
export function targetPermissions(
  scopes: readonly Scope[],
  targets: SecretTargets | null | undefined,
): Permission[] {
  if (!targets || !scopes.includes("secrets")) {
    return [];
  }
  const wide = targets.org || targets.projects === "all" || targets.projects.length > 0;
  return wide ? ["repos.secrets"] : [];
}
