import { servedByGangway, type Preview } from "@gangway/shared/domain";
import { errorMessage } from "../errors.ts";
import type { PreviewContext } from "../previews/context.ts";
import { sleepPreview } from "../previews/sleep.ts";
import { sleep } from "../util/async.ts";
import { withOrg } from "./scope.ts";

export type Held = { slept: string[]; failed: string[]; pending: string[] };

const seen = (p: Preview) => (p.lastSeenAt ?? p.createdAt).getTime();

function overLimits(ctx: PreviewContext, orgId: string): { over: Preview[]; why: string } {
  const limits = ctx.orgLimits?.(orgId);
  ctx.previews.touchMany(ctx.table.drainSeen());
  const up = withOrg(orgId, () => ctx.previews.list({ state: ["awake", "starting"] })).filter(
    (p) => p.orgId === orgId && !servedByGangway(p) && !ctx.teardowns.has(p.id),
  );
  if (limits?.containers === false) {
    return { over: up, why: "the org's plan no longer runs containers" };
  }
  const max = limits?.maxAwake;
  if (max === undefined) {
    return { over: [], why: "" };
  }
  const previews = up.filter((p) => p.kind === "preview").sort((a, b) => seen(a) - seen(b));
  return {
    over: previews.slice(0, Math.max(0, previews.length - max)),
    why: `the org's plan now allows ${max} awake`,
  };
}

const watched = new WeakSet<Promise<Preview>>();

async function afterWork(ctx: PreviewContext, orgId: string, previewId: string): Promise<void> {
  const work = ctx.inflight.get(previewId)?.done;
  if (!work || watched.has(work)) {
    return;
  }
  watched.add(work);
  await work.catch(() => undefined);
  await sleep(0);
  await holdToLimits(ctx, orgId).catch((err: unknown) => {
    ctx.logger.warn("could not hold an org to its limits", { orgId, err: errorMessage(err) });
  });
}

/** After an org's limits change: sleeps what they no longer run, the busy ones once their work ends. */
export async function holdToLimits(ctx: PreviewContext, orgId: string): Promise<Held> {
  const { over, why } = overLimits(ctx, orgId);
  const busy = over.filter((p) => ctx.inflight.has(p.id));
  const idle = over.filter((p) => !busy.includes(p) && p.state === "awake");
  for (const p of busy) {
    void afterWork(ctx, orgId, p.id);
  }
  const results = await Promise.allSettled(
    idle.map((p) => withOrg(orgId, () => sleepPreview(ctx, p.id, why))),
  );
  const held: Held = { slept: [], failed: [], pending: busy.map((p) => p.id) };
  idle.forEach((p, i) => {
    const r = results[i];
    if (r?.status === "fulfilled") {
      held.slept.push(p.id);
    } else {
      held.failed.push(p.id);
      ctx.logger.warn("a preview past its org's limits did not sleep", {
        previewId: p.id,
        err: errorMessage(r?.reason),
      });
    }
  });
  return held;
}
