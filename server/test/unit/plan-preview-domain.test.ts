import { describe, expect, test } from "bun:test";
import { OrgLimitsSchema } from "@gangway/shared/orgs-api";
import { DomainsRepo, ProjectsRepo } from "../../src/db/repos/index.ts";
import { DomainRegistry } from "../../src/domains/registry.ts";
import { MemorySettingsStore, Settings } from "../../src/settings.ts";
import { withOrg } from "../../src/tenancy/scope.ts";
import { tempDb } from "../helpers/db.ts";

const PLANS: Record<string, string> = { free: "free.test", odd: "nowhere.test" };

function registry() {
  const { db } = tempDb();
  const settings = new Settings(
    { baseDomain: "gw.test", previewDomain: "paid.test" },
    new MemorySettingsStore(),
  );
  return new DomainRegistry({
    settings,
    domains: new DomainsRepo(db),
    projects: new ProjectsRepo(db),
    pinned: ["free.test"],
    planDomain: (org) => PLANS[org],
  });
}

describe("a plan that names the preview domain", () => {
  test("the limit is one a plan can carry", () => {
    expect(OrgLimitsSchema.parse({ previewDomain: "free.test" })).toEqual({
      previewDomain: "free.test",
    });
  });

  test("its org's previews are named there, and other orgs' under the default", () => {
    const r = registry();
    expect(r.resolve({ org: "free" })).toBe("free.test");
    expect(r.resolve({ org: "paid" })).toBe("paid.test");
    expect(withOrg("free", () => r.resolve({}))).toBe("free.test");
    // Background work has no org of its own: it goes by the preview's.
    expect(r.domainOf({ domain: null, projectId: null, orgId: "free" })).toBe("free.test");
    expect(r.domainOf({ domain: null, projectId: null, orgId: "paid" })).toBe("paid.test");
  });

  test("that org cannot choose another of the server's domains; other orgs can", () => {
    const r = registry();
    expect(r.resolve({ org: "free", preview: "paid.test" })).toBe("free.test");
    expect(r.resolve({ org: "paid", preview: "free.test" })).toBe("free.test");
    withOrg("free", () => {
      expect(r.availableTo(null)).toEqual(["free.test"]);
      expect(() => r.assertAvailable("paid.test", null)).toThrow("not a domain previews here");
    });
    withOrg("paid", () => expect(r.availableTo(null)).toEqual(["paid.test", "free.test"]));
  });

  test("a domain the server does not answer for is not used", () => {
    const r = registry();
    expect(r.planDomain("odd")).toBeUndefined();
    expect(r.resolve({ org: "odd" })).toBe("paid.test");
  });
});
