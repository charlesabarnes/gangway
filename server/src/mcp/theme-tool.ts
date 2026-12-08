import {
  HOUSE_TOKENS,
  THEME_FONTS,
  THEME_STYLE,
  TITLE_CASES,
  TITLE_STYLES,
  TITLE_WEIGHTS,
  type Theme,
} from "@gangway/shared/artifact/theme";
import { HOUSE_THEME } from "@gangway/shared/artifact/vocab";
import type { Actor } from "../auth/actor.ts";
import { createTheme, setDefaultTheme, updateTheme, type ThemeDeps } from "../artifacts/themes.ts";
import { notFound, unprocessable } from "../errors.ts";
import type { ToolDeps } from "./tool-deps.ts";
import type { ThemeArgs, ThemeLookupArgs } from "./setup-tool-specs.ts";

function stored(theme: Theme): string {
  return JSON.stringify(
    {
      name: theme.name,
      description: theme.description,
      tokens: theme.tokens,
      fonts: theme.fonts,
      style: theme.style,
      logo: theme.logo ? "set" : null,
    },
    null,
    2,
  );
}

function houseValues(): string[] {
  return [
    "",
    "gangway's own values, for any token left out:",
    JSON.stringify(HOUSE_TOKENS),
    `Fonts: ${Object.entries(THEME_FONTS)
      .map(([k, v]) => `${k}: ${Object.keys(v).join(", ")}`)
      .join(
        "; ",
      )}. titles: ${TITLE_STYLES.join(", ")}; titleWeight: ${TITLE_WEIGHTS.join(", ")}; titleCase: ${TITLE_CASES.join(", ")}.`,
    `Style (the first of each is gangway's own): ${Object.entries(THEME_STYLE)
      .map(([k, v]) => `${k}: ${v.join(", ")}`)
      .join("; ")}.`,
  ];
}

/** The themes there are, or one as stored: what an edit starts from. */
export function showTheme(d: ToolDeps, args: ThemeLookupArgs): string {
  const library = d.ctx.artifacts;
  if (!library || !d.themes) {
    throw notFound("artifact themes are not available on this server");
  }
  if (args.id === undefined) {
    return ["themes on this server:", library.themesText(), ...houseValues()].join("\n");
  }
  const theme = library.theme(args.id);
  if (!theme) {
    throw notFound(`there is no theme "${args.id}"`);
  }
  const isDefault = library.defaultThemeId() === args.id;
  return [
    `theme ${args.id} ("${theme.name}")${isDefault ? "; it is the server's default" : ""}.`,
    "",
    stored(theme),
    ...(args.id === HOUSE_THEME ? houseValues() : []),
  ].join("\n");
}

/** Create or change a theme; the answer is the theme as stored, for the next edit. */
export function saveTheme(d: ToolDeps, actor: Actor, args: ThemeArgs): string {
  const library = d.ctx.artifacts;
  if (!library || !d.themes) {
    throw notFound("artifact themes are not available on this server");
  }
  const deps: ThemeDeps = { library, audit: d.ctx.audit, ...d.themes };
  const { id, makeDefault, ...fields } = args;
  const changes = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
  const existing = library.theme(id);

  let verb: string;
  let theme: Theme;
  if (!existing) {
    if (!args.name) {
      throw unprocessable(`there is no theme "${id}"; a new theme needs a name`);
    }
    theme = createTheme(deps, actor, {
      ...changes,
      id,
      name: args.name,
      tokens: args.tokens ?? { light: {}, dark: {} },
    });
    verb = "created";
  } else if (Object.keys(changes).length > 0) {
    theme = updateTheme(deps, actor, id, changes);
    verb = "updated";
  } else if (makeDefault) {
    theme = existing;
    verb = "unchanged";
  } else {
    throw unprocessable("nothing to change: give a field to set, or makeDefault");
  }
  if (makeDefault) {
    setDefaultTheme(deps, actor, id);
  }

  const isDefault = library.defaultThemeId() === id;
  const lines = [
    `theme ${id} ("${theme.name}") ${verb}${isDefault ? "; it is the server's default" : ""}.`,
    `Use it: deploy artifact: {template, theme: "${id}"}, or theme: ${id} in artifact.md's front matter. Artifacts that name it restyle on their next load.`,
    "",
    stored(theme),
  ];
  if (id === HOUSE_THEME || verb === "created") {
    lines.push(...houseValues());
  }
  return lines.join("\n");
}
