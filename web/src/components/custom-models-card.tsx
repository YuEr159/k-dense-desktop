"use client";

/**
 * Settings → Providers → Custom model servers.
 *
 * Edits Pi's models.json through the backend: one card per provider, a table
 * of models with pricing. Hand-written providers (not created here) are shown
 * read-only so a models.json shared with a standalone Pi is never clobbered.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2Icon, PlusIcon, RefreshCwIcon, ServerIcon, Trash2Icon } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  CUSTOM_MODEL_APIS,
  CUSTOM_THINKING_LEVEL_KEYS,
  discoverCustomModels,
  getCustomProviders,
  saveCustomProviders,
  type CustomModelApi,
  type CustomModelDefinition,
  type CustomProvider,
  type CustomProviderListing,
  type CustomThinkingLevelMap,
} from "@/lib/custom-models";
import { notifyProviderAuthChanged } from "@/lib/use-provider-auth";
import { SettingsError } from "@/components/settings/primitives";

/** The two levels Pi's budget path folds into `high`; see the map's doc comment. */
const HIGH_EFFORT_LEVELS = ["xhigh", "max"] as const;

interface ModelRow {
  id: string;
  name: string;
  contextWindow: string;
  maxTokens: string;
  reasoning: boolean;
  image: boolean;
  costInput: string;
  costOutput: string;
  /**
   * Level → effort pairs as free text, one `level=effort` per line.
   *
   * A table of seven labelled inputs would dominate the card for a setting
   * almost no server needs; text keeps the row compact and lets an unusual
   * gateway name any effort string it wants.
   */
  thinkingMap: string;
  /** Send adaptive thinking instead of a token budget. */
  adaptiveThinking: boolean;
}

interface ProviderDraft {
  id: string;
  name: string;
  baseUrl: string;
  api: CustomModelApi;
  apiKey: string;
  /** Mask of the key saved server-side; a blank field keeps it. */
  savedKeyMask?: string;
  models: ModelRow[];
}

const emptyModel = (): ModelRow => ({
  id: "",
  name: "",
  contextWindow: "",
  maxTokens: "",
  reasoning: false,
  image: false,
  costInput: "",
  costOutput: "",
  thinkingMap: "",
  adaptiveThinking: false,
});

/** Render a saved map back into the row's `level=effort` lines. */
export function thinkingMapToText(map: CustomThinkingLevelMap | undefined): string {
  if (!map) return "";
  return CUSTOM_THINKING_LEVEL_KEYS.filter((level) => map[level] !== undefined)
    .map((level) => `${level}=${map[level] === null ? "null" : map[level]}`)
    .join("\n");
}

/**
 * Parse the row's `level=effort` lines, or return the first problem.
 *
 * `level=null` marks that level unsupported, which is how Pi expresses "this
 * model cannot be asked for less thinking than X".
 */
export function textToThinkingMap(
  text: string,
  where: string,
): CustomThinkingLevelMap | undefined | string {
  const out: CustomThinkingLevelMap = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return `${where}: "${trimmed}" is not a level=effort pair`;
    const level = trimmed.slice(0, eq).trim();
    const effort = trimmed.slice(eq + 1).trim();
    if (!(CUSTOM_THINKING_LEVEL_KEYS as readonly string[]).includes(level)) {
      return `${where}: unknown thinking level "${level}"`;
    }
    if (!effort) return `${where}: "${level}" has no effort value`;
    out[level as (typeof CUSTOM_THINKING_LEVEL_KEYS)[number]] = effort === "null" ? null : effort;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const emptyProvider = (): ProviderDraft => ({
  id: "",
  name: "",
  baseUrl: "",
  api: "openai-completions",
  apiKey: "",
  models: [emptyModel()],
});

function draftFrom(p: CustomProviderListing): ProviderDraft {
  return {
    id: p.id,
    name: p.name ?? "",
    baseUrl: p.baseUrl,
    api: p.api,
    apiKey: p.apiKey && p.apiKey !== "none" ? p.apiKey : "",
    ...(p.apiKeySaved ? { savedKeyMask: p.apiKeyMasked || "••••" } : {}),
    models: p.models.map((m) => ({
      id: m.id,
      name: m.name ?? "",
      contextWindow: m.contextWindow ? String(m.contextWindow) : "",
      maxTokens: m.maxTokens ? String(m.maxTokens) : "",
      reasoning: m.reasoning ?? false,
      image: m.input?.includes("image") ?? false,
      costInput: String(m.cost?.input ?? 0),
      costOutput: String(m.cost?.output ?? 0),
      thinkingMap: thinkingMapToText(m.thinkingLevelMap),
      adaptiveThinking: m.compat?.forceAdaptiveThinking === true,
    })),
  };
}

/** Pure: turn drafts into the wire shape, or return the first problem. */
export function providersFromDrafts(drafts: ProviderDraft[]): CustomProvider[] | string {
  const out: CustomProvider[] = [];
  for (const d of drafts) {
    const id = d.id.trim().toLowerCase();
    if (!id) return "Every server needs an id";
    if (!d.baseUrl.trim()) return `Server "${id}" needs a base URL`;
    const models: CustomModelDefinition[] = [];
    for (const m of d.models) {
      const modelId = m.id.trim();
      if (!modelId) continue;
      const num = (v: string) => (v.trim() === "" ? undefined : Number(v));
      const cw = num(m.contextWindow);
      const mt = num(m.maxTokens);
      const ci = Number(m.costInput || 0);
      const co = Number(m.costOutput || 0);
      if ([cw, mt, ci, co].some((n) => n !== undefined && !Number.isFinite(n))) {
        return `Model "${modelId}" has a non-numeric field`;
      }
      const def: CustomModelDefinition = {
        id: modelId,
        ...(m.name.trim() ? { name: m.name.trim() } : {}),
        reasoning: m.reasoning,
        input: m.image ? ["text", "image"] : ["text"],
        ...(cw !== undefined ? { contextWindow: cw } : {}),
        ...(mt !== undefined ? { maxTokens: mt } : {}),
        cost: { input: ci, output: co, cacheRead: 0, cacheWrite: 0 },
      };
      const thinkingLevelMap = textToThinkingMap(m.thinkingMap, `Model "${modelId}"`);
      if (typeof thinkingLevelMap === "string") return thinkingLevelMap;
      if (thinkingLevelMap) def.thinkingLevelMap = thinkingLevelMap;
      if (m.adaptiveThinking) def.compat = { forceAdaptiveThinking: true };
      // A map naming an effort for a level the budget path clamps changes
      // nothing at the wire, so the backend refuses the pairing too — say so
      // here where the user can still see which switch to flip.
      if (
        !m.adaptiveThinking &&
        d.api === "anthropic-messages" &&
        HIGH_EFFORT_LEVELS.some((level) => thinkingLevelMap?.[level] !== undefined)
      ) {
        return `Model "${modelId}": an xhigh/max mapping needs "Adaptive thinking" turned on, or Pi clamps both to high`;
      }
      models.push(def);
    }
    if (models.length === 0) return `Server "${id}" needs at least one model id`;
    out.push({
      id,
      ...(d.name.trim() ? { name: d.name.trim() } : {}),
      baseUrl: d.baseUrl.trim(),
      api: d.api,
      ...(d.apiKey.trim() ? { apiKey: d.apiKey.trim() } : d.savedKeyMask ? { keepApiKey: true } : {}),
      models,
    });
  }
  return out;
}

export function CustomModelsCard() {
  const [foreign, setForeign] = useState<CustomProviderListing[]>([]);
  const [drafts, setDrafts] = useState<ProviderDraft[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [configured, setConfigured] = useState<Record<string, boolean>>({});
  /** Per-server "Fetching…" and per-server discovery error, by draft index. */
  const [discovering, setDiscovering] = useState<Record<number, boolean>>({});
  const [discoverError, setDiscoverError] = useState<Record<number, string | null>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const providers = await getCustomProviders();
      setForeign(providers.filter((p) => !p.managed));
      setDrafts(providers.filter((p) => p.managed).map(draftFrom));
      setDirty(false);
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : "Failed to load custom model servers");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const edit = useCallback((index: number, patch: Partial<ProviderDraft>) => {
    setDrafts((ds) => ds.map((d, i) => (i === index ? { ...d, ...patch } : d)));
    setDirty(true);
  }, []);
  const editModel = useCallback((pi: number, mi: number, patch: Partial<ModelRow>) => {
    setDrafts((ds) =>
      ds.map((d, i) =>
        i === pi ? { ...d, models: d.models.map((m, j) => (j === mi ? { ...m, ...patch } : m)) } : d,
      ),
    );
    setDirty(true);
  }, []);

  /**
   * Ask the server for its model list and merge it into the row.
   *
   * Merge, not replace: a model the user already priced and described keeps
   * its metadata, and a discovered id the user deleted on purpose does not
   * come back — the server is the source of *which ids exist*, the user is the
   * source of how they are billed.
   */
  const discover = useCallback(
    async (index: number) => {
      const draft = drafts[index];
      if (!draft) return;
      setDiscovering((map) => ({ ...map, [index]: true }));
      setDiscoverError((map) => ({ ...map, [index]: null }));
      try {
        const found = await discoverCustomModels({
          baseUrl: draft.baseUrl.trim(),
          api: draft.api,
          ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
          ...(!draft.apiKey.trim() && draft.savedKeyMask ? { keepApiKey: true, id: draft.id.trim() } : {}),
        });
        setDrafts((ds) =>
          ds.map((d, i) => {
            if (i !== index) return d;
            const known = new Set(d.models.map((m) => m.id.trim()).filter(Boolean));
            const added: ModelRow[] = found
              .filter((model) => !known.has(model.id))
              .map((model) => ({ ...emptyModel(), id: model.id, ...(model.name ? { name: model.name } : {}) }));
            // A single blank row is a placeholder, not a declared model; drop it
            // so the listing is not headed by an empty input.
            const base = d.models.filter((m) => m.id.trim() || d.models.length > 1);
            return { ...d, models: [...base, ...added] };
          }),
        );
        setDirty(true);
        setNotice(`Found ${found.length} model${found.length === 1 ? "" : "s"}; new ids were added below.`);
      } catch (exc) {
        setDiscoverError((map) => ({
          ...map,
          [index]: exc instanceof Error ? exc.message : "Discovery failed",
        }));
      } finally {
        setDiscovering((map) => ({ ...map, [index]: false }));
      }
    },
    [drafts],
  );

  const save = useCallback(async () => {
    const providers = providersFromDrafts(drafts);
    if (typeof providers === "string") {
      setError(providers);
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const result = await saveCustomProviders(providers);
      setDrafts(result.providers.filter((p) => p.managed).map(draftFrom));
      setForeign(result.providers.filter((p) => !p.managed));
      setConfigured(result.configured);
      setDirty(false);
      // The picker's direct-provider section lists custom servers too.
      notifyProviderAuthChanged();
      const unreachable = Object.entries(result.configured).filter(([, ok]) => !ok).map(([id]) => id);
      setNotice(
        unreachable.length
          ? `Saved. Pi could not resolve credentials for: ${unreachable.join(", ")} — check the API key.`
          : "Saved. The servers are available in the model picker now.",
      );
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : "Save failed");
    } finally {
      setSaving(false);
    }
  }, [drafts]);

  const canSave = useMemo(() => dirty && !saving, [dirty, saving]);

  return (
    <section className="min-w-0 max-w-full rounded-lg border p-3" aria-label="Custom model servers" data-testid="custom-models-card">
      <div className="flex items-start gap-2">
        <ServerIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium">Custom model servers</div>
          <p className="text-[11px] text-muted-foreground">
            Any OpenAI- or Anthropic-compatible endpoint (a lab vLLM box, an institutional gateway) with
            its own pricing and context metadata. References become <code>server-id/model-id</code>;
            usage is billed at the cost you declare and counts toward the spend cap.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 text-[11px]"
          onClick={() => {
            setDrafts((ds) => [...ds, emptyProvider()]);
            setDirty(true);
          }}
        >
          <PlusIcon className="size-3.5" />
          Add model server
        </Button>
      </div>

      <SettingsError className="mt-2">{error}</SettingsError>
      {notice && <p className="mt-2 text-xs text-muted-foreground">{notice}</p>}
      {loading && <p className="mt-2 text-xs text-muted-foreground">Loading…</p>}

      {foreign.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          Defined by hand in models.json (read-only here):
          {foreign.map((p) => (
            <Badge key={p.id} variant="outline" className="h-5 font-mono text-[10px]">
              {p.id}
            </Badge>
          ))}
        </div>
      )}

      <div className="mt-3 flex flex-col gap-3">
        {drafts.map((d, pi) => (
          <div key={pi} className="rounded-md border p-3" data-testid={`custom-provider-${pi}`}>
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="text-[11px] text-muted-foreground">
                Server id (becomes the model prefix)
                <Input
                  value={d.id}
                  placeholder="hpc-vllm"
                  className="mt-1 h-8 font-mono text-xs"
                  aria-label={`Server ${pi + 1} id`}
                  onChange={(e) => edit(pi, { id: e.target.value })}
                />
              </label>
              <label className="text-[11px] text-muted-foreground">
                Display name
                <Input
                  value={d.name}
                  placeholder="Lab vLLM"
                  className="mt-1 h-8 text-xs"
                  aria-label={`Server ${pi + 1} name`}
                  onChange={(e) => edit(pi, { name: e.target.value })}
                />
              </label>
              <label className="text-[11px] text-muted-foreground">
                Base URL
                <Input
                  value={d.baseUrl}
                  placeholder="http://gpu-node:8000/v1"
                  className="mt-1 h-8 font-mono text-xs"
                  aria-label={`Server ${pi + 1} base URL`}
                  onChange={(e) => edit(pi, { baseUrl: e.target.value })}
                />
              </label>
              <label className="text-[11px] text-muted-foreground">
                API
                <select
                  className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-xs"
                  aria-label={`Server ${pi + 1} API`}
                  value={d.api}
                  onChange={(e) => edit(pi, { api: e.target.value as CustomModelApi })}
                >
                  {CUSTOM_MODEL_APIS.map((api) => (
                    <option key={api} value={api}>
                      {api}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-[11px] text-muted-foreground sm:col-span-2">
                API key (literal, <code>$ENV_VAR</code>, or empty for a keyless server)
                <Input
                  value={d.apiKey}
                  type={d.apiKey && !d.apiKey.startsWith("$") ? "password" : "text"}
                  autoComplete="off"
                  placeholder={d.savedKeyMask ? `Saved key ${d.savedKeyMask} — leave blank to keep it` : "$LAB_VLLM_KEY"}
                  className="mt-1 h-8 font-mono text-xs"
                  aria-label={`Server ${pi + 1} API key`}
                  onChange={(e) => edit(pi, { apiKey: e.target.value })}
                />
                {d.savedKeyMask && !d.apiKey && (
                  <button
                    type="button"
                    className="mt-1 underline decoration-dotted"
                    onClick={() => edit(pi, { savedKeyMask: undefined })}
                  >
                    Remove saved key
                  </button>
                )}
              </label>
            </div>

            <ul className="mt-3 flex flex-col gap-2" aria-label={`Server ${pi + 1} models`}>
              {d.models.map((m, mi) => (
                <li key={mi} className="rounded-md border border-dashed p-2">
                  <div className="grid gap-2 sm:grid-cols-2">
                    <label className="text-[11px] text-muted-foreground">
                      Model id
                      <Input value={m.id} placeholder="llama-3.3-70b" className="mt-1 h-7 font-mono text-[11px]" aria-label={`Server ${pi + 1} model ${mi + 1} id`} onChange={(e) => editModel(pi, mi, { id: e.target.value })} />
                    </label>
                    <label className="text-[11px] text-muted-foreground">
                      Display name
                      <Input value={m.name} className="mt-1 h-7 text-[11px]" aria-label={`Server ${pi + 1} model ${mi + 1} name`} onChange={(e) => editModel(pi, mi, { name: e.target.value })} />
                    </label>
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
                    <label className="text-[11px] text-muted-foreground">
                      Context
                      <Input value={m.contextWindow} inputMode="numeric" placeholder="128000" className="mt-1 h-7 text-[11px]" aria-label={`Server ${pi + 1} model ${mi + 1} context`} onChange={(e) => editModel(pi, mi, { contextWindow: e.target.value })} />
                    </label>
                    <label className="text-[11px] text-muted-foreground">
                      Max output
                      <Input value={m.maxTokens} inputMode="numeric" placeholder="16384" className="mt-1 h-7 text-[11px]" aria-label={`Server ${pi + 1} model ${mi + 1} max tokens`} onChange={(e) => editModel(pi, mi, { maxTokens: e.target.value })} />
                    </label>
                    <label className="text-[11px] text-muted-foreground">
                      $/M input
                      <Input value={m.costInput} inputMode="decimal" placeholder="0" className="mt-1 h-7 text-[11px]" aria-label={`Server ${pi + 1} model ${mi + 1} input cost`} onChange={(e) => editModel(pi, mi, { costInput: e.target.value })} />
                    </label>
                    <label className="text-[11px] text-muted-foreground">
                      $/M output
                      <Input value={m.costOutput} inputMode="decimal" placeholder="0" className="mt-1 h-7 text-[11px]" aria-label={`Server ${pi + 1} model ${mi + 1} output cost`} onChange={(e) => editModel(pi, mi, { costOutput: e.target.value })} />
                    </label>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-4 text-[11px] text-muted-foreground">
                    <label className="flex items-center gap-2">
                      <Switch checked={m.reasoning} aria-label={`Server ${pi + 1} model ${mi + 1} reasoning`} onCheckedChange={(v) => editModel(pi, mi, { reasoning: v })} />
                      Reasoning model
                    </label>
                    <label className="flex items-center gap-2">
                      <Switch checked={m.image} aria-label={`Server ${pi + 1} model ${mi + 1} images`} onCheckedChange={(v) => editModel(pi, mi, { image: v })} />
                      Accepts images
                    </label>
                    <Button type="button" size="sm" variant="ghost" className="ml-auto h-7 text-[11px]" aria-label={`Remove server ${pi + 1} model ${mi + 1}`} onClick={() => edit(pi, { models: d.models.filter((_, j) => j !== mi) })}>
                      <Trash2Icon className="size-3.5" />
                      Remove model
                    </Button>
                  </div>
                  <details className="mt-2">
                    <summary className="cursor-pointer text-[11px] text-muted-foreground">Thinking levels</summary>
                    <div className="mt-2 space-y-2 rounded-md border border-dashed p-2">
                      <label className="block text-[11px] text-muted-foreground">
                        Level mapping
                        <textarea
                          value={m.thinkingMap}
                          rows={3}
                          spellCheck={false}
                          placeholder={"xhigh=max\nmax=max"}
                          aria-label={`Server ${pi + 1} model ${mi + 1} thinking level map`}
                          className="mt-1 w-full rounded-md border bg-transparent px-2 py-1 font-mono text-[11px]"
                          onChange={(e) => editModel(pi, mi, { thinkingMap: e.target.value })}
                        />
                      </label>
                      <p className="text-[10px] text-muted-foreground">
                        One <code className="font-mono">level=effort</code> per line, sent to the provider as-is. A model also
                        has to name <code className="font-mono">xhigh</code> or <code className="font-mono">max</code> here
                        before Pi will offer those levels at all.
                      </p>
                      <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
                        <Switch checked={m.adaptiveThinking} aria-label={`Server ${pi + 1} model ${mi + 1} adaptive thinking`} onCheckedChange={(v) => editModel(pi, mi, { adaptiveThinking: v })} />
                        Adaptive thinking (effort instead of token budget)
                      </label>
                      <p className="text-[10px] text-muted-foreground">
                        Pi&apos;s budget path folds <code className="font-mono">xhigh</code> and{" "}
                        <code className="font-mono">max</code> into <code className="font-mono">high</code>; this switch is
                        what makes either level reach the server.
                      </p>
                    </div>
                  </details>
                </li>
              ))}
            </ul>
            <div className="mt-2 flex items-center gap-2">
              <Button type="button" size="sm" variant="ghost" className="h-7 text-[11px]" onClick={() => edit(pi, { models: [...d.models, emptyModel()] })}>
                <PlusIcon className="size-3.5" />
                Add model
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 text-[11px]"
                disabled={!d.baseUrl.trim() || discovering[pi] === true}
                aria-label={`Fetch models from server ${pi + 1}`}
                onClick={() => void discover(pi)}
              >
                {discovering[pi] ? <Loader2Icon className="size-3.5 animate-spin" /> : <RefreshCwIcon className="size-3.5" />}
                {discovering[pi] ? "Fetching…" : "Fetch models"}
              </Button>
              {configured[d.id] === false && (
                <Badge variant="outline" className="h-5 text-[10px] text-amber-600">
                  credentials unresolved
                </Badge>
              )}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="ml-auto h-7 text-[11px] text-destructive"
                aria-label={`Remove server ${pi + 1}`}
                onClick={() => {
                  setDrafts((ds) => ds.filter((_, i) => i !== pi));
                  setDirty(true);
                }}
              >
                <Trash2Icon className="size-3.5" />
                Remove server
              </Button>
            </div>
            {discoverError[pi] ? (
              <p role="alert" className="mt-1.5 text-[11px] text-destructive">
                {discoverError[pi]}
              </p>
            ) : null}
          </div>
        ))}
      </div>

      {(drafts.length > 0 || dirty) && (
        <div className="mt-3 flex items-center gap-2">
          <Button type="button" size="sm" className="h-8 text-xs" disabled={!canSave} onClick={() => void save()}>
            {saving && <Loader2Icon className="size-3.5 animate-spin" />}
            Save servers
          </Button>
          <Button type="button" size="sm" variant="ghost" className="h-8 text-xs" disabled={saving} onClick={() => void load()}>
            Discard changes
          </Button>
        </div>
      )}
    </section>
  );
}
