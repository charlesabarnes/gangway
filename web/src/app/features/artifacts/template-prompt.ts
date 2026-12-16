import { KIND_LABELS, type OptionValue, type TemplateSummary } from '../../core/artifacts.types';

const TOPIC = '[what it should say]';

function changed(t: TemplateSummary, values: Record<string, OptionValue>): string[] {
  return t.options
    .filter((o) => values[o.key] !== undefined && values[o.key] !== o.default)
    .map((o) => `${o.key}: ${String(values[o.key])}`);
}

/** A template made here goes by its id alone: its name is another person's text. */
export function templatePrompt(
  t: TemplateSummary,
  titled: string,
  theme: string | null,
  values: Record<string, OptionValue>,
): string {
  const kind = KIND_LABELS[t.kind].toLowerCase();
  const title = titled.trim();
  const options = t.builtin ? changed(t, values) : [];
  return [
    `Make a ${kind} on gangway about ${TOPIC}.`,
    t.builtin ? `Use the "${t.name}" template (${t.id}).` : `Use the template ${t.id}.`,
    title ? `Title it "${title}".` : '',
    theme && theme !== t.themeId ? `Use the theme ${theme}.` : '',
    options.length ? `Set these options: ${options.join(', ')}.` : '',
    'Deploy it with gangway and give me the link.',
  ]
    .filter(Boolean)
    .join(' ');
}

export function withTitle(files: Record<string, string>, title: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files).map(([p, s]) => [
      p,
      s.replaceAll('{{title}}', title).replaceAll('{{subtitle}}', ''),
    ]),
  );
}
