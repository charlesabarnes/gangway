import { randomBytes } from "node:crypto";
import { Accounts } from "../auth/accounts.ts";
import { OrgSwitch } from "../auth/org-switch.ts";
import { Bootstrap } from "../auth/bootstrap.ts";
import { EmailLinks } from "../auth/links.ts";
import { LoginLimiter } from "../auth/limiter.ts";
import { Passwords } from "../auth/password.ts";
import { RolePermissions } from "../auth/roles.ts";
import { Sessions } from "../auth/sessions.ts";
import { Sso, type SsoConfig } from "../auth/sso.ts";
import { Tokens } from "../auth/tokens.ts";
import { Mailer } from "../mail/mailer.ts";
import { OrgInvites } from "../tenancy/invites.ts";
import { OrgMembers } from "../tenancy/members.ts";
import { Signup } from "../tenancy/signup.ts";
import { SETTINGS } from "../settings.ts";
import { ClientMetadataStore } from "../oauth/client-metadata.ts";
import { ClientRegistry, clientResolver } from "../oauth/client-registration.ts";
import { OAuthServer } from "../oauth/server.ts";
import type { Core } from "./core.ts";

export type Identity = {
  roles: RolePermissions;
  sessions: Sessions;
  oauth: OAuthServer;
  accounts: Accounts;
  tokens: Tokens;
  bootstrap: Bootstrap;
  mailer: Mailer;
  links: EmailLinks;
  orgs: OrgSwitch;
  invites: OrgInvites;
  members: OrgMembers;
  sso: Sso;
  /** False only while an identity provider is set up and password sign-in is turned off. */
  passwords: () => boolean;
  signup: Signup;
};

export function createIdentity({ db, repos, audit, origin, settings, logger }: Core): Identity {
  const roles = new RolePermissions(repos.roles, audit);
  const sessions = new Sessions(repos.sessions, roles);
  const registry = new ClientRegistry(repos.oauthClients);
  const oauth = new OAuthServer({
    grants: repos.oauthGrants,
    clients: clientResolver(registry, new ClientMetadataStore()),
    registry,
    roles,
    audit,
    issuer: () => origin("app"),
    resource: () => origin("mcp"),
  });
  const passwords = new Passwords();
  // A new password or a disabled account also kills any emailed link still outstanding.
  const onCredentialsRevoked = (userId: string) => {
    oauth.revokeAllFor(userId);
    repos.userLinks.deleteForUser(userId);
  };
  const signup = signupFor({ repos, audit, settings }, roles);
  const accounts = new Accounts({
    db,
    users: repos.users,
    identities: repos.userIdentities,
    roles: repos.roles,
    sessions,
    audit,
    passwords,
    limiter: new LoginLimiter(),
    onCredentialsRevoked,
    onLinksStale: (userId) => {
      repos.userLinks.deleteForUser(userId);
    },
    permissionsOf: (roleId) => roles.for(roleId),
    signup,
  });
  const mailer = new Mailer({
    url: () => settings.get(SETTINGS.mailSmtpUrl),
    from: () => settings.get(SETTINGS.mailFrom),
  });
  const links = new EmailLinks({
    db,
    users: repos.users,
    links: repos.userLinks,
    sessions,
    passwords,
    mailer,
    audit,
    limiter: new LoginLimiter({ emailFree: 1, ipMax: 10 }),
    appOrigin: () => origin("app"),
    logger: logger.child({ mod: "mail" }),
    onCredentialsRevoked,
  });
  const tokens = new Tokens(repos.tokens, roles, audit);
  const bootstrap = new Bootstrap(() => repos.users.count());
  const sso = new Sso({
    config: () => ssoConfig(settings),
    redirectUri: () => `${origin("app")}/v1/auth/oidc/callback`,
    logger: logger.child({ mod: "sso" }),
  });
  // Off counts only while the provider is set up, so a half-finished setup never locks anyone out.
  const passwordLogin = () => settings.get(SETTINGS.passwordLogin) || !sso.configured;
  return {
    ...orgPeople({ db, repos, audit, origin }, { roles, mailer, sessions, oauth }),
    roles,
    sessions,
    oauth,
    accounts,
    tokens,
    bootstrap,
    mailer,
    links,
    sso,
    passwords: passwordLogin,
    signup,
  };
}

function ssoConfig(settings: Core["settings"]): SsoConfig | null {
  const issuer = settings.get(SETTINGS.oidcIssuer);
  const clientId = settings.get(SETTINGS.oidcClientId);
  const clientSecret = settings.get(SETTINGS.oidcClientSecret);
  return issuer === "" || clientId === "" || clientSecret === ""
    ? null
    : { issuer, clientId, clientSecret, label: settings.get(SETTINGS.oidcLabel) };
}

function orgPeople(
  { db, repos, audit, origin }: Pick<Core, "db" | "repos" | "audit" | "origin">,
  { roles, mailer, sessions, oauth }: Pick<Identity, "roles" | "mailer" | "sessions" | "oauth">,
): Pick<Identity, "invites" | "members" | "orgs"> {
  const people = {
    db,
    users: repos.users,
    roles: repos.roles,
    orgs: repos.orgs,
    permissionsOf: (roleId: string) => roles.for(roleId),
    audit,
  };
  return {
    invites: new OrgInvites({
      ...people,
      invites: repos.orgInvites,
      suspended: (orgId) => repos.orgs.get(orgId)?.state === "suspended",
      mailer,
      appOrigin: () => origin("app"),
    }),
    members: new OrgMembers({
      ...people,
      onRemoved: (orgId, userId) => {
        oauth.forgetCodesFor(userId, orgId);
      },
    }),
    orgs: new OrgSwitch({ users: repos.users, sessions, audit }),
  };
}

/** Hosted only: who the provider may sign up, each into an org of their own. */
function signupFor(
  { repos, audit, settings }: Pick<Core, "repos" | "audit" | "settings">,
  roles: RolePermissions,
): Signup {
  return new Signup({
    policy: () =>
      settings.get(SETTINGS.ssoSignup)
        ? {
            issuer: settings.get(SETTINGS.ssoSignupIssuer),
            limits: settings.get(SETTINGS.ssoSignupLimits),
          }
        : null,
    orgs: repos.orgs,
    roles: repos.roles,
    templates: repos.templates,
    users: repos.users,
    identities: repos.userIdentities,
    permissions: roles,
    audit,
  });
}

export function resolveAdminToken(
  configured: string | undefined,
  announce: (text: string) => void,
): string {
  if (configured) {
    return configured;
  }
  const adminToken = `gw_${randomBytes(24).toString("base64url")}`;
  announce(
    `\n  No GANGWAY_ADMIN_TOKEN is set. Generated one for THIS RUN ONLY:\n\n    ${adminToken}\n`,
  );
  return adminToken;
}
