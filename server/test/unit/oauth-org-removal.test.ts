import { expect, test } from "bun:test";
import { tokenActor } from "../../src/auth/actor.ts";
import { OrgsRepo } from "../../src/db/repos/orgs.ts";
import { TemplatesRepo } from "../../src/db/repos/templates.ts";
import { OrgMembers } from "../../src/tenancy/members.ts";
import { insertOrg } from "../../src/tenancy/orgs.ts";
import { setupOAuth } from "../helpers/oauth.ts";

async function twoOrgs() {
  const s = await setupOAuth();
  const orgs = new OrgsRepo(s.db, s.now);
  const acme = s.db.transaction(() =>
    insertOrg(
      { orgs, roles: s.rolesRepo, templates: new TemplatesRepo(s.db, s.now) },
      { slug: "acme", name: "Acme" },
      s.now(),
    ),
  );
  s.roles.reload();
  const admin = acme.roles["admin"]!;
  s.users.addMember(acme.org.id, s.user.id, admin);
  s.users.create({
    id: "other",
    email: "o@example.com",
    roleId: admin,
    orgId: acme.org.id,
    hash: "h",
    salt: "s",
  });
  const members = new OrgMembers({
    db: s.db,
    users: s.users,
    roles: s.rolesRepo,
    orgs,
    permissionsOf: (roleId) => s.roles.for(roleId),
    audit: s.audit,
    onRemoved: (orgId, userId) => {
      s.oauth.forgetCodesFor(userId, orgId);
    },
  });
  const codeIn = async (orgId: string) => {
    const out = await s.oauth.authorize(s.authorizeQuery());
    if (out.kind !== "consent") {
      throw new Error(JSON.stringify(out));
    }
    const actor = {
      ...s.ada,
      orgId,
      permissions: s.roles.for(orgId === acme.org.id ? admin : "admin"),
    };
    const { redirect } = s.oauth.decide(actor, out.requestId, { approve: true });
    return new URL(redirect).searchParams.get("code")!;
  };
  return { s, acme: acme.org.id, members, codeIn };
}

test("removing a member forgets the codes they approved in that org only", async () => {
  const t = await twoOrgs();
  const inAcme = await t.codeIn(t.acme);
  const atHome = await t.codeIn(t.s.ada.orgId);

  t.members.remove(tokenActor("op", ["admin"], t.acme), t.s.user.id);
  expect(() => t.s.exchange(inAcme)).toThrow("unknown or expired");
  const tokens = t.s.exchange(atHome);
  expect(await t.s.oauth.verify(tokens.access_token)).toMatchObject({ orgId: t.s.ada.orgId });
});

test("a code is not exchanged once its person has left the code's org", async () => {
  const t = await twoOrgs();
  const inAcme = await t.codeIn(t.acme);
  const atHome = await t.codeIn(t.s.ada.orgId);

  t.s.users.removeMember(t.acme, t.s.user.id);
  expect(() => t.s.exchange(inAcme)).toThrow("no longer in its org");
  expect(() => t.s.exchange(inAcme)).toThrow("unknown or expired");
  expect(t.s.grants.listAll().map((g) => g.userId)).toEqual([]);
  expect(t.s.exchange(atHome).access_token).toMatch(/^gwa_/);
});

test("a used code replayed after its person left still revokes its grant", async () => {
  const t = await twoOrgs();
  const code = await t.codeIn(t.acme);
  t.s.exchange(code);
  const live = () => t.s.db.query("SELECT id FROM oauth_grants WHERE revoked_at IS NULL").length;
  expect(live()).toBe(1);
  t.members.remove(tokenActor("op", ["admin"], t.acme), t.s.user.id);
  expect(live()).toBe(1);

  expect(() => t.s.exchange(code)).toThrow("already used");
  expect(live()).toBe(0);
});
