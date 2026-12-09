/**
 * Recognize the blocks Kady's server writes when it expands a slash command
 * (`/skill:name args`, `/template args`) so the transcript can show a compact
 * chip instead of the full expanded text. Mirrors Pi's `parseSkillBlock`
 * regex for skills; templates use Kady's own `<prompt-template>` wrapper.
 */
import { stripComposerContext } from "./composer-context";
import { RESERVED_COMMAND_NAMES } from "./compaction-commands";

export interface CommandBlock {
  kind: "skill" | "template";
  name: string;
  /** Expanded body (skill instructions or substituted template). */
  body: string;
  /** Text after the block: the user's arguments and composer-appended context. */
  tail: string;
}

const SKILL_RE = /^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/;
const TEMPLATE_RE = /^<prompt-template name="([^"]+)">\n([\s\S]*?)\n<\/prompt-template>(?:\n\n([\s\S]+))?$/;

export function parseCommandBlock(text: string): CommandBlock | null {
  const skill = text.match(SKILL_RE);
  if (skill) return { kind: "skill", name: skill[1], body: skill[3], tail: skill[4] ?? "" };
  const template = text.match(TEMPLATE_RE);
  if (template) return { kind: "template", name: template[1], body: template[2], tail: template[3] ?? "" };
  return null;
}

/** Compact session labels, including server-truncated command expansions. */
export function commandPreview(raw: string): string {
  const text = stripComposerContext(raw);
  const prefix = text.match(/^<(skill|prompt-template) name="([^"]+)"/);
  if (!prefix) return text;
  const command = prefix[1] === "skill" ? `/skill:${prefix[2]}` : `/${prefix[2]}`;
  const block = parseCommandBlock(text);
  const detail = block?.tail || (block?.kind === "template" ? block.body : "");
  return detail ? `${command} — ${detail}` : command;
}

export interface SlashMenuItem {
  /** What gets inserted: `/qc` or `/skill:name`. */
  command: string;
  label: string;
  description: string;
  argumentHint?: string;
  /** `command` runs an action in the client/server and never reaches the model. */
  kind: "template" | "skill" | "command";
}

/**
 * Built-in action commands. They come first in the menu because they cannot be
 * renamed or shadowed: a template called `compact` would be unreachable, which
 * is why the server refuses to save one under a reserved name.
 */
export const ACTION_COMMANDS: ReadonlyArray<Omit<SlashMenuItem, "kind">> = [
  {
    command: "/compact",
    label: "/compact",
    description: "Summarize the conversation now to free context.",
    argumentHint: "[instructions]",
  },
  {
    command: "/autocompact",
    label: "/autocompact",
    // Says it switches automatic compaction on, because that is what it does:
    // the same setting as the switch in Settings → Project → Context
    // compaction, so a user who had it off needs to know this turns it back on.
    description: "Turn automatic compaction on and set the context size where it starts.",
    argumentHint: "<400k | 70% | off>",
  },
];

/** Items for the composer's `/` menu, filtered by the text typed after `/`. */
export function slashMenuItems(
  query: string,
  templates: ReadonlyArray<{ name: string; description: string; argumentHint?: string }>,
  skills: ReadonlyArray<{ name: string; description: string }>,
  limit = 8,
): SlashMenuItem[] {
  const q = query.toLowerCase();
  const items: SlashMenuItem[] = [
    ...ACTION_COMMANDS.map((c) => ({ ...c, kind: "command" as const })),
    ...templates
      // A template under a reserved name would never be reached.
      .filter((t) => !RESERVED_COMMAND_NAMES.has(t.name.toLowerCase()))
      .map((t) => ({
        command: `/${t.name}`,
        label: `/${t.name}`,
        description: t.description,
        ...(t.argumentHint ? { argumentHint: t.argumentHint } : {}),
        kind: "template" as const,
      })),
    ...skills.map((s) => ({
      command: `/skill:${s.name}`,
      label: `/skill:${s.name}`,
      description: s.description,
      kind: "skill" as const,
    })),
  ];
  if (!q) return items.slice(0, limit);
  const starts = items.filter((i) => i.label.slice(1).toLowerCase().startsWith(q));
  const contains = items.filter(
    (i) => !starts.includes(i) && (i.label.toLowerCase().includes(q) || i.description.toLowerCase().includes(q)),
  );
  return [...starts, ...contains].slice(0, limit);
}
