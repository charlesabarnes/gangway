import type { Role } from "@gangway/shared/domain";
import { ALL_PERMISSIONS, PERMISSIONS, type Permission } from "@gangway/shared/permissions";
import type { AuditSink } from "../audit/audit.ts";
import type { RolesRepo } from "../db/repos/roles.ts";
import { conflict, forbidden, notFound } from "../errors.ts";
import { beyond, type Actor } from "./actor.ts";
import { compareCodeUnits } from "../util/compare.ts";

const EVERYTHING: ReadonlySet<Permission> = new Set(ALL_PERMISSIONS);
const NOTHING: ReadonlySet<Permission> = new Set();

export class RolePermissions {
  readonly #repo: RolesRepo;
  readonly #audit: AuditSink | undefined;
  #matrix = new Map<string, ReadonlySet<Permission>>();
  #admins = new Set<string>();

  constructor(repo: RolesRepo, audit?: AuditSink) {
    this.#repo = repo;
    this.#audit = audit;
    this.#repo.syncCatalogue(PERMISSIONS);
    this.reload();
  }

  reload(): void {
    this.#matrix = new Map([...this.#repo.grants()].map(([role, ps]) => [role, new Set(ps)]));
    this.#admins = this.#repo.adminIds();
  }

  for(roleId: string): ReadonlySet<Permission> {
    // Admin is answered from code so no edit to the table can lock everyone out.
    if (this.#admins.has(roleId)) {
      return EVERYTHING;
    }
    return this.#matrix.get(roleId) ?? NOTHING;
  }

  roles(): (Role & { permissions: Permission[]; editable: boolean })[] {
    return this.#repo.list().map((r) => ({
      ...r,
      permissions: [...this.for(r.id)].sort(compareCodeUnits),
      editable: !this.#admins.has(r.id),
    }));
  }

  set(
    roleId: string,
    permissions: readonly Permission[],
    actor: Actor | null = null,
  ): { old: Permission[]; new: Permission[] } {
    if (!this.#repo.get(roleId)) {
      throw notFound(`no such role: ${roleId}`);
    }
    if (this.#admins.has(roleId)) {
      throw conflict("the admin role always holds every permission and cannot be edited");
    }
    const old = [...this.for(roleId)].sort(compareCodeUnits);
    const added = permissions.filter((p) => !old.includes(p));
    const missing = actor ? beyond(actor, added) : [];
    if (missing.length > 0) {
      throw forbidden(`you cannot grant a permission you do not hold: ${missing.join(", ")}`);
    }
    this.#repo.setPermissions(roleId, permissions);
    this.reload();
    const change = { old, new: [...this.for(roleId)].sort(compareCodeUnits) };
    this.#audit?.record(actor, "role.permissions.changed", roleId, {
      old: { permissions: change.old },
      new: { permissions: change.new },
    });
    return change;
  }
}
