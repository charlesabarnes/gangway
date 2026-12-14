import { servedByGangway, type Preview } from "@gangway/shared/domain";
import type { Org, Takedown } from "@gangway/shared/orgs-api";
import type { AuditSink } from "../audit/audit.ts";
import { actorId, type Actor } from "../auth/actor.ts";
import type { OrgsRepo } from "../db/repos/orgs.ts";
import type { TakedownsRepo } from "../db/repos/takedowns.ts";
import { AppError, conflict, errorMessage, notFound } from "../errors.ts";
import type { PreviewContext } from "../previews/context.ts";
import { destroy } from "../previews/destroy.ts";
import { sleepPreview, stopStack } from "../previews/sleep.ts";
import { Blocks } from "./blocks.ts";
import { acrossOrgs, withOrg } from "./scope.ts";

export type SuspendDeps = {
  ctx: PreviewContext;
  orgs: OrgsRepo;
  takedowns: TakedownsRepo;
  audit: AuditSink;
};

export const blocksOf = (ctx: PreviewContext): Blocks => ctx.blocks ?? (ctx.blocks = new Blocks());

function orgOf(d: SuspendDeps, id: string): Org {
  const org = d.orgs.get(id);
  if (!org) {
    throw notFound(`no such org: ${id}`);
  }
  return org;
}

/** Previews answer 410 and containers sleep; members may read and destroy, but change nothing. */
export async function suspendOrg(
  d: SuspendDeps,
  actor: Actor,
  id: string,
  reason: string,
): Promise<{ org: Org; slept: string[]; failed: string[]; pending: string[] }> {
  const org = orgOf(d, id);
  if (org.home) {
    throw conflict("the home org runs the server itself; it cannot be suspended");
  }
  const previews = withOrg(org.id, () => d.ctx.previews.list());
  d.orgs.setState(org.id, "suspended");
  blocksOf(d.ctx).suspend(
    org.id,
    previews.map((p) => p.id),
  );
  d.audit.record(actor, "org.suspended", org.id, { new: { reason } });
  const pending = previews.filter((p) => d.ctx.inflight.has(p.id)).map((p) => p.id);
  for (const pid of pending) {
    void settleSuspended(d.ctx, org.id, pid);
  }
  const { slept, failed } = await sleepAll(d.ctx, org.id, previews);
  return { org: orgOf(d, id), slept, failed, pending };
}

/** Work already running may leave containers up, add-ons included: they stop once it ends, held busy. */
async function settleSuspended(ctx: PreviewContext, orgId: string, previewId: string) {
  for (let held = ctx.inflight.get(previewId); held;) {
    await held.done.catch(() => undefined);
    const next = ctx.inflight.get(previewId);
    held = next === held ? undefined : next;
  }
  const p = withOrg(orgId, () => ctx.previews.get(previewId));
  const host = p && ctx.hosts.get(p.hostId);
  if (!p || !host || servedByGangway(p) || !ctx.blocks?.suspended(orgId)) {
    return;
  }
  const warn = (err: unknown) => {
    ctx.logger.warn("a suspended org's preview did not stop", {
      previewId,
      err: errorMessage(err),
    });
  };
  if (!STOPPABLE.has(p.state) || ctx.inflight.has(previewId)) {
    return;
  }
  const stop = stopStack(ctx, p, host);
  const done = stop.then(
    () => p,
    () => p,
  );
  ctx.inflight.set(previewId, { abort: new AbortController(), done });
  try {
    await stop;
    if (withOrg(orgId, () => ctx.previews.get(previewId))?.state === "awake") {
      ctx.logs.append(previewId, "system", "asleep: the org is suspended");
      withOrg(orgId, () => ctx.states.transition(previewId, "asleep"));
    }
  } catch (err) {
    warn(err);
  } finally {
    if (ctx.inflight.get(previewId)?.done === done) {
      ctx.inflight.delete(previewId);
    }
  }
}

const STOPPABLE: ReadonlySet<string> = new Set(["awake", "asleep", "failed"]);

async function sleepAll(
  ctx: PreviewContext,
  orgId: string,
  previews: Preview[],
): Promise<{ slept: string[]; failed: string[] }> {
  const awake = previews.filter((p) => p.state === "awake" && !servedByGangway(p));
  const results = await Promise.allSettled(
    awake.map((p) => withOrg(orgId, () => sleepPreview(ctx, p.id, "the org is suspended"))),
  );
  const slept: string[] = [];
  const failed: string[] = [];
  awake.forEach(({ id: pid }, i) => {
    const r = results[i];
    if (r?.status === "fulfilled") {
      slept.push(pid);
    } else {
      failed.push(pid);
      ctx.logger.warn("a suspended org's preview did not sleep", {
        previewId: pid,
        err: errorMessage(r?.reason),
      });
    }
  });
  return { slept, failed };
}

/** Serves the org again; its sleeping previews wake on their next visit. */
export function resumeOrg(d: SuspendDeps, actor: Actor, id: string): Org {
  const org = orgOf(d, id);
  d.orgs.setState(org.id, "active");
  blocksOf(d.ctx).resume(org.id);
  d.audit.record(actor, "org.resumed", org.id);
  return orgOf(d, id);
}

// Its hostnames answer 410, whatever is deployed there later, until lifted. A production keeps
// its volumes: it is blocked, not destroyed, until its project lets it go.
export async function takeDown(
  d: SuspendDeps,
  actor: Actor,
  previewId: string,
  { reason, keep = false }: { reason: string; keep?: boolean | undefined },
): Promise<{ takedowns: Takedown[]; destroyed: boolean; kept?: string; slept?: boolean }> {
  const p = acrossOrgs(() => d.ctx.previews.get(previewId));
  if (!p || p.state === "destroyed") {
    throw notFound(`no such preview: ${previewId}`);
  }
  const hosts = d.ctx.table.forPreview(p.id).map((e) => e.hostname);
  const takedowns = d.takedowns.add(hosts, {
    previewId: p.id,
    orgId: p.orgId,
    reason,
    createdBy: actorId(actor),
  });
  blocksOf(d.ctx).takeDown(p.id, hosts);
  d.audit.record(actor, "preview.takedown", p.id, {
    new: { reason, orgId: p.orgId, hosts, ...(keep ? { keep } : {}) },
  });
  if (keep) {
    const kept = "kept for review; lift the takedown to serve it";
    if (d.ctx.inflight.has(p.id)) {
      void sleepKept(d.ctx, p.id, p.orgId);
      return { takedowns, destroyed: false, kept, slept: false };
    }
    return { takedowns, destroyed: false, kept, slept: await sleepKept(d.ctx, p.id, p.orgId) };
  }
  try {
    await withOrg(p.orgId, () => destroy(d.ctx, p.id, actor));
    return { takedowns, destroyed: true };
  } catch (e) {
    if (e instanceof AppError && e.code === "conflict") {
      return { takedowns, destroyed: false, kept: e.message };
    }
    throw e;
  }
}

async function sleepKept(ctx: PreviewContext, previewId: string, orgId: string): Promise<boolean> {
  for (let held = ctx.inflight.get(previewId); held; held = ctx.inflight.get(previewId)) {
    await held.done.catch(() => undefined);
  }
  const p = withOrg(orgId, () => ctx.previews.get(previewId));
  if (p?.state !== "awake" || servedByGangway(p) || !ctx.blocks?.gone("", previewId)) {
    return p?.state === "asleep" || (p !== undefined && servedByGangway(p));
  }
  try {
    await withOrg(orgId, () => sleepPreview(ctx, previewId, "taken down by the operator"));
    return true;
  } catch (err) {
    ctx.logger.warn("a taken-down preview did not sleep", { previewId, err: errorMessage(err) });
    return false;
  }
}

export function liftTakedown(d: SuspendDeps, actor: Actor, hostname: string): Takedown {
  const t = d.takedowns.get(hostname);
  if (!t) {
    throw notFound(`${hostname} is not taken down`);
  }
  d.takedowns.remove(hostname);
  const stillDown = d.takedowns.list().some((o) => o.previewId === t.previewId);
  blocksOf(d.ctx).lift(hostname, stillDown, t.previewId);
  d.audit.record(actor, "preview.takedown.lifted", t.previewId, { old: { hostname } });
  return t;
}
