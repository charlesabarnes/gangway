import type { Hono } from "hono";
import { refuseWatermarkOff } from "../../previews/watermark.ts";
import type { PreviewContext } from "../../previews/context.ts";
import { DefaultPasswordSchema, SetSettingsSchema } from "@gangway/shared/api";
import { MailTestSchema } from "@gangway/shared/mail-api";
import type { AuditSink } from "../../audit/audit.ts";
import { can, type Actor } from "../../auth/actor.ts";
import { conflict, forbidden, unprocessable } from "../../errors.ts";
import { readJson } from "../problem.ts";
import type { TemplatesRepo } from "../../db/repos/templates.ts";
import {
  SETTINGS,
  SETTINGS_BY_KEY,
  type SettingDef,
  type SettingScope,
  type Settings,
  type SettingView,
} from "../../settings.ts";
import type { DomainRegistry } from "../../domains/registry.ts";
import type { Mailer } from "../../mail/mailer.ts";
import type { AppEnv } from "../env.ts";
import { requirePermission } from "../middleware/auth.ts";
import type { Slots } from "../../util/async.ts";

const WATERMARK_KEYS = new Set<string>([
  SETTINGS.previewWatermark.key,
  SETTINGS.previewWatermarkLink.key,
]);

export function settingsRoutes(
  api: Hono<AppEnv>,
  settings: Settings,
  audit: AuditSink,
  {
    templates,
    hashPassword,
    domains,
    buildSlots,
    orgLimits,
  }: {
    templates?: Pick<TemplatesRepo, "get">;
    hashPassword?: (plain: string) => Promise<{ hash: string; salt: string }>;
    domains?: DomainRegistry;
    buildSlots?: Pick<Slots, "refresh"> | undefined;
    orgLimits?: PreviewContext["orgLimits"];
  } = {},
): void {
  api.get("/settings", requirePermission("settings.read", "settings.org_read"), (c) =>
    c.json({ settings: viewFor(c.get("actor"), settings) }),
  );

  api.put("/settings", requirePermission("settings.write", "settings.org_write"), async (c) => {
    const body = await readJson(c);
    const { values } = SetSettingsSchema.parse(body);
    const actor = c.get("actor");

    const writes = Object.entries(values).map(([key, raw]) =>
      validateWrite({ actor, settings, templates }, key, raw),
    );
    if (writes.some((w) => WATERMARK_KEYS.has(w.key))) {
      refuseWatermarkOff({ orgLimits }, actor.orgId);
    }
    const next = (key: string, now: string) =>
      (writes.find((w) => w.key === key)?.value as string | undefined) ?? now;
    const domainWrite = writes.some((w) => DOMAIN_KEYS.has(w.key));
    if (domains && domainWrite) {
      domains.assertSettingsFit(
        next(SETTINGS.baseDomain.key, settings.get(SETTINGS.baseDomain)),
        next(SETTINGS.previewDomain.key, settings.get(SETTINGS.previewDomain)),
      );
    }
    assertSignInPossible(settings, writes);
    for (const w of writes) {
      settings.set(w.def, w.value);
    }
    if (domainWrite) {
      domains?.refresh();
    }
    if (writes.some((w) => w.key === SETTINGS.previewsBuilds.key)) {
      buildSlots?.refresh();
    }

    audit.record(actor, "settings.changed", null, {
      old: Object.fromEntries(writes.map((w) => [w.key, shown(w, w.old)])),
      new: Object.fromEntries(writes.map((w) => [w.key, shown(w, w.value)])),
    });
    return c.json({ settings: viewFor(c.get("actor"), settings) });
  });

  previewPasswordRoute(api, settings, audit, hashPassword);
}

function previewPasswordRoute(
  api: Hono<AppEnv>,
  settings: Settings,
  audit: AuditSink,
  hashPassword: ((plain: string) => Promise<{ hash: string; salt: string }>) | undefined,
): void {
  // Whoever may change the server's settings, or only their org's own: these are an org's.
  const write = requirePermission("settings.write", "settings.org_write");
  api.put("/settings/preview-password", write, async (c) => {
    assertMayWrite(c.get("actor"), settings, "org", SETTINGS.previewPasswordMode.key);
    const body = await readJson(c);
    const { mode, value, login } = DefaultPasswordSchema.parse(body);
    for (const d of [
      SETTINGS.previewPasswordMode,
      SETTINGS.previewPasswordShared,
      ...(login === undefined ? [] : [SETTINGS.previewPasswordLogin]),
    ]) {
      if (settings.isManagedByConfig(d.key)) {
        throw conflict(`"${d.key}" is managed by config and cannot be changed at runtime`, {
          key: d.key,
        });
      }
    }
    const had = settings.effective(SETTINGS.previewPasswordShared).value;
    const old = settings.effective(SETTINGS.previewPasswordMode).value;
    const oldLogin = settings.effective(SETTINGS.previewPasswordLogin).value;
    if (mode === "shared" && value === undefined && had === null) {
      throw unprocessable("a shared password needs a value the first time", {
        key: SETTINGS.previewPasswordShared.key,
      });
    }
    if (value !== undefined && mode !== "shared") {
      throw unprocessable('a value only goes with mode "shared"');
    }
    if (value !== undefined) {
      if (!hashPassword) {
        throw unprocessable("password-protected previews are not available on this server");
      }
      settings.set(SETTINGS.previewPasswordShared, await hashPassword(value));
    }
    settings.set(SETTINGS.previewPasswordMode, mode);
    if (login !== undefined) {
      settings.set(SETTINGS.previewPasswordLogin, login);
    }
    const hadShown = had === null ? "[unset]" : "[set]";
    audit.record(c.get("actor"), "settings.changed", null, {
      old: {
        [SETTINGS.previewPasswordLogin.key]: oldLogin,
        [SETTINGS.previewPasswordMode.key]: old,
        [SETTINGS.previewPasswordShared.key]: hadShown,
      },
      new: {
        [SETTINGS.previewPasswordLogin.key]: login ?? oldLogin,
        [SETTINGS.previewPasswordMode.key]: mode,
        [SETTINGS.previewPasswordShared.key]: value !== undefined ? "[changed]" : hadShown,
      },
    });
    return c.json({ settings: viewFor(c.get("actor"), settings) });
  });
}

export function mailSettingsRoutes(api: Hono<AppEnv>, audit: AuditSink, mailer: Mailer): void {
  // Sends with the saved settings, so a green result means invitations and resets will work.
  api.post("/settings/mail/test", requirePermission("settings.write"), async (c) => {
    const { to } = MailTestSchema.parse(await readJson(c));
    await mailer.send({
      to,
      purpose: "test",
      subject: "gangway can send email",
      text: [
        "This is a test from gangway's Admin > Server settings.",
        "",
        "Invitations and password resets will arrive like this one.",
      ].join("\n"),
    });
    audit.record(c.get("actor"), "settings.mail.tested", null, { new: { to } });
    return c.body(null, 204);
  });
}

const DOMAIN_KEYS: ReadonlySet<string> = new Set([
  SETTINGS.baseDomain.key,
  SETTINGS.previewDomain.key,
]);

type SettingWrite = {
  key: string;
  def: SettingDef<unknown>;
  value: unknown;
  secret: boolean;
  old: unknown;
};

/** All of them to who may see the server's settings; to anyone else, their org's own. */
function viewFor(actor: Actor, settings: Settings): SettingView[] {
  const all = settings.view();
  return can(actor, "settings.read") ? all : all.filter((v) => v.scope === "org");
}

// settings.write is home-only, so this keeps every other org to its own settings. The home org's
// own are the server's, the fallback every other org follows, so they need settings.write too.
function assertMayWrite(actor: Actor, settings: Settings, scope: SettingScope, key: string): void {
  const serverWide = scope === "instance" || !settings.isOtherOrg(actor.orgId);
  if (serverWide && !can(actor, "settings.write")) {
    throw forbidden(`"${key}" is the server's setting: changing it needs "settings.write"`);
  }
}

function validateWrite(
  {
    actor,
    settings,
    templates,
  }: { actor: Actor; settings: Settings; templates: Pick<TemplatesRepo, "get"> | undefined },
  key: string,
  raw: unknown,
): SettingWrite {
  const def = SETTINGS_BY_KEY.get(key);
  if (!def) {
    throw unprocessable(`"${key}" is not a setting`, { key });
  }
  assertMayWrite(actor, settings, def.scope, key);
  // The lockout guard lives on /v1/surfaces; this route must not bypass it.
  if (key.startsWith("surfaces.")) {
    throw conflict(`"${key}" is changed through PUT /v1/surfaces`, { key });
  }
  if (key.startsWith("previews.password.")) {
    throw conflict(`"${key}" is changed through PUT /v1/settings/preview-password`, { key });
  }
  if (settings.isManagedByConfig(key)) {
    throw conflict(`"${key}" is managed by config and cannot be changed at runtime`, { key });
  }
  const parsed = def.schema.safeParse(raw);
  if (!parsed.success) {
    throw unprocessable(`"${key}": ${parsed.error.issues[0]?.message ?? "invalid"}`, { key });
  }
  if (key.startsWith("templates.default.") && templates && !templates.get(parsed.data as string)) {
    throw unprocessable(`"${key}": no such template: ${String(parsed.data)}`, { key });
  }
  return { key, def, value: parsed.data, secret: def.secret, old: settings.effective(def).value };
}

function shown(w: SettingWrite, v: unknown): unknown {
  if (!w.secret) {
    return v;
  }
  return v === "" ? "[unset]" : "[set]";
}

const OIDC_KEYS = [SETTINGS.oidcIssuer, SETTINGS.oidcClientId, SETTINGS.oidcClientSecret];

// Password sign-in may go off only while an identity provider is fully set up, so a change here
// can never leave nobody able to sign in.
function assertSignInPossible(settings: Settings, writes: { key: string; value: unknown }[]): void {
  const after = <T>(d: SettingDef<T>): T =>
    writes.some((w) => w.key === d.key)
      ? (writes.find((w) => w.key === d.key)?.value as T)
      : settings.get(d);
  if (after(SETTINGS.passwordLogin)) {
    return;
  }
  if (OIDC_KEYS.some((d) => String(after(d)).trim() === "")) {
    throw unprocessable(
      "password sign-in can be turned off only while the identity provider's issuer, client id and secret are set",
    );
  }
}
