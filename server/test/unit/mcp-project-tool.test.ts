import { describe, expect, test } from "bun:test";
import { SCOPE_PERMISSIONS } from "@gangway/shared/permissions";
import { tokenActor } from "../../src/auth/actor.ts";
import { MissingPermission } from "../../src/mcp/tool-access.ts";
import { setupTools } from "../helpers/mcp-tools.ts";
import { HOME_ORG_ID } from "../../src/db/repos/orgs.ts";

const CONNECTOR = tokenActor("t-projects", ["read", "deploy", "projects"], HOME_ORG_ID);

describe("the project tool", () => {
  test("the projects scope is what connecting a repository needs, and no more", () => {
    expect(SCOPE_PERMISSIONS.projects).toEqual(["previews.read", "repos.manage", "repos.domains"]);
  });

  test("creates a workflow project and returns its workflow with the port filled in", () => {
    const s = setupTools();
    const out = s.tools.connectProject(s.scope(CONNECTOR), {
      repository: "acme/Shop-Front",
      port: 8080,
    });
    expect(out).toContain('acme/Shop-Front is project "shop-front" (created now)');
    expect(out).toContain(
      "--- .github/workflows/gangway-preview.yml\n# gangway previews for Shop-Front",
    );
    expect(out).toContain('PORT: "8080"');
    expect(out).toContain("GANGWAY_PROJECT: shop-front");
    expect(out).toContain("GANGWAY_API: https://api.preview.localhost:8443");
    const p = s.projects.getByFullName("github", "acme/Shop-Front")!;
    expect(p.prTrigger).toBe("workflow");
    expect(s.audit.page({ limit: 10, action: "project.created" }).entries).toHaveLength(1);
  });

  test("with a branch it sets the deploy branch and returns the push workflow", () => {
    const s = setupTools();
    const out = s.tools.connectProject(s.scope(CONNECTOR), {
      repository: "acme/shop",
      branch: "main",
    });
    expect(out).toContain("every push to main deploys as its production preview");
    expect(out).toContain("--- .github/workflows/gangway-deploy.yml\n# gangway deploy for shop");
    expect(out).toContain("branches: [main]");
    expect(out).not.toContain("gangway-preview.yml");
    expect(s.projects.getByFullName("github", "acme/shop")!.deployBranch).toBe("main");
    const updates = s.audit.page({ limit: 10, action: "project.updated" }).entries;
    expect(updates).toHaveLength(1);
    s.tools.connectProject(s.scope(CONNECTOR), { repository: "acme/shop", branch: "main" });
    expect(s.audit.page({ limit: 10, action: "project.updated" }).entries).toHaveLength(1);
  });

  test("a second call finds the same project and makes nothing new", () => {
    const s = setupTools();
    s.tools.connectProject(s.scope(CONNECTOR), { repository: "acme/shop", slug: "storefront" });
    const again = s.tools.connectProject(s.scope(CONNECTOR), { repository: "acme/shop" });
    expect(again).toContain('acme/shop is project "storefront" (already connected)');
    expect(again).toContain('PORT: "3000"');
    expect(s.projects.list()).toHaveLength(1);
  });

  test("a repository the GitHub App previews needs no workflow", () => {
    const s = setupTools();
    s.projects.create({
      orgId: HOME_ORG_ID,
      id: "p1",
      name: "shop",
      slug: "shop",
      forge: "github",
      fullName: "acme/shop",
      prTrigger: "webhook",
    });
    const out = s.tools.connectProject(s.scope(CONNECTOR), { repository: "acme/shop" });
    expect(out).toContain("GitHub App already previews");
    expect(out).not.toContain("gangway-preview.yml");
  });

  test("a disabled project says so alongside the workflow", () => {
    const s = setupTools();
    s.projects.create({
      orgId: HOME_ORG_ID,
      id: "p1",
      name: "shop",
      slug: "shop",
      forge: "github",
      fullName: "acme/shop",
      enabled: false,
      disabledReason: "turned off by the owner",
    });
    const out = s.tools.connectProject(s.scope(CONNECTOR), { repository: "acme/shop" });
    expect(out).toContain("It is disabled: turned off by the owner.");
    expect(out).toContain("gangway-preview.yml");
  });

  test("a deploy-scope connection is refused, and told which scope to grant", () => {
    const s = setupTools();
    const deployOnly = tokenActor("t-deploy", ["read", "deploy"], HOME_ORG_ID);
    expect(() => s.tools.connectProject(s.scope(deployOnly), { repository: "acme/shop" })).toThrow(
      MissingPermission,
    );
    expect(() => s.tools.connectProject(s.scope(deployOnly), { repository: "acme/shop" })).toThrow(
      "grant the projects scope",
    );
    expect(s.projects.list()).toHaveLength(0);
    expect(s.tools.missingFor(deployOnly, "project", { repository: "acme/shop" })).toBe(
      "repos.manage",
    );
    expect(s.tools.missingFor(deployOnly, "connect_project", { repository: "acme/shop" })).toBe(
      "repos.manage",
    );
    expect(() => s.tools.project(s.scope(deployOnly), { repository: "acme/shop" })).toThrow(
      "grant the projects scope",
    );
  });

  test("the read tool says a repository is not connected, and makes nothing", () => {
    const s = setupTools();
    const out = s.tools.project(s.scope(CONNECTOR), { repository: "acme/shop" });
    expect(out).toContain("acme/shop is not connected to gangway");
    expect(s.projects.list()).toHaveLength(0);
    expect(s.audit.page({ limit: 10 }).entries).toHaveLength(0);
  });

  test("the read tool shows a connected project's workflows and its branch", () => {
    const s = setupTools();
    s.tools.connectProject(s.scope(CONNECTOR), { repository: "acme/shop", branch: "main" });
    const audited = s.audit.page({ limit: 10 }).entries.length;
    const out = s.tools.project(s.scope(CONNECTOR), { repository: "acme/shop", port: 8080 });
    expect(out).toContain('acme/shop is project "shop" (already connected)');
    expect(out).toContain("--- .github/workflows/gangway-preview.yml");
    expect(out).toContain('PORT: "8080"');
    expect(out).toContain("gangway does not see whether the files below are in the repository");
    expect(out).toContain("Its deploy branch is main: with .github/workflows/gangway-deploy.yml");
    expect(out).not.toContain("Commit the file below");
    expect(out).toContain("--- .github/workflows/gangway-deploy.yml");
    expect(s.audit.page({ limit: 10 }).entries).toHaveLength(audited);
  });

  test("the read tool shows a GitHub App project's deploy branch, and that it is off", () => {
    const s = setupTools();
    s.projects.create({
      orgId: HOME_ORG_ID,
      id: "p1",
      name: "shop",
      slug: "shop",
      forge: "github",
      fullName: "acme/shop",
      prTrigger: "webhook",
    });
    s.tools.connectProject(s.scope(CONNECTOR), { repository: "acme/shop", branch: "main" });
    s.db.run("UPDATE projects SET enabled = 0 WHERE id = 'p1'");
    const out = s.tools.project(s.scope(CONNECTOR), { repository: "acme/shop" });
    expect(out).toContain("through the gangway GitHub App");
    expect(out).toContain("It is disabled, so nothing deploys");
    expect(out).not.toContain("gangway-preview.yml");
    expect(out).toContain("--- .github/workflows/gangway-deploy.yml");
  });
});
