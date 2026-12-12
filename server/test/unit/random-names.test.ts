import { describe, expect, test } from "bun:test";
import { OrgLimitsSchema } from "@gangway/shared/orgs-api";
import { OrgsRepo } from "../../src/db/repos/orgs.ts";
import { relabelPreview } from "../../src/previews/relabel.ts";
import { randomSlug } from "../../src/tenancy/signup.ts";
import { setupPreviewContext } from "../helpers/preview-context.ts";
import { ISSUER, make } from "../helpers/sso.ts";

const hostOf = (s: ReturnType<typeof setupPreviewContext>, id: string) =>
  s.ctx.table.forPreview(id).find((e) => e.primary)!.hostname;

describe("an org whose plan gives random names", () => {
  test("the limit is one a plan can carry", () => {
    expect(OrgLimitsSchema.parse({ randomNames: true })).toEqual({ randomNames: true });
  });

  test("the address holds nothing of the name, and the name is kept as the title", async () => {
    const s = setupPreviewContext();
    s.ctx.orgLimits = () => ({ randomNames: true });
    s.ctx.orgSuffix = () => "o123";
    const p = await s.deployed("rude-word");
    const host = hostOf(s, p.id);
    expect(host).toMatch(/^[a-z0-9]{10}--o123\./);
    expect(host).not.toContain("rude");
    expect(s.previews.get(p.id)!.title).toBe("rude-word");

    const again = await s.deployed("rude-word");
    expect(hostOf(s, again.id)).not.toBe(host);
  });

  test("a preview cannot be renamed into a chosen address", async () => {
    const s = setupPreviewContext();
    s.ctx.orgLimits = () => ({ randomNames: true });
    const p = await s.deployed("first");
    const host = hostOf(s, p.id);
    expect(() => relabelPreview(s.ctx, p.id, "rude-word")).toThrow("random address");
    expect(hostOf(s, p.id)).toBe(host);
  });

  test("without the limit the name is the address, as before", async () => {
    const s = setupPreviewContext();
    const p = await s.deployed("hello");
    expect(hostOf(s, p.id)).toStartWith("hello.");
  });
});

describe("signing up where new orgs get random names", () => {
  test("the org's slug is random too, so the address says nothing of the email", async () => {
    const t = make({ signup: { issuer: ISSUER, limits: { randomNames: true } } });
    await t.s.admin();
    t.p.state.claims = { email: "rude.word@example.com", sub: "s-new" };
    t.p.state.nonce = "";
    await t.signIn({ next: "/previews" });
    const user = t.s.users.getByEmail("rude.word@example.com")!;
    const orgs = new OrgsRepo(t.s.db);
    const org = orgs.list().find((o) => t.s.users.orgsOf(user.id).includes(o.id))!;
    expect(org.slug).toMatch(/^o[a-z0-9]{9}$/);
    expect(org.slug).not.toContain("rude");
  });

  test("a slug that is taken is drawn again", () => {
    const seen: string[] = [];
    const slug = randomSlug((s) => seen.push(s) === 1);
    expect(seen).toHaveLength(2);
    expect(slug).toBe(seen[1]!);
  });
});
