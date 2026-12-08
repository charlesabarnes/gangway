import type { OperatorPreview } from "@gangway/shared/orgs-api";
import type { Db } from "../db/types.ts";

/** Every org's previews changed after a point, oldest change first: the operator's alone. */
export function changedAcrossOrgs(
  db: Db,
  at: { since: number; afterId: string; limit: number },
): Omit<OperatorPreview, "hostnames">[] {
  return db.query(
    `SELECT id, org_id AS orgId, project AS name, state, updated_at AS updatedAt FROM previews
      WHERE state != 'destroyed'
        AND (updated_at > $since OR (updated_at = $since AND id > $afterId))
      ORDER BY updated_at, id LIMIT $limit`,
    at,
  ) as Omit<OperatorPreview, "hostnames">[];
}
