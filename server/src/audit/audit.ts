import { auditActor, type Actor } from "../auth/actor.ts";
import type { AuditRepo } from "../db/repos/audit.ts";
import { redact, type Logger } from "../logger.ts";
import { currentOrg } from "../tenancy/scope.ts";

export type AuditAction =
  | "preview.deploy"
  | "preview.destroy"
  | "preview.redeploy"
  | "preview.data.query"
  | "preview.password"
  | "preview.title"
  | "preview.icon"
  | "preview.watermark"
  | "preview.domain"
  | "preview.share"
  | "preview.extend"
  | "preview.idle"
  | "preview.unshare"
  | "project.domain"
  | "project.production"
  | "domain.claimed"
  | "domain.verified"
  | "domain.displaced"
  | "domain.removed"
  | "preview.env.changed"
  | "auth.setup"
  | "auth.login"
  | "auth.login.failed"
  | "auth.login.blocked"
  | "auth.logout"
  | "auth.org.switched"
  | "auth.password.changed"
  | "auth.password.reset"
  | "auth.reset.requested"
  | "auth.invite.accepted"
  | "user.created"
  | "user.updated"
  | "user.deleted"
  | "user.link.sent"
  | "user.locked"
  | "user.unlocked"
  | "role.permissions.changed"
  | "settings.changed"
  | "settings.mail.tested"
  | "surface.changed"
  | "github.connected"
  | "repo.updated"
  | "repo.deleted"
  | "repo.env.changed"
  | "secrets.changed"
  | "project.created"
  | "host.registered"
  | "host.drained"
  | "host.undrained"
  | "host.removed"
  | "org.created"
  | "org.deleted"
  | "org.limits"
  | "org.suspended"
  | "org.resumed"
  | "org.invite.created"
  | "org.invite.revoked"
  | "org.invite.accepted"
  | "org.member.removed"
  | "org.member.role"
  | "preview.takedown"
  | "preview.takedown.lifted"
  | "preview.cpu_abuse"
  | "project.updated"
  | "project.deleted"
  | "project.env.changed"
  | "artifact_theme.created"
  | "artifact_theme.updated"
  | "artifact_theme.deleted"
  | "artifact_template.created"
  | "artifact_template.updated"
  | "artifact_template.deleted"
  | "template.created"
  | "template.updated"
  | "template.deleted"
  | "token.created"
  | "token.revoked"
  | "oauth.grant.created"
  | "oauth.grant.revoked";

export type AuditChange = { old?: unknown; new?: unknown };

export interface AuditSink {
  record(
    actor: Actor | null,
    action: AuditAction,
    target: string | null,
    change?: AuditChange,
  ): void;
}

export class Audit implements AuditSink {
  readonly #repo: AuditRepo;
  readonly #logger: Logger;

  constructor(repo: AuditRepo, logger: Logger) {
    this.#repo = repo;
    this.#logger = logger;
  }

  // redact() treats a field named key as a secret, so record a setting as { setting: ... }.
  record(
    actor: Actor | null,
    action: AuditAction,
    target: string | null,
    change: AuditChange = {},
  ): void {
    try {
      const who = actor ? auditActor(actor) : { type: "system" as const, id: null };
      this.#repo.append({
        actorType: who.type,
        actorId: who.id,
        actorName: ("name" in who ? who.name : undefined) ?? null,
        action,
        target,
        orgId: actor?.orgId ?? currentOrg(),
        old: change.old === undefined ? undefined : redact(change.old),
        new: change.new === undefined ? undefined : redact(change.new),
      });
    } catch (err) {
      this.#logger.error("audit write failed; the action itself succeeded", {
        action,
        target,
        err,
      });
    }
  }
}
