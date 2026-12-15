import type { WatermarkChoice } from "@gangway/shared/domain";
import { can, type Actor } from "../auth/actor.ts";
import { forbidden } from "../errors.ts";
import type { PreviewContext } from "./context.ts";

type Limits = Pick<PreviewContext, "orgLimits">;

export const KEEPS_WATERMARK =
  "this org's plan keeps the gangway watermark on its previews; a paid plan takes it off";

export const keepsWatermark = (ctx: Limits, orgId: string): boolean =>
  ctx.orgLimits?.(orgId)?.removeWatermark === false;

export function refuseWatermarkOff(ctx: Limits, orgId: string): void {
  if (keepsWatermark(ctx, orgId)) {
    throw forbidden(KEEPS_WATERMARK);
  }
}

/** Choosing the mark, even "inherit", is its own permission, so a plan can hold it back. */
export function checkWatermarkAllowed(
  actor: Actor,
  choice: WatermarkChoice | undefined,
  ctx: Limits = {},
): void {
  if (choice !== undefined && !can(actor, "previews.watermark")) {
    throw forbidden('switching the gangway watermark needs "previews.watermark"');
  }
  if (choice === "off") {
    refuseWatermarkOff(ctx, actor.orgId);
  }
}

/** Takes effect on the next page load: gangway stamps the mark per request. */
export function setPreviewWatermark(
  ctx: Pick<PreviewContext, "previews" | "audit" | "orgLimits">,
  actor: Actor,
  previewId: string,
  choice: WatermarkChoice,
): void {
  checkWatermarkAllowed(actor, choice, ctx);
  const old = ctx.previews.get(previewId)?.watermark ?? "inherit";
  if (old === choice) {
    return;
  }
  ctx.previews.setWatermark(previewId, choice);
  ctx.audit.record(actor, "preview.watermark", previewId, { old, new: choice });
}
