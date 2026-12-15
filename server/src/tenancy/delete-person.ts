import type { Preview } from "@gangway/shared/domain";
import type { PersonDeleted } from "@gangway/shared/orgs-api";
import type { AuditSink } from "../audit/audit.ts";
import type { Actor } from "../auth/actor.ts";
import type { RolePermissions } from "../auth/roles.ts";
import type { ArtifactThemesRepo } from "../db/repos/artifacts.ts";
import { eraseOrgRows, eraseUserRows, hostsOnlyFor } from "../db/repos/erase.ts";
import type { OrgsRepo } from "../db/repos/orgs.ts";
import type { ProjectsRepo } from "../db/repos/projects.ts";
import type { SessionsRepo } from "../db/repos/sessions.ts";
import type { SqliteOrgSettingsStore } from "../db/repos/settings.ts";
import type { UsersRepo } from "../db/repos/users.ts";
import type { Db } from "../db/types.ts";
import { conflict, internal, notFound } from "../errors.ts";
import type { PreviewContext } from "../previews/context.ts";
import { destroy, teardown } from "../previews/destroy.ts";
import { withOrg } from "./scope.ts";
import { blocksOf } from "./suspend.ts";

export type DeletePersonDeps = {
  db: Db;
  ctx: PreviewContext;
  orgs: OrgsRepo;
  users: UsersRepo;
  projects: ProjectsRepo;
  sessions: SessionsRepo;
  permissions: Pick<RolePermissions, "reload">;
  artifactThemes: Pick<ArtifactThemesRepo, "forget">;
  orgSettings: Pick<SqliteOrgSettingsStore, "forget">;
  audit: AuditSink;
  revokeGrants?: ((userId: string) => void) | undefined;
};

export type OrgRef = { id: string; slug: string };

/** Nothing is erased until every preview is down, so a call that failed is simply made again. */
export async function deletePerson(
  d: DeletePersonDeps,
  actor: Actor,
  userId: string,
): Promise<PersonDeleted> {
  const user = d.users.get(userId);
  if (!user) {
    throw notFound(`no such user: ${userId}`);
  }
  const orgs = d.users.memberships(userId).map((m) => m.org);
  if (orgs.some((o) => o.home)) {
    throw conflict("this person is in the home org, which runs the server; remove them there");
  }
  const alone = (o: OrgRef) => d.users.memberCount(o.id) === 1;
  const sole: OrgRef[] = orgs.filter(alone).map(({ id, slug }) => ({ id, slug }));
  const shared = orgs.filter((o) => !alone(o));
  for (const o of sole) {
    const hosts = hostsOnlyFor(d.db, o.id);
    if (hosts.length > 0) {
      throw conflict(`org ${o.slug} has hosts of its own; remove them first`, { hosts });
    }
  }

  d.users.update(userId, { disabled: true });
  d.sessions.deleteForUser(userId);
  d.revokeGrants?.(userId);

  let previewsDeleted = 0;
  for (const o of sole) {
    previewsDeleted += await emptyOrg(d, actor, o.id);
  }
  d.db.transaction(() => {
    if (!sole.every(alone)) {
      throw conflict("someone joined one of this person's orgs meanwhile; call again");
    }
    eraseUserRows(d.db, user);
    for (const o of sole) {
      eraseOrgRows(d.db, o.id);
    }
  });
  forgetOrgs(d, sole);

  const orgsLeft = shared.map((o) => ({
    id: o.id,
    slug: o.slug,
    admins: d.users.adminsIn(o.id, ""),
  }));
  d.audit.record(actor, "user.deleted", userId, {
    old: {
      orgsDeleted: sole.map((o) => o.id),
      orgsLeft: orgsLeft.map((o) => o.id),
      previewsDeleted,
    },
  });
  return { user: { id: userId }, orgsDeleted: sole, orgsLeft, previewsDeleted };
}

/** Stops the org changing, then takes every preview down the way one destroy does. */
export async function emptyOrg(d: DeletePersonDeps, actor: Actor, orgId: string): Promise<number> {
  const { ctx } = d;
  d.orgs.setState(orgId, "suspended");
  const live = withOrg(orgId, () => ctx.previews.list());
  blocksOf(ctx).suspend(
    orgId,
    live.map((p) => p.id),
  );
  withOrg(orgId, () => {
    for (const p of d.projects.list()) {
      if (p.productionPreviewId !== null) {
        d.projects.update(p.id, { productionPreviewId: null });
      }
    }
  });
  ctx.domains?.refresh();
  for (const p of live) {
    await withOrg(orgId, () =>
      p.state === "destroying" ? finishDestroy(ctx, p) : destroy(ctx, p.id, actor),
    );
  }
  return live.length;
}

function finishDestroy(ctx: PreviewContext, p: Preview): Promise<Preview> {
  if (ctx.teardowns.has(p.id)) {
    throw conflict(`preview ${p.id} is being destroyed right now; call again once it is gone`);
  }
  const host = ctx.hosts.get(p.hostId);
  if (!host) {
    throw internal(`preview ${p.id} is on unknown host ${p.hostId}`);
  }
  return teardown(ctx, p, host);
}

export function forgetOrgs(d: DeletePersonDeps, orgs: OrgRef[]): void {
  for (const o of orgs) {
    blocksOf(d.ctx).resume(o.id);
  }
  d.permissions.reload();
  d.artifactThemes.forget();
  d.orgSettings.forget();
  d.ctx.domains?.refresh();
}
