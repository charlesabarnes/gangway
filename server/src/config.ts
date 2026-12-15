import { z } from "zod";

const port = z.coerce.number().int().min(1).max(65535);

export const HostConfigSchema = z.object({
  id: z.string().min(1).default("local"),
  name: z.string().min(1).default("local"),
  dockerHost: z.string().min(1).default("unix:///var/run/docker.sock"),
  expectName: z.string().optional(),
  capabilities: z.array(z.enum(["preview", "runner"])).default(["preview"]),
  publishBind: z.string().default("127.0.0.1"),
  upstreamDial: z.enum(["direct", "socks5"]).default("direct"),
  upstreamAddress: z.string().default("127.0.0.1"),
  upstreamProxy: z.string().optional(),
  portRangeStart: port.default(31000),
  portRangeEnd: port.default(31499),
  runtime: z.enum(["runsc"]).optional(),
  egress: z.enum(["open", "restricted"]).default("open"),
});
export type HostConfig = z.infer<typeof HostConfigSchema>;

// A comma-separated env var or an array of IP addresses and CIDRs.
const addressList = z.preprocess(
  (v) =>
    typeof v === "string"
      ? v
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : v,
  z.array(z.string()).default([]),
);

const ConfigSchema = z.object({
  instanceId: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/)
    .default("default"),
  environment: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/)
    .default("dev"),

  stateDir: z.string().default("./state"),
  databasePath: z.string().optional(),

  listenAddress: z.string().default("::"),
  listenPort: port.default(8443),
  listenHttpPort: port.nullable().default(8080),

  publicScheme: z.enum(["http", "https"]).default("https"),
  publicPort: port.default(8443),

  maxBodyBytes: z.coerce
    .number()
    .int()
    .positive()
    .default(512 * 1024 * 1024),
  upstreamTimeoutMs: z.coerce.number().int().positive().default(30_000),
  previewInflightCap: z.coerce.number().int().positive().default(256),

  reconcileIntervalMs: z.coerce.number().int().min(0).default(60_000),
  reconcileOrphans: z.enum(["stop", "report"]).default("stop"),

  ttlSweepIntervalMs: z.coerce.number().int().min(0).default(60_000),
  idleSweepIntervalMs: z.coerce.number().int().min(0).default(60_000),
  wakeWaitMs: z.coerce.number().int().min(0).default(3_000),
  lastSeenFlushIntervalMs: z.coerce.number().int().min(0).default(30_000),

  trustedProxies: addressList,
  // Who may reach the UI and API; empty is everyone.
  controlAllow: addressList,
  // More wildcard preview domains, beside previewDomain; each needs `*.<domain>` DNS to here.
  previewDomains: addressList,

  // Keep under the orchestrator's kill timeout (Docker's default is 10s).
  shutdownGraceMs: z.coerce.number().int().min(0).default(8_000),

  tlsMode: z.enum(["acme", "selfsigned", "file"]).default("selfsigned"),
  tlsCertPath: z.string().optional(),
  tlsKeyPath: z.string().optional(),

  hosts: z.array(HostConfigSchema).default([HostConfigSchema.parse({})]),

  adminToken: z.string().optional(),
  billingToken: z.string().optional(),
  oidcFrontIssuer: z.url().optional(),
  oidcFrontSecret: z.string().min(32).optional(),

  // Spawned for a preview's public share link; the image carries it, elsewhere it is on PATH.
  cloudflaredPath: z.string().min(1).default("cloudflared"),
  helperImage: z.string().min(1).optional(),
  builderImage: z.string().min(1).optional(),

  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),

  // Baked into the image: a release's semver, or edge or dev.
  version: z.string().min(1).default("dev"),

  overrides: z.record(z.string(), z.unknown()).default({}),
});
export type Config = z.infer<typeof ConfigSchema>;

const ENV_MAP = {
  GANGWAY_INSTANCE: "instanceId",
  GANGWAY_ENV: "environment",
  GANGWAY_STATE_DIR: "stateDir",
  GANGWAY_DATABASE_PATH: "databasePath",
  GANGWAY_LISTEN_ADDRESS: "listenAddress",
  GANGWAY_LISTEN_PORT: "listenPort",
  GANGWAY_LISTEN_HTTP_PORT: "listenHttpPort",
  GANGWAY_PUBLIC_SCHEME: "publicScheme",
  GANGWAY_PUBLIC_PORT: "publicPort",
  GANGWAY_MAX_BODY_BYTES: "maxBodyBytes",
  GANGWAY_UPSTREAM_TIMEOUT_MS: "upstreamTimeoutMs",
  GANGWAY_RECONCILE_INTERVAL_MS: "reconcileIntervalMs",
  GANGWAY_RECONCILE_ORPHANS: "reconcileOrphans",
  GANGWAY_TTL_SWEEP_INTERVAL_MS: "ttlSweepIntervalMs",
  GANGWAY_IDLE_SWEEP_INTERVAL_MS: "idleSweepIntervalMs",
  GANGWAY_WAKE_WAIT_MS: "wakeWaitMs",
  GANGWAY_LAST_SEEN_FLUSH_INTERVAL_MS: "lastSeenFlushIntervalMs",
  GANGWAY_SHUTDOWN_GRACE_MS: "shutdownGraceMs",
  GANGWAY_TRUSTED_PROXIES: "trustedProxies",
  GANGWAY_CONTROL_ALLOW: "controlAllow",
  GANGWAY_PREVIEW_DOMAINS: "previewDomains",
  GANGWAY_TLS_MODE: "tlsMode",
  GANGWAY_TLS_CERT_PATH: "tlsCertPath",
  GANGWAY_TLS_KEY_PATH: "tlsKeyPath",
  GANGWAY_ADMIN_TOKEN: "adminToken",
  GANGWAY_BILLING_TOKEN: "billingToken",
  GANGWAY_OIDC_FRONT_ISSUER: "oidcFrontIssuer",
  GANGWAY_OIDC_FRONT_SECRET: "oidcFrontSecret",
  GANGWAY_LOG_LEVEL: "logLevel",
  GANGWAY_VERSION: "version",
  GANGWAY_CLOUDFLARED: "cloudflaredPath",
  GANGWAY_HELPER_IMAGE: "helperImage",
  GANGWAY_BUILDER_IMAGE: "builderImage",
} as const satisfies Record<string, keyof Config>;

const SETTING_ENV_MAP = {
  GANGWAY_BASE_DOMAIN: "baseDomain",
  GANGWAY_PREVIEW_DOMAIN: "previewDomain",
  GANGWAY_SURFACE_UI: "surfaces.ui",
  GANGWAY_SURFACE_MCP: "surfaces.mcp",
  GANGWAY_ACME_DIRECTORY_URL: "acme.directoryUrl",
  GANGWAY_ACME_EMAIL: "acme.email",
  GANGWAY_SMTP_URL: "mail.smtp.url",
  GANGWAY_MAIL_FROM: "mail.from",
  GANGWAY_OIDC_ISSUER: "auth.oidc.issuer",
  GANGWAY_OIDC_CLIENT_ID: "auth.oidc.clientId",
  GANGWAY_OIDC_CLIENT_SECRET: "auth.oidc.clientSecret",
  GANGWAY_OIDC_LABEL: "auth.oidc.label",
  GANGWAY_PASSWORD_LOGIN: "auth.passwords",
  GANGWAY_SSO_SIGNUP: "auth.sso.signup",
  GANGWAY_SSO_SIGNUP_ISSUER: "auth.sso.signupIssuer",
  GANGWAY_SSO_SIGNUP_LIMITS: "auth.sso.signupLimits",
  GANGWAY_BILLING_URL: "instance.billingUrl",
  GANGWAY_BILLING_API: "instance.billingApi",
  GANGWAY_PREVIEW_MEMORY: "previews.limits.memory",
  GANGWAY_PREVIEW_CPUS: "previews.limits.cpus",
  GANGWAY_PREVIEW_PIDS: "previews.limits.pids",
  GANGWAY_PREVIEW_CONTAINERS: "previews.limits.containers",
  GANGWAY_PREVIEW_ACTIVE: "previews.limits.active",
  GANGWAY_PREVIEW_ACTIVE_PER_USER: "previews.limits.activePerUser",
  GANGWAY_PREVIEW_BUILDS: "previews.limits.builds",
  GANGWAY_PREVIEW_BUILD_QUEUE: "previews.limits.buildQueue",
  GANGWAY_PREVIEW_BUILD_TIMEOUT: "previews.limits.buildTimeout",
  GANGWAY_PREVIEW_BUILD_MEMORY: "previews.limits.buildMemory",
  GANGWAY_PREVIEW_BUILD_DISK: "previews.limits.buildDisk",
  GANGWAY_SHARE: "previews.share.enabled",
  GANGWAY_UPDATE_CHECK: "updates.check",
  GANGWAY_WATERMARK_REPORT_URL: "previews.watermark.report",
  GANGWAY_REPORT_DOMAINS: "previews.report.domains",
  GANGWAY_CF_API_TOKEN: "acme.cloudflare.apiToken",
  GANGWAY_CF_ZONE_ID: "acme.cloudflare.zoneId",
  GANGWAY_ACME_DNS_URL: "acme.acmeDns.url",
  GANGWAY_ACME_DNS_USERNAME: "acme.acmeDns.username",
  GANGWAY_ACME_DNS_PASSWORD: "acme.acmeDns.password",
  GANGWAY_ACME_DNS_SUBDOMAIN: "acme.acmeDns.subdomain",
  GANGWAY_GITHUB_APP_ID: "github.appId",
  GANGWAY_GITHUB_APP_SLUG: "github.appSlug",
  GANGWAY_GITHUB_CLIENT_ID: "github.clientId",
  GANGWAY_GITHUB_CLIENT_SECRET: "github.clientSecret",
  GANGWAY_GITHUB_PRIVATE_KEY: "github.privateKey",
  GANGWAY_GITHUB_WEBHOOK_SECRET: "github.webhookSecret",
} as const;

function coerceEnv(raw: string): unknown {
  if (raw === "true") {
    return true;
  }
  if (raw === "false") {
    return false;
  }
  return raw;
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  fileConfig: Record<string, unknown> = {},
): Config {
  const fromEnv: Record<string, unknown> = {};
  for (const [envVar, field] of Object.entries(ENV_MAP)) {
    const v = env[envVar];
    if (v !== undefined && v !== "") {
      fromEnv[field] = v;
    }
  }
  if (env["GANGWAY_LISTEN_HTTP_PORT"] === "") {
    fromEnv["listenHttpPort"] = null;
  }

  const overrides: Record<string, unknown> = {
    ...(fileConfig["overrides"] as Record<string, unknown> | undefined),
  };
  for (const [envVar, key] of Object.entries(SETTING_ENV_MAP)) {
    const v = env[envVar];
    if (v !== undefined && v !== "") {
      overrides[key] = coerceEnv(v);
    }
  }

  return ConfigSchema.parse({ ...fileConfig, ...fromEnv, overrides });
}
