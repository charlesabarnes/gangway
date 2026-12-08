import { expect, test } from "bun:test";
import { orgPeople, send, tokenOf, type Call } from "../helpers/org-people.ts";

type Listed = { invites: { id: string; email: string; role: { kind: string } }[] };
type Member = { id: string; email: string; role: { id: string; kind: string | null } };

const accept = (as: Call, token: string) => as("/v1/org/invites/accept", send("POST", { token }));
const members = async (as: Call) =>
  ((await (await as("/v1/org/members")).json()) as { members: Member[] }).members;
const detail = async (res: Response) => ((await res.json()) as { detail: string }).detail;
const invites = async (as: Call) => (await (await as("/v1/org/invites")).json()) as Listed;

test("an invited person accepts and joins the org with the invite's role", async () => {
  const w = await orgPeople();
  const bea = await w.person("bea@example.com");
  const made = await w.invite(w.acme.as, "Bea@Example.com", w.acme.role("member"));
  expect(made.invite.email).toBe("bea@example.com");
  expect(made.mail).toBeNull();
  expect(made.link).toMatch(/^https:\/\/app\.[^/]+\/invite#[A-Za-z0-9_-]{43}$/);
  expect((await invites(w.acme.as)).invites.map((i) => [i.email, i.role.kind])).toEqual([
    ["bea@example.com", "member"],
  ]);

  const res = await accept(bea.as, tokenOf(made.link));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    org: { id: w.acme.id, slug: "acme" },
    role: { id: w.acme.role("member"), kind: "member" },
  });
  expect(await members(w.acme.as)).toEqual([
    expect.objectContaining({ id: bea.id, role: expect.objectContaining({ kind: "member" }) }),
  ]);
  expect((await invites(w.acme.as)).invites).toEqual([]);

  const inAcme = await w.into(bea.as, w.acme.id);
  const mine = (await (await inAcme("/v1/me/orgs")).json()) as {
    orgs: { id: string; current: boolean }[];
  };
  expect(mine.orgs.find((o) => o.current)?.id).toBe(w.acme.id);
  expect((await inAcme("/v1/previews")).status).toBe(200);
});

test("the link is single use, and only for the person it names", async () => {
  const w = await orgPeople();
  const bea = await w.person("bea@example.com");
  const eve = await w.person("eve@example.com");
  const { link } = await w.invite(w.acme.as, bea.email, w.acme.role("member"));
  const token = tokenOf(link);

  const wrong = await accept(eve.as, token);
  const never = await accept(eve.as, "A".repeat(43));
  expect(wrong.status).toBe(404);
  expect(await detail(wrong)).toBe(await detail(never));
  expect(await members(w.acme.as)).toEqual([]);

  expect((await accept(bea.as, token)).status).toBe(200);
  const again = await accept(bea.as, token);
  expect(again.status).toBe(404);
  expect((await members(w.acme.as)).map((m) => m.id)).toEqual([bea.id]);

  // Not a person: a token cannot accept, and nobody signed out can.
  expect((await accept(w.acme.as, token)).status).toBe(403);
  expect((await accept(w.session("__Host-gw_session=nope"), token)).status).toBe(401);
});

test("an expired and a revoked invite fail the same way as a wrong one", async () => {
  const w = await orgPeople();
  const bea = await w.person("bea@example.com");
  const cal = await w.person("cal@example.com");
  const old = await w.invite(w.acme.as, bea.email, w.acme.role("member"));
  const cut = await w.invite(w.acme.as, cal.email, w.acme.role("member"));
  w.sql((db) => db.query("UPDATE org_invites SET expires_at = 1 WHERE id = ?").run(old.invite.id));
  expect((await w.acme.as(`/v1/org/invites/${cut.invite.id}`, send("DELETE"))).status).toBe(204);
  expect((await w.acme.as(`/v1/org/invites/${cut.invite.id}`, send("DELETE"))).status).toBe(404);

  const never = await detail(await accept(bea.as, "A".repeat(43)));
  for (const [who, link] of [
    [bea, old.link],
    [cal, cut.link],
  ] as const) {
    const res = await accept(who.as, tokenOf(link));
    expect(res.status).toBe(404);
    expect(await detail(res)).toBe(never);
  }
  expect((await invites(w.acme.as)).invites).toEqual([]);
  expect(await members(w.acme.as)).toEqual([]);
});

test("a new invite for the same address replaces the old link", async () => {
  const w = await orgPeople();
  const bea = await w.person("bea@example.com");
  const first = await w.invite(w.acme.as, bea.email, w.acme.role("viewer"));
  const second = await w.invite(w.acme.as, bea.email, w.acme.role("member"));
  expect((await invites(w.acme.as)).invites.map((i) => i.id)).toEqual([second.invite.id]);
  expect((await accept(bea.as, tokenOf(first.link))).status).toBe(404);
  expect((await accept(bea.as, tokenOf(second.link))).status).toBe(200);

  const dup = await w.acme.as(
    "/v1/org/invites",
    send("POST", { email: bea.email, roleId: w.acme.role("member") }),
  );
  expect(dup.status).toBe(409);
});

test("another org cannot list, revoke or use an org's invites and roles", async () => {
  const w = await orgPeople();
  const other = await w.org("other");
  const bea = await w.person("bea@example.com");
  const made = await w.invite(w.acme.as, bea.email, w.acme.role("member"));

  expect((await invites(other.as)).invites).toEqual([]);
  expect((await other.as(`/v1/org/invites/${made.invite.id}`, send("DELETE"))).status).toBe(404);
  expect((await invites(w.acme.as)).invites).toHaveLength(1);

  const foreign = await other.as(
    "/v1/org/invites",
    send("POST", { email: "x@example.com", roleId: w.acme.role("member") }),
  );
  expect(foreign.status).toBe(422);

  // Accepting joins the inviting org only, whatever org the session is in.
  const mine = await w.join(other, bea, "viewer");
  expect((await accept(mine, tokenOf(made.link))).status).toBe(200);
  expect((await members(other.as)).map((m) => m.role.kind)).toEqual(["viewer"]);
  expect((await members(w.acme.as)).map((m) => m.role.kind)).toEqual(["member"]);
});

test("nobody grants a role that holds a permission they do not", async () => {
  const w = await orgPeople();
  const bea = await w.person("bea@example.com");
  const inAcme = await w.join(w.acme, bea, "member");
  const ask = (as: Call, kind: string) =>
    as("/v1/org/invites", send("POST", { email: "new@example.com", roleId: w.acme.role(kind) }));

  expect((await ask(inAcme, "viewer")).status).toBe(403);
  // The member role gains the permission; making an org reloads what each role holds.
  w.sql((db) =>
    db
      .query("INSERT INTO role_permissions (role_id, permission_id) VALUES (?, 'org.members')")
      .run(w.acme.role("member")),
  );
  await w.org("reload");

  expect((await ask(inAcme, "admin")).status).toBe(403);
  expect((await invites(w.acme.as)).invites).toEqual([]);
  expect((await ask(inAcme, "viewer")).status).toBe(201);
  expect((await ask(inAcme, "member")).status).toBe(201);
});

test("members and open invites together stay within maxMembers", async () => {
  const w = await orgPeople();
  const bea = await w.person("bea@example.com");
  const cal = await w.person("cal@example.com");
  const limit = async (maxMembers: number) => {
    const res = await w.home(
      `/v1/operator/orgs/${w.acme.id}/limits`,
      send("PUT", { limits: { maxMembers } }),
    );
    expect(res.status).toBe(200);
  };
  const ask = (email: string) =>
    w.acme.as("/v1/org/invites", send("POST", { email, roleId: w.acme.role("member") }));

  await limit(2);
  const first = await w.invite(w.acme.as, bea.email, w.acme.role("member"));
  await w.invite(w.acme.as, cal.email, w.acme.role("member"));
  const full = await ask("dee@example.com");
  expect(full.status).toBe(409);
  expect(await full.text()).toContain("allows 2 people");
  // Sending one again takes no new seat.
  const second = await w.invite(w.acme.as, cal.email, w.acme.role("member"));

  expect((await accept(bea.as, tokenOf(first.link))).status).toBe(200);
  expect((await ask("dee@example.com")).status).toBe(409);

  // The plan shrank after the invite went out: accepting is refused, and the invite stays.
  await limit(1);
  const late = await accept(cal.as, tokenOf(second.link));
  expect(late.status).toBe(409);
  const fresh = w.sql(
    (db) =>
      db.query("SELECT count(*) AS n FROM org_invites WHERE accepted_at IS NULL").get() as {
        n: number;
      },
  );
  expect(fresh.n).toBe(1);
  expect((await members(w.acme.as)).map((m) => m.id)).toEqual([bea.id]);
});

test("a suspended org neither invites nor gains a member", async () => {
  const w = await orgPeople();
  const bea = await w.person("bea@example.com");
  const { link } = await w.invite(w.acme.as, bea.email, w.acme.role("member"));
  const stop = await w.home(
    `/v1/operator/orgs/${w.acme.id}/suspend`,
    send("POST", { reason: "unpaid" }),
  );
  expect(stop.status).toBe(200);

  const ask = await w.acme.as(
    "/v1/org/invites",
    send("POST", { email: "cal@example.com", roleId: w.acme.role("member") }),
  );
  expect(ask.status).toBe(403);
  expect((await accept(bea.as, tokenOf(link))).status).toBe(404);
  expect(await members(w.acme.as)).toEqual([]);

  expect((await w.home(`/v1/operator/orgs/${w.acme.id}/resume`, send("POST"))).status).toBe(200);
  expect((await accept(bea.as, tokenOf(link))).status).toBe(200);
});

test("the token is kept only as a hash, out of lists and the audit log", async () => {
  const w = await orgPeople();
  const bea = await w.person("bea@example.com");
  const cal = await w.person("cal@example.com");
  const kept = await w.invite(w.acme.as, bea.email, w.acme.role("member"));
  const cut = await w.invite(w.acme.as, cal.email, w.acme.role("member"));
  await w.acme.as(`/v1/org/invites/${cut.invite.id}`, send("DELETE"));
  expect((await accept(bea.as, tokenOf(kept.link))).status).toBe(200);

  const audit = await (await w.acme.as("/v1/audit")).text();
  const { entries } = JSON.parse(audit) as { entries: { action: string }[] };
  expect(entries.map((e) => e.action)).toEqual(
    expect.arrayContaining(["org.invite.created", "org.invite.revoked", "org.invite.accepted"]),
  );
  const listed = await (await w.acme.as("/v1/org/invites")).text();
  const stored = JSON.stringify(
    w.sql((db) => [
      db.query("SELECT * FROM org_invites").all(),
      db.query("SELECT * FROM audit").all(),
    ]),
  );
  for (const made of [kept, cut]) {
    for (const text of [audit, listed, stored]) {
      expect(text).not.toContain(tokenOf(made.link));
    }
  }
});

test("the home org's people stay under Users", async () => {
  const w = await orgPeople();
  const res = await w.home(
    "/v1/org/invites",
    send("POST", { email: "x@example.com", roleId: "viewer" }),
  );
  expect(res.status).toBe(409);
  expect(await res.text()).toContain("under Users");
});
