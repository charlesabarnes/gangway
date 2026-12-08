import { expect, test } from "bun:test";
import { API } from "../helpers/boot-e2e.ts";
import { client } from "../helpers/fake-daemon.ts";
import { orgPeople, send, type Call } from "../helpers/org-people.ts";

type Member = { id: string; role: { id: string; kind: string | null } };

const members = async (as: Call) =>
  ((await (await as("/v1/org/members")).json()) as { members: Member[] }).members;
const remove = (as: Call, id: string) => as(`/v1/org/members/${id}`, send("DELETE"));
const reRole = (as: Call, id: string, roleId: string) =>
  as(`/v1/org/members/${id}`, send("PATCH", { roleId }));

test("the last admin of an org is neither removed nor demoted", async () => {
  const w = await orgPeople();
  const bea = await w.person("bea@example.com");
  const cal = await w.person("cal@example.com");
  const beaIn = await w.join(w.acme, bea, "admin");
  await w.join(w.acme, cal, "member");

  for (const as of [w.acme.as, beaIn]) {
    const gone = await remove(as, bea.id);
    expect(gone.status).toBe(409);
    expect(await gone.text()).toContain("last enabled admin");
    expect((await reRole(as, bea.id, w.acme.role("viewer"))).status).toBe(409);
  }
  expect((await members(w.acme.as)).map((m) => [m.id, m.role.kind])).toEqual([
    [bea.id, "admin"],
    [cal.id, "member"],
  ]);

  // With a second admin, the first may step down or leave.
  const promoted = await reRole(beaIn, cal.id, w.acme.role("admin"));
  expect(promoted.status).toBe(200);
  expect(await promoted.json()).toMatchObject({ member: { id: cal.id, role: { kind: "admin" } } });
  expect((await reRole(beaIn, bea.id, w.acme.role("member"))).status).toBe(200);
  expect((await remove(w.acme.as, cal.id)).status).toBe(409);
});

test("a removed member loses the org: session, API token and membership", async () => {
  const w = await orgPeople();
  const bea = await w.person("bea@example.com");
  const beaIn = await w.join(w.acme, bea, "member");
  const minted = await beaIn("/v1/tokens", send("POST", { name: "bea-ci", scopes: ["read"] }));
  expect(minted.status).toBe(201);
  const { secret } = (await minted.json()) as { secret: string };
  const withToken: Call = (path) =>
    client(w.running)(API, path, { headers: { authorization: `Bearer ${secret}` } });
  expect((await withToken("/v1/previews")).status).toBe(200);
  expect((await beaIn("/v1/previews")).status).toBe(200);

  expect((await remove(w.acme.as, bea.id)).status).toBe(204);
  expect((await remove(w.acme.as, bea.id)).status).toBe(404);
  expect(await members(w.acme.as)).toEqual([]);
  expect((await beaIn("/v1/previews")).status).toBe(401);
  expect((await withToken("/v1/previews")).status).toBe(401);

  // Home is untouched: a new sign-in lands there, and acme is not hers to switch to.
  const again = w.session(await w.login(bea.email));
  const { orgs } = (await (await again("/v1/me/orgs")).json()) as { orgs: { home: boolean }[] };
  expect(orgs.map((o) => o.home)).toEqual([true]);
  expect((await again("/v1/session/org", send("PUT", { orgId: w.acme.id }))).status).toBe(404);

  // Invited back, the token revoked on the way out stays dead.
  await w.join(w.acme, { email: bea.email, as: again }, "member");
  expect((await withToken("/v1/previews")).status).toBe(401);

  const audit = (await (await w.acme.as("/v1/audit")).json()) as {
    entries: { action: string; target: string }[];
  };
  expect(audit.entries.find((e) => e.action === "org.member.removed")?.target).toBe(bea.id);
});

test("managing members is held to the manager's own permissions", async () => {
  const w = await orgPeople();
  const bea = await w.person("bea@example.com");
  const cal = await w.person("cal@example.com");
  const dee = await w.person("dee@example.com");
  const beaIn = await w.join(w.acme, bea, "member");
  await w.join(w.acme, cal, "admin");
  await w.join(w.acme, dee, "viewer");

  expect((await remove(beaIn, dee.id)).status).toBe(403);
  w.sql((db) =>
    db
      .query("INSERT INTO role_permissions (role_id, permission_id) VALUES (?, 'org.members')")
      .run(w.acme.role("member")),
  );
  await w.org("reload");

  expect((await remove(beaIn, cal.id)).status).toBe(403);
  expect((await reRole(beaIn, cal.id, w.acme.role("viewer"))).status).toBe(403);
  expect((await reRole(beaIn, dee.id, w.acme.role("admin"))).status).toBe(403);
  expect((await reRole(beaIn, bea.id, w.acme.role("admin"))).status).toBe(403);
  expect((await members(w.acme.as)).map((m) => m.role.kind)).toEqual(["member", "admin", "viewer"]);

  expect((await reRole(beaIn, dee.id, w.acme.role("member"))).status).toBe(200);
  expect((await remove(beaIn, dee.id)).status).toBe(204);
  const actions = (
    (await (await w.acme.as("/v1/audit")).json()) as { entries: { action: string }[] }
  ).entries.map((e) => e.action);
  expect(actions).toEqual(expect.arrayContaining(["org.member.role", "org.member.removed"]));
});

test("another org's member is not found, and a role must be the org's own", async () => {
  const w = await orgPeople();
  const other = await w.org("other");
  const bea = await w.person("bea@example.com");
  await w.join(w.acme, bea, "member");

  expect((await remove(other.as, bea.id)).status).toBe(404);
  expect((await reRole(other.as, bea.id, other.role("admin"))).status).toBe(404);
  expect((await reRole(w.acme.as, bea.id, other.role("admin"))).status).toBe(422);
  expect((await reRole(w.acme.as, bea.id, "admin")).status).toBe(422);
  expect((await members(w.acme.as)).map((m) => [m.id, m.role.kind])).toEqual([[bea.id, "member"]]);

  // The home org's people are not managed here.
  expect((await remove(w.home, bea.id)).status).toBe(409);
  expect((await reRole(w.home, bea.id, "member")).status).toBe(409);
  expect((await remove(w.home, "nobody")).status).toBe(404);
});
