"use client";

import { GaugeIcon, ScissorsIcon, SlidersHorizontalIcon } from "lucide-react";

import { InfoTooltip } from "@/components/ui/info-tooltip";
import { cn, formatCompactTokens } from "@/lib/utils";
import type { ContextUsage } from "@/lib/use-agent";
import { openSettings } from "@/lib/settings-nav";

export function ContextUsageIndicator({
  usage,
  onCompact,
  compactDisabled = false,
  compactBusy = false,
}: {
  usage: ContextUsage | null;
  /** When provided, a "Compact now" action sits next to the gauge. */
  onCompact?: () => void;
  /** True while a run streams (Pi's compact() would abort it). */
  compactDisabled?: boolean;
  /** True while a compaction is in flight; the button spins instead of firing twice. */
  compactBusy?: boolean;
}) {
  if (!usage) return null;

  const known = usage.tokens !== null && usage.percent !== null;
  const tokens = usage.tokens ?? 0;
  // Measured against the space the conversation can use, not the model's whole
  // window: with a trigger set, a run compacts at `compactAt`, so 38% of a 1M
  // window can already have compacted once.
  const usable = usage.compactAt ?? usage.contextWindow;
  const percent =
    usage.tokens !== null && usable > 0
      ? (usage.tokens / usable) * 100
      : (usage.percent ?? 0);
  const fill = Math.min(100, Math.max(0, percent));
  const critical = known && percent > 90;
  const warning = known && percent > 70;
  const value = known ? `${Math.round(percent)}%` : "?%";
  const ariaLabel = known
    ? `Model context ${percent.toFixed(1)} percent, ${tokens.toLocaleString()} of ${usable.toLocaleString()} usable tokens`
    : `Model context usage awaiting provider measurement, ${usable.toLocaleString()} token usable window`;

  const triggerNote =
    usage.compactAt !== undefined
      ? `Compacts at ${formatCompactTokens(usage.compactAt)} tokens.`
      : "Pi estimates how much of the selected model's context window this conversation currently uses.";

  const gauge = (
    <InfoTooltip
      content={
        <>
          <b>Model context</b>
          <br />
          {known
            ? `${formatCompactTokens(tokens)} of ${formatCompactTokens(usable)} usable tokens (${percent.toFixed(1)}%)`
            : `Awaiting provider measurement · ${formatCompactTokens(usable)} token usable window`}
          <br />
          {known
            ? triggerNote
            : "Available after the first model response and temporarily unavailable after compaction."}
        </>
      }
    >
      <span
        role="status"
        aria-label={ariaLabel}
        className={cn(
          "inline-flex h-7 shrink-0 cursor-help items-center gap-1.5 rounded-md px-2 font-mono text-[11px] tabular-nums text-muted-foreground",
          critical && "bg-destructive/10 text-destructive",
          warning && !critical && "bg-amber-500/10 text-amber-700 dark:text-amber-400",
        )}
      >
        <GaugeIcon className="size-3.5 shrink-0" aria-hidden />
        <span>{value}</span>
        <span className="h-1 w-6 overflow-hidden rounded-full bg-muted" aria-hidden>
          <span
            className={cn(
              "block h-full rounded-full transition-[width]",
              critical ? "bg-destructive" : warning ? "bg-amber-500" : "bg-primary",
            )}
            style={{ width: `${fill}%` }}
          />
        </span>
      </span>
    </InfoTooltip>
  );

  if (!onCompact) return gauge;
  return (
    <span className="inline-flex items-center gap-0.5">
      {gauge}
      <InfoTooltip
        content={
          <>
            <b>Compact now</b>
            <br />
            Summarize older messages to free context. Kady keeps a state block
            (plan, notebook entries, result ids, environment) ahead of the summary.
            {compactBusy
              ? " Compacting now…"
              : compactDisabled
                ? " Available once the current run finishes."
                : ""}
          </>
        }
      >
        <button
          type="button"
          onClick={onCompact}
          disabled={compactDisabled || compactBusy}
          aria-label="Compact context now"
          aria-busy={compactBusy}
          className="inline-flex h-7 items-center rounded-md px-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ScissorsIcon className={cn("size-3.5", compactBusy && "animate-pulse")} aria-hidden />
        </button>
      </InfoTooltip>
      <InfoTooltip
        content={
          <>
            <b>Compaction settings</b>
            <br />
            Automatic compaction and how much recent context it keeps, for every chat in this project.
          </>
        }
      >
        <button
          type="button"
          onClick={() => openSettings({ tab: "project", section: "context" })}
          aria-label="Compaction settings"
          className="inline-flex h-7 items-center rounded-md px-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <SlidersHorizontalIcon className="size-3.5" aria-hidden />
        </button>
      </InfoTooltip>
    </span>
  );
}
