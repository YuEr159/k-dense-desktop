/**
 * Action-shaped chat commands: `/compact` and `/autocompact`.
 *
 * These are deliberately *not* prompt templates. `/skill:name` and `/template`
 * expand into text the model reads (`prompt-expansion.ts`); compacting is
 * something Kady performs, and expanding it into conversation would ask the
 * model to describe an action instead of taking one.
 *
 * Parser only — no IO and no framework imports, because the server imports this
 * module too (`server/src/api/sessions.ts`), the same way `notebook-plans.ts`
 * and `command-blocks.ts` are shared. Both sides must agree on what counts as a
 * command, or the composer's interception and the server's fallback would
 * disagree about the same keystrokes.
 */

export type CompactionCommand =
  | { kind: "compact"; instructions?: string }
  | { kind: "autocompact"; value: number | null; unit: "tokens" | "percent" };

/**
 * Names an action command owns. A user template with one of these names could
 * never be reached (`/compact` runs the action first), so the server refuses to
 * save one rather than letting the composer show a template that does nothing.
 */
export const RESERVED_COMMAND_NAMES: ReadonlySet<string> = new Set(["compact", "autocompact"]);

/**
 * Range the stored trigger must fall in. Duplicated from the server's
 * `COMPACTION_BOUNDS.autoCompactWindow` rather than imported: that module is a
 * `.ts` under `server/src/agent/` which reads the filesystem at import time,
 * and this file has to stay IO-free for the server to import it back.
 * `compaction-commands.test.ts` asserts the two agree.
 */
export const AUTOCOMPACT_BOUNDS = { min: 4_000, max: 1_000_000 } as const;

const COMMAND_LINE_RE = /^\/([a-z][a-z0-9-]*)(?:[ \t]+([^\n]*))?$/i;

function parseAmount(raw: string): { value: number | null; unit: "tokens" | "percent" } | null {
  const text = raw.trim().replace(/_/g, "");
  if (!text) return null;
  if (/^(off|none)$/i.test(text)) return { value: null, unit: "tokens" };
  const percent = text.endsWith("%");
  const suffix = /([km])$/i.exec(percent ? text.slice(0, -1) : text);
  const numeric = (suffix ? text.slice(0, suffix.index) : percent ? text.slice(0, -1) : text).trim();
  const n = Number(numeric);
  if (!Number.isFinite(n) || n < 0) return null;
  if (percent) {
    // A percentage keeps its fraction (12.5% of a large window is meaningful),
    // and `0%` would mean compacting on every turn, so it is treated as "off"
    // only through the explicit words above.
    return n > 0 && n < 100 ? { value: n, unit: "percent" } : null;
  }
  const scale = suffix ? (suffix[1].toLowerCase() === "m" ? 1_000_000 : 1_000) : 1;
  const tokens = Math.round(n * scale);
  if (!Number.isSafeInteger(tokens)) return null;
  // `0` is the documented way to clear the trigger, so it survives as null
  // rather than failing the range check below.
  return { value: tokens === 0 ? null : tokens, unit: "tokens" };
}

/**
 * Recognize a compaction command in a composer submission, or null.
 *
 * Only the first line is considered, matching `expandLeadingCommand`. The rest
 * of the text is ignored rather than refused: composer-appended file
 * references and skill context land in later lines, so requiring a single-line
 * message would make the command silently depend on which chips were pinned.
 */
export function parseCompactionCommand(text: string): CompactionCommand | null {
  const newline = text.indexOf("\n");
  const firstLine = (newline === -1 ? text : text.slice(0, newline)).trim();
  const match = firstLine.match(COMMAND_LINE_RE);
  if (!match) return null;
  const [, name, rawArgs = ""] = match;
  const command = name.toLowerCase();
  const args = rawArgs.trim();

  if (command === "compact") {
    return args ? { kind: "compact", instructions: args } : { kind: "compact" };
  }
  if (command === "autocompact") {
    const parsed = parseAmount(args);
    return parsed ? { kind: "autocompact", ...parsed } : null;
  }
  return null;
}

/**
 * Whether the first line belongs to a reserved action, even if its arguments
 * are invalid.
 *
 * `parseCompactionCommand` returns null for `/autocompact` with no usable
 * value, which is the right answer for "how do I run this" — but both callers
 * must still claim the text. Otherwise a typo'd `/autocompact 400kk` would be
 * sent to the model as prose, and the user would get an answer about compaction
 * instead of a usage message.
 */
export function isCompactionCommandName(text: string): boolean {
  const newline = text.indexOf("\n");
  const firstLine = (newline === -1 ? text : text.slice(0, newline)).trim();
  const name = /^\/([a-z][a-z0-9-]*)(?:\s|$)/i.exec(firstLine)?.[1];
  return name ? RESERVED_COMMAND_NAMES.has(name.toLowerCase()) : false;
}

/**
 * Turn `/autocompact 70%` into the absolute token count Kady stores.
 *
 * Stored absolute on purpose: the settings card has the same semantics, and a
 * percentage saved as a percentage would drift every time the tab switched to a
 * model with a different window. Returns null when the percentage cannot be
 * resolved (no model window yet), which callers must report rather than write.
 */
export function resolveAutocompactValue(
  command: Extract<CompactionCommand, { kind: "autocompact" }>,
  contextWindow: number | null | undefined,
): number | null {
  if (command.value === null) return null;
  if (command.unit === "tokens") return command.value;
  if (!contextWindow || contextWindow <= 0) return null;
  return Math.round((contextWindow * command.value) / 100);
}

/** Short human form used in confirmations: `/autocompact 400k`. */
export function describeCompactionCommand(command: CompactionCommand): string {
  if (command.kind === "compact") {
    return command.instructions ? `/compact ${command.instructions}` : "/compact";
  }
  if (command.value === null) return "/autocompact off";
  if (command.unit === "percent") return `/autocompact ${command.value}%`;
  const tokens = command.value;
  const scaled =
    tokens >= 1_000_000 && tokens % 1_000_000 === 0
      ? `${tokens / 1_000_000}M`
      : tokens >= 1_000 && tokens % 1_000 === 0
        ? `${tokens / 1_000}k`
        : String(tokens);
  return `/autocompact ${scaled}`;
}
