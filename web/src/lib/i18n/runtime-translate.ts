/**
 * Chinese UI translation layer.
 *
 * Design constraint: upstream (`K-Dense-AI/k-dense-byok`) owns this tree, and
 * we merge it regularly. Every `t("...")` we wrap inside a component is a line
 * upstream may also touch, so a source-level i18n framework buys us a merge
 * conflict per translated string per upstream edit to that file.
 *
 * This layer instead rewrites text *at runtime*, after React has rendered. The
 * dictionary is the only file we own, so upstream merges never conflict with
 * it, and a string upstream renamed simply falls back to its English original
 * until someone adds a new entry — a visible, harmless degradation.
 *
 * Scope is deliberately bounded:
 *   - Text nodes and `placeholder` / `title` / `aria-label` attributes only.
 *     `value`, `content`, `href` and the rest are never touched (rewriting an
 *     input value would corrupt user data).
 *   - Code inside `pre`, `code`, `kbd`, `script`, `style` and any element
 *     marked `data-no-translate` is skipped. Scientific output, file paths and
 *     command lines must stay byte-identical.
 *   - Assistant/user chat bubbles are skipped via `data-no-translate` on the
 *     message container: a model that writes "File" in a sentence about a
 *     protein must not have it replaced.
 *
 * Matching is exact-after-normalisation (trimmed, whitespace collapsed), which
 * keeps the dictionary honest — a key that is no longer produced anywhere is
 * dead weight rather than a silent partial match.
 */

/** Locales this layer can render. Only `zh-CN` ships today. */
export type Locale = "en" | "zh-CN";

export const DEFAULT_LOCALE: Locale = "zh-CN";

const SKIP_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "PRE",
  "CODE",
  "KBD",
  "SAMP",
  "VAR",
  "TEXTAREA",
]);

export const TRANSLATABLE_ATTRIBUTES = ["placeholder", "title", "aria-label", "alt"] as const;

/** Elements under which no rewriting happens at all. */
const SKIP_SELECTOR = "[data-no-translate]";

function normalise(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * A dictionary entry. Strings with `{0}`, `{1}`… are interpolated from the
 * rendered node's text via the `pattern` source built at load time.
 */
export type Dictionary = Record<string, string>;

/**
 * Build a matcher for one dictionary. Entries are tried longest-first so
 * `"New project"` wins over `"New"` when both exist.
 *
 * Entries may contain `{n}` placeholders, which match one non-greedy run of
 * any characters. This covers the common React pattern
 * `{count} chats are still working` without any component changes.
 */
export function buildMatcher(dictionary: Dictionary): {
  exact: Map<string, string>;
  patterns: { regex: RegExp; keys: string[]; value: string }[];
} {
  const exact = new Map<string, string>();
  const patterns: { regex: RegExp; keys: string[]; value: string }[] = [];

  for (const [key, value] of Object.entries(dictionary)) {
    const source = normalise(key);
    if (!source) continue;
    if (/\{\d+\}/.test(source)) {
      const keys: string[] = [];
      // A template's slots hold a count, an id or a name — never a paragraph.
      // Without a bound, `{0} of {1}` also matched any English sentence that
      // happened to contain " of " and rewrote it from the template, so the
      // sentence lost its own words.
      //
      // The bound scales with how much literal text the template contributes:
      // a sentence-shaped key ("{0} added, {1} updated") has enough context to
      // trust long slots, while one that is almost all slot ("{0} of {1}") can
      // only be trusted with short ones.
      const literalLength = source.replace(/\{\d+\}/g, "").trim().length;
      const maxSlot = Math.max(24, Math.min(240, literalLength * 2));
      // `{n}` matches one non-greedy run. The regex is anchored, so a template
      // only ever matches the complete rendered string — a partial match would
      // rewrite a fragment of a sentence.
      const escaped = source
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\\\{\s*(\d+)\s*\\\}/g, (_, n: string) => {
          keys.push(`{${n}}`);
          return `(.{1,${maxSlot}}?)`;
        });
      patterns.push({
        regex: new RegExp(`^${escaped}$`),
        keys,
        value,
      });
    } else {
      exact.set(source, value);
    }
  }

  patterns.sort((a, b) => b.regex.source.length - a.regex.source.length);
  return { exact, patterns };
}

/**
 * Translate one string, returning the input unchanged when nothing matches.
 *
 * A `pattern` entry substitutes its captures into `{0}`, `{1}`… in the
 * translation, so word order in Chinese need not mirror English.
 */
export function translateText(
  matcher: ReturnType<typeof buildMatcher>,
  text: string,
): string {
  const normalised = normalise(text);
  if (!normalised) return text;

  const exact = matcher.exact.get(normalised);
  if (exact !== undefined) {
    // Preserve the original surrounding whitespace: React renders it, and
    // dropping it can collapse inline spacing between sibling spans.
    return text.replace(normalised, exact);
  }

  for (const entry of matcher.patterns) {
    const match = entry.regex.exec(normalised);
    if (!match) continue;
    const filled = entry.value.replace(/\{(\d+)\}/g, (whole, n: string) => {
      const index = entry.keys.indexOf(`{${n}}`);
      if (index < 0) return whole;
      const captured = match[index + 1] ?? whole;
      // A capture is spliced in verbatim, so a dictionary entry that describes
      // the capture's own wording never gets a chance to match it. The default
      // model label is exactly this: "Not set — Kady's default (GPT-6 Astra
      // unless DEFAULT_MODEL_* is set in .env)" carries a sentence inside the
      // parenthesised slot. Translate it when it has its own entry; otherwise
      // it is a name or a number, and splitting on it would be wrong.
      const inner = matcher.exact.get(normalise(captured));
      return inner ?? captured;
    });
    return text.replace(normalised, filled);
  }
  return text;
}

/**
 * Text nodes a merge rewrote, keyed by the element they belong to.
 *
 * Merging a run into its first node is what lets a `{0}` template match a
 * sentence React split into fragments. It also stops the DOM mirroring React:
 * the surplus nodes are blanked, but React still holds references to them, and
 * the next time one of those values changes React writes into the blanked node
 * — leaving the stale merge on screen beside it. A running tool call showed
 * exactly that: "Elapsed 1.0s" became `已运行 1.0s3m 55s` once the timer passed
 * a minute, because React only ever updated the node holding the number.
 *
 * Recording what was written lets the next pass put React's own values back
 * first, so the run is re-translated from a DOM that agrees with React again.
 */
const mergedRuns = new WeakMap<
  Element,
  { nodes: Text[]; written: string[]; source: string[] }
>();

/**
 * Undo this layer's last merge on `element`, if React has since changed any of
 * the nodes it touched, so matching starts from React's own text again.
 *
 * Nodes React left alone keep the merge in place; only the ones whose value
 * moved are restored, which is what makes the result follow the live value
 * instead of pinning the first one.
 */
function restoreMergedRun(element: Element): void {
  const record = mergedRuns.get(element);
  if (!record) return;
  // Nothing has been re-rendered since: the merged form is still current, and
  // the record has to stay so a later React write can still be undone.
  if (!record.nodes.some((node, i) => node.nodeValue !== record.written[i])) return;
  mergedRuns.delete(element);
  record.nodes.forEach((node, i) => {
    if (node.nodeValue === record.written[i]) node.nodeValue = record.source[i];
  });
}

/**
 * Walk a subtree and collect the text rewrites it would make (attributes are
 * rewritten in place).
 *
 * Returning the plan lets the caller remember each node's original text, so a
 * switch back to English can restore it without a page reload, and keeps the
 * text half pure enough to unit test.
 *
 * The TreeWalker's filter does the skipping: `FILTER_REJECT` drops an element
 * and its whole subtree. The root itself is still collected when its tag skips
 * children, because a text field's own `placeholder` is exactly the kind of
 * copy this layer exists to localise.
 */
export function translateSubtree(
  root: Node,
  matcher: ReturnType<typeof buildMatcher>,
  shouldSkip: (node: Node) => boolean,
): { node: Text; text: string }[] {
  if (shouldSkip(root)) return [];

  // A node added inside an already-skipped region arrives with the marker on
  // an ancestor, not on itself, so the ancestor chain has to be checked.
  const anchor = root.nodeType === Node.ELEMENT_NODE ? (root as Element) : root.parentElement;
  if (anchor?.closest(SKIP_SELECTOR)) return [];

  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
    {
      acceptNode(node: Node) {
        if (node.nodeType !== Node.ELEMENT_NODE) return NodeFilter.FILTER_ACCEPT;
        const element = node as Element;
        if (SKIP_TAGS.has(element.tagName)) return NodeFilter.FILTER_REJECT;
        if (element.matches(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    },
  );

  const textNodes: Text[] = [];
  const elements: Element[] = [];
  // The root is a legitimate translation target even when its tag is skipped
  // for children — see the doc comment.
  if (root.nodeType === Node.ELEMENT_NODE) elements.push(root as Element);

  let node: Node | null = walker.currentNode;
  while (node) {
    if (node.nodeType === Node.ELEMENT_NODE && node !== root) elements.push(node as Element);
    else if (node.nodeType === Node.TEXT_NODE) textNodes.push(node as Text);
    node = walker.nextNode();
  }

  /**
   * Text nodes that were merged into their element's single replacement.
   * Handled per-element below; matching them individually would only ever see
   * fragments.
   */
  const merged = new Set<Text>();
  const plan: { node: Text; text: string }[] = [];

  for (const element of elements) {
    // React renders `{price} in / {qty} out per 1M tok` as several sibling
    // text nodes — one per interpolation — so no single node ever holds the
    // sentence a `{0}` template describes. When an element's visible content is
    // entirely text, try the whole string and replace the run in place.
    //
    // Inline markup is flattened for the *match* but preserved on replacement:
    // `keys from your <kbd>.env</kbd> file and run on your machine` must match
    // as one sentence, and the `<kbd>` must survive so the filename keeps its
    // styling.
    //
    // A merge from an earlier pass is undone first when React has since
    // re-rendered any of those nodes, or the stale merge would take part in the
    // match and the new value would land beside it.
    restoreMergedRun(element);
    const parts = [...element.childNodes];
    if (parts.length < 2) continue;

    // `<b>Title</b><br>Body…` is the standard tooltip shape. A <br> separates
    // two independent sentences, so it ends the match rather than appearing in
    // it — otherwise the title and body would be glued into one string that no
    // dictionary entry describes, and every tooltip whose body contains inline
    // markup (`<kbd>.zip</kbd>`) stayed English.
    for (const run of splitAtBreaks(parts)) {
      if (run.length < 2) continue;

      const inline = flattenInline(run);
      if (!inline) continue;

      const translated = translateText(matcher, inline.text);
      if (translated === inline.text) continue;

      const rebuilt = rebuildPreservingInline(element, run, inline, translated);
      if (rebuilt) {
        // The run's old text nodes were rewritten or blanked. Mark them so the
        // per-node pass below does not translate the new Chinese a second time.
        for (const child of run) {
          if (inline.stopAt && child === inline.stopAt) break;
          if (child.nodeType === Node.TEXT_NODE) merged.add(child as Text);
        }
        continue;
      }

      // No inline markup: collapse the pure-text run into one node.
      //
      // Write through the EXISTING nodes rather than `element.textContent = …`.
      // React renders `{a} of {b}` as one text node per interpolation and keeps
      // its own references to them; replacing the run detaches those nodes, and
      // the next render that inserts next to one throws
      // "insertBefore … is not a child of this node" — which took the whole
      // settings panel down when a spend limit was saved. Keeping every node in
      // place (the rest blanked) leaves React's anchors valid.
      if (!inline.hasMarkup) {
        const texts = run.filter((child): child is Text => child.nodeType === Node.TEXT_NODE);
        for (const child of run) merged.add(child as Text);
        if (texts.length === 0) continue;
        // Remember what React had and what we are about to write, so the next
        // pass can tell "still showing our merge" from "React re-rendered this
        // value" — see `restoreMergedRun`.
        const source = texts.map((node) => node.nodeValue ?? "");
        if (texts[0].nodeValue !== translated) texts[0].nodeValue = translated;
        for (let i = 1; i < texts.length; i++) {
          if (texts[i].nodeValue !== "") texts[i].nodeValue = "";
        }
        mergedRuns.set(element, {
          nodes: texts,
          written: texts.map((node) => node.nodeValue ?? ""),
          source,
        });
      }
    }
  }

  for (const textNode of textNodes) {
    if (merged.has(textNode)) continue;
    const original = textNode.nodeValue ?? "";
    const translated = translateText(matcher, original);
    if (translated !== original) plan.push({ node: textNode, text: translated });
  }

  for (const element of elements) {
    for (const attribute of TRANSLATABLE_ATTRIBUTES) {
      const value = element.getAttribute(attribute);
      if (!value) continue;
      const translated = translateText(matcher, value);
      if (translated !== value) element.setAttribute(attribute, translated);
    }
  }

  // The walker rejects a skipped tag together with its subtree, so a
  // `<textarea>` never reaches `elements` above. Its *content* is user data and
  // must stay untouched, but its placeholder — the composer's prompt text — is
  // UI copy and would otherwise never be translated.
  if (root.nodeType === Node.ELEMENT_NODE || root.nodeType === Node.DOCUMENT_NODE) {
    const skipped = (root as Element | Document).querySelectorAll([...SKIP_TAGS].join(","));
    for (const element of skipped) {
      if (element.closest(SKIP_SELECTOR)) continue;
      for (const attribute of TRANSLATABLE_ATTRIBUTES) {
        const value = element.getAttribute(attribute);
        if (!value) continue;
        const translated = translateText(matcher, value);
        if (translated !== value) element.setAttribute(attribute, translated);
      }
    }
  }

  return plan;
}

/** Tags that read as part of the surrounding sentence, not as a block break. */
const INLINE_TAGS = new Set(["KBD", "CODE", "STRONG", "EM", "B", "I", "U", "S", "SPAN", "A", "MARK", "SMALL", "SUP", "SUB"]);

/**
 * Elements that end a label's text rather than belonging to it.
 *
 * `<label>API key (literal, <code>$ENV_VAR</code>, …) <input/> <button/></label>`
 * is the common shape: the copy comes first, then the control the label is for.
 * Matching must stop at the control instead of refusing the whole label, or
 * every labelled form field would stay English.
 */
const CONTROL_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT", "BUTTON"]);

/**
 * Split an element's children at `<br>` into independent sentences.
 *
 * Tooltips render as `<b>Title</b><br>Body…`, and the two halves are separate
 * copy with separate dictionary entries. `flattenInline` refuses an element
 * containing anything outside its inline set, so a `<br>` used to reject the
 * whole block — the title translated only because it was also a lone text
 * node, and every body that carried `<kbd>` or `<i>` stayed English.
 *
 * A `<br>` with no copy before it (a leading break) yields an empty first run,
 * which the caller skips.
 */
function splitAtBreaks(parts: Node[]): Node[][] {
  const runs: Node[][] = [[]];
  for (const part of parts) {
    if (part.nodeType === Node.ELEMENT_NODE && (part as Element).tagName === "BR") {
      runs.push([]);
    } else {
      runs[runs.length - 1].push(part);
    }
  }
  return runs;
}

/**
 * Elements that ride along with a tooltip's copy but are not part of the
 * sentence: Radix appends an arrow and a visually-hidden duplicate of the body
 * that it exposes to assistive tech.
 *
 * Left in, they widen the match text and every tooltip body whose dictionary
 * entry does not describe them stops matching — the info tooltip's own
 * description ("All API calls use keys from your <kbd>.env</kbd> file…") stayed
 * English for exactly this reason. They are also positioned, absolutely, so a
 * rebuild that re-inserts them shuffles the tooltip's layout. Ending the copy
 * at the first one keeps them, in order, untouched.
 */
function endsCopy(el: Element): boolean {
  return (
    el.getAttribute("aria-hidden") === "true" ||
    el.getAttribute("role") === "tooltip" ||
    (el.tagName === "SPAN" && !(el.textContent ?? "").trim())
  );
}
/**
 * Flatten an element's inline content into one string for matching.
 *
 * Returns `null` when the element contains anything that is not text or inline
 * markup — a block child (`<div>`, `<ul>`) is a different sentence, and joining
 * across it would match one sentence against two. A form control ends the
 * sentence for the same reason: what follows it is a widget, not more copy.
 *
 * Each inline element is recorded so a replacement can put it back. The
 * dictionary key carries a `{n}` where each inline element sat, which lets the
 * translation move them (Chinese word order often puts the filename first).
 */
function flattenInline(nodes: Node[]): {
  text: string;
  hasMarkup: boolean;
  /** Set when the copy ended early; this node and everything after it is kept. */
  stopAt: Node | null;
  inline: { index: number; node: Element; text: string }[];
} | null {
  const inline: { index: number; node: Element; text: string }[] = [];
  let text = "";
  let stopAt: Node | null = null;

  const visit = (node: Node): boolean => {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.nodeValue ?? "";
      return true;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return false;
    const el = node as Element;
    // A control after some copy: keep what came before it. A control with no
    // copy ahead of it is the whole element's job and belongs to the per-node
    // pass, not here.
    if (CONTROL_TAGS.has(el.tagName)) {
      if (!text.trim()) return false;
      stopAt = el;
      return false;
    }
    // Same contract for a tooltip's arrow and its screen-reader duplicate.
    if (endsCopy(el)) {
      if (!text.trim()) return false;
      stopAt = el;
      return false;
    }
    if (!INLINE_TAGS.has(el.tagName)) return false;
    // An inline element with no text of its own is decoration, not a word: the
    // arrow Radix appends to a tooltip, a spacer, an icon `<span>`. Mapping it
    // to a `{n}` slot put a placeholder in the match text that no dictionary
    // entry has, so the sentence around it never matched and stayed English.
    // It contributes nothing to match against, so leave it out of the key.
    const label = el.textContent ?? "";
    if (!label.trim()) return true;
    // Skip what the layer must not read through, e.g. a `<code>` holding a
    // command: it is still part of the sentence visually, so keep it as
    // placeholder text rather than refusing the whole element.
    text += `{${inline.length}}`;
    inline.push({ index: inline.length, node: el, text: label });
    return true;
  };

  for (const child of nodes) {
    if (!visit(child)) {
      // A non-inline element is fatal unless it was a control we stopped at.
      if (stopAt) break;
      return null;
    }
  }
  return { text, hasMarkup: inline.length > 0, stopAt, inline };
}

/**
 * Write a translation back, re-inserting the inline elements where the
 * translation's `{n}` placeholders put them.
 *
 * Only `run` — one `<br>`-delimited slice of the element's children — is
 * rewritten, so the rest of the element (a tooltip's title line) keeps its
 * nodes. Text nodes are REUSED from the run rather than recreated: React holds
 * references to them, and a replacement detaches those, which makes the next
 * render that inserts beside one throw. See the pure-text branch in the caller.
 *
 * Returns true when it handled the run. Anything the translation mentions that
 * no longer has a source element is dropped rather than left as a raw `{0}` on
 * screen.
 */
function rebuildPreservingInline(
  element: Element,
  run: Node[],
  flattened: {
    text: string;
    hasMarkup: boolean;
    stopAt: Node | null;
    inline: { index: number; node: Element; text: string }[];
  },
  translated: string,
): boolean {
  // Plain text with no placeholders and no control to preserve: the caller's
  // in-place text write is simpler and does not create nodes it would then
  // leave behind, so let it handle this one.
  if (!flattened.hasMarkup && !flattened.stopAt) return false;

  // The trailing space separated the English copy from the control it labels
  // ("…under <button>"); Chinese ends the clause on the widget, so keeping it
  // leaves a gap in the middle of the sentence ("专家在 专家").
  const body = flattened.stopAt
    ? translated.replace(/([　-鿿＀-￯])[ \t]+$/, "$1")
    : translated;

  const nodes: Node[] = [];
  let cursor = 0;
  const pattern = /\{(\d+)\}/g;
  let match: RegExpExecArray | null = pattern.exec(body);
  while (match) {
    if (match.index > cursor) nodes.push(document.createTextNode(body.slice(cursor, match.index)));
    const source = flattened.inline.find((entry) => entry.index === Number(match![1]));
    if (source) nodes.push(source.node);
    cursor = match.index + match[0].length;
    match = pattern.exec(body);
  }
  if (cursor < body.length) nodes.push(document.createTextNode(body.slice(cursor)));

  // The copy ended at a form control: keep it and everything after it, or the
  // replacement would delete the field the label describes.
  if (flattened.stopAt) {
    for (let node: Node | null = flattened.stopAt; node; node = node.nextSibling) {
      nodes.push(node);
    }
  }

  // Hand the run's own text nodes to the leading text slots so the nodes React
  // rendered stay attached; create fresh ones only past that pool.
  const pool = run.filter((n): n is Text => n.nodeType === Node.TEXT_NODE);
  let next = 0;
  const out = nodes.map((node) => {
    if (node.nodeType !== Node.TEXT_NODE) return node;
    const reused = pool[next];
    if (!reused) return node;
    next++;
    reused.nodeValue = (node as Text).nodeValue;
    return reused;
  });
  // Blank any surplus text nodes rather than removing them — React still holds
  // them and will write into them again on its next render.
  for (let i = next; i < pool.length; i++) pool[i].nodeValue = "";

  // Splice the rebuilt run in ahead of the run's first node, keeping order.
  // A marker comment is the anchor: `insertBefore(node, node)` is a no-op and
  // `insertBefore(node, node.nextSibling)` would double-move a reused node, so
  // neither original node can serve as the reference.
  const anchor = run[0];
  if (!anchor || anchor.parentNode !== element) return false;
  const marker = document.createComment("");
  element.insertBefore(marker, anchor);
  for (const node of out) element.insertBefore(node, marker);
  marker.remove();
  return true;
}

/** Match the browser's language preference against what we ship. */
export function detectLocaleFromNavigator(): Locale {
  if (typeof navigator === "undefined") return DEFAULT_LOCALE;
  const languages = navigator.languages?.length ? navigator.languages : [navigator.language];
  return languages.some((lang) => /^zh/i.test(lang)) ? "zh-CN" : DEFAULT_LOCALE;
}
