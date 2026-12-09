/**
 * Process-wide configuration: directories, ports, and env-derived knobs.
 *
 * The TS backend replaces the Python FastAPI + ADK server. It keeps the same
 * on-disk `projects/` layout (so existing user data is preserved) but drops the
 * Gemini-CLI / LiteLLM / MCP machinery.
 */
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Repo root = parent of `server/`. */
export const REPO_ROOT = path.resolve(__dirname, "..", "..");

/**
 * Directory the desktop shell can point at instead of REPO_ROOT.
 *
 * A packaged build keeps the app code read-only (installed under Program Files
 * or inside an asar) while the things it writes -- `.env`, `projects/` -- have
 * to live somewhere the user can write. KADY_DATA_ROOT names that directory;
 * an unset value keeps the source-checkout behaviour below unchanged.
 */
export const DATA_ROOT = path.resolve(
  process.env.KADY_DATA_ROOT ? process.env.KADY_DATA_ROOT : REPO_ROOT,
);

/** Root that holds every project directory. Overridable for tests. */
export const PROJECTS_ROOT = path.resolve(
  process.env.KADY_PROJECTS_ROOT
    ? process.env.KADY_PROJECTS_ROOT
    : path.join(DATA_ROOT, "projects"),
);


// A test run must never fall back to the real `projects/` directory. Vitest
// cannot stop a file that imports this module before `vitest.config.ts` has
// applied its `env` block (a helper imported at collection time, a runner
// invoked without the config), and a suite that writes there would touch the
// user's actual projects. Vitest always sets VITEST; the normal configuration
// supplies an isolated temporary root, so this only fires when that failed.
if (process.env.VITEST && PROJECTS_ROOT === path.join(REPO_ROOT, "projects")) {
  throw new Error(
    "Tests require an isolated KADY_PROJECTS_ROOT. Run `npm test` from server/ instead of invoking vitest directly.",
  );
}


/**
 * Model price/capability catalogue read at runtime by agent/models.ts.
 *
 * Normally the repo's `web/src/data/models.json`. A packaged build ships it as
 * an asset next to the backend bundle, so the path is overridable rather than
 * derived from REPO_ROOT.
 */
export const MODELS_CATALOGUE_PATH = path.resolve(
  process.env.KADY_MODELS_CATALOGUE
    ? process.env.KADY_MODELS_CATALOGUE
    : path.join(REPO_ROOT, "web", "src", "data", "models.json"),
);

/** App-scoped Pi configuration/auth directory, established by env.ts. */
const rawPiAgentDir =
  process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".kady", "pi-agent");
export const KADY_PI_AGENT_DIR = path.resolve(
  rawPiAgentDir === "~"
    ? os.homedir()
    : rawPiAgentDir.startsWith("~/") || rawPiAgentDir.startsWith("~\\")
      ? path.join(os.homedir(), rawPiAgentDir.slice(2))
      : rawPiAgentDir,
);

/**
 * Default skill catalogue. Lives here rather than in `agent/skills.ts` so the
 * CLI-backed fetcher can reference it without importing back into the module
 * that installs from it.
 */
export const SKILLS_REPO =
  process.env.KADY_SKILLS_REPO ?? "K-Dense-AI/scientific-agent-skills";
export const SKILLS_BRANCH = process.env.KADY_SKILLS_BRANCH ?? "main";

/** A GitHub repo contributing named skills to the catalogue. */
export interface CatalogueSource {
  /** `owner/repo`; skills live under its `skills/` directory. */
  repo: string;
  branch: string;
  skills: readonly string[];
}

/**
 * Sources merged into the catalogue after `SKILLS_REPO`. They are part of it:
 * synced daily, archived when dropped upstream, and placed by the same
 * default-enabled policy. A later source wins a name clash, so these copies
 * replace any the primary repo still ships under the same name.
 */
export const CATALOGUE_EXTRA_SOURCES: readonly CatalogueSource[] = [
  {
    repo: "anthropics/skills",
    branch: "main",
    skills: ["docx", "pdf", "pptx", "xlsx"],
  },
];

/**
 * Staging cache the `skills` CLI fetches into. Deliberately outside any
 * project sandbox: one download per source serves every project, and nothing
 * here is canonical — `skills-sync.ts` installs from it into the live skill
 * dirs and remains their only writer.
 */
export const KADY_SKILLS_CACHE_DIR = path.resolve(
  process.env.KADY_SKILLS_CACHE_DIR?.trim() ||
    path.join(os.homedir(), ".kady", "skills-cache"),
);

export const DEFAULT_PROJECT_ID = "default";

/** HTTP port for the backend (matches the old ADK server). */
export const PORT = Number(process.env.KADY_PORT ?? process.env.PORT ?? 8000);
export const HOST = process.env.KADY_HOST ?? "127.0.0.1";

/** Default orchestrator model, routed through Pi's OpenRouter provider. */
export const DEFAULT_MODEL_PROVIDER =
  process.env.DEFAULT_MODEL_PROVIDER ?? "openrouter";
export const DEFAULT_MODEL_ID =
  process.env.DEFAULT_MODEL_ID ?? "openai/gpt-6-astra";

/**
 * Local model-server URLs are read per call rather than captured at import:
 * Settings → Providers can set them live (PUT /credentials), and a cleared
 * value must fall back to the default without a restart.
 */
export function ollamaBaseUrl(): string {
  return process.env.OLLAMA_BASE_URL?.trim() || "http://localhost:11434";
}

/**
 * Local OpenAI-compatible model server (LM Studio, vLLM, text-generation-webui,
 * …) discovered through the standard `/v1/models` endpoint. Defaults to LM
 * Studio's port so that case needs no configuration; vLLM's default (8000)
 * collides with this backend, so those users must move one of the two.
 */
export function openaiCompatibleBaseUrl(): string {
  return process.env.OPENAI_COMPATIBLE_BASE_URL?.trim() || "http://localhost:1234";
}

/**
 * Whether the user explicitly pointed us at a server. The picker hides the
 * section entirely unless this is true or a server actually answers, so the
 * majority who have never run one never see a dead "not running" row.
 */
export function openaiCompatibleConfigured(): boolean {
  return Boolean(process.env.OPENAI_COMPATIBLE_BASE_URL?.trim());
}

/** Whether Modal-style remote compute is configured (kept for /config parity). */
export function modalConfigured(): boolean {
  return Boolean(process.env.MODAL_TOKEN_ID && process.env.MODAL_TOKEN_SECRET);
}
