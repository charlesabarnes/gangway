// The specs of the tools that set things up rather than deploy: projects, themes and secrets.
import { z } from "zod";
import {
  BranchNameSchema,
  ProjectNameSchema,
  ProjectSlugSchema,
  RepositorySchema,
} from "@gangway/shared/api";
import {
  THEME_FONTS,
  THEME_TOKENS,
  ThemeFieldsSchema,
  ThemeFontsSchema,
  ThemeStyleSchema,
  ThemeTokensSchema,
  TITLE_CASES,
  TITLE_STYLES,
  TITLE_WEIGHTS,
} from "@gangway/shared/artifact/theme";
import { THEME_ID } from "@gangway/shared/artifact/vocab";
import { jsonObject, plain, SecretLevel, SecretName } from "./tool-specs.ts";

export const ProjectArgs = z.object({
  repository: RepositorySchema.describe(
    "The GitHub repository, owner/name, e.g. from gh repo view.",
  ),
  port: z
    .number()
    .int()
    .min(1)
    .max(65535)
    .optional()
    .describe("The port the repository's image listens on, default 3000."),
  name: ProjectNameSchema.optional().describe(
    "What gangway calls the project when it is new. Defaults to the repository's name.",
  ),
  slug: ProjectSlugSchema.optional().describe(
    "The hostname stem of its previews (<slug>-pr-<n>) when it is new; derived from the name.",
  ),
  branch: BranchNameSchema.optional().describe(
    "Deploy this branch (e.g. main) on every push instead of previewing pull requests: gangway rebuilds the project's production preview in place, keeping its URL, volumes and secrets. Returns the push workflow. Needs repos.domains.",
  ),
});
export type ProjectArgs = z.infer<typeof ProjectArgs>;

export const ProjectLookupArgs = z.strictObject({
  repository: ProjectArgs.shape.repository,
  port: ProjectArgs.shape.port,
});
export type ProjectLookupArgs = z.infer<typeof ProjectLookupArgs>;

export const PROJECT_TOOL = {
  title: "Look up a repository's project",
  description:
    "Whether a GitHub repository is connected to gangway and, when it is, its project, the branch it deploys and the GitHub Actions workflow files gangway would generate for it. It reads gangway's record only, not the repository. Changes nothing. Needs the projects scope.",
  inputSchema: plain(ProjectLookupArgs),
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

export const CONNECT_PROJECT_TOOL = {
  title: "Connect a repository for PR previews",
  description:
    "Set up pull-request previews for a GitHub repository: finds or creates its gangway project and returns the GitHub Actions workflow to commit at .github/workflows/gangway-preview.yml. Every pull request then builds the repository's Dockerfile on GitHub's runners and gets a preview URL in a comment. With branch, it instead sets the branch the project deploys and returns .github/workflows/gangway-deploy.yml, which deploys that branch on every push as the project's production. For when the user asks for gangway PR previews or branch deploys on a repository. Needs the projects scope.",
  inputSchema: plain(ProjectArgs),
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
};

export const ThemeArgs = z.object({
  id: z
    .string()
    .regex(THEME_ID, "an id is 1-32 lowercase letters, digits and hyphens")
    .describe(
      "The theme's id, e.g. acme. An existing id is changed; a new one is created. chart is gangway's own and cannot be changed.",
    ),
  name: ThemeFieldsSchema.shape.name
    .optional()
    .describe('What people see it called, e.g. "Acme". Required for a new theme.'),
  description: ThemeFieldsSchema.shape.description.describe(
    'One line on where it comes from, e.g. "From acme.com\'s brand colours".',
  ),
  tokens: z
    .preprocess(jsonObject, ThemeTokensSchema)
    .optional()
    .describe(
      `The kit's colours for light and dark, {light: {...}, dark: {...}}, as #hex, rgb(), hsl() or oklch(). Replaces the theme's tokens, so send every one you set; a token left out falls back to gangway's own. Tokens: ${THEME_TOKENS.join(", ")}.`,
    ),
  fonts: z
    .preprocess(jsonObject, ThemeFontsSchema)
    .optional()
    .describe(
      `The closest of the fonts gangway serves: {serif, sans, mono, display, titles, titleWeight, titleCase}. ${Object.entries(
        THEME_FONTS,
      )
        .map(([k, v]) => `${k}: ${Object.keys(v).join(", ")}`)
        .join(
          "; ",
        )}. titles: ${TITLE_STYLES.join(", ")} (display uses the display font). titleWeight: ${TITLE_WEIGHTS.join(", ")}. titleCase: ${TITLE_CASES.join(", ")}.`,
    ),
  style: z
    .preprocess(jsonObject, ThemeStyleSchema)
    .optional()
    .describe(
      `The theme's shape and layout, each a named choice; the first is gangway's own and a key left out keeps it. Replaces the theme's style, so send every key you set. corners: square, soft, round (cards, slides, frames, flowchart boxes). edges: neatline, hairline, shadow, flat (the edge of cards, stats, slides and canvas frames). stroke: regular, light, bold (rule and line weight). nodes: outline, tint, solid (flowchart node fill). grid: lines, dots, none (the canvas background). density: regular, compact, airy (padding and gaps). text: regular, small, large (body size). headings: regular, modest, dramatic (heading scale).`,
    ),
  logo: z
    .string()
    .max(64 * 1024)
    .nullable()
    .optional()
    .describe(
      "An SVG document (<svg …>…</svg>) shown beside titles; scripts and outside links are stripped. null removes it.",
    ),
  makeDefault: z
    .boolean()
    .optional()
    .describe(
      "Make it the server's default for artifacts that name no theme. Only when the user asks: it restyles everyone's artifacts.",
    ),
});
export type ThemeArgs = z.infer<typeof ThemeArgs>;

export const ThemeLookupArgs = z.strictObject({
  id: ThemeArgs.shape.id
    .optional()
    .describe("A theme's id, e.g. acme or chart (gangway's own). Omit to list the themes."),
});
export type ThemeLookupArgs = z.infer<typeof ThemeLookupArgs>;

export const THEME_TOOL = {
  title: "Show artifact themes",
  description:
    "The server's artifact themes. With no id: each theme's id and name, and the tokens, fonts and style choices a theme may set. With an id: that theme as stored (tokens, fonts, style, whether it has a logo). Changes nothing. Needs the themes scope.",
  inputSchema: plain(ThemeLookupArgs),
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

export const SET_THEME_TOOL = {
  title: "Create or change an artifact theme",
  description:
    "Create or change one of the server's artifact themes: the kit's colours for light and dark, fonts from gangway's list, a title style, a shape and layout style (corners, edges, line weight, flowchart nodes, canvas grid, density, text size) and a logo. For when the user asks for a theme of their own, e.g. from a brand, a website, a stylesheet or a design file. Artifacts pick it with artifact.theme or theme: <id> in artifact.md, and restyle on their next load when it changes. Needs the themes scope.",
  inputSchema: plain(ThemeArgs),
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const SecretTargetSchema = z.union([
  z.strictObject({ org: z.literal(true) }),
  z.strictObject({ project: z.string().min(1).max(64) }),
  z.strictObject({ preview: z.string().min(1).max(2048) }),
]);

export const SecretsArgs = z.object({
  target: z
    .preprocess(jsonObject, SecretTargetSchema)
    .optional()
    .describe(
      'Where (needed except with upload: "new"): {preview: "<name>"} for one preview (a PR\'s preview keeps them across pushes), {project: "<slug>"} for every preview of a repository, or {org: true} for every preview on the server.',
    ),
  set: z
    .preprocess(
      jsonObject,
      z.record(
        SecretName,
        z.union([z.string(), z.strictObject({ value: z.string(), level: SecretLevel })]),
      ),
    )
    .optional()
    .describe(
      "NAME -> value, or {value, level}. Only values the user typed to you: for a file, use upload so the values never pass through you.",
    ),
  unset: z.array(SecretName).max(100).optional().describe("Names to remove."),
  levels: z
    .preprocess(jsonObject, z.record(SecretName, SecretLevel))
    .optional()
    .describe(
      "Change the level of org or project secrets: a preview gets those at or below its clearance. A preview's own secrets have no level.",
    ),
  upload: z
    .string()
    .max(64)
    .optional()
    .describe(
      'Instead of set, for a .env file: "new" returns a one-use URL and a curl command that sends the file straight to gangway; then call again with upload: "<id>" and the target. Only the names come back.',
    ),
  level: SecretLevel.optional().describe(
    "The level for the uploaded values (org or project; default standard).",
  ),
});
export type SecretsArgs = z.infer<typeof SecretsArgs>;

export const SecretNamesArgs = z.strictObject({
  target: z
    .preprocess(jsonObject, SecretTargetSchema)
    .describe(
      '{preview: "<name>"} for one preview, {project: "<slug>"} for a repository, or {org: true} for the whole server.',
    ),
});
export type SecretNamesArgs = z.infer<typeof SecretNamesArgs>;

export const SECRETS_TOOL = {
  title: "List secret names",
  description:
    "The names and levels of the secrets set on one preview, a project or the whole server. Values are never shown. Changes nothing. Needs the secrets scope, narrowed to the previews, projects or org the user chose.",
  inputSchema: plain(SecretNamesArgs),
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

export const SET_SECRETS_TOOL = {
  title: "Set or remove secrets",
  description:
    "Set or remove secrets -- API keys, database URLs, tokens -- for one preview, a project (every preview of a repository) or the whole server. It answers with names and levels, never values. Running containers keep the values they started with; the answer says when a change takes effect. For a .env file use upload so the values never pass through you. Needs the secrets scope, narrowed to the previews, projects or org the user chose.",
  inputSchema: plain(SecretsArgs),
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
};
