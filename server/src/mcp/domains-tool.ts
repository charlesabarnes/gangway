import { z } from "zod";
import type { Domain, Preview, Project } from "@gangway/shared/domain";
import { DomainNameSchema } from "@gangway/shared/domains-api";
import { can, type Actor } from "../auth/actor.ts";
import {
  checkDomain,
  assertMayManage,
  claimDomain,
  domainsOf,
  removeDomain,
  type ClaimDeps,
  type DomainTarget,
  type DomainView,
} from "../domains/claims.ts";
import { forbidden, notFound, unprocessable } from "../errors.ts";
import { setPreviewDomain } from "../previews/domain.ts";
import { keepForProduction } from "../previews/extend.ts";
import { nameOf, resolveFor } from "./resolve.ts";
import { jsonObject, plain } from "./tool-specs.ts";
import type { ToolDeps } from "./tool-deps.ts";

const Target = z
  .preprocess(
    jsonObject,
    z.union([
      z.strictObject({ org: z.literal(true) }),
      z.strictObject({ project: z.string().min(1).max(64) }),
      z.strictObject({ preview: z.string().min(1).max(2048) }),
    ]),
  )
  .describe(
    '{preview: "<name>"} for one preview, {project: "<slug>"} for a repository\'s previews, or {org: true} for the whole server.',
  );

export const DomainsArgs = z.strictObject({ target: Target });
export type DomainsArgs = z.infer<typeof DomainsArgs>;

export const SetDomainsArgs = z.object({
  target: Target,
  use: DomainNameSchema.nullable()
    .optional()
    .describe(
      "Name the target's previews under this domain (one of the available ones); null follows the project, then the server's default. Takes effect when each preview is next deployed or rebuilt.",
    ),
  claim: z
    .string()
    .max(253)
    .optional()
    .describe(
      'Claim a domain the user owns. "*.previews.client.com" is a wildcard every preview can be named under (org or project); "www.client.com" is one hostname for a preview, or for a project\'s production preview. The answer lists the two DNS records the user must add.',
    ),
  remove: DomainNameSchema.optional().describe("Give up a claimed domain."),
  check: z
    .boolean()
    .optional()
    .describe("Ask DNS now instead of waiting for the next minute's check."),
  production: z
    .string()
    .max(2048)
    .nullable()
    .optional()
    .describe("Project only: the preview the project's own hostnames answer for; null for none."),
});
export type SetDomainsArgs = z.infer<typeof SetDomainsArgs>;

export const DOMAINS_TOOL = {
  title: "List domains and custom hostnames",
  description:
    "The domain a preview, a project or the whole server is named under, the domains available to it, and the user's claimed domains with their status and the DNS records each still needs. Changes nothing.",
  inputSchema: plain(DomainsArgs),
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

export const SET_DOMAINS_TOOL = {
  title: "Change domains and custom hostnames",
  description:
    "Choose which domain previews are named under, claim the user's own domains (a wildcard for previews, or exact hostnames like www.client.com) or give one up, choose a project's production preview, and ask DNS to verify a claim now. A claim is verified by a CNAME the user adds; gangway then gets its certificate. The answer lists the domains and the DNS records to set.",
  inputSchema: plain(SetDomainsArgs),
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
};

function claimDeps(d: ToolDeps): ClaimDeps {
  if (!d.domains) {
    throw notFound("domains are not available on this server");
  }
  return d.domains;
}

function targetOf(d: ToolDeps, actor: Actor, t: DomainsArgs["target"]): DomainTarget {
  if ("org" in t) {
    return { kind: "org" };
  }
  if ("project" in t) {
    const project = d.findProject?.(t.project);
    if (!project) {
      throw notFound(`no such project: ${t.project}`);
    }
    return { kind: "project", project };
  }
  return { kind: "preview", preview: resolveFor(d.ctx, actor, t.preview) };
}

function where(d: ToolDeps, t: DomainTarget): string {
  switch (t.kind) {
    case "org":
      return "the server";
    case "project":
      return `project "${t.project.slug}"`;
    case "preview":
      return nameOf(d.ctx, t.preview);
  }
}

function claimState(v: DomainView): string {
  if (v.status === "active") {
    return v.routingOk ? "active" : "active; DNS does not send it here yet";
  }
  return v.status === "pending"
    ? "waiting for DNS"
    : "gave up waiting; check again once DNS is set";
}

function describeClaim(v: DomainView): string {
  const state = claimState(v);
  const host = v.kind === "wildcard" ? `*.${v.name}` : v.name;
  const lines = [`- ${host}: ${state}`];
  if (v.status !== "active" || !v.routingOk) {
    for (const r of v.records) {
      lines.push(`    ${r.type} ${r.name} -> ${r.value}  (${r.purpose})`);
    }
  }
  return lines.join("\n");
}

type DomainCall = { d: ToolDeps; c: ClaimDeps; actor: Actor };

function useDomain({ d, c, actor }: DomainCall, t: DomainTarget, use: string | null) {
  if (t.kind === "org") {
    throw unprocessable(
      "the server's default domain is a setting: change it in Admin → Domains & traffic",
    );
  }
  if (t.kind === "preview") {
    setPreviewDomain(d.ctx, actor, t.preview.id, use);
    return;
  }
  if (!can(actor, "repos.domains")) {
    throw forbidden('choosing a repository\'s domain needs "repos.domains"');
  }
  if (use !== null) {
    c.registry.assertAvailable(use, t.project.id);
  }
  d.projects?.repo.update(t.project.id, { domain: use });
  c.audit.record(actor, "project.domain", t.project.id, { old: t.project.domain, new: use });
}

function setProduction({ d, c, actor }: DomainCall, project: Project, ref: string | null) {
  if (!can(actor, "repos.domains")) {
    throw forbidden('choosing a repository\'s production preview needs "repos.domains"');
  }
  const preview: Preview | null = ref === null ? null : resolveFor(d.ctx, actor, ref);
  if (preview && preview.projectId !== project.id) {
    throw unprocessable(`${nameOf(d.ctx, preview)} is not one of ${project.slug}'s previews`);
  }
  d.projects?.repo.update(project.id, { productionPreviewId: preview?.id ?? null });
  c.audit.record(actor, "project.production", project.id, {
    old: project.productionPreviewId,
    new: preview?.id ?? null,
  });
  if (preview) {
    keepForProduction({ previews: d.ctx.previews, audit: c.audit }, actor, preview.id);
  }
  c.registry.refresh();
}

function claimed(c: ClaimDeps, t: DomainTarget, name: string): Domain {
  const found = domainsOf(c, t).find((v) => v.name === name);
  if (!found) {
    throw notFound(`${name} is not claimed here`);
  }
  return found;
}

export function listDomains(d: ToolDeps, actor: Actor, args: DomainsArgs): string {
  return summary(d, claimDeps(d), targetOf(d, actor, args.target));
}

export async function manageDomains(d: ToolDeps, actor: Actor, args: SetDomainsArgs) {
  const { target, ...changes } = args;
  if (Object.values(changes).every((v) => v === undefined || v === false)) {
    throw unprocessable("nothing to change: give use, claim, remove, production or check");
  }
  const c = claimDeps(d);
  const t = targetOf(d, actor, target);
  const notes: string[] = [];
  if (args.check) {
    assertMayManage(c, actor, t.kind, t.kind === "preview" ? t.preview.id : null);
  }
  if (args.claim !== undefined) {
    const wildcard = args.claim.startsWith("*.");
    const name = DomainNameSchema.parse(wildcard ? args.claim.slice(2) : args.claim);
    const kind = wildcard || t.kind === "org" ? "wildcard" : "exact";
    claimDomain(c, actor, t, { name, kind });
    notes.push(`claimed ${args.claim}: add the records below, then call again with check: true`);
  }
  if (args.remove !== undefined) {
    removeDomain(c, actor, claimed(c, t, args.remove));
    notes.push(`removed ${args.remove}`);
  }
  if (args.use !== undefined) {
    useDomain({ d, c, actor }, t, args.use);
    notes.push(
      `${where(d, t)} now uses ${args.use ?? "the next level's domain"}; each preview moves when it is next deployed or rebuilt`,
    );
  }
  if (args.production !== undefined) {
    if (t.kind !== "project") {
      throw unprocessable("production is a project's");
    }
    setProduction({ d, c, actor }, t.project, args.production);
    notes.push(`production is now ${args.production ?? "none"}`);
  }
  if (args.check) {
    for (const v of domainsOf(c, t)) {
      await checkDomain(c, v, actor);
    }
  }
  return [...notes, ...(notes.length ? [""] : []), summary(d, c, t)].join("\n");
}

function projectIdOf(t: DomainTarget): string | null {
  if (t.kind === "project") {
    return t.project.id;
  }
  return t.kind === "preview" ? t.preview.projectId : null;
}

function summary(d: ToolDeps, c: ClaimDeps, t: DomainTarget): string {
  const projectId = projectIdOf(t);
  const lines = [`domains for ${where(d, t)}:`];
  if (t.kind === "preview") {
    const now = d.ctx.table.forPreview(t.preview.id)[0]?.hostname;
    const next = c.registry.domainOf(d.ctx.previews.get(t.preview.id) ?? t.preview);
    const pending =
      now && !now.endsWith(`.${next}`) ? ` (still ${now} until its next rebuild)` : "";
    lines.push(`named under: ${next}${pending}`);
  } else if (t.kind === "project") {
    lines.push(`named under: ${c.registry.resolve({ project: t.project })}`);
  } else {
    lines.push(`default: ${c.registry.defaultDomain()}`);
  }
  lines.push(`available: ${c.registry.availableTo(projectId).join(", ")}`);
  const views = domainsOf(c, t);
  lines.push(views.length ? "claimed:" : "claimed: none", ...views.map(describeClaim));
  return lines.join("\n");
}
