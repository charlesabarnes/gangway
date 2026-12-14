import { expect, test } from "bun:test";
import { Hono } from "hono";
import type { Permission } from "@gangway/shared/permissions";
import type { AppEnv } from "../../src/app/env.ts";
import { errorHandler } from "../../src/app/problem.ts";
import { orgBillingRoutes } from "../../src/app/routes/org-billing.ts";
import { orgRoutes } from "../../src/app/routes/org.ts";
import type { Actor } from "../../src/auth/actor.ts";
import { Billing } from "../../src/billing/provider.ts";
import { Logger } from "../../src/logger.ts";
import { setupAccounts } from "../helpers/accounts.ts";
import { onCleanup } from "../helpers/cleanup.ts";
import { freePort } from "../helpers/free-port.ts";
import { orgPeople, send } from "../helpers/org-people.ts";

const TOKEN = "bt_provider_secret_0123456789";
const APP = "https://gangway.example.com";

const OVERVIEW = {
  plan: { id: "free", name: "Free", paid: false },
  status: null,
  seats: null,
  usage: ["1 of 3 sites"],
  plans: [
    { id: "free", name: "Free", price: "$0", includes: ["3 sites"], current: true },
    { id: "pro", name: "Pro", price: "$12 a month", includes: ["Apps"], current: false },
  ],
};

type Seen = { method: string; url: string; auth: string | null; body: unknown };
type Reply = (seen: Seen) => Response | Promise<Response>;

const user = (permissions: Permission[], orgId = "acme"): Actor => ({
  kind: "user",
  userId: "u1",
  roleId: "r1",
  sessionId: "s1",
  orgId,
  permissions: new Set(permissions),
});

async function provider(reply: Reply) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    port: await freePort(),
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const body = req.method === "POST" ? await req.json() : null;
      const s = { method: req.method, url: req.url, auth: req.headers.get("authorization"), body };
      seen.push(s);
      return reply(s);
    },
  });
  onCleanup(() => server.stop(true));
  return { seen, api: `http://127.0.0.1:${server.port}` };
}

type Setup = {
  reply?: Reply;
  actor?: Actor;
  token?: string;
  api?: string;
  subject?: string | undefined;
  timeoutMs?: number;
};

async function world(o: Setup = {}) {
  const p = await provider(o.reply ?? (() => Response.json(OVERVIEW)));
  const logs: string[] = [];
  const logger = new Logger("debug", {}, (l) => logs.push(l));
  const billing = new Billing({
    api: () => o.api ?? p.api,
    token: () => o.token ?? TOKEN,
    logger,
    ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
  });
  const actor = o.actor ?? user(["org.read", "org.billing"]);
  const api = new Hono<AppEnv>();
  api.use("*", async (c, next) => {
    c.set("requestId", "req-1");
    c.set("actor", actor);
    await next();
  });
  api.onError(errorHandler(logger));
  orgRoutes(api, {
    orgs: {
      get: (id) => ({ id, slug: id, name: id, home: false, state: "active" }) as never,
      limitsOf: () => undefined,
    },
    users: { membersOf: () => [], memberCount: () => 0 },
    previews: { list: () => [] },
    bytesUsed: () => 0,
    buildMsUsed: () => 0,
    billingUrl: () => "https://cloud.example.com/billing",
    billingOn: () => billing.on,
  });
  orgBillingRoutes(api, {
    billing,
    subjectOf: () => ("subject" in o ? o.subject : "sub 1/ä"),
    appOrigin: () => APP,
  });
  const get = (path: string) => api.request(path);
  const post = (path: string, body: unknown) => api.request(path, send("POST", body));
  return { ...p, logs, get, post };
}

const detail = async (res: Response) => ((await res.json()) as { detail: string }).detail;
const billingFlag = async (w: Awaited<ReturnType<typeof world>>) =>
  ((await (await w.get("/org")).json()) as { billing: boolean; billingUrl: string | null }).billing;

test("with the provider set, the org's people read its plan from it", async () => {
  const w = await world({
    reply: () => Response.json({ ...OVERVIEW, internal: "x", plan: { ...OVERVIEW.plan, cost: 1 } }),
  });
  expect(await billingFlag(w)).toBe(true);
  const res = await w.get("/org/billing");
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(await res.json()).toEqual(OVERVIEW);
  expect(w.seen).toHaveLength(1);
  const url = new URL(w.seen[0]!.url);
  expect(url.pathname).toBe("/orgs/acme/billing");
  expect(url.searchParams.get("subject")).toBe("sub 1/ä");
  expect(w.seen[0]!.auth).toBe(`Bearer ${TOKEN}`);
});

test("billing is off, and answers 404, unless both the URL and the token are set", async () => {
  for (const off of [{ token: "" }, { api: "" }]) {
    const w = await world(off);
    expect(await billingFlag(w)).toBe(false);
    const res = await w.get("/org/billing");
    expect(res.status).toBe(404);
    expect(await detail(res)).toBe("billing is not set up on this server");
    expect((await w.post("/org/billing/plan", { plan: "pro" })).status).toBe(404);
    expect(w.seen).toEqual([]);
  }
});

test("someone without the permission is refused, and the provider is never asked", async () => {
  const w = await world({ actor: user(["org.read", "org.members"]) });
  expect(await billingFlag(w)).toBe(false);
  expect((await w.get("/org/billing")).status).toBe(403);
  expect((await w.post("/org/billing/plan", {})).status).toBe(403);
  expect(w.seen).toEqual([]);
});

test("a person with no identity at the sign-in provider gets a 409", async () => {
  const token: Actor = {
    kind: "token",
    tokenId: "t1",
    scopes: ["admin"],
    userId: "u1",
    orgId: "acme",
    permissions: new Set<Permission>(["org.billing"]),
  };
  for (const o of [{ subject: undefined }, { actor: token }]) {
    const w = await world(o);
    for (const res of [await w.get("/org/billing"), await w.post("/org/billing/plan", {})]) {
      expect(res.status).toBe(409);
      expect(await detail(res)).toContain("sign-in provider");
    }
    expect(w.seen).toEqual([]);
  }
});

test("a plan change goes to the provider for the actor's own org and comes back", async () => {
  const w = await world({ reply: () => Response.json({ url: "https://pay.example.com/c/1" }) });
  const res = await w.post("/org/billing/plan", { plan: "pro" });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ url: "https://pay.example.com/c/1" });
  expect(w.seen[0]).toMatchObject({ method: "POST", auth: `Bearer ${TOKEN}` });
  expect(new URL(w.seen[0]!.url).pathname).toBe("/orgs/acme/plan");
  expect(w.seen[0]!.body).toEqual({
    subject: "sub 1/ä",
    plan: "pro",
    returnUrl: `${APP}/org?billing=done`,
  });

  expect((await w.post("/org/billing/plan", {})).status).toBe(200);
  expect(w.seen[1]!.body).toEqual({ subject: "sub 1/ä", returnUrl: `${APP}/org?billing=done` });
});

test("the client names neither the org nor where payment returns to", async () => {
  const w = await world({ reply: () => Response.json({ url: "https://pay.example.com/c/1" }) });
  for (const extra of [
    { orgId: "other" },
    { returnUrl: "https://evil.example.com" },
    { subject: "x" },
  ]) {
    expect((await w.post("/org/billing/plan", { plan: "pro", ...extra })).status).toBe(422);
  }
  expect((await w.post("/org/billing/plan", { plan: "" })).status).toBe(422);
  expect(w.seen).toEqual([]);
});

test("a payment URL that is not https is refused", async () => {
  for (const url of ["http://pay.example.com/c/1", "javascript:alert(1)", "/checkout", 7]) {
    const w = await world({ reply: () => Response.json({ url }) });
    const res = await w.post("/org/billing/plan", { plan: "pro" });
    expect(res.status).toBe(502);
    expect(await detail(res)).toBe(
      "the billing service sent an answer gangway does not understand",
    );
  }
});

test("a provider that fails is a 502 with a plain message", async () => {
  const down = "the billing service did not answer; try again in a moment";
  const cases: [Reply, string][] = [
    [() => Response.json({ error: "database on fire" }, { status: 500 }), down],
    [() => new Response("<html>bad gateway</html>", { status: 503 }), down],
    [() => Response.json({ error: "no such plan" }, { status: 400 }), "refused that: no such plan"],
    [() => Response.json({ plan: "free" }), "does not understand"],
    [() => new Response("not json"), "does not understand"],
    [() => Response.redirect("https://elsewhere.example.com/", 302), down],
  ];
  for (const [reply, message] of cases) {
    const w = await world({ reply });
    for (const res of [await w.get("/org/billing"), await w.post("/org/billing/plan", {})]) {
      expect(res.status).toBe(502);
      expect(res.headers.get("content-type")).toBe("application/problem+json");
      expect(await detail(res)).toContain(message);
    }
  }
});

test("a provider that does not answer in time is a 502", async () => {
  const w = await world({
    timeoutMs: 50,
    reply: async () => {
      await Bun.sleep(400);
      return Response.json(OVERVIEW);
    },
  });
  const res = await w.get("/org/billing");
  expect(res.status).toBe(502);
  expect(await detail(res)).toContain("did not answer");
});

test("the provider's token reaches neither a response nor the log", async () => {
  const replies: Reply[] = [
    () => Response.json(OVERVIEW),
    () => Response.json({ error: `bad token ${TOKEN}` }, { status: 401 }),
    () => Response.json({ error: `bad token ${TOKEN}` }, { status: 500 }),
    () => Response.json({ url: `http://pay.example.com/?t=${TOKEN}` }),
  ];
  for (const reply of replies) {
    const w = await world({ reply });
    for (const res of [
      await w.get("/org"),
      await w.get("/org/billing"),
      await w.post("/org/billing/plan", { plan: "pro" }),
    ]) {
      expect(await res.text()).not.toContain(TOKEN);
      expect(JSON.stringify([...res.headers])).not.toContain(TOKEN);
    }
    expect(w.logs.join("\n")).not.toContain(TOKEN);
  }
});

test("the subject is the person's own at the configured issuer, slash or not", async () => {
  const a = setupAccounts();
  const { user: ada } = await a.admin();
  a.identities.link("https://id.example.com/", "sub-ada", ada.id);
  a.identities.link("https://other.example.com", "sub-elsewhere", ada.id);
  expect(a.identities.subjectFor(ada.id, "https://id.example.com")).toBe("sub-ada");
  expect(a.identities.subjectFor(ada.id, "https://id.example.com/")).toBe("sub-ada");
  expect(a.identities.subjectFor(ada.id, "https://other.example.com/")).toBe("sub-elsewhere");
  expect(a.identities.subjectFor(ada.id, "https://nobody.example.com")).toBeUndefined();
  expect(a.identities.subjectFor("someone-else", "https://id.example.com")).toBeUndefined();
});

test("a booted server has billing off, and grants it to who manages members", async () => {
  const w = await orgPeople();
  const overview = (await (await w.acme.as("/v1/org")).json()) as { billing: boolean };
  expect(overview.billing).toBe(false);
  expect((await w.acme.as("/v1/org/billing")).status).toBe(404);
  expect((await w.acme.as("/v1/org/billing/plan", send("POST", {}))).status).toBe(404);

  const bea = await w.person("bea@example.com");
  const beaIn = await w.join(w.acme, bea, "member");
  expect((await beaIn("/v1/org/billing")).status).toBe(403);

  const held = (permission: string) =>
    w.sql((db) =>
      (
        db
          .query("SELECT role_id FROM role_permissions WHERE permission_id = ? ORDER BY role_id")
          .all(permission) as { role_id: string }[]
      ).map((r) => r.role_id),
    );
  expect(held("org.billing")).toEqual(held("org.members"));
  expect(held("org.billing")).toContain(w.acme.role("admin"));
  expect(held("org.billing")).not.toContain(w.acme.role("member"));
});
