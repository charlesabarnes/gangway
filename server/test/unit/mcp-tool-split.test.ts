import { describe, expect, test } from "bun:test";
import { MissingPermission } from "../../src/mcp/tool-access.ts";
import { Shares } from "../../src/share/shares.ts";
import type { ShareProvider } from "../../src/share/tunnels.ts";
import { silentLogger } from "../helpers/logger.ts";
import { READ_ONLY, setupTools } from "../helpers/mcp-tools.ts";

const ORG = { target: { org: true } } as const;

const provider: ShareProvider = {
  name: "fake",
  available: () => true,
  open: async () => ({
    host: "t1.trycloudflare.com",
    url: "https://t1.trycloudflare.com",
    ended: new Promise<void>(() => {}),
    stop: () => {},
  }),
};

function withShares() {
  const s = setupTools();
  s.ctx.shares = new Shares({
    provider,
    origin: "https://127.0.0.1:8443",
    enabled: () => true,
    maxTtlMs: () => 3_600_000,
    logger: silentLogger(),
  });
  return s;
}

describe("read and write tools", () => {
  test("a read-only credential changes nothing through any write tool", async () => {
    const s = setupTools();
    const p = await s.deployed("shop");
    const before = s.audit.page({ limit: 50 }).entries.length;
    const ro = s.scope(READ_ONLY);
    const writes: [string, () => unknown][] = [
      ["deploy", () => s.tools.deploy(ro, { files: { "index.html": "a" } })],
      ["deploy", () => s.tools.deploy(ro, { preview: "shop", title: "Mine" })],
      ["destroy", () => s.tools.destroy(ro, "shop")],
      ["extend", () => s.tools.extend(ro, { preview: "shop", by: "1d" })],
      ["share", () => s.tools.share(ro, { preview: "shop", action: "start" })],
      ["share", () => s.tools.share(ro, { preview: "shop", action: "stop" })],
      ["set_domains", () => s.tools.setDomains(ro, { ...ORG, claim: "*.x.example" })],
      ["set_domains", () => s.tools.setDomains(ro, { target: { preview: "shop" }, use: null })],
      ["set_secrets", () => s.tools.setSecrets(ro, { ...ORG, set: { A: "1" } })],
      ["set_secrets", () => s.tools.setSecrets(ro, { upload: "new" })],
      ["connect_project", () => s.tools.connectProject(ro, { repository: "acme/shop" })],
      ["set_theme", () => s.tools.setTheme(ro, { id: "acme", name: "Acme" })],
    ];
    for (const [tool, run] of writes) {
      const refusal = await Promise.resolve()
        .then(run)
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect([tool, refusal instanceof MissingPermission]).toEqual([tool, true]);
      expect([tool, s.tools.missingFor(READ_ONLY, tool, {})]).toEqual([tool, expect.any(String)]);
    }
    expect(s.audit.page({ limit: 50 }).entries).toHaveLength(before);
    expect(s.projects.list()).toHaveLength(0);
    expect(s.ctx.previews.get(p.id)!.state).not.toBe("destroyed");
    expect(s.ctx.previews.get(p.id)!.title).toBeNull();
  });

  test("the read tools of a scope it lacks are refused too", () => {
    const s = setupTools();
    const ro = s.scope(READ_ONLY);
    expect(() => s.tools.domains(ro, ORG)).toThrow(MissingPermission);
    expect(() => s.tools.secrets(ro, ORG)).toThrow(MissingPermission);
    expect(() => s.tools.project(ro, { repository: "acme/shop" })).toThrow(MissingPermission);
    expect(() => s.tools.theme(ro, {})).toThrow(MissingPermission);
  });

  test("set_secrets with nothing to change is refused, and secrets lists the names", () => {
    const s = setupTools();
    s.tools.setSecrets(s.scope(), { ...ORG, set: { API_KEY: "sk-live-abcdef123" } });
    expect(() => s.tools.setSecrets(s.scope(), ORG)).toThrow("nothing to change");
    const listed = s.tools.secrets(s.scope(), ORG);
    expect(listed).toContain("API_KEY");
    expect(listed).not.toContain("sk-live");
  });

  test("status says a preview is shared, to a credential that may share", async () => {
    const s = withShares();
    await s.deployed("shop");
    expect(await s.tools.status(s.scope(), "shop")).toContain("Not shared publicly.");
    const started = await s.tools.share(s.scope(), { preview: "shop", action: "start" });
    expect(started).toContain("shared: https://t1.trycloudflare.com/");
    expect(await s.tools.status(s.scope(), "shop")).toContain(
      "Shared publicly at https://t1.trycloudflare.com/ until ",
    );
    const unseen = await s.tools.status(s.scope(READ_ONLY), "shop");
    expect(unseen).not.toContain("hared publicly at");
    expect(unseen).toContain("is not shown to this credential");
    expect(await s.tools.share(s.scope(), { preview: "shop", action: "stop" })).toContain(
      "stopped sharing",
    );
    expect(await s.tools.status(s.scope(), "shop")).toContain("Not shared publicly.");
  });
});
