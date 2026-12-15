/** The `mcp` surface, driven with real JSON-RPC in both protocol eras. */
import { describe, expect, test } from "bun:test";
import { guideMarkdown } from "@gangway/shared/artifact/index";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MCP_BODY_BYTES, McpSurface } from "../../src/app/mcp-surface.ts";
import { staticTokenVerifier, tokenActor } from "../../src/auth/actor.ts";
import { artifactPrompt, INSTRUCTIONS } from "../../src/mcp/guide.ts";
import { MAX_BYTES } from "../../src/mcp/pack.ts";
import { resolvePreview } from "../../src/mcp/resolve.ts";
import { WriteRates } from "../../src/previews/write-rates.ts";
import { PUSH_WORKFLOW_PATH_IN_REPO, WORKFLOW_PATH_IN_REPO } from "../../src/projects/workflow.ts";
import { silentLogger } from "../helpers/logger.ts";
import { setupTools } from "../helpers/mcp-tools.ts";
import { HOME_ORG_ID } from "../../src/db/repos/orgs.ts";

const TOKEN = "gw_mcp_test_token_0123456789abcdefghijk";
const MODERN = "2026-07-28";
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": MODERN,
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

// Every tool is classified here by hand: a new tool fails the walk below until it is added.
const READ_TOOLS = ["catalog", "domains", "logs", "project", "secrets", "status", "theme"];
const WRITE_TOOLS = [
  "connect_project",
  "deploy",
  "destroy",
  "extend",
  "set_domains",
  "set_secrets",
  "set_theme",
  "share",
];

type Listed = {
  name: string;
  title?: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
  _meta?: { securitySchemes?: { type: string; scopes: string[] }[] };
};
type Message = { id?: number; result?: any; error?: any; method?: string };

function surface() {
  const s = setupTools();
  const mcp = new McpSurface({
    tools: s.tools,
    verifyToken: staticTokenVerifier(TOKEN, HOME_ORG_ID),
    logger: silentLogger(),
  });
  const h = mcp.handler();
  const call = (
    init: {
      method?: string;
      path?: string;
      body?: unknown;
      headers?: Record<string, string>;
      token?: string | null;
    } = {},
  ) =>
    Promise.resolve(
      h(
        new Request(`https://mcp.preview.localhost:8443${init.path ?? "/"}`, {
          method: init.method ?? "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? TOKEN}` }),
            ...init.headers,
          },
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        }),
        { clientIp: "203.0.113.9" },
      ),
    );
  /** The JSON-RPC messages in an SSE body. */
  const messages = async (res: Response) =>
    (await res.text())
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => JSON.parse(l.slice(6)) as Message);
  const modern = (id: number, method: string, params: Record<string, unknown> = {}) =>
    call({
      body: {
        jsonrpc: "2.0",
        id,
        method,
        params: { ...params, _meta: { ...ENVELOPE, ...(params["_meta"] as object | undefined) } },
      },
      headers: {
        "mcp-protocol-version": MODERN,
        "mcp-method": method,
        ...(method === "tools/call" || method === "prompts/get"
          ? { "mcp-name": String(params["name"]) }
          : {}),
      },
    });
  const initialize = (clientName: string) =>
    call({
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: clientName, version: "1" },
        },
      },
    });
  return { ...s, mcp, call, messages, modern, initialize };
}

describe("the mcp surface", () => {
  test.each([
    ["no credential", null],
    ["a wrong credential", "gw_wrong"],
  ])("%s is a 401 with a Bearer challenge", async (_what, token) => {
    const s = surface();
    const res = await s.call({
      token,
      body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toStartWith("Bearer");
  });

  test("a browser request is 403; GET and DELETE are 405; other paths 404", async () => {
    const s = surface();
    expect(
      (await s.call({ headers: { origin: "https://evil.preview.localhost:8443" }, body: {} }))
        .status,
    ).toBe(403);
    expect((await s.call({ method: "GET" })).status).toBe(405);
    expect((await s.call({ method: "DELETE" })).status).toBe(405);
    expect((await s.call({ path: "/v1/previews", method: "GET" })).status).toBe(404);
  });

  test("a token with the operator scope is refused before any tool is reached", async () => {
    const s = setupTools();
    const mcp = new McpSurface({
      tools: s.tools,
      verifyToken: () => tokenActor("t-operator", ["operator"], HOME_ORG_ID),
      logger: silentLogger(),
    });
    const res = await mcp.handler()(
      new Request("https://mcp.preview.localhost:8443/", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      { clientIp: "203.0.113.9" },
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("operator");
    expect(mcp.open).toBe(0);
  });

  test("2026-07-28: tools/list names the fifteen tools; tools/call deploys and answers", async () => {
    const s = surface();
    const list = await s.messages(await s.modern(1, "tools/list"));
    expect(
      list
        .at(-1)!
        .result.tools.map((t: { name: string }) => t.name)
        .sort(),
    ).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());

    const res = await s.modern(2, "tools/call", {
      name: "deploy",
      arguments: { files: { "index.html": "<p>modern</p>" }, name: "modern", visibility: "public" },
      _meta: { progressToken: "p1" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const msgs = await s.messages(res);
    expect(msgs.some((m) => m.method === "notifications/progress")).toBe(true);
    const result = msgs.find((m) => m.id === 2)!.result;
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toStartWith("ready: https://modern.preview.localhost:8443/");
    expect(s.mcp.open).toBe(0);
  });

  test("a body past the cap is a 413, and is not read to its end", async () => {
    const s = surface();
    const signedIn = new McpSurface({
      tools: s.tools,
      verifyToken: () => tokenActor("oauth:grant-1", ["read", "deploy"], HOME_ORG_ID),
      logger: silentLogger(),
    });
    const CHUNK = 64 * 1024;
    let sent = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        sent += CHUNK;
        c.enqueue(new Uint8Array(CHUNK).fill(0x61));
      },
      cancel() {
        cancelled = true;
      },
    });
    const post = (headers: Record<string, string>) =>
      signedIn.handler()(
        new Request("https://mcp.preview.localhost:8443/", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${TOKEN}`,
            ...headers,
          },
          body,
          duplex: "half",
        }),
        { clientIp: "203.0.113.9" },
      );
    const res = await post({});
    expect(res.status).toBe(413);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(sent).toBeLessThanOrEqual(MCP_BODY_BYTES + 2 * CHUNK);
    expect(cancelled).toBe(true);
    expect(signedIn.open).toBe(0);

    const declared = await s.call({
      body: {},
      headers: { "content-length": String(MCP_BODY_BYTES + 1) },
    });
    expect(declared.status).toBe(413);
  });

  test("a body past the cap from no one is a 401 before a byte is read", async () => {
    const s = surface();
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(1024));
      },
    });
    const res = await s.mcp.handler()(
      new Request("https://mcp.preview.localhost:8443/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        duplex: "half",
      }),
      { clientIp: "203.0.113.9" },
    );
    expect(res.status).toBe(401);
    expect(pulled).toBeLessThanOrEqual(2);
  });

  test("the largest deploy a tool accepts fits under the cap, however it is escaped", async () => {
    const s = surface();
    const page = "\u0001".repeat(MAX_BYTES);
    expect(JSON.stringify(page).length).toBe(6 * MAX_BYTES + 2);
    expect(6 * MAX_BYTES + 64 * 1024).toBeLessThan(MCP_BODY_BYTES);
    const res = await s.modern(2, "tools/call", {
      name: "deploy",
      arguments: { files: { "index.html": page }, name: "widest", visibility: "public" },
    });
    expect(res.status).toBe(200);
    const result = (await s.messages(res)).find((m) => m.id === 2)!.result;
    expect(result.isError).toBeFalsy();
  });

  test("a deploy with the org's own host down is a tool error that says what to do", async () => {
    const s = surface();
    const local = s.ctx.hosts.get("local")!;
    s.ctx.hosts.upsert({ ...local, orgId: HOME_ORG_ID });
    s.ctx.hosts.setState("local", "unreachable", "dial tcp 10.0.0.5:22: timeout");
    const res = await s.modern(2, "tools/call", {
      name: "deploy",
      arguments: { image: "traefik/whoami:v1.10", port: 80, name: "away", visibility: "public" },
    });
    const result = (await s.messages(res)).find((m) => m.id === 2)!.result;
    expect(result.isError).toBe(true);
    const said = result.content[0].text as string;
    expect(said).toContain("deploy refused: no reachable host");
    expect(said).toContain("this organization's own host is unreachable");
    expect(said).toContain("does not fall back to shared hosts");
    expect(said).not.toContain("10.0.0.5");
  });

  test("a deploy past the org's write rate is a tool error that says when to retry", async () => {
    const s = surface();
    s.ctx.writeRates = new WriteRates(() => ({ burst: 1, perMinute: 30 }), { now: () => 5 });
    const deployed = async (id: number, name: string) => {
      const res = await s.modern(id, "tools/call", {
        name: "deploy",
        arguments: { files: { "index.html": "<p>hi</p>" }, name, visibility: "public" },
      });
      return (await s.messages(res)).find((m) => m.id === id)!.result;
    };
    expect((await deployed(2, "first")).isError).toBeFalsy();
    const refused = await deployed(3, "second");
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("too fast; try again in 2s");
    const edited = await s.modern(4, "tools/call", {
      name: "deploy",
      arguments: { preview: "first", files: { "index.html": "<p>again</p>" } },
    });
    const again = (await s.messages(edited)).find((m) => m.id === 4)!.result;
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain("too fast; try again in 2s");
  });

  test("tool schemas are plain JSON Schema, and arguments are still checked", async () => {
    const s = surface();
    const tools = (await s.messages(await s.modern(1, "tools/list"))).at(-1)!.result.tools;
    const text = JSON.stringify(tools.map((t: { inputSchema: unknown }) => t.inputSchema));
    expect(text).not.toContain("$schema");
    expect(text).not.toContain("propertyNames");
    expect(text).not.toMatch(/"type":\[/);
    expect(text).toContain('"additionalProperties":{"type":"string"}');

    const res = await s.modern(2, "tools/call", {
      name: "deploy",
      arguments: { files: { "index.html": 42 }, name: "bad" },
    });
    const result = (await s.messages(res)).find((m) => m.id === 2)!;
    expect(result.error ?? result.result.isError).toBeTruthy();
  });

  test("every tool has a title and a short name, and is read-only or destructive", async () => {
    const s = surface();
    const tools: Listed[] = (await s.messages(await s.modern(1, "tools/list"))).at(-1)!.result
      .tools;
    expect(tools.map((t) => t.name).sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    for (const t of tools) {
      const reads = t.annotations?.readOnlyHint === true;
      const destroys = t.annotations?.destructiveHint === true;
      expect([t.name, t.title]).toEqual([t.name, expect.stringMatching(/\S/)]);
      expect(t.name).toMatch(/^[a-z][a-z_]{0,63}$/);
      expect([t.name, reads]).toEqual([t.name, READ_TOOLS.includes(t.name)]);
      expect([t.name, destroys]).toEqual([t.name, WRITE_TOOLS.includes(t.name)]);
      expect([t.name, reads !== destroys]).toEqual([t.name, true]);
      // Each of the three is said outright: a directory reads a missing hint as its worst case.
      for (const hint of ["readOnlyHint", "destructiveHint", "openWorldHint"] as const) {
        expect([t.name, hint, typeof t.annotations?.[hint]]).toEqual([t.name, hint, "boolean"]);
      }
    }
  });

  test("every tool says it needs a sign-in, and the scope to ask for", async () => {
    const s = surface();
    const tools: Listed[] = (await s.messages(await s.modern(1, "tools/list"))).at(-1)!.result
      .tools;
    const scopes = Object.fromEntries(
      tools.map((t) => {
        expect([t.name, t._meta?.securitySchemes?.map((x) => x.type)]).toEqual([
          t.name,
          ["oauth2"],
        ]);
        return [t.name, t._meta!.securitySchemes![0]!.scopes.join(" ")];
      }),
    );
    expect(scopes).toEqual({
      catalog: "read",
      connect_project: "projects",
      deploy: "deploy",
      destroy: "deploy",
      domains: "deploy",
      extend: "deploy",
      logs: "read",
      project: "projects",
      secrets: "secrets",
      set_domains: "deploy",
      set_secrets: "secrets",
      set_theme: "themes",
      share: "deploy",
      status: "read",
      theme: "themes",
    });
  });

  test.each([
    ["domains", { target: { org: true }, claim: "*.new.example" }],
    ["domains", { target: { org: true }, check: true }],
    ["secrets", { target: { org: true }, set: { A: "1" } }],
    ["secrets", { target: { org: true }, upload: "new" }],
    ["project", { repository: "acme/shop", branch: "main" }],
    ["project", { repository: "acme/shop", name: "Shop" }],
    ["theme", { id: "acme", name: "Acme" }],
    ["theme", { id: "chart", makeDefault: true }],
  ])("the read tool %s refuses a write argument: %j", async (name, args) => {
    const s = surface();
    const res = await s.modern(2, "tools/call", { name, arguments: args });
    const answer = (await s.messages(res)).find((m) => m.id === 2)!;
    expect(answer.error ?? answer.result.isError).toBeTruthy();
    expect(JSON.stringify(answer)).toMatch(/[Uu]nrecognized key/);
    expect(s.projects.list()).toHaveLength(0);
    expect(s.audit.page({ limit: 10 }).entries).toHaveLength(0);
  });

  test("share has no read mode: it needs an action, and status carries the link", async () => {
    const s = surface();
    const res = await s.modern(2, "tools/call", { name: "share", arguments: { preview: "x" } });
    const answer = (await s.messages(res)).find((m) => m.id === 2)!;
    expect(answer.error ?? answer.result.isError).toBeTruthy();
    expect(JSON.stringify(answer)).toContain("action");
  });

  test("any client gets the instructions on connect and a generate-artifact prompt", async () => {
    const s = surface();
    const init = await s.messages(await s.initialize("codex"));
    expect(init[0]!.result.instructions).toBe(INSTRUCTIONS);
    expect(init[0]!.result.capabilities.prompts).toBeDefined();
    const list = await s.messages(await s.modern(2, "prompts/list"));
    expect(list.at(-1)!.result.prompts.map((p: { name: string }) => p.name)).toEqual([
      "generate-artifact",
    ]);
    const got = await s.messages(
      await s.modern(3, "prompts/get", {
        name: "generate-artifact",
        arguments: { what: "a pomodoro timer" },
      }),
    );
    const text = got.at(-1)!.result.messages[0].content.text as string;
    expect(text).toStartWith("What to build: a pomodoro timer");
    expect(text).toContain('upload: "new"');
    // A prompt is not a tool.
    expect((await s.messages(await s.modern(4, "tools/list"))).at(-1)!.result.tools).toHaveLength(
      15,
    );
  });

  test("the plugin's skill and the server's guide agree on the rules that matter", () => {
    const skill = readFileSync(
      join(import.meta.dir, "../../../plugin/gangway/skills/generate-artifact/SKILL.md"),
      "utf8",
    );
    for (const text of [skill, artifactPrompt(undefined), INSTRUCTIONS]) {
      for (const rule of [
        "bunfig.toml",
        'upload: "new"',
        "check",
        'preview: "<name>"',
        "$PORT",
        'source: "runtime"',
        "the host's own artifacts",
        "the server's setting decides",
        "own deploy",
      ]) {
        expect(text.replace(/`/g, "")).toContain(
          rule.replace("$PORT", text === INSTRUCTIONS ? "$PORT" : "PORT"),
        );
      }
    }
    expect(INSTRUCTIONS.length).toBeLessThan(1400);
    for (const text of [skill, artifactPrompt(undefined), INSTRUCTIONS]) {
      expect(text.replace(/`/g, "")).toContain("artifact.md");
    }
  });

  test("the plugin's setup skill names the tool and the file the server hands out", () => {
    const skill = readFileSync(
      join(import.meta.dir, "../../../plugin/gangway/skills/setup-pr-previews/SKILL.md"),
      "utf8",
    );
    expect(skill).toContain("MCP `connect_project` tool");
    expect(skill).toContain(WORKFLOW_PATH_IN_REPO);
    expect(skill).toContain(PUSH_WORKFLOW_PATH_IN_REPO);
    expect(skill).toContain("<!-- gangway-preview -->");
    expect(
      readFileSync(join(import.meta.dir, "../../src/projects/workflow.template.yaml"), "utf8"),
    ).toContain("<!-- gangway-preview -->");
  });

  test("the plugin's catalog.md is the catalog, regenerated", () => {
    const md = readFileSync(
      join(import.meta.dir, "../../../plugin/gangway/skills/generate-artifact/catalog.md"),
      "utf8",
    );
    expect(md).toBe(guideMarkdown());
  });

  test("2025-11-25: initialize, then a call whose refusal is a readable tool error", async () => {
    const s = surface();
    const init = await s.messages(await s.initialize("old"));
    expect(init[0]!.result.serverInfo.name).toBe("gangway");
    const res = await s.messages(
      await s.call({
        headers: { "mcp-protocol-version": "2025-11-25" },
        body: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "status", arguments: { preview: "ghost" } },
        },
      }),
    );
    const result = res.find((m) => m.id === 2)!.result;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('status refused: no live preview is called "ghost"');
  });

  test("dropAll ends an open stream and the waiting tool gives up", async () => {
    const s = surface();
    s.fake.answering = false;
    const res = await s.modern(3, "tools/call", {
      name: "deploy",
      arguments: {
        image: "traefik/whoami:v1.10",
        port: 80,
        name: "slow",
        visibility: "public",
        waitSeconds: 60,
      },
    });
    expect(s.mcp.open).toBe(1);
    const body = res.body!.getReader();
    const drained = (async () => {
      for (;;) {
        const { done } = await body.read();
        if (done) {
          return;
        }
      }
    })();
    for (let i = 0; i < 200 && s.ctx.previews.list({}).length === 0; i++) {
      await Bun.sleep(5);
    }
    const p = resolvePreview(s.ctx, "slow");
    s.mcp.dropAll();
    expect(s.mcp.open).toBe(0);
    await expect(drained).rejects.toThrow("switched off");
    await s.ctx.inflight.get(p.id)?.done;
  });
});
