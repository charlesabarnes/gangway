import { must } from "@gangway/shared/must";
import type { AppPlan } from "@gangway/shared/app-plan";
import type { Clearance, Host, Preview, Visibility } from "@gangway/shared/domain";
import { actorId, can } from "../auth/actor.ts";
import { forbidden, unprocessable } from "../errors.ts";
import { checkRoom, checkStillThere, place, usableBy } from "../scheduler/placement.ts";
import { parseDuration } from "../util/duration.ts";
import { admitDeploy, checkStorage, lifetimeCap } from "../tenancy/limits.ts";
import { ulid } from "../util/ulid.ts";
import { reservedBytes, type ComposeModel } from "./compose-model.ts";
import { selectExposed } from "./compose-routes.ts";
import { checkContainerAllowed } from "./container-access.ts";
import { checkWatermarkAllowed } from "./watermark.ts";
import { checkDomainChoice } from "./domain.ts";
import type { BuildingContext, PlanningContext, PreviewContext, StaticContext } from "./context.ts";
import { claimPreview } from "./deploy-claim.ts";
import { urlsFor } from "./deploy-names.ts";
import { writeSource, type Materialized } from "./deploy-source.ts";
import type { DeployInput, DeployResult, PreviewUrl } from "./deploy-types.ts";
import { logGenerated, resolvePassword } from "./password.ts";
import type { PlannedRoute } from "./planned-route.ts";
import {
  buildImages,
  failStack,
  failureMessage,
  openPipeline,
  runJob,
  startStack,
  waitTargetFor,
  type RunPlan,
} from "./pipeline.ts";
import type { ResolvedPolicy } from "./policy.ts";
import { checkQuota } from "./quota.ts";
import { markServing, plannedBytes, servesHere, siteModel, withheldLine } from "./site.ts";
import type { Workdir } from "./source/workdir.ts";
import { readModel, writeStack, type Planned } from "./stack-file.ts";
import { releaseFor, seedFor } from "./steps.ts";
import { waitAnswering, waitHealthy } from "./wait.ts";
import { admitWrite } from "./write-rates.ts";
import { makeAwakeRoom, type AwakeContext } from "./sleep.ts";

export { urlsFor };

type Template = ResolvedPolicy["template"];
type Owner = ResolvedPolicy["project"];

function resolveHost(
  ctx: Pick<PreviewContext, "hosts" | "logger" | "previews" | "limits">,
  input: DeployInput,
  template: Template,
): Host {
  const allHosts = ctx.hosts.list();
  let wantedHost = input.hostId ?? template.hostId ?? undefined;
  // A template's host is a preference: one this deploy cannot use falls back to the scheduler.
  const pinned = allHosts.find((h) => h.id === template.hostId);
  const takes = pinned && usableBy(pinned, input.actor.orgId, allHosts) && !pinned.draining;
  if (input.hostId === undefined && template.hostId !== null && !takes) {
    ctx.logger.warn(
      "template names a host this deploy cannot use; letting the scheduler place the preview",
      { template: template.id, hostId: template.hostId },
    );
    wantedHost = undefined;
  }
  return place(
    {
      capability: "preview",
      hostId: wantedHost,
      orgId: input.actor.orgId,
      reserveBytes: ctx.limits?.().memoryBytes,
    },
    allHosts,
    ctx.previews.hostLoads(),
  );
}

function admitContainer(
  ctx: PreviewContext,
  input: DeployInput,
  host: Host,
  model: ComposeModel,
): number {
  checkQuota(ctx, input.actor);
  const reserved = reservedBytes(ctx.limits?.(), model);
  checkRoom(host, ctx.previews.hostLoads().get(host.id), reserved);
  return reserved;
}

/**
 * Org and project secrets (by clearance, or the caller's explicit env), then this preview's own:
 * those carried from the preview it replaces, then the ones sent with this deploy.
 */
function envFor(
  ctx: Pick<PreviewContext, "secrets" | "secretsFor">,
  input: DeployInput,
  owner: Owner,
  secretLevel: Clearance,
): Record<string, string> | undefined {
  const shared =
    input.env ?? (secretLevel === "none" ? {} : ctx.secretsFor?.(owner?.id ?? null, secretLevel));
  const own = previewSecrets(ctx, input);
  if (Object.keys(own).length === 0) {
    return shared;
  }
  return { ...shared, ...own };
}

function previewSecrets(
  ctx: Pick<PreviewContext, "secrets">,
  input: DeployInput,
): Record<string, string> {
  const carried =
    input.carrySecrets && ctx.secrets ? ctx.secrets.openCarried(input.carrySecrets) : {};
  return { ...carried, ...input.secrets };
}

/** Stores the preview's own secrets on its row, once the row exists. */
function keepSecrets(
  ctx: Pick<PreviewContext, "secrets" | "previews">,
  input: DeployInput,
  id: string,
): void {
  if (!ctx.secrets) {
    return;
  }
  if (input.carrySecrets) {
    ctx.previews.setEnvCiphertext(id, input.carrySecrets);
  }
  if (input.secrets && Object.keys(input.secrets).length > 0) {
    ctx.secrets.preview(id).update(input.actor, { set: input.secrets });
  }
}

function visibilityFor(
  ctx: Pick<PreviewContext, "privateAvailable">,
  input: DeployInput,
  { template, project: owner }: ResolvedPolicy,
  model: ComposeModel,
): Visibility {
  const visibility =
    input.visibility ?? owner?.visibility ?? model.x.visibility ?? template.visibility;
  if (
    (visibility === "private" || input.passwordLogin === "only") &&
    ctx.privateAvailable?.() === false
  ) {
    throw unprocessable(
      "private previews need the web UI, which is switched off (surfaces.ui); use unlisted instead",
    );
  }
  return visibility;
}

// The org's plan may cap a life: the deploy goes ahead with the cap, and the log says so.
function cappedTtl(
  ctx: Pick<PreviewContext, "orgLimits" | "logs" | "now">,
  id: string,
  orgId: string,
  ttlMs: number | null,
): number | null {
  const cap = lifetimeCap(ctx, orgId, ctx.now());
  if (cap === undefined || (ttlMs !== null && ctx.now() + ttlMs <= cap)) {
    return ttlMs;
  }
  const most = cap - ctx.now();
  const hours = Math.round(most / 3_600_000);
  const span = hours % 24 === 0 ? `${hours / 24}d` : `${hours}h`;
  ctx.logs.append(id, "system", `lives ${span} at most, the longest this org's plan allows`);
  return most;
}

function ttlFor(
  input: DeployInput,
  { template, project: owner }: ResolvedPolicy,
  model: ComposeModel,
): number | null {
  const ttlText = input.ttl !== undefined ? input.ttl : (owner?.ttl ?? model.x.ttl ?? template.ttl);
  const ttlMs = ttlText === null ? null : parseDuration(ttlText);
  if (ttlText !== null && ttlMs === null) {
    throw unprocessable(`ttl ${JSON.stringify(ttlText)} is not a duration like 12h or 7d`);
  }
  return ttlMs;
}

type Prepared = {
  preview: Preview;
  routes: PlannedRoute[];
  planned: Planned;
  material: Materialized;
  visibility: Visibility;
  generatedPassword: string | undefined;
  /** The plan gangway serves as files, or null when a container runs the preview. */
  site: AppPlan | null;
};

/** Where a deploy lands: its id, host, working directory and the policy that applies. */
type Placement = { id: string; host: Host; wd: Workdir; policy: ResolvedPolicy };

async function prepare(
  ctx: PreviewContext,
  input: DeployInput,
  { id, host, wd, policy }: Placement,
): Promise<Prepared> {
  const { template, project: owner } = policy;
  const secretLevel: Clearance = input.secretLevel ?? owner?.prClearance ?? template.clearance;
  if (
    input.secrets &&
    Object.keys(input.secrets).length > 0 &&
    !can(input.actor, "previews.secrets")
  ) {
    throw forbidden('setting secrets on a preview needs "previews.secrets" (the secrets scope)');
  }
  const env = envFor(ctx, input, owner, secretLevel);
  ctx.logs.mask(id, Object.values(env ?? {}));
  // An image runs as given, with no org or project secrets; its own are added to its env.
  const own = previewSecrets(ctx, input);
  const source =
    input.source.kind === "image" && Object.keys(own).length > 0
      ? { ...input.source, env: { ...input.source.env, ...own } }
      : input.source;
  const material = await writeSource(ctx, source, { id, env, wd });
  const site = material.plan && servesHere(ctx, material.plan) ? material.plan : null;
  checkContainerAllowed(input.actor, "this source", site === null);
  if (site && material.source.kind === "tarball") {
    material.source = { ...material.source, serve: "gangway" };
  }
  const port = input.source.kind === "tarball" ? input.source.port : undefined;
  const planned = site ? siteModel(site, port) : await readModel(ctx, host, wd, material);
  const { model } = planned;
  const exposed = selectExposed(model);
  const visibility = visibilityFor(ctx, input, policy, model);
  const ttlMs = cappedTtl(ctx, id, input.actor.orgId, ttlFor(input, policy, model));
  const password = await resolvePassword(ctx.passwords, input.password);
  const bytes = site ? await plannedBytes(wd.srcDir, site) : 0;
  // No await between the counts and the row they add, so two deploys cannot both pass.
  checkStillThere(ctx.hosts.list(), host);
  const reserved = site === null ? admitContainer(ctx, input, host, model) : 0;
  const org = input.actor.orgId;
  admitDeploy(ctx, org, { site: site !== null, bytes, used: ctx.previews.bytesUsed(org) });
  const { preview, routes } = claimPreview(ctx, {
    id,
    input,
    policy,
    host,
    model,
    exposed,
    source: material.source,
    runtime: material.runtime ?? null,
    visibility,
    ttlMs,
    secretLevel,
    password,
    bytes,
    reservedBytes: reserved,
    site: site !== null,
  });
  keepSecrets(ctx, input, preview.id);
  return {
    preview,
    routes,
    planned,
    material,
    visibility,
    generatedPassword: password.generated,
    site,
  };
}

async function keepUpload(
  ctx: Pick<PreviewContext, "sources" | "logger">,
  id: string,
  pristine: string | null | undefined,
) {
  if (!pristine || !ctx.sources) {
    return;
  }
  await ctx.sources.adopt(id, pristine).catch((e) => {
    ctx.logger.warn("could not keep the uploaded source", { previewId: id, err: e });
  });
}

function announce(ctx: PreviewContext, input: DeployInput, host: Host, p: Prepared): PreviewUrl[] {
  const { preview } = p;
  const id = preview.id;
  const urls = urlsFor(ctx, id);
  ctx.bus.publish(
    "preview.created",
    { project: preview.project, by: actorId(input.actor), urls: urls.map((u) => u.url) },
    id,
  );
  ctx.logs.append(id, "system", `deploying ${preview.project} to host ${host.id}`);
  if (p.generatedPassword) {
    logGenerated(ctx, id, p.generatedPassword);
  }
  ctx.audit.record(input.actor, "preview.deploy", id, {
    new: {
      project: preview.project,
      visibility: p.visibility,
      passwordMode: preview.password,
      source: input.source.kind,
      hostId: host.id,
      urls: urls.map((u) => u.url),
    },
  });
  return urls;
}

export async function deploy(ctx: PreviewContext, input: DeployInput): Promise<DeployResult> {
  if (input.source.kind !== "tarball") {
    checkContainerAllowed(input.actor, `deploying from ${input.source.kind}`, true);
  }
  checkWatermarkAllowed(input.actor, input.watermark, ctx);
  admitWrite(ctx, input.actor);
  const id = ulid(ctx.now());
  const policy = ctx.policy.resolve({
    source: input.source,
    actor: input.actor,
    template: input.template,
    projectId: input.projectId,
  });
  checkDomainChoice(ctx, input.actor, input.domain, policy.project?.id ?? null);
  const host = resolveHost(ctx, input, policy.template);
  const wd = await ctx.workdirs.create(id);

  let p: Prepared;
  try {
    p = await prepare(ctx, input, { id, host, wd, policy });
  } catch (e) {
    await wd.cleanup();
    ctx.logs.remove(id);
    throw e;
  }

  await keepUpload(ctx, id, p.material.pristine);
  const urls = announce(ctx, input, host, p);

  const abort = new AbortController();
  const r: DeployRun = {
    preview: p.preview,
    host,
    wd,
    ...p.planned,
    routes: p.routes,
    visibility: p.visibility,
    dockerConfig: p.material.dockerConfig,
    signal: abort.signal,
  };
  const done = (p.site ? publishSite(ctx, r, p.site) : run(ctx, r)).finally(() => {
    ctx.inflight.delete(id);
  });
  ctx.inflight.set(id, { abort, done });

  return { preview: p.preview, urls, done, plan: p.material.plan };
}

type DeployRun = RunPlan & { dockerConfig?: string | undefined };

async function publishSite(
  ctx: StaticContext & BuildingContext & Pick<PreviewContext, "orgLimits">,
  r: DeployRun,
  plan: AppPlan,
): Promise<Preview> {
  const id = r.preview.id;
  try {
    const { files, bytes, withheld } = await must(ctx.sites, "the site store").publish(
      id,
      r.wd.srcDir,
      plan,
    );
    r.signal.throwIfAborted();
    ctx.previews.setBytes(id, bytes);
    // The estimate could not see the encoded copies; the measured size is held to the cap too.
    const org = r.preview.orgId;
    checkStorage(ctx, org, ctx.previews.bytesUsed(org));
    const left = withheldLine(withheld);
    if (left) {
      ctx.logs.append(id, "system", left);
    }
    ctx.logs.append(id, "system", `serving ${files} files from gangway: no container to start`);
    ctx.logs.append(id, "system", "awake");
    return markServing(ctx, id);
  } catch (e) {
    // destroy() aborted the run and owns the preview from here.
    if (r.signal.aborted) {
      return ctx.previews.get(id) ?? r.preview;
    }
    ctx.previews.setBytes(id, 0);
    await ctx.sites?.remove(id).catch(() => undefined);
    return await failStack(ctx, r, failureMessage(ctx, id, e, "site publish error"), false);
  } finally {
    await r.wd.cleanup();
  }
}

async function run(
  ctx: PlanningContext & BuildingContext & AwakeContext,
  r: DeployRun,
): Promise<Preview> {
  const p = openPipeline(ctx, r);
  let upAttempted = false;
  try {
    await writeStack(ctx, p.stackPath, r);
    await buildImages(ctx, p, r);

    await makeAwakeRoom(ctx, r.preview);
    ctx.states.transition(p.id, "starting");
    upAttempted = true;
    await startStack(p, r.dockerConfig);

    const target = waitTargetFor(p, r);
    await waitHealthy(ctx, target);
    await runJob(p, "release", releaseFor(r.model, r.routes));
    await runJob(p, "seed", seedFor(r.model, r.routes));
    await waitAnswering(ctx, target);

    p.log("awake");
    return ctx.states.transition(p.id, "awake");
  } catch (e) {
    // destroy() aborted the run and owns the preview from here.
    if (r.signal.aborted) {
      return ctx.previews.get(p.id) ?? r.preview;
    }

    const message = failureMessage(ctx, p.id, e, "deploy pipeline error");
    return await failStack(ctx, r, message, upAttempted);
  } finally {
    await r.wd.cleanup();
  }
}
