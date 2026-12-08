import { describe, expect, test } from "bun:test";
import { tokenActor } from "../../src/auth/actor.ts";
import { setupTools } from "../helpers/mcp-tools.ts";
import { HOME_ORG_ID } from "../../src/db/repos/orgs.ts";
import { Blocks } from "../../src/tenancy/blocks.ts";

describe("the domains tool", () => {
  test("lists what a preview uses and may use", async () => {
    const s = setupTools();
    await s.deployed("shop");
    const out = s.tools.domains(s.scope(), { target: { preview: "shop" } });
    expect(out).toContain("named under: preview.localhost");
    expect(out).toContain("available: preview.localhost, alt.localhost");
    expect(out).toContain("claimed: none");
  });

  test("choosing a domain says the preview moves on its next rebuild", async () => {
    const s = setupTools();
    await s.deployed("shop");
    const out = await s.tools.setDomains(s.scope(), {
      target: { preview: "shop" },
      use: "alt.localhost",
    });
    expect(out).toContain("each preview moves when it is next deployed or rebuilt");
    expect(out).toContain(
      "named under: alt.localhost (still shop.preview.localhost until its next rebuild)",
    );
    const status = await s.tools.status(s.scope(), "shop");
    expect(status).toContain("moves to alt.localhost on its next rebuild");
  });

  test("choosing production drops the preview's TTL, and destroy then refuses it", async () => {
    const s = setupTools();
    const p = await s.deployed("shop");
    s.projects.create({ orgId: HOME_ORG_ID, id: "p1", name: "web", slug: "web" });
    s.db.run("UPDATE previews SET project_id = 'p1' WHERE id = $id", { id: p.id });
    const out = await s.tools.setDomains(s.scope(), {
      target: { project: "web" },
      production: "shop",
    });
    expect(out).toContain("production is now shop");
    expect(s.ctx.previews.get(p.id)!.ttlExpiresAt).toBeNull();
    await expect(s.tools.destroy(s.scope(), "shop")).rejects.toThrow("web's production");
  });

  test("a claim answers with the records to set, and check makes it active", async () => {
    const s = setupTools();
    s.projects.create({ orgId: HOME_ORG_ID, id: "p1", name: "web", slug: "web" });
    const out = await s.tools.setDomains(s.scope(), {
      target: { project: "web" },
      claim: "*.previews.client.com",
    });
    expect(out).toContain("claimed *.previews.client.com");
    const cname = /CNAME _acme-challenge\.previews\.client\.com -> (\S+)/.exec(out)![1]!;
    expect(cname).toEndWith(".acme.preview.localhost");
    expect(out).toContain("CNAME *.previews.client.com -> preview.localhost");

    s.dns.cname.set("_acme-challenge.previews.client.com", cname);
    const checked = await s.tools.setDomains(s.scope(), {
      target: { project: "web" },
      check: true,
    });
    expect(checked).toContain("*.previews.client.com: active; DNS does not send it here yet");
    expect(s.registry.availableTo("p1")).toContain("previews.client.com");
  });

  test("a check the caller may not make is refused before anything else changes", async () => {
    const s = setupTools();
    const p = await s.deployed("shop");
    const agent = tokenActor("t-deploy", ["deploy"], HOME_ORG_ID);
    const asked = { target: { preview: "shop" }, use: "alt.localhost", check: true } as const;
    await expect(s.tools.setDomains(s.scope(agent), asked)).rejects.toThrow("someone else");
    expect(s.ctx.previews.get(p.id)!.domain).toBeNull();
    await expect(
      s.tools.setDomains(s.scope(agent), { target: { org: true }, check: true }),
    ).rejects.toThrow("domains.manage");
  });

  test("a suspended org lists and gives up its domains, and changes nothing else", async () => {
    const s = setupTools();
    const org = { target: { org: true } } as const;
    await s.tools.setDomains(s.scope(), { ...org, claim: "*.old.example" });
    s.ctx.blocks = new Blocks();
    s.ctx.blocks.suspend(HOME_ORG_ID, []);
    expect(s.tools.domains(s.scope(), org)).toContain("old.example");
    expect(() => s.tools.setDomains(s.scope(), { ...org, claim: "*.new.example" })).toThrow(
      /suspended/,
    );
    expect(() => s.tools.setDomains(s.scope(), { ...org, check: true })).toThrow(/suspended/);
    expect(await s.tools.setDomains(s.scope(), { ...org, remove: "old.example" })).not.toContain(
      "*.old.example",
    );
    expect(s.tools.secrets(s.scope(), org)).toContain("secrets");
    expect(() => s.tools.setSecrets(s.scope(), { ...org, set: { A: "1" } })).toThrow(/suspended/);
    expect(s.tools.setSecrets(s.scope(), { ...org, unset: ["A"] })).toContain("secrets");

    s.projects.create({
      orgId: HOME_ORG_ID,
      id: "p1",
      name: "web",
      slug: "web",
      forge: "github",
      fullName: "acme/web",
    });
    expect(s.tools.project(s.scope(), { repository: "acme/web" })).toContain("already connected");
    expect(s.tools.connectProject(s.scope(), { repository: "acme/web" })).toContain(
      "already connected",
    );
    expect(() => s.tools.connectProject(s.scope(), { repository: "acme/new" })).toThrow(
      /suspended/,
    );
    expect(() =>
      s.tools.connectProject(s.scope(), { repository: "acme/web", branch: "main" }),
    ).toThrow(/suspended/);
  });

  test("the read tool changes nothing, and the write tool refuses a call with no change", async () => {
    const s = setupTools();
    await s.deployed("shop");
    const before = s.audit.page({ limit: 50 }).entries.length;
    s.tools.domains(s.scope(), { target: { preview: "shop" } });
    s.tools.domains(s.scope(), { target: { org: true } });
    expect(s.audit.page({ limit: 50 }).entries).toHaveLength(before);
    await expect(s.tools.setDomains(s.scope(), { target: { org: true } })).rejects.toThrow(
      "nothing to change",
    );
  });

  test("a deploy agent may choose a preview's domain, not claim the server's", async () => {
    const s = setupTools();
    const agent = tokenActor("t-deploy", ["deploy"], HOME_ORG_ID);
    const out = await s.tools
      .setDomains(s.scope(agent), { target: { org: true }, claim: "x.example" })
      .catch((e: Error) => e.message);
    expect(String(out)).toContain("domains.manage");
  });
});
