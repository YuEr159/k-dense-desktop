/**
 * Per-project retry policy, stored in `sandbox/.pi/settings.json` → `retry.*`,
 * which is where Pi reads it.
 *
 * Pi already implements the retry loop: `AgentSession` classifies a failed
 * assistant turn with `isRetryableAssistantError` and restarts it with
 * exponential backoff while `retry.enabled` and the attempt budget allow.
 * There are two layers, and users want the outer one:
 *
 *   - `retry.enabled` / `maxRetries` / `baseDelayMs` / `maxAgentDelayMs` —
 *     the agent-level loop that re-runs the turn. This is what the card edits.
 *   - `retry.provider.*` — SDK-client retries *inside* one request
 *     (`timeoutMs`, `maxRetries`, `maxRetryDelayMs`). Exposed read-only in the
 *     UI because it only reaches providers with an SDK client, and tuning it
 *     from a card that cannot verify the per-provider effect would be guesswork.
 *
 * Pi reads this file through a `SettingsManager` created per session, and Kady
 * never calls `reload()`, so a saved change reaches a live session because the
 * run route pushes it with `applyOverrides` — the same mechanism compaction
 * uses.
 */
import fs from "node:fs";
import type { ProjectPaths } from "../projects.ts";
import { piSettingsPath, writePiSettings } from "./capability-state.ts";

export interface RetrySettings {
  enabled: boolean;
  /** Retries after the first failed attempt (0 = fail on the first error). */
  maxRetries: number;
  /** Backoff base: attempt n waits `baseDelayMs * 2^(n-1)`, before jitter. */
  baseDelayMs: number;
  /** Cap on one backoff sleep; a longer server-requested delay fails instead. */
  maxAgentDelayMs: number;
}

/** Pi's defaults (`core/settings-defaults.js`, verified against Pi 1.3.0). */
export const DEFAULT_RETRY_SETTINGS: RetrySettings = {
  enabled: true,
  maxRetries: 3,
  baseDelayMs: 2_000,
  maxAgentDelayMs: 60_000,
};

export const RETRY_BOUNDS = {
  maxRetries: { min: 0, max: 20 },
  // 0 is legal to Pi (no sleep between attempts); the ceiling keeps a typo
  // from parking a chat for an hour between retries.
  baseDelayMs: { min: 0, max: 60_000 },
  maxAgentDelayMs: { min: 1_000, max: 600_000 },
} as const;

type Rec = Record<string, unknown>;
const asRecord = (value: unknown): Rec =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {};

/**
 * Parse the settings file for writing. Missing → `{}`; malformed → `null`,
 * because rewriting from an empty object would destroy the user's file.
 */
function loadForWrite(paths: ProjectPaths): Rec | null {
  try {
    return asRecord(JSON.parse(fs.readFileSync(piSettingsPath(paths), "utf-8")));
  } catch (exc) {
    return (exc as NodeJS.ErrnoException).code === "ENOENT" ? {} : null;
  }
}

export function readRetrySettings(paths: ProjectPaths): RetrySettings {
  return parseRetrySettings((loadForWrite(paths) ?? {}).retry);
}

function parseRetrySettings(value: unknown): RetrySettings {
  const retry = asRecord(value);
  const num = (candidate: unknown, fallback: number) =>
    typeof candidate === "number" && Number.isFinite(candidate) ? candidate : fallback;
  return {
    enabled: typeof retry.enabled === "boolean" ? retry.enabled : DEFAULT_RETRY_SETTINGS.enabled,
    maxRetries: num(retry.maxRetries, DEFAULT_RETRY_SETTINGS.maxRetries),
    baseDelayMs: num(retry.baseDelayMs, DEFAULT_RETRY_SETTINGS.baseDelayMs),
    maxAgentDelayMs: num(retry.maxAgentDelayMs, DEFAULT_RETRY_SETTINGS.maxAgentDelayMs),
  };
}

/**
 * The provider-SDK retry values, which the card shows but does not edit.
 * Absent fields mean "Pi's client default" and stay `null`, not a made-up
 * number — the SDKs disagree on their own defaults.
 */
export interface ProviderRetryInfo {
  maxRetryDelayMs: number | null;
  maxRetries: number | null;
  timeoutMs: number | null;
}

export function readProviderRetryInfo(paths: ProjectPaths): ProviderRetryInfo {
  const provider = asRecord(asRecord((loadForWrite(paths) ?? {}).retry).provider);
  const maybe = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  return {
    maxRetryDelayMs: maybe(provider.maxRetryDelayMs),
    maxRetries: maybe(provider.maxRetries),
    timeoutMs: maybe(provider.timeoutMs),
  };
}

export type RetrySettingsPatch = Partial<RetrySettings>;

/** Validate a patch; returns an error message or null. */
export function validateRetryPatch(patch: unknown): string | null {
  const body = asRecord(patch);
  if ("enabled" in body && typeof body.enabled !== "boolean") return "enabled must be a boolean";
  for (const key of ["maxRetries", "baseDelayMs", "maxAgentDelayMs"] as const) {
    if (!(key in body)) continue;
    const bounds = RETRY_BOUNDS[key];
    const value = body[key];
    if (!Number.isInteger(value) || (value as number) < bounds.min || (value as number) > bounds.max) {
      return `${key} must be an integer between ${bounds.min} and ${bounds.max}`;
    }
  }
  return null;
}

/**
 * Merge a validated patch into `retry`, preserving every other key — including
 * `retry.provider` and whatever a newer Pi adds. Returns the resulting
 * settings, or null when the file is malformed (left untouched; the caller
 * reports 409).
 */
export function writeRetrySettings(
  paths: ProjectPaths,
  patch: RetrySettingsPatch,
): RetrySettings | null {
  const settings = loadForWrite(paths);
  if (settings === null) return null;
  const retry = { ...asRecord(settings.retry) };
  if (patch.enabled !== undefined) retry.enabled = patch.enabled;
  if (patch.maxRetries !== undefined) retry.maxRetries = patch.maxRetries;
  if (patch.baseDelayMs !== undefined) retry.baseDelayMs = patch.baseDelayMs;
  if (patch.maxAgentDelayMs !== undefined) retry.maxAgentDelayMs = patch.maxAgentDelayMs;
  writePiSettings(paths, { ...settings, retry });
  return readRetrySettings(paths);
}
