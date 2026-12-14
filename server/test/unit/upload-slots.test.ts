import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { tokenActor } from "../../src/auth/actor.ts";
import { SecretUploads } from "../../src/mcp/secret-uploads.ts";
import { Uploads } from "../../src/mcp/uploads.ts";
import { storageLeft } from "../../src/tenancy/limits.ts";
import { tempDir } from "../helpers/db.ts";

const of = (org: string, token = "t1") => tokenActor(`${org}-${token}`, ["deploy"], org);
const bytes = (n: number) => new Response(new Uint8Array(n).fill(1)).body;

function uploads(room?: (orgId: string) => number | undefined) {
  return new Uploads({
    dir: join(tempDir(), "uploads"),
    url: (id) => `https://mcp.example.test/uploads/${id}`,
    ...(room ? { room: (actor) => room(actor.orgId) } : {}),
  });
}

describe("upload slots", () => {
  test("a credential holds three and its org four, whoever asks", () => {
    const u = uploads();
    for (let i = 0; i < 3; i++) {
      u.issue(of("a"));
    }
    expect(() => u.issue(of("a"))).toThrow(/3 uploads are already waiting for this credential/);
    u.issue(of("a", "t2"));
    expect(() => u.issue(of("a", "t2"))).toThrow(/4 uploads are already waiting for this org/);
    expect(() => u.issue(of("a", "t3"))).toThrow(/for this org/);
    expect(u.issue(of("b")).id).toBeString();
  });

  test("thirty orgs at their cap leave the pool open to the next org", () => {
    const u = uploads();
    for (let org = 0; org < 30; org++) {
      for (let i = 0; i < 4; i++) {
        u.issue(of(`org${org}`, `t${i}`));
      }
    }
    expect(u.pending).toBe(120);
    expect(u.issue(of("another")).id).toBeString();
  });

  test("the pool itself still ends, at four hundred", () => {
    const u = uploads();
    for (let org = 0; org < 100; org++) {
      for (let i = 0; i < 4; i++) {
        u.issue(of(`org${org}`, `t${i}`));
      }
    }
    expect(() => u.issue(of("late"))).toThrow(/too many uploads are waiting on this server/);
  });

  test("with no storage limit a slot takes the server's largest upload", () => {
    expect(uploads().issue(of("a")).maxBytes).toBe(256 * 1024 * 1024);
    expect(uploads(() => undefined).issue(of("a")).maxBytes).toBe(256 * 1024 * 1024);
  });

  test("a slot is as large as the org's storage left, and waiting slots count", async () => {
    const u = uploads((org) => (org === "small" ? 1000 : undefined));
    const first = u.issue(of("small"));
    expect(first.maxBytes).toBe(1000);
    expect(() => u.issue(of("small"))).toThrow(/no storage left for another upload/);
    expect(u.issue(of("roomy")).maxBytes).toBe(256 * 1024 * 1024);

    expect((await u.receive(first.id, bytes(300))).bytes).toBe(300);
    const second = u.issue(of("small"));
    expect(second.maxBytes).toBe(700);
    await expect(u.receive(second.id, bytes(701))).rejects.toMatchObject({ status: 413 });
    await expect(u.receive(second.id, bytes(701), 701)).rejects.toMatchObject({ status: 413 });
    expect((await u.receive(second.id, bytes(700))).bytes).toBe(700);
    expect(() => u.issue(of("small"))).toThrow(/no storage left/);
  });

  test("an org already at or past its storage gets no slot", () => {
    expect(() => uploads(() => 0).issue(of("full"))).toThrow(/no storage left/);
    expect(() => uploads(() => -5).issue(of("over"))).toThrow(/no storage left/);
  });

  test("only a slot that is waiting for its bytes is reported as waiting", async () => {
    const u = uploads();
    const slot = u.issue(of("a"));
    expect(u.waiting(slot.id)).toBe(true);
    expect(u.waiting("x".repeat(43))).toBe(false);
    await u.receive(slot.id, bytes(10));
    expect(u.waiting(slot.id)).toBe(false);
  });
});

describe("secret upload slots", () => {
  const secrets = () =>
    new SecretUploads({ url: (id) => `https://mcp.example.test/secret-uploads/${id}` });

  test("a credential holds three and its org five, whoever asks", () => {
    const u = secrets();
    for (let i = 0; i < 3; i++) {
      u.issue(of("a"));
    }
    expect(() => u.issue(of("a"))).toThrow(/3 secret uploads are already waiting for this cred/);
    u.issue(of("a", "t2"));
    u.issue(of("a", "t2"));
    expect(() => u.issue(of("a", "t2"))).toThrow(
      /5 secret uploads are already waiting for this org/,
    );
    expect(() => u.issue(of("a", "t3"))).toThrow(/for this org/);
    expect(u.issue(of("b")).id).toBeString();
  });

  test("twenty orgs at their cap leave the pool open to the next org", () => {
    const u = secrets();
    for (let org = 0; org < 20; org++) {
      for (let i = 0; i < 5; i++) {
        u.issue(of(`org${org}`, `t${i}`));
      }
    }
    expect(u.issue(of("another")).id).toBeString();
  });
});

describe("storageLeft", () => {
  const previews = { bytesUsed: (orgId: string) => (orgId === "used" ? 400 : 0) };

  test("is the plan's storage less what the org's sites keep", () => {
    const ctx = { previews, orgLimits: () => ({ storageBytes: 1000 }) };
    expect(storageLeft(ctx, "used")).toBe(600);
    expect(storageLeft(ctx, "empty")).toBe(1000);
  });

  test("is undefined when the plan sets no storage limit", () => {
    expect(storageLeft({ previews, orgLimits: () => ({ maxSites: 3 }) }, "used")).toBeUndefined();
    expect(storageLeft({ previews }, "used")).toBeUndefined();
  });
});
