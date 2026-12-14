import type { Hono } from "hono";
import { DISABLE_UI_PHRASE, SetSurfacesSchema } from "@gangway/shared/api";
import type { AuditSink } from "../../audit/audit.ts";
import { conflict, unprocessable } from "../../errors.ts";
import { readJson } from "../problem.ts";
import { SETTINGS, type SettingDef, type Settings } from "../../settings.ts";
import type { AppEnv } from "../env.ts";
import { requirePermission } from "../middleware/auth.ts";

export type SurfacesDeps = {
  settings: Settings;
  audit: AuditSink;
  hasActiveAdmin: () => boolean;
  apiOrigin: () => string;
  mcpOrigin: () => string;
  onMcpDisabled?: (() => void) | undefined;
  /** Every wildcard domain previews may be named under, for an agent's allowlist. */
  previewDomains?: (() => readonly string[]) | undefined;
  /** Whether a preview can get a public share link here, and whether it needs one to be seen. */
  share?: (() => { available: boolean; local: boolean }) | undefined;
};

const SURFACES = { ui: SETTINGS.surfacesUi, mcp: SETTINGS.surfacesMcp } as const satisfies Record<
  string,
  SettingDef<boolean>
>;
type SurfaceName = keyof typeof SURFACES;

function assertUiMayTurnOff(d: SurfacesDeps, confirm: string | undefined): void {
  if (confirm !== DISABLE_UI_PHRASE) {
    throw unprocessable(`turning the UI off needs "confirm": "${DISABLE_UI_PHRASE}"`, {
      phrase: DISABLE_UI_PHRASE,
    });
  }
  if (!d.hasActiveAdmin()) {
    throw conflict(
      "refusing to turn the UI off: no unexpired admin-scoped API token exists, so there would be no way back in. Create one under Account -> API tokens first",
      { reason: "no_admin_token" },
    );
  }
}

export function surfaceRoutes(api: Hono<AppEnv>, d: SurfacesDeps): void {
  const state = (name: SurfaceName) => {
    const e = d.settings.effective(SURFACES[name]);
    return { enabled: e.value, managedByConfig: e.managedByConfig };
  };
  const view = () => ({
    ui: state("ui"),
    mcp: { ...state("mcp"), url: d.mcpOrigin() },
    adminTokenExists: d.hasActiveAdmin(),
    reenableUi: `curl -X PUT ${d.apiOrigin()}/v1/surfaces -H "Authorization: Bearer <admin token>" -H "content-type: application/json" -d '{"ui":true}'`,
  });

  api.get("/capabilities", requirePermission("previews.read", "instance.orgs"), (c) =>
    c.json({
      surfaces: {
        ui: d.settings.get(SETTINGS.surfacesUi),
        mcp: d.settings.get(SETTINGS.surfacesMcp),
      },
      mcpUrl: d.mcpOrigin(),
      ...(d.previewDomains ? { previewDomains: d.previewDomains() } : {}),
      ...(d.share ? { share: d.share() } : {}),
    }),
  );

  api.get("/surfaces", requirePermission("surfaces.manage"), (c) => c.json({ surfaces: view() }));

  api.put("/surfaces", requirePermission("surfaces.manage"), async (c) => {
    const body = await readJson(c);
    const req = SetSurfacesSchema.parse(body);

    const changes: { name: SurfaceName; old: boolean; value: boolean }[] = [];
    for (const name of ["ui", "mcp"] as const) {
      const value = req[name];
      if (value === undefined) {
        continue;
      }
      const def = SURFACES[name];
      if (d.settings.isManagedByConfig(def.key)) {
        throw conflict(
          `the ${name} surface is managed by config and cannot be changed at runtime`,
          { surface: name },
        );
      }
      const old = d.settings.get(def);
      if (old !== value) {
        changes.push({ name, old, value });
      }
    }
    if (changes.some((ch) => ch.name === "ui" && !ch.value)) {
      assertUiMayTurnOff(d, req.confirm);
    }

    for (const ch of changes) {
      d.settings.set(SURFACES[ch.name], ch.value);
      // Named setting, not key, because redact() hides a field named key.
      d.audit.record(c.get("actor"), "surface.changed", ch.name, {
        old: { setting: SURFACES[ch.name].key, enabled: ch.old },
        new: { setting: SURFACES[ch.name].key, enabled: ch.value },
      });
      if (ch.name === "mcp" && !ch.value) {
        d.onMcpDisabled?.();
      }
    }
    return c.json({ surfaces: view() });
  });
}
