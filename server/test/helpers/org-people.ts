/** One real boot with the home org and "acme", acme's ownerless admin token, and people. */
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { join } from "node:path";
import { API, APP, browser, cookieOf, E2E_PASSWORD } from "./boot-e2e.ts";
import { tempDir } from "./db.ts";
import { bootWithFakeDaemon, client } from "./fake-daemon.ts";
import { freePort } from "./free-port.ts";

export type Call = (path: string, init?: RequestInit) => Promise<Response>;
export type RoleName = { id: string; name: string; kind: string | null };
export type Invited = { invite: { id: string; email: string }; link: string; mail: unknown };

export const send = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

export const tokenOf = (link: string) => link.slice(link.indexOf("#") + 1);

export async function orgPeople() {
  const dir = tempDir();
  const running = await bootWithFakeDaemon(dir, await freePort());
  const admin = client(running);
  const raw = browser(running);
  const home: Call = (path, init) => admin(API, path, init);
  const sql = <T>(fn: (db: Database) => T): T => {
    const db = new Database(join(dir, "gangway.db"));
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };

  const bearer =
    (secret: string): Call =>
    (path, init) =>
      admin(API, path, {
        ...init,
        headers: {
          ...(init?.headers as Record<string, string> | undefined),
          authorization: `Bearer ${secret}`,
        },
      });

  /** A new org, the call of its ownerless admin token, and its roles by kind. */
  const org = async (slug: string) => {
    const made = await home("/v1/operator/orgs", send("POST", { slug, name: slug.toUpperCase() }));
    expect(made.status).toBe(201);
    const id = ((await made.json()) as { org: { id: string } }).org.id;
    const minted = await home(
      "/v1/tokens",
      send("POST", { name: `${slug}-org`, scopes: ["admin"] }),
    );
    const { secret, token } = (await minted.json()) as { secret: string; token: { id: string } };
    sql((db) => db.query("UPDATE api_tokens SET org_id = ? WHERE id = ?").run(id, token.id));
    const as = bearer(secret);
    const { roles } = (await (await as("/v1/org/invites")).json()) as { roles: RoleName[] };
    const role = (kind: string) => roles.find((r) => r.kind === kind)!.id;
    return { id, as, role };
  };

  const session =
    (cookie: string): Call =>
    (path, init) =>
      raw(APP, path, {
        ...init,
        headers: {
          ...(init?.headers as Record<string, string> | undefined),
          cookie,
          origin: `https://${APP}:${running.listener.port}`,
        },
      });

  const login = async (email: string) => {
    const res = await raw(APP, "/v1/auth/login", send("POST", { email, password: E2E_PASSWORD }));
    expect(res.status).toBe(200);
    return cookieOf(res);
  };

  /** Someone with an account in the home org, signed in there. */
  const person = async (email: string) => {
    const added = await home(
      "/v1/users",
      send("POST", { email, roleId: "viewer", password: E2E_PASSWORD }),
    );
    expect(added.status).toBe(201);
    const { user } = (await added.json()) as { user: { id: string } };
    return { id: user.id, email, as: session(await login(email)) };
  };

  const invite = async (as: Call, email: string, roleId: string) => {
    const res = await as("/v1/org/invites", send("POST", { email, roleId }));
    expect(res.status).toBe(201);
    return (await res.json()) as Invited;
  };

  /** The person's session moved into `orgId`. */
  const into = async (as: Call, orgId: string) => {
    const res = await as("/v1/session/org", send("PUT", { orgId }));
    expect(res.status).toBe(200);
    return session(cookieOf(res));
  };

  /** Invites the person with a role of that kind, and they accept and move there. */
  const join_ = async (
    o: { id: string; as: Call; role: (kind: string) => string },
    p: { email: string; as: Call },
    kind: string,
  ) => {
    const { link } = await invite(o.as, p.email, o.role(kind));
    const res = await p.as("/v1/org/invites/accept", send("POST", { token: tokenOf(link) }));
    expect(res.status).toBe(200);
    return into(p.as, o.id);
  };

  const acme = await org("acme");
  return { running, home, sql, org, person, invite, into, join: join_, login, session, acme };
}
