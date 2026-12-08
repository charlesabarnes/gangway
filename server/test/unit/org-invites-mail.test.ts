import { expect, test } from "bun:test";
import { tokenActor, type Actor } from "../../src/auth/actor.ts";
import { OrgInvitesRepo } from "../../src/db/repos/org-invites.ts";
import { OrgsRepo } from "../../src/db/repos/orgs.ts";
import { TemplatesRepo } from "../../src/db/repos/templates.ts";
import { AppError } from "../../src/errors.ts";
import type { Mail } from "../../src/mail/mailer.ts";
import { INVITE_TTL_MS, OrgInvites } from "../../src/tenancy/invites.ts";
import { insertOrg } from "../../src/tenancy/orgs.ts";
import { META, setupAccounts } from "../helpers/accounts.ts";

async function make(o: { mail?: boolean; fail?: string } = {}) {
  const s = setupAccounts();
  const orgs = new OrgsRepo(s.db, s.now);
  const acme = s.db.transaction(() =>
    insertOrg(
      { orgs, roles: s.rolesRepo, templates: new TemplatesRepo(s.db, s.now) },
      { slug: "acme", name: "Acme\r\nCo" },
      s.now(),
    ),
  );
  s.roles.reload();
  const sent: Mail[] = [];
  const invites = new OrgInvites({
    db: s.db,
    invites: new OrgInvitesRepo(s.db, s.now),
    users: s.users,
    roles: s.rolesRepo,
    orgs,
    permissionsOf: (roleId) => s.roles.for(roleId),
    suspended: () => false,
    mailer: {
      configured: o.mail ?? true,
      send: (m) => {
        if (o.fail !== undefined) {
          return Promise.reject(new Error(o.fail));
        }
        sent.push(m);
        return Promise.resolve();
      },
    },
    appOrigin: () => "https://app.example.test",
    audit: s.audit,
    now: s.now,
  });
  const { user } = await s.admin();
  s.tokensRepo.create({
    id: "tok",
    name: "tok",
    prefix: "gw_tok",
    tokenHash: "h",
    scopes: ["admin"],
    userId: null,
    expiresAt: null,
    orgId: acme.org.id,
  });
  const admin: Actor = tokenActor("tok", ["admin"], acme.org.id);
  const role = (kind: string) => acme.roles[kind]!;
  return { s, invites, sent, admin, role, user, org: acme.org };
}

function resolved(t: Awaited<ReturnType<typeof make>>, kind: string): Actor {
  t.s.users.addMember(t.org.id, t.user.id, t.role(kind));
  return {
    kind: "user",
    userId: t.user.id,
    roleId: t.role(kind),
    permissions: t.s.roles.for(t.role(kind)),
    sessionId: "s",
    orgId: t.org.id,
  };
}

const refusal = (t: Awaited<ReturnType<typeof make>>, actor: Actor, kind = "viewer") =>
  t.invites.create(actor, { email: "new@example.com", roleId: t.role(kind) }).then(
    () => "sent",
    (e: unknown) => (e instanceof AppError ? e.code : String(e)),
  );

test.each([
  ["removed", (t: Awaited<ReturnType<typeof make>>) => t.s.users.removeMember(t.org.id, t.user.id)],
  [
    "demoted",
    (t: Awaited<ReturnType<typeof make>>) =>
      t.s.users.setMemberRole(t.org.id, t.user.id, t.role("viewer")),
  ],
  [
    "disabled",
    (t: Awaited<ReturnType<typeof make>>) => t.s.users.update(t.user.id, { disabled: true }),
  ],
])("a request in flight mints no invite once its admin is %s", async (_, change) => {
  const t = await make();
  const stale = resolved(t, "admin");
  expect(await refusal(t, stale)).toBe("sent");
  change(t);
  expect(await refusal(t, stale, "member")).toBe("forbidden");
  expect(t.invites.list(t.org.id).invites.map((i) => i.role.kind)).toEqual(["viewer"]);
  expect(t.sent).toHaveLength(1);
});

test("a request in flight mints no invite once its token is revoked", async () => {
  const t = await make();
  t.s.tokensRepo.revoke("tok");
  expect(await refusal(t, t.admin)).toBe("forbidden");
  expect(await refusal(t, tokenActor("never", ["admin"], t.org.id))).toBe("forbidden");
  expect(t.invites.list(t.org.id).invites).toEqual([]);
});

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof AppError ? e.code : String(e);
  }
  return "no error";
};

test("the invitation mail carries the link, and only to the invited address", async () => {
  const t = await make();
  const made = await t.invites.create(t.admin, {
    email: "bea@example.com",
    roleId: t.role("member"),
  });
  expect(made.mail).toEqual({ sent: true });
  expect(t.sent).toHaveLength(1);
  expect(t.sent[0]).toMatchObject({ to: "bea@example.com", purpose: "invite", link: made.link });
  expect(t.sent[0]!.subject).toBe("You're invited to Acme Co on gangway at app.example.test");
  expect(t.sent[0]!.text).toContain(made.link);
  expect(t.s.actions()).toContain("org.invite.created");
});

test("a mail that fails is reported, and the invite still stands", async () => {
  const t = await make({ fail: "relay down" });
  const made = await t.invites.create(t.admin, {
    email: "bea@example.com",
    roleId: t.role("member"),
  });
  expect(made.mail).toEqual({ sent: false, error: "relay down" });
  expect(t.invites.list(t.org.id).invites.map((i) => i.email)).toEqual(["bea@example.com"]);
});

test("an org sends a bounded number of invitations an hour", async () => {
  const t = await make();
  const ask = (n: number) =>
    t.invites.create(t.admin, { email: `p${n}@example.com`, roleId: t.role("viewer") });
  for (let n = 0; n < 20; n++) {
    await ask(n);
  }
  const refused = await ask(20).then(
    () => "sent",
    (e: unknown) => (e instanceof AppError ? e.code : String(e)),
  );
  expect(refused).toBe("rate_limited");
  expect(t.sent).toHaveLength(20);
  expect(t.invites.list(t.org.id).invites).toHaveLength(20);

  t.s.clock.t += 3_600_001;
  await ask(20);
  expect(t.sent).toHaveLength(21);
});

test("an invite works for seven days and no longer", async () => {
  const t = await make({ mail: false });
  const made = await t.invites.create(t.admin, {
    email: "ada@example.com",
    roleId: t.role("member"),
  });
  expect(made.mail).toBeNull();
  const token = made.link.slice(made.link.indexOf("#") + 1);
  const { session } = t.s.sessions.issue(t.user.id, META);
  const ada: Actor = {
    kind: "user",
    userId: t.user.id,
    roleId: "admin",
    permissions: new Set(),
    sessionId: session.id,
    orgId: session.orgId,
  };

  t.s.clock.t += INVITE_TTL_MS;
  expect(codeOf(() => t.invites.accept(ada, token))).toBe("not_found");
  expect(t.invites.list(t.org.id).invites).toEqual([]);

  t.s.clock.t -= 1;
  expect(t.invites.accept(ada, token).org.id).toBe(t.org.id);
  expect(t.s.users.orgsOf(t.user.id)).toContain(t.org.id);
  expect(codeOf(() => t.invites.accept(ada, token))).toBe("not_found");
});

test("the purge drops invitations that ran out, and keeps the open ones", async () => {
  const t = await make();
  const repo = new OrgInvitesRepo(t.s.db, t.s.now);
  await t.invites.create(t.admin, { email: "old@example.com", roleId: t.role("viewer") });
  t.s.clock.t += INVITE_TTL_MS + 1;
  await t.invites.create(t.admin, { email: "new@example.com", roleId: t.role("viewer") });

  expect(repo.purge(t.s.now())).toBe(1);
  expect(repo.open(t.org.id).map((i) => i.email)).toEqual(["new@example.com"]);
  expect(repo.purge(t.s.now())).toBe(0);
});
