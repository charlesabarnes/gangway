import type { OrgDeleted } from "@gangway/shared/orgs-api";
import type { Actor } from "../auth/actor.ts";
import { eraseOrgRows, hostsOnlyFor } from "../db/repos/erase.ts";
import { conflict, notFound } from "../errors.ts";
import { emptyOrg, forgetOrgs, type DeletePersonDeps } from "./delete-person.ts";

export async function deleteOrg(
  d: DeletePersonDeps,
  actor: Actor,
  orgId: string,
): Promise<OrgDeleted> {
  const org = d.orgs.get(orgId);
  if (!org) {
    throw notFound(`no such org: ${orgId}`);
  }
  if (org.home) {
    throw conflict("the home org runs the server and cannot be deleted");
  }
  const members = d.users.memberCount(org.id);
  if (members > 0) {
    throw conflict(`org ${org.slug} still has people in it; delete or remove them first`, {
      members,
    });
  }
  const hosts = hostsOnlyFor(d.db, org.id);
  if (hosts.length > 0) {
    throw conflict(`org ${org.slug} has hosts of its own; remove them first`, { hosts });
  }
  const ref = { id: org.id, slug: org.slug };
  const previewsDeleted = await emptyOrg(d, actor, org.id);
  d.db.transaction(() => {
    if (d.users.memberCount(org.id) > 0) {
      throw conflict("someone joined this org meanwhile; call again");
    }
    const late = hostsOnlyFor(d.db, org.id);
    if (late.length > 0) {
      throw conflict(`org ${org.slug} has hosts of its own; remove them first`, { hosts: late });
    }
    eraseOrgRows(d.db, org.id);
  });
  forgetOrgs(d, [ref]);
  d.audit.record(actor, "org.deleted", org.id, { old: { slug: org.slug, previewsDeleted } });
  return { org: ref, previewsDeleted };
}
