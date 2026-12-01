import { servedByGangway, type Preview } from "@gangway/shared/domain";
import { errorMessage } from "../errors.ts";
import type { PreviewContext } from "../previews/context.ts";
import { sleepPreview } from "../previews/sleep.ts";
import { withOrg } from "./scope.ts";

export type Held = { slept: string[]; failed: string[] };

const seen = (p: Preview) => (p.lastSeenAt ?? p.createdAt).getTime();

function overLimits(ctx: PreviewContext, orgId: string): { over: Preview[]; why: string } {
  const limits = ctx.orgLimits?.(orgId);
  const awake = withOrg(orgId, () => ctx.previews.list({ state: "awake" })).filter(
    (p) => p.orgId === orgId && !servedByGangway(p),
  );
  if (limits?.containers === false) {
    return { over: awake, why: "the org's plan no longer runs containers" };
  }
  const max = limits?.maxAwake;
  if (max === undefined) {
    return { over: [], why: "" };
  }
  ctx.previews.touchMany(ctx.table.drainSeen());
  const previews = awake.filter((p) => p.kind === "preview").sort((a, b) => seen(a) - seen(b));
  return {
    over: previews.slice(0, Math.max(0, previews.length - max)),
    why: `the org's plan now allows ${max} awake`,
  };
}

/** After an org's limits change: sleeps what they no longer run. Work in flight is left to end. */
export async function holdToLimits(ctx: PreviewContext, orgId: string): Promise<Held> {
  const { over, why } = overLimits(ctx, orgId);
  const idle = over.filter((p) => !ctx.inflight.has(p.id) && !ctx.teardowns.has(p.id));
  const results = await Promise.allSettled(
    idle.map((p) => withOrg(orgId, () => sleepPreview(ctx, p.id, why))),
  );
  const held: Held = { slept: [], failed: over.filter((p) => !idle.includes(p)).map((p) => p.id) };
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
