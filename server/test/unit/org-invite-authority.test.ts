import { expect, test } from "bun:test";
import { API } from "../helpers/boot-e2e.ts";
import { client } from "../helpers/fake-daemon.ts";
import { orgPeople, send, tokenOf, type Call } from "../helpers/org-people.ts";

type World = Awaited<ReturnType<typeof orgPeople>>;
type Member = { id: string; role: { kind: string | null } };

const accept = (as: Call, token: string) => as("/v1/org/invites/accept", send("POST", { token }));
const detail = async (res: Response) => ((await res.json()) as { detail: string }).detail;
const members = async (as: Call) =>
  ((await (await as("/v1/org/members")).json()) as { members: Member[] }).members;
const grant = async (w: World, kind: string, permission: string) => {
  w.sql((db) =>
    db
      .query("INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?)")
      .run(w.acme.role(kind), permission),
  );
  await w.org(`re${kind}`);
};

async function refused(w: World, who: { as: Call }, link: string) {
  const res = await accept(who.as, tokenOf(link));
  expect(res.status).toBe(404);
  expect(await detail(res)).toBe(await detail(await accept(who.as, "A".repeat(43))));
}

async function withAdmins() {
  const w = await orgPeople();
  const bea = await w.person("bea@example.com");
  const dee = await w.person("dee@example.com");
  const cal = await w.person("cal@example.com");
  const beaIn = await w.join(w.acme, bea, "admin");
  await w.join(w.acme, dee, "admin");
  return { w, bea, cal, beaIn };
}

test("an invite dies with its inviter's membership", async () => {
  const { w, bea, cal, beaIn } = await withAdmins();
  const { link } = await w.invite(beaIn, cal.email, w.acme.role("member"));
  expect((await w.acme.as(`/v1/org/members/${bea.id}`, send("DELETE"))).status).toBe(204);
  await refused(w, cal, link);
  expect((await members(w.acme.as)).map((m) => m.id)).not.toContain(cal.id);
});

test("an invite gives no more than its inviter holds once they are demoted", async () => {
  const { w, bea, cal, beaIn } = await withAdmins();
  const high = await w.invite(beaIn, cal.email, w.acme.role("admin"));
  const demoted = await w.acme.as(
    `/v1/org/members/${bea.id}`,
    send("PATCH", { roleId: w.acme.role("member") }),
  );
  expect(demoted.status).toBe(200);
  await refused(w, cal, high.link);
});

test("an invite from a disabled account is not valid", async () => {
  const { w, bea, cal, beaIn } = await withAdmins();
  const { link } = await w.invite(beaIn, cal.email, w.acme.role("viewer"));
  const off = await w.home(`/v1/users/${bea.id}`, send("PATCH", { disabled: true }));
  expect(off.status).toBe(200);
  await refused(w, cal, link);
});

test("widening a role later gives an invitee no more than the inviter holds", async () => {
  const w = await orgPeople();
  const bea = await w.person("bea@example.com");
  const cal = await w.person("cal@example.com");
  const dee = await w.person("dee@example.com");
  const beaIn = await w.join(w.acme, bea, "member");
  await grant(w, "member", "org.members");
  const kept = await w.invite(beaIn, dee.email, w.acme.role("viewer"));
  const wide = await w.invite(beaIn, cal.email, w.acme.role("viewer"));
  expect((await accept(dee.as, tokenOf(kept.link))).status).toBe(200);

  await grant(w, "viewer", "tokens.manage_all");
  await refused(w, cal, wide.link);
});

test("an invite sent with a token follows the token's owner, or the token", async () => {
  const { w, bea, cal, beaIn } = await withAdmins();
  const eve = await w.person("eve@example.com");
  const minted = await beaIn("/v1/tokens", send("POST", { name: "bea-ci", scopes: ["admin"] }));
  const { secret } = (await minted.json()) as { secret: string };
  const withToken: Call = (path, init) =>
    client(w.running)(API, path, {
      ...init,
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    });
  const owned = await w.invite(withToken, cal.email, w.acme.role("member"));
  const ownerless = await w.invite(w.acme.as, eve.email, w.acme.role("member"));

  expect((await w.acme.as(`/v1/org/members/${bea.id}`, send("DELETE"))).status).toBe(204);
  await refused(w, cal, owned.link);

  w.sql((db) => db.query("UPDATE api_tokens SET revoked_at = 1 WHERE user_id IS NULL").run());
  await refused(w, eve, ownerless.link);
});

test("only who manages members reads the open invites", async () => {
  const w = await orgPeople();
  const bea = await w.person("bea@example.com");
  await grant(w, "viewer", "org.read");
  const beaIn = await w.join(w.acme, bea, "viewer");
  await w.invite(w.acme.as, "cal@example.com", w.acme.role("member"));

  const hidden = await beaIn("/v1/org/invites");
  expect(hidden.status).toBe(403);
  expect(await hidden.text()).not.toContain("cal@example.com");
  expect((await beaIn("/v1/org/members")).status).toBe(200);
  const shown = (await (await w.acme.as("/v1/org/invites")).json()) as {
    invites: unknown[];
    roles: unknown[];
  };
  expect(shown.invites).toHaveLength(1);
  expect(shown.roles.length).toBeGreaterThan(0);
});

test("accepting as someone already in the org reports the role they keep", async () => {
  const w = await orgPeople();
  const bea = await w.person("bea@example.com");
  const { link } = await w.invite(w.acme.as, bea.email, w.acme.role("admin"));
  w.sql((db) =>
    db
      .query("INSERT INTO memberships (org_id, user_id, role_id, created_at) VALUES (?, ?, ?, 1)")
      .run(w.acme.id, bea.id, w.acme.role("viewer")),
  );

  const res = await accept(bea.as, tokenOf(link));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ role: { id: w.acme.role("viewer"), kind: "viewer" } });
  expect((await members(w.acme.as)).map((m) => [m.id, m.role.kind])).toEqual([[bea.id, "viewer"]]);
  const audit = await (await w.acme.as("/v1/audit")).text();
  expect(audit).toContain("alreadyMember");
  expect(audit).not.toContain(`"roleId":"${w.acme.role("admin")}","userId"`);
  expect((await accept(bea.as, tokenOf(link))).status).toBe(404);
});

test("an account that is an org's only enabled admin is not disabled", async () => {
  const w = await orgPeople();
  const bea = await w.person("bea@example.com");
  const cal = await w.person("cal@example.com");
  await w.join(w.acme, bea, "admin");
  const disable = (id: string) => w.home(`/v1/users/${id}`, send("PATCH", { disabled: true }));

  const kept = await disable(bea.id);
  expect(kept.status).toBe(409);
  expect(await kept.text()).toContain('last enabled admin of the org \\"acme\\"');
  expect((await w.home(`/v1/users/${bea.id}`, send("PATCH", { roleId: "member" }))).status).toBe(
    200,
  );

  await w.join(w.acme, cal, "admin");
  expect((await disable(bea.id)).status).toBe(200);
  expect((await disable(cal.id)).status).toBe(409);
});
