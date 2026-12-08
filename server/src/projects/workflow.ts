// A separate YAML file because ${{ }} would clash with a template literal.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Project } from "@gangway/shared/domain";

const TEMPLATE = readFileSync(join(import.meta.dir, "workflow.template.yaml"), "utf8");
const PUSH_TEMPLATE = readFileSync(join(import.meta.dir, "workflow-push.template.yaml"), "utf8");

export const WORKFLOW_PATH_IN_REPO = ".github/workflows/gangway-preview.yml";
export const PUSH_WORKFLOW_PATH_IN_REPO = ".github/workflows/gangway-deploy.yml";

// The name lands in a YAML comment; a line break in it would start a line of the attacker's.
const oneLine = (s: string) => s.replace(/[\p{Cc}\u2028\u2029]+/gu, " ");

export function workflowFor(
  project: Pick<Project, "name" | "slug">,
  apiOrigin: string,
  port = 3000,
): string {
  return TEMPLATE.replaceAll("__NAME__", oneLine(project.name))
    .replaceAll("__API__", apiOrigin)
    .replaceAll("__SLUG__", project.slug)
    .replaceAll("__PORT__", String(port));
}

export function pushWorkflowFor(
  project: Pick<Project, "name" | "slug"> & { deployBranch: string },
  apiOrigin: string,
): string {
  return PUSH_TEMPLATE.replaceAll("__NAME__", oneLine(project.name))
    .replaceAll("__API__", apiOrigin)
    .replaceAll("__SLUG__", project.slug)
    .replaceAll("__BRANCH__", project.deployBranch);
}
