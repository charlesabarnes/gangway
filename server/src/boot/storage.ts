import { resolve } from "node:path";
import { servedByGangway, type Host, type Preview } from "@gangway/shared/domain";
import type { HostConfig } from "../config.ts";
import { backupBeforeMigrating } from "../db/backup.ts";
import { migrate } from "../db/migrate.ts";
import {
  ArtifactTemplatesRepo,
  ArtifactThemesRepo,
  AuditRepo,
  BuildsRepo,
  CertificatesRepo,
  DomainsRepo,
  EventsRepo,
  HostsRepo,
  IdempotencyRepo,
  PreviewsRepo,
  ProjectsRepo,
  RolesRepo,
  RoutesRepo,
  TemplatesRepo,
  SessionsRepo,
  SqliteOrgSettingsStore,
  SqliteSettingsStore,
  TokensRepo,
  UserLinksRepo,
  UserIdentitiesRepo,
  UsersRepo,
} from "../db/repos/index.ts";
import { OAuthClientsRepo } from "../db/repos/oauth-clients.ts";
import { OrgInvitesRepo } from "../db/repos/org-invites.ts";
import { OrgsRepo } from "../db/repos/orgs.ts";
import { TakedownsRepo } from "../db/repos/takedowns.ts";
import { OAuthGrantsRepo } from "../db/repos/oauth-grants.ts";
import { openDatabase } from "../db/sqlite.ts";
import type { Db } from "../db/types.ts";
import { EGRESS_TABLE } from "../hosts/egress.ts";
import { retireUnlisted, seedHosts } from "../hosts/seed.ts";
import type { Logger } from "../logger.ts";
import { entryPassword } from "../previews/password.ts";
import { SiteStore } from "../previews/site.ts";
import { SourceStore } from "../previews/source/store.ts";
import { Workdirs } from "../previews/source/workdir.ts";
import type { RouteTable } from "../routing/table.ts";

const MIGRATIONS = resolve(import.meta.dir, "../../migrations");

export type Repos = {
  artifactThemes: ArtifactThemesRepo;
  artifactTemplates: ArtifactTemplatesRepo;
  audit: AuditRepo;
  builds: BuildsRepo;
  certificates: CertificatesRepo;
  domains: DomainsRepo;
  events: EventsRepo;
  hosts: HostsRepo;
  idempotency: IdempotencyRepo;
  oauthGrants: OAuthGrantsRepo;
  oauthClients: OAuthClientsRepo;
  orgs: OrgsRepo;
  orgInvites: OrgInvitesRepo;
  takedowns: TakedownsRepo;
  orgSettings: SqliteOrgSettingsStore;
  previews: PreviewsRepo;
  projects: ProjectsRepo;
  roles: RolesRepo;
  routes: RoutesRepo;
  sessions: SessionsRepo;
  settings: SqliteSettingsStore;
  templates: TemplatesRepo;
  tokens: TokensRepo;
  users: UsersRepo;
  userLinks: UserLinksRepo;
  userIdentities: UserIdentitiesRepo;
};

export function openStorage(path: string, logger: Logger): { db: Db; repos: Repos } {
  const { db, journalMode } = openDatabase({ path });
  const migrated = migrate(db, MIGRATIONS, Date.now, (pending) => {
    const backup = backupBeforeMigrating(db, path, pending);
    logger.info("backed up the database before migrating", {
      backup,
      pending: pending.map((m) => m.version),
    });
  });
  logger.info("database ready", { journalMode, applied: migrated.applied });
  return { db, repos: openRepos(db) };
}

function openRepos(db: Db): Repos {
  return {
    artifactThemes: new ArtifactThemesRepo(db),
    artifactTemplates: new ArtifactTemplatesRepo(db),
    audit: new AuditRepo(db),
    builds: new BuildsRepo(db),
    certificates: new CertificatesRepo(db),
    domains: new DomainsRepo(db),
    events: new EventsRepo(db),
    hosts: new HostsRepo(db),
    idempotency: new IdempotencyRepo(db),
    oauthGrants: new OAuthGrantsRepo(db),
    oauthClients: new OAuthClientsRepo(db),
    orgs: new OrgsRepo(db),
    orgInvites: new OrgInvitesRepo(db),
    takedowns: new TakedownsRepo(db),
    orgSettings: new SqliteOrgSettingsStore(db),
    previews: new PreviewsRepo(db),
    projects: new ProjectsRepo(db),
    roles: new RolesRepo(db),
    routes: new RoutesRepo(db),
    sessions: new SessionsRepo(db),
    settings: new SqliteSettingsStore(db),
    templates: new TemplatesRepo(db),
    tokens: new TokensRepo(db),
    users: new UsersRepo(db),
    userLinks: new UserLinksRepo(db),
    userIdentities: new UserIdentitiesRepo(db),
  };
}

function warnChanged(
  before: ReadonlyMap<string, Host>,
  seeded: readonly Host[],
  inUse: (hostId: string) => boolean,
  logger: Logger,
): void {
  for (const h of seeded) {
    const was = before.get(h.id);
    if (was && was.runtime !== h.runtime && inUse(h.id)) {
      logger.warn("a host's runtime changed; the previews on it keep the old one until rebuilt", {
        hostId: h.id,
        from: was.runtime,
        to: h.runtime,
      });
    }
    if (was?.egress === "restricted" && h.egress === "open") {
      logger.warn("a host's egress is open again; its rules stay until removed or a reboot", {
        hostId: h.id,
        remove: `nft delete table inet ${EGRESS_TABLE}`,
      });
    }
  }
}

export function seedConfiguredHosts(
  configured: readonly HostConfig[],
  hosts: HostsRepo,
  logger: Logger,
  inUse: (hostId: string) => boolean,
): Host[] {
  const before = new Map(hosts.list().map((h) => [h.id, h]));
  const seeded = seedHosts(configured, hosts, (hostId) => {
    logger.error("a config host uses the id of a host registered through the API; skipped", {
      hostId,
    });
  });
  warnChanged(before, seeded, inUse, logger);
  const retired = retireUnlisted(configured, hosts, inUse);
  if (retired.removed.length + retired.draining.length > 0) {
    logger.warn("hosts no longer in the config file were retired", retired);
  }
  for (const h of seeded) {
    if (h.capabilities.includes("preview") && h.capabilities.includes("runner")) {
      logger.warn(
        "host declares both preview and runner capabilities: untrusted PR code would share a host with CI jobs",
        { hostId: h.id },
      );
    }
  }
  return seeded;
}

export type RestoreDeps = {
  stateDir: string;
  repos: Pick<Repos, "previews" | "routes" | "builds">;
  table: RouteTable;
  logger: Logger;
};

export async function restoreState(
  d: RestoreDeps,
): Promise<{ workdirs: Workdirs; sources: SourceStore; sites: SiteStore }> {
  const all = new Map(d.repos.previews.list({ includeDestroyed: true }).map((p) => [p.id, p]));
  hydrateRoutes(d, all);
  const workdirs = new Workdirs(d.stateDir);
  await workdirs.prune();
  const sources = new SourceStore(d.stateDir);
  await pruneStored(sources, all);
  const sites = new SiteStore(d.stateDir);
  await pruneStored(sites, all);
  cancelOrphanedBuilds(d.repos.builds, d.logger);
  return { workdirs, sources, sites };
}

function hydrateRoutes(d: RestoreDeps, all: Map<string, Preview>): void {
  const { previews, routes } = d.repos;
  d.table.hydrate(
    routes.all().flatMap((route) => {
      const p = all.get(route.previewId);
      return p
        ? [
            {
              route,
              hostId: p.hostId,
              project: p.project,
              visibility: p.visibility,
              state: p.state,
              password: entryPassword(previews.passwordOf(p.id)),
              passwordLogin: p.passwordLogin,
              site: servedByGangway(p),
            },
          ]
        : [];
    }),
  );
}

async function pruneStored(
  sources: Pick<SourceStore, "ids" | "remove">,
  all: Map<string, Preview>,
): Promise<void> {
  for (const id of await sources.ids()) {
    const p = all.get(id);
    if (!p || p.state === "destroyed") {
      await sources.remove(id);
    }
  }
}

function cancelOrphanedBuilds(builds: BuildsRepo, logger: Logger): void {
  const orphanedBuilds = builds.cancelRunning();
  if (orphanedBuilds > 0) {
    logger.info("marked builds interrupted by the last shutdown as cancelled", {
      builds: orphanedBuilds,
    });
  }
}
