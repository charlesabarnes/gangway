import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { isPermission } from "@gangway/shared/permissions";
import type { AppEnv } from "../../src/app/env.ts";
import { PERMISSION_GUARD } from "../../src/app/middleware/auth.ts";
import { auditRoutes } from "../../src/app/routes/audit.ts";
import { eventRoutes } from "../../src/app/routes/events.ts";
import { hostRoutes } from "../../src/app/routes/hosts.ts";
import { previewRoutes } from "../../src/app/routes/previews.ts";
import { roleRoutes } from "../../src/app/routes/roles.ts";
import { githubRoutes } from "../../src/app/routes/github.ts";
import { projectRoutes } from "../../src/app/routes/projects.ts";
import { previewSecretRoutes, secretRoutes } from "../../src/app/routes/secrets.ts";
import { domainRoutes } from "../../src/app/routes/domains.ts";
import { mailSettingsRoutes, settingsRoutes } from "../../src/app/routes/settings.ts";
import { surfaceRoutes } from "../../src/app/routes/surfaces.ts";
import { oauthRoutes } from "../../src/app/routes/oauth.ts";
import { templateRoutes } from "../../src/app/routes/templates.ts";
import { runtimeRoutes } from "../../src/app/routes/runtimes.ts";
import { addonRoutes } from "../../src/app/routes/addons.ts";
import { tokenRoutes } from "../../src/app/routes/tokens.ts";
import { updateRoutes } from "../../src/app/routes/updates.ts";
import { userRoutes } from "../../src/app/routes/users.ts";
import { operatorRoutes } from "../../src/app/routes/operator.ts";
import { orgRoutes } from "../../src/app/routes/org.ts";
import { orgMemberRoutes } from "../../src/app/routes/org-members.ts";
import { orgBillingRoutes } from "../../src/app/routes/org-billing.ts";

const none = {} as never;

/** Everything mounted behind `authenticate`. Add a new route module here when boot.ts gains one. */
export function registerAuthenticated(api: Hono<AppEnv>): void {
  hostRoutes(api, none);
  eventRoutes(api, none, none);
  previewRoutes(api, none, none);
  auditRoutes(api, none);
  tokenRoutes(api, none);
  userRoutes(api, none);
  roleRoutes(api, none);
  operatorRoutes(api, none);
  orgRoutes(api, none);
  orgMemberRoutes(api, none);
  orgBillingRoutes(api, none);
  settingsRoutes(api, none, none);
  mailSettingsRoutes(api, none, none);
  updateRoutes(api, none);
  surfaceRoutes(api, none);
  oauthRoutes(api, none);
  projectRoutes(api, none);
  secretRoutes(api, none);
  previewSecretRoutes(api, none);
  domainRoutes(api, none);
  githubRoutes(api, none);
  templateRoutes(api, none);
  runtimeRoutes(api);
  addonRoutes(api, none);
}

describe("route permissions", () => {
  const api = new Hono<AppEnv>();
  registerAuthenticated(api);

  const byRoute = new Map<string, string[]>();
  for (const r of api.routes) {
    const key = `${r.method} ${r.path}`;
    const guard = (r.handler as unknown as Record<symbol, unknown>)[PERMISSION_GUARD];
    byRoute.set(key, [...(byRoute.get(key) ?? []), ...(typeof guard === "string" ? [guard] : [])]);
  }

  test("there are routes to check", () => expect(byRoute.size).toBeGreaterThan(5));

  for (const [route, guards] of byRoute) {
    test(`${route} requires exactly one known permission`, () => {
      expect(guards).toHaveLength(1);
      expect(isPermission(guards[0]!)).toBe(true);
    });
  }

  test("reads and writes are different permissions", () => {
    expect(byRoute.get("GET /previews")).toEqual(["previews.read"]);
    expect(byRoute.get("POST /previews")).toEqual(["previews.deploy"]);
    expect(byRoute.get("DELETE /previews/:id")).toEqual(["previews.destroy"]);
    expect(byRoute.get("GET /previews/:id/logs")).toEqual(["logs.read"]);
    expect(byRoute.get("PUT /previews/:id/ttl")).toEqual(["previews.extend"]);
    expect(byRoute.get("PUT /previews/:id/idle")).toEqual(["previews.update_own"]);
  });
});
