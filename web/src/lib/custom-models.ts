"use client";

/**
 * Custom model servers (Pi models.json) — Settings → Model providers.
 */
import { apiFetch } from "@/lib/projects";

export const CUSTOM_MODEL_APIS = ["openai-completions", "openai-responses", "anthropic-messages"] as const;
export type CustomModelApi = (typeof CUSTOM_MODEL_APIS)[number];

/** Keys Pi's `thinkingLevelMap` accepts, `off` included (it gates disabling thinking). */
export const CUSTOM_THINKING_LEVEL_KEYS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type CustomThinkingLevelKey = (typeof CUSTOM_THINKING_LEVEL_KEYS)[number];

/** Level → provider effort string; `null` marks a level unsupported. */
export type CustomThinkingLevelMap = Partial<Record<CustomThinkingLevelKey, string | null>>;

export interface CustomModelCompat {
  /**
   * Send adaptive thinking (`output_config.effort`) instead of a token budget.
   * The budget path clamps xhigh and max down to high, so a map naming either
   * level only takes effect on this path.
   */
  forceAdaptiveThinking?: boolean;
}

export interface CustomModelDefinition {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
  contextWindow?: number;
  maxTokens?: number;
  /** USD per million tokens. */
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  thinkingLevelMap?: CustomThinkingLevelMap;
  compat?: CustomModelCompat;
}

export interface CustomProvider {
  id: string;
  name?: string;
  baseUrl: string;
  api: CustomModelApi;
  apiKey?: string;
  /** Save with the key already stored server-side (the UI only sees a mask). */
  keepApiKey?: boolean;
  models: CustomModelDefinition[];
}

export interface CustomProviderListing extends CustomProvider {
  managed: boolean;
  /** A literal key is saved; GET never returns it, only this mask. */
  apiKeySaved?: boolean;
  apiKeyMasked?: string;
}

export async function getCustomProviders(): Promise<CustomProviderListing[]> {
  const res = await apiFetch("/custom-models");
  if (!res.ok) throw new Error(`getCustomProviders ${res.status}`);
  const data = (await res.json()) as { providers?: CustomProviderListing[] };
  return data.providers ?? [];
}

export async function saveCustomProviders(
  providers: CustomProvider[],
): Promise<{ providers: CustomProviderListing[]; configured: Record<string, boolean> }> {
  const res = await apiFetch("/custom-models", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ providers }),
  });
  const data = (await res.json().catch(() => null)) as
    | { providers?: CustomProviderListing[]; configured?: Record<string, boolean>; detail?: string }
    | null;
  if (!res.ok || !data?.providers) throw new Error(data?.detail || `saveCustomProviders ${res.status}`);
  return { providers: data.providers, configured: data.configured ?? {} };
}

/** One model id a server reported serving. */
export interface DiscoveredModel {
  id: string;
  name?: string;
}

/**
 * Ask the server at `baseUrl` which models it serves.
 *
 * The key travels as typed (or `keepApiKey` for an already-saved server), so
 * discovery works before the first save. A server with no listing endpoint is
 * reported as an error message the card shows verbatim — the user then adds
 * ids by hand.
 */
export async function discoverCustomModels(input: {
  baseUrl: string;
  api: CustomModelApi;
  apiKey?: string;
  keepApiKey?: boolean;
  id?: string;
}): Promise<DiscoveredModel[]> {
  const res = await apiFetch("/custom-models/discover", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = (await res.json().catch(() => null)) as
    | { models?: DiscoveredModel[]; detail?: string }
    | null;
  if (!res.ok || !data?.models) throw new Error(data?.detail || `discoverCustomModels ${res.status}`);
  return data.models;
}
