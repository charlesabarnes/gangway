import { surfaceHandler } from "../app/app.ts";
import { keepsWatermark } from "../previews/watermark.ts";
import type { Config } from "../config.ts";
import type { Hooks } from "../forge/hooks.ts";
import type { Logger } from "../logger.ts";
import { hostKind, type DispatchDeps, type Surface } from "../net/dispatch.ts";
import { tlsAsk, type TlsAsk } from "../net/tls-ask.ts";
import { RequestRates } from "../net/rates.ts";
import { AppError } from "../errors.ts";
import { failedPage, pausedPage, wakingPage } from "../net/error-pages.ts";
import { DEFAULT_LIMITS } from "../net/limits.ts";
import { controlAllowRisk, controlGate } from "../net/control-allow.ts";
import { clientIpOf, startListener, type RunningListener } from "../net/listener.ts";
import { clientIpResolver, type ClientIpResolver } from "../net/trusted-proxy.ts";
import { serveSite, THEME_LOGO_PATH } from "../net/site.ts";
import { markScript, underDomains, type MarkMode } from "../net/watermark.ts";
import { FONT_PATH, useFontHostFor } from "../net/page-chrome.ts";
import { normalizeHost } from "@gangway/shared/hostname";
import { tunnelClientIp, tunnelPeerFor } from "../share/client-ip.ts";
import { NodeHttpUpstream, PerHostUpstream } from "../net/upstream.ts";
import { renderDist } from "../previews/artifact-render.ts";
import type { PreviewContext } from "../previews/context.ts";
import { Waker } from "../previews/sleep.ts";
import type { RouteEntry } from "../routing/table.ts";
import { SETTINGS, type SettingDef, type Settings } from "../settings.ts";
import { withOrg } from "../tenancy/scope.ts";
import { CertStore } from "../tls/certstore.ts";
import type { CertBundle } from "../tls/types.ts";
import { sleep } from "../util/async.ts";
import type { Http } from "./http.ts";
import { serveKitFont } from "../app/kit-fonts.ts";

export type NetworkDeps = {
  config: Config;
  ctx: PreviewContext;
  surfaceEnabled: (s: Surface) => boolean;
  http: Http;
  hooks: Hooks;
  bundle: CertBundle;
  logger: Logger;
  baseDomain: () => string;
  settings: Settings;
  sharedByOrgs?: (() => boolean) | undefined;
};

export type Network = {
  listener: RunningListener;
  rates: RequestRates;
  redirect: ReturnType<typeof Bun.serve> | null;
  certStore: CertStore;
};

export function surfaceEnabledBy(settings: Settings): (s: Surface) => boolean {
  return (s) => {
    if (s === "app") {
      return settings.get(SETTINGS.surfacesUi);
    }
    if (s === "mcp") {
      return settings.get(SETTINGS.surfacesMcp);
    }
    return true;
  };
}

export function startNetwork(d: NetworkDeps): Network {
  const { config, logger } = d;
  // Throws at boot so a typo can't silently mean trust nobody.
  const resolveClientIp = clientIpResolver(config.trustedProxies);
  if (config.trustedProxies.length > 0) {
    logger.info("trusting X-Forwarded-For from reverse proxies", {
      trustedProxies: config.trustedProxies,
    });
  }

  const gate = controlGate(config.controlAllow);
  if (gate) {
    logger.info("the UI and API answer only these networks", {
      controlAllow: config.controlAllow,
    });
  }
  const risk = controlAllowRisk(config.controlAllow, config.trustedProxies);
  if (risk) {
    logger.warn(risk);
  }

  const { domains, shares } = d.ctx;
  // A custom or share hostname has no gangway apex above it to load fonts from.
  useFontHostFor(
    domains
      ? (host) =>
          domains.aliasTarget(host) || shares?.isShareHost(host)
            ? `app.${domains.control()}`
            : undefined
      : undefined,
  );
  const certStore = new CertStore(d.bundle);
  const rates = new RequestRates(
    () => ({
      perClient: d.settings.get(SETTINGS.limitsRequestsClient),
      perPreview: d.settings.get(SETTINGS.limitsRequestsPreview),
      socketsPerClient: d.settings.get(SETTINGS.limitsSocketsClient),
    }),
    {
      report: (refused) => {
        logger.warn("refused preview requests over the rate limits", { refused });
      },
    },
  );
  const deps = { ...dispatchDeps(d, resolveClientIp, gate ?? undefined), rates };
  const listener = startListener({
    hostname: config.listenAddress,
    port: config.listenPort,
    maxRequestBodySize: config.maxBodyBytes,
    idleTimeout: 120,
    certStore,
    deps,
    onError: (e) => {
      logger.error("listener error", { err: e });
    },
  });
  const ask = tlsAsk({ trustedProxies: config.trustedProxies, answers: answersFor(deps) });
  return { listener, rates, redirect: startRedirect(config, ask), certStore };
}

function dispatchDeps(
  d: NetworkDeps,
  resolveClientIp: ClientIpResolver,
  gate: DispatchDeps["controlGate"],
): DispatchDeps {
  const { ctx, http } = d;
  const { table } = ctx;
  const unindexed = unindexedFor(d);
  return {
    baseDomain: d.baseDomain,
    previewDomains: () => ctx.domains?.wildcards() ?? [ctx.previewDomain()],
    table,
    limits: DEFAULT_LIMITS,
    surfaceEnabled: d.surfaceEnabled,
    controlGate: gate,
    visibilityGate: http.gate.handle,
    restricted: http.gate.restricts,
    wake: waker(d),
    font: serveKitFont,
    site: siteFor(d, unindexed),
    upstream: upstreamFor(d, unindexed),
    handlers: {
      app: surfaceHandler(http.app, "app"),
      api: surfaceHandler(http.app, "api"),
      hooks: d.hooks.handler(),
      mcp: http.mcp.handler(),
    },
    gone: (host, previewId) => ctx.blocks?.gone(host, previewId) ?? false,
    logTailFor: (id) => ctx.logs.tail(id, 50),
    publicPort: d.config.publicPort,
    clientIpFor: clientIpFor(d, resolveClientIp),
    onProxied: (entry) => {
      table.touch(entry.hostname, Date.now());
    },
    watermark: watermarkFor(d),
  };
}

// Visitors on a share link arrive through cloudflared on this machine, which is no trusted
// proxy; without its header they would all share one rate-limit and password-guess bucket.
function clientIpFor(
  { ctx, config }: NetworkDeps,
  resolveClientIp: ClientIpResolver,
): DispatchDeps["clientIpFor"] {
  const tunnelPeer = tunnelPeerFor(config.listenAddress);
  return (req) => {
    const peer = clientIpOf(req);
    const host = normalizeHost(req.headers.get("host"));
    if (host && ctx.shares?.isShareHost(host) && tunnelPeer(peer)) {
      return tunnelClientIp(req.headers) ?? peer;
    }
    return resolveClientIp(peer, req.headers.get("x-forwarded-for"));
  };
}

export function watermarkFor({
  ctx,
  settings,
}: NetworkDeps): NonNullable<DispatchDeps["watermark"]> {
  const cached = new Map<string, string>();
  // Serving spans every org, so each preview's own org says which watermark settings apply.
  const ofOrg = <T>(d: SettingDef<T>, entry: RouteEntry) =>
    settings.get(d, settings.orgOfPreview(entry.previewId));
  const kept = (entry: RouteEntry) => {
    const org = settings.orgOfPreview(entry.previewId);
    return org !== null && keepsWatermark(ctx, org);
  };
  const linkOf = (entry: RouteEntry) =>
    kept(entry)
      ? SETTINGS.previewWatermarkLink.fallback
      : ofOrg(SETTINGS.previewWatermarkLink, entry);
  return {
    font: (req) =>
      serveKitFont(
        new Request(new URL(`${FONT_PATH}mono-600.woff2`, req.url).href, { method: req.method }),
      ),
    // With the mark off, a page under a report domain still carries the report link.
    mode: (entry) => {
      if (
        kept(entry) ||
        (ctx.previews.watermarkOf(entry.previewId) ?? ofOrg(SETTINGS.previewWatermark, entry))
      ) {
        return "mark";
      }
      const report = settings.get(SETTINGS.previewWatermarkReport);
      return report && underDomains(entry.hostname, settings.get(SETTINGS.previewReportDomains))
        ? "report"
        : null;
    },
    version: (entry) => {
      const link = linkOf(entry);
      const report = settings.get(SETTINGS.previewWatermarkReport);
      return Bun.hash(`${link}\n${report}`).toString(36).slice(0, 8);
    },
    script: (mode: MarkMode, entry: RouteEntry) => {
      const link = linkOf(entry);
      const report = settings.get(SETTINGS.previewWatermarkReport);
      const key = JSON.stringify([link, report, mode]);
      let script = cached.get(key);
      if (script === undefined) {
        if (cached.size > 8) {
          cached.clear();
        }
        script = markScript(link, report, mode);
        cached.set(key, script);
      }
      return script;
    },
  };
}

function waker({ ctx, config, logger }: NetworkDeps): NonNullable<DispatchDeps["wake"]> {
  const w = new Waker(ctx, logger.child({ mod: "wake" }));
  return async (entry) => {
    const woke = await Promise.race([
      w.wake(entry.previewId).then(
        () => "awake" as const,
        (e: unknown) => (e instanceof AppError && e.code === "forbidden" ? "refused" : "waking"),
      ),
      sleep(config.wakeWaitMs).then(() => "waking" as const),
    ]);
    if (woke === "awake") {
      return null;
    }
    return woke === "refused" ? pausedPage(entry.hostname) : wakingPage(entry.hostname);
  };
}

const UNINDEXED_FOR_MS = 60_000;
const UNINDEXED_KEPT = 10_000;

export function unindexedFor(
  { ctx, settings }: Pick<NetworkDeps, "ctx" | "settings">,
  now: () => number = Date.now,
): (entry: RouteEntry) => boolean {
  const known = new Map<string, { plan: boolean; until: number }>();
  const byPlan = (previewId: string): boolean => {
    const at = now();
    const hit = known.get(previewId);
    if (hit && hit.until > at) {
      return hit.plan;
    }
    if (known.size >= UNINDEXED_KEPT) {
      known.clear();
    }
    const org = settings.orgOfPreview(previewId);
    const plan = org !== null && ctx.orgLimits?.(org)?.randomNames === true;
    known.set(previewId, { plan, until: at + UNINDEXED_FOR_MS });
    return plan;
  };
  return (entry) => entry.visibility === "unlisted" || byPlan(entry.previewId);
}

function siteFor(
  { ctx, settings }: NetworkDeps,
  unindexed: (entry: RouteEntry) => boolean,
): NonNullable<DispatchDeps["site"]> {
  return async (req, entry) => {
    const site = await ctx.sites?.open(entry.previewId);
    if (!site) {
      return failedPage(entry.hostname, ["this preview's files are missing: redeploy it"]);
    }
    const lib = ctx.artifacts;
    // An artifact that names no theme gets its own org's default.
    const org = settings.orgOfPreview(entry.previewId);
    const asOrg = <T>(fn: () => T): T => (org === null ? fn() : withOrg(org, fn));
    return serveSite(req, site, {
      unlisted: unindexed(entry),
      kitDir: renderDist(),
      ...(lib
        ? {
            themeCss: (id: string | null) => asOrg(() => lib.themeCss(id, THEME_LOGO_PATH)),
            themeLogo: (id: string | null) => asOrg(() => lib.themeLogo(id)),
          }
        : {}),
    });
  };
}

function upstreamFor(
  { ctx, config, sharedByOrgs }: NetworkDeps,
  noindex: (entry: RouteEntry) => boolean,
): PerHostUpstream {
  const sharedDomains = () =>
    sharedByOrgs?.() ? (ctx.domains?.wildcards() ?? [ctx.previewDomain()]) : [];
  return new PerHostUpstream((hostId) => {
    const host = ctx.hosts.get(hostId);
    return host
      ? new NodeHttpUpstream({
          dial: { dial: host.upstream.dial, proxy: host.upstream.proxy },
          limits: DEFAULT_LIMITS,
          timeoutMs: config.upstreamTimeoutMs,
          publicPort: config.publicPort,
          sharedDomains,
          noindex,
        })
      : null;
  });
}

/** The names a proxy may get a certificate for: those gangway answers today. */
function answersFor(d: DispatchDeps): (host: string) => boolean {
  return (host) => {
    const kind = hostKind(host, d).kind;
    if (kind === "surface" || kind === "unknown") {
      return true;
    }
    return kind === "preview" && d.table.lookup(host) !== undefined;
  };
}

// Plain HTTP only redirects, except the ask a proxy in front makes before it gets a certificate.
function startRedirect(config: Config, ask: TlsAsk): ReturnType<typeof Bun.serve> | null {
  return config.listenHttpPort === null
    ? null
    : Bun.serve({
        hostname: config.listenAddress,
        port: config.listenHttpPort,
        fetch(req, server) {
          const answered = ask(req, server.requestIP(req)?.address ?? "");
          if (answered) {
            return answered;
          }
          const u = new URL(req.url);
          u.protocol = `${config.publicScheme}:`;
          u.port = String(config.publicPort);
          return Response.redirect(u.toString(), 308);
        },
      });
}
