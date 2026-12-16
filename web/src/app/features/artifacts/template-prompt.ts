import { KIND_LABELS, type OptionValue, type TemplateSummary } from '../../core/artifacts.types';

const TOPIC = '[what it should say]';

function changed(t: TemplateSummary, values: Record<string, OptionValue>): string[] {
  return t.options
    .filter((o) => values[o.key] !== undefined && values[o.key] !== o.default)
    .map((o) => `${o.key}: ${String(values[o.key])}`);
}

/** What to tell an agent so it makes an artifact from this template, as it is set up here. */
export function templatePrompt(
  t: TemplateSummary,
  titled: string,
  theme: string | null,
  values: Record<string, OptionValue>,
): string {
  const kind = KIND_LABELS[t.kind].toLowerCase();
  const title = titled.trim();
  const options = changed(t, values);
  return [
    `Make a ${kind} on gangway about ${TOPIC}.`,
    `Use the "${t.name}" template (${t.id}).`,
    title ? `Title it "${title}".` : '',
    theme && theme !== t.themeId ? `Use the theme ${theme}.` : '',
    options.length ? `Set these options: ${options.join(', ')}.` : '',
    'Deploy it with gangway and give me the link.',
  ]
    .filter(Boolean)
    .join(' ');
}

/** A template of your own, with its title filled in the way a deploy fills it. */
export function withTitle(files: Record<string, string>, title: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files).map(([p, s]) => [
      p,
      s.replaceAll('{{title}}', title).replaceAll('{{subtitle}}', ''),
    ]),
  );
}
