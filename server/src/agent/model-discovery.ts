/**
 * Discover the models a custom server actually serves.
 *
 * The card's server has to declare its model ids by hand today, which is the
 * main friction of pointing Kady at a lab gateway: a vLLM node lists dozens of
 * ids and one typo makes a model silently unselectable. Both wire protocols
 * Kady supports publish a listing endpoint, so the card can ask the server.
 *
 *   - `openai-completions` / `openai-responses`: `GET <baseUrl>/models`
 *     (the OpenAI shape: `{ data: [{ id, ... }] }`). Ollama also speaks this.
 *   - `anthropic-messages`: `GET <baseUrl>/models` with `x-api-key` and
 *     `anthropic-version`, reading `{ data: [{ id, display_name? }] }`.
 *
 * On V1 only the Ollama and OpenAI-compatible servers expose a listing on the Pi
 * side, as `GET /ollama/models` and `GET /openai-compatible/models`, when those
 * suppliers are configured. Custom servers here are configured solely via
 * models.json, so Kady talks to them itself.
 *
 * Nothing beyond the id is trusted — servers disagree on every other field,
 * and the listing is only ever used to fill in model ids the user then edits
 * (context window, price, thinking map). The request carries the declared key
 * but never echoes it back.
 */
import { isEnvReference } from "./custom-models.ts";

/** What the route returns; `error` is user-facing and names the cause. */
export type DiscoverResult =
  | { ok: true; models: Array<{ id: string; name?: string }> }
  | { ok: false; error: string };

const MAX_MODELS = 500;
/** Discovery is a convenience, so it must not hang the Settings card. */
const TIMEOUT_MS = 8_000;

/** Resolve the provider's stored key the way Pi will for a request. */
function resolveKey(raw: string | undefined): string | undefined {
  const value = (raw ?? "").trim();
  if (!value) return undefined;
  if (isEnvReference(value)) {
    const name = value.replace(/^\$\{?|\}$/g, "");
    const fromEnv = process.env[name];
    return fromEnv && fromEnv.trim() ? fromEnv : undefined;
  }
  // A literal saved through `encodeApiKeyForPi`: `$$` is a literal `$`.
  const unescaped = value.replace(/\$\$/g, "$");
  if (unescaped.startsWith("$!")) return unescaped.slice(1);
  // A command-backed key (`!cmd`) is not ours to run here.
  if (unescaped.startsWith("!")) return undefined;
  return unescaped === "none" ? undefined : unescaped;
}

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function readOpenAiListing(data: unknown): Array<{ id: string; name?: string }> {
  const rows = (data as { data?: unknown })?.data;
  const out: Array<{ id: string; name?: string }> = [];
  const seen = new Set<string>();
  for (const entry of Array.isArray(rows) ? rows : []) {
    const id = (entry as { id?: unknown })?.id;
    if (typeof id !== "string" || !id.trim() || seen.has(id)) continue;
    seen.add(id);
    out.push({ id });
    if (out.length >= MAX_MODELS) break;
  }
  return out;
}

function readAnthropicListing(data: unknown): Array<{ id: string; name?: string }> {
  const rows = (data as { data?: unknown })?.data;
  const out: Array<{ id: string; name?: string }> = [];
  const seen = new Set<string>();
  for (const entry of Array.isArray(rows) ? rows : []) {
    const row = entry as { id?: unknown; display_name?: unknown };
    if (typeof row.id !== "string" || !row.id.trim() || seen.has(row.id)) continue;
    seen.add(row.id);
    const name = typeof row.display_name === "string" && row.display_name.trim() ? row.display_name.trim() : undefined;
    out.push({ id: row.id, ...(name ? { name } : {}) });
    if (out.length >= MAX_MODELS) break;
  }
  return out;
}

/**
 * Ask one server which models it serves.
 *
 * Errors are classified rather than rethrown so the card can say "the server
 * answered 401 (the key may be wrong)" instead of a bare fetch failure. A
 * missing listing endpoint reads as "this server does not publish a model
 * list", which is a normal outcome for gateways that only implement chat.
 */
export async function discoverModels(
  baseUrl: string,
  api: string,
  apiKey: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<DiscoverResult> {
  const base = trimBase(baseUrl);
  if (!/^https?:\/\//i.test(base)) return { ok: false, error: "The base URL must be an http(s) URL." };
  const key = resolveKey(apiKey);
  const headers: Record<string, string> = {};
  if (key) {
    if (api === "anthropic-messages") headers["x-api-key"] = key;
    else headers["authorization"] = `Bearer ${key}`;
  }
  if (api === "anthropic-messages") headers["anthropic-version"] = "2023-06-01";

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(`${base}/models`, { headers, signal: ctrl.signal });
  } catch (error) {
    clearTimeout(timer);
    if ((error as Error)?.name === "AbortError") {
      return { ok: false, error: `The server did not answer within ${TIMEOUT_MS / 1000} seconds.` };
    }
    return { ok: false, error: `Could not reach ${base}: ${(error as Error).message}` };
  }
  clearTimeout(timer);

  if (!response.ok) {
    if (response.status === 404 || response.status === 405) {
      return { ok: false, error: "This server does not publish a model list; add the ids by hand." };
    }
    if (response.status === 401 || response.status === 403) {
      return { ok: false, error: `The server refused the key (${response.status}). Check the API key and save the server first.` };
    }
    return { ok: false, error: `The server answered ${response.status} ${response.statusText}.` };
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { ok: false, error: "The server's model list was not JSON." };
  }
  const models = api === "anthropic-messages" ? readAnthropicListing(data) : readOpenAiListing(data);
  if (models.length === 0) {
    return { ok: false, error: "The server listed no models. Add them by hand." };
  }
  return { ok: true, models };
}
