import { frontShows, SSO_FRONT_PATH, ssoFrontRoutes } from "../app/routes/sso-front.ts";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { normalizeHost } from "@gangway/shared/hostname";
import { publicOriginFor } from "@gangway/shared/url";
import type { Hono } from "hono";
import { createApp } from "../app/app.ts";
import type { AppEnv } from "../app/env.ts";
import { McpSurface } from "../app/mcp-surface.ts";
import type { AuthDeps } from "../app/middleware/auth.ts";
import { oauthRootRoutes } from "../app/routes/oauth.ts";
import { chainVerifiers, confinedToOrg, orgBound, staticTokenVerifier } from "../auth/actor.ts";
import { FailureCeiling, LoginLimiter } from "../auth/limiter.ts";
import { GitHubOidc, workflowVerifier } from "../auth/oidc.ts";
import { Tools } from "../mcp/tools.ts";
import { SecretUploads } from "../mcp/secret-uploads.ts";
import { Uploads } from "../mcp/uploads.ts";
import { PreviewGate, loadOrCreateGateKey } from "../net/gate.ts";
import type { IdempotentDeploys } from "../previews/idempotent.ts";
import { SETTINGS } from "../settings.ts";
import type { PreviewWiring } from "./context.ts";
import type { Core } from "./core.ts";
import type { ForgeWiring } from "./forge.ts";
import type { Identity } from "./identity.ts";
import { publicRoutes, v1Routes } from "./routes.ts";
import { claimDeps } from "./domains.ts";
import { acrossOrgs } from "../tenancy/scope.ts";
import { admitChange, storageLeft } from "../tenancy/limits.ts";

export type HttpParts = PreviewWiring &
  Pick<ForgeWiring, "githubApp" | "pulls" | "branches"> & {
    deploys: IdempotentDeploys;
    identity: Identity;
    adminToken: string;
    signal: AbortSignal;
  };

type HttpDeps = Core & HttpParts;

export type Http = { app: Hono<AppEnv>; gate: PreviewGate; mcp: McpSurface };

export function createHttp(core: Core, parts: HttpParts): Http {
  const d: HttpDeps = { ...core, ...parts };
  const gate = createGate(d);
  const auth = createAuth(d);
  const mcp = createMcp(d);
  const front = () =>
    d.config.oidcFrontIssuer !== undefined && d.config.oidcFrontSecret !== undefined
      ? { issuer: d.config.oidcFrontIssuer, secret: d.config.oidcFrontSecret }
      : null;
  const signInAccount = () =>
    frontShows(d.identity.sso.issuer(), front()) ? `${SSO_FRONT_PATH}/account` : null;
  const mcpOn = () => d.settings.get(SETTINGS.surfacesMcp);
  const staticDir = resolve(import.meta.dir, "../../../web/dist/browser");
  const app = createApp({
    logger: d.logger.child({ mod: "app" }),
    ...auth,
    staticDir: existsSync(staticDir) ? staticDir : undefined,
    health: () => ({ routes: d.ctx.table.size }),
    draining: () => d.signal.aborted,
    root: (root) => {
      oauthRootRoutes(root, { oauth: d.identity.oauth, enabled: mcpOn });
      ssoFrontRoutes(root, {
        issuer: () => d.identity.sso.issuer(),
        front,
      });
    },
    v1: (api) => {
      v1Routes(api, { ...d, mcp, mcpOn });
    },
    publicV1: (pub) => {
      publicRoutes(pub, { ctx: d.ctx, auth, identity: d.identity, gate, signInAccount });
    },
  });
  return { app, gate, mcp };
}

function createGate({ repos, settings, previewPasswords, origin, logger }: HttpDeps): PreviewGate {
  return new PreviewGate({
    key: loadOrCreateGateKey(repos.settings),
    appOrigin: () => origin("app"),
    // Serving spans every org: each preview's own org says which password defaults apply.
    sharedPassword: (entry) => {
      const org = settings.orgOfPreview(entry.previewId);
      return settings.get(SETTINGS.previewPasswordMode, org) === "shared"
        ? settings.get(SETTINGS.previewPasswordShared, org)
        : null;
    },
    passwords: previewPasswords,
    limiter: new LoginLimiter({ emailFree: 10 }),
    ceiling: new FailureCeiling({ max: 300, windowMs: 15 * 60_000 }),
    loginDefault: (entry) =>
      settings.get(SETTINGS.previewPasswordLogin, settings.orgOfPreview(entry.previewId)),
    onPasswordFailure: (entry, clientIp, reason) => {
      logger.warn("preview password refused", {
        previewId: entry.previewId,
        host: entry.hostname,
        clientIp,
        reason,
      });
    },
  });
}

function createAuth({ identity, adminToken, origin, ctx, logger, repos }: HttpDeps): AuthDeps {
  const home = repos.orgs.home().id;
  const oidc = new GitHubOidc({
    audience: () => origin("api"),
    logger: logger.child({ mod: "oidc" }),
  });
  return {
    verifyToken: orgBound(
      chainVerifiers(
        identity.tokens.verify,
        staticTokenVerifier(adminToken, home),
        workflowVerifier((t) => oidc.verify(t), {
          byName: (repository) =>
            acrossOrgs(() => repos.projects.getByFullName("github", repository)),
          sameRepository: (id, repositoryId) => repos.projects.sameRepository(id, repositoryId),
        }),
      ),
      home,
    ),
    resolveSession: (secret: string) => {
      const actor = identity.sessions.resolve(secret)?.actor;
      return actor ? confinedToOrg(actor, home) : null;
    },
    // From the public scheme and port, not the listener's: behind a reverse proxy they differ.
    originFor: (host: string) => publicOriginFor(normalizeHost(host) ?? "", ctx.origin),
    suspended: (orgId: string) => ctx.blocks?.suspended(orgId) ?? false,
  };
}

function createMcp(d: HttpDeps): McpSurface {
  const { identity, settings, logger } = d;
  const mcpOrigin = () => d.origin("mcp");
  const uploads = new Uploads({
    dir: join(d.stateDir, "uploads"),
    url: (id) => `${mcpOrigin()}/uploads/${id}`,
    admit: (actor) => {
      admitChange(d.ctx, actor.orgId);
    },
    room: (actor) => storageLeft(d.ctx, actor.orgId),
  });
  const secretUploads = new SecretUploads({ url: (id) => `${mcpOrigin()}/secret-uploads/${id}` });
  return new McpSurface({
    tools: new Tools({
      ctx: d.ctx,
      deploys: d.deploys,
      uploads,
      secretUploads,
      findProject: (ref) => d.repos.projects.find(ref),
      logger: logger.child({ mod: "mcp" }),
      projects: {
        repo: d.repos.projects,
        templates: d.repos.templates,
        apiOrigin: () => d.origin("api"),
      },
      themes: { themes: d.repos.artifactThemes, settings },
      domains: claimDeps(d),
    }),
    uploads,
    secretUploads,
    // OAuth access tokens are accepted only here; the /v1 chain does not know them.
    verifyToken: orgBound(
      chainVerifiers(
        identity.tokens.verify,
        staticTokenVerifier(d.adminToken, d.repos.orgs.home().id),
        identity.oauth.verify,
      ),
      d.repos.orgs.home().id,
    ),
    logger: logger.child({ mod: "mcp" }),
    oauth: {
      available: () => settings.get(SETTINGS.surfacesUi),
      resource: mcpOrigin,
      resourceMetadata: () => identity.oauth.resourceMetadata(),
    },
  });
}
