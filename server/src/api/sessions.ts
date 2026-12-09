/**
 * Session lifecycle + the streaming run endpoint.
 *
 * Replaces ADK's /apps/.../sessions + /run_sse. Each session is a Pi JSONL
 * conversation; `/sessions/:id/run` streams the agent's events as SSE using the
 * compact client schema from agent/events.ts, then emits a terminal `cost`
 * frame sourced from Pi's per-session usage accounting.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { activePaths, getProject, touchProject } from "../projects.ts";
import { corsResponseHeaders } from "../cors.ts";
import { currentProjectId } from "../scope.ts";
import { contextUsageForClient } from "../agent/events.ts";
import { setFusionConfig } from "../agent/fusion-bridge.ts";
import {
  cancelInterviewsForSession,
  pendingInterviewFor,
  resolveInterview,
  validateAnswer,
  type InterviewAnswer,
} from "../agent/interview.ts";
import {
  setSessionComputeOptions,
  setSessionComputeTarget,
  type SessionComputeOptions,
} from "../agent/modal-tool.ts";
import {
  cancelPermissionsForSession,
  pendingPermissionFor,
  resolvePermission,
} from "../agent/permissions.ts";
import {
  assertModelAuthentication,
  ModelAuthenticationError,
  modelReference,
  resolveModel,
} from "../agent/models.ts";
import { parseRunImages } from "../agent/prompt-images.ts";
import { expandLeadingCommand } from "../agent/prompt-expansion.ts";
import { expandableTemplates } from "../agent/prompts.ts";
import { globalSkillRoot, listProjectSkills, projectSkillRoot } from "../agent/skills.ts";
import { schedulerSessionId } from "../agent/scheduler-state.ts";
import { readNotebookEntries } from "../agent/notebook-store.ts";
import { withNotebookArtifactHealth } from "../agent/notebook-artifacts.ts";
import { withNotebookPlanHistory } from "../agent/notebook-research.ts";
import { notebookToMarkdown } from "../agent/notebook-export.ts";
import { snapshotChat } from "../agent/chat-snapshot.ts";
import { buildNotebookZip } from "../agent/notebook-zip.ts";
import {
  normalizeNotebookAnnotations,
  readNotebookAnnotations,
  writeNotebookAnnotations,
} from "../agent/notebook-annotations.ts";
import { MethodsDraftError, runMethodsDraft } from "../agent/methods-draft.ts";
import { runBroker, type RunHandle } from "../agent/run-broker.ts";
import { deferSessionMessages } from "../agent/session-message-gate.ts";
import {
  claimRun,
  executeRun,
  isRunClaimed,
  openRun,
  snapshot,
  type OpenedRun,
} from "../agent/run-pipeline.ts";
import { SandboxError } from "../sandbox-fs.ts";
import {
  findSessionFile,
  toNotebook,
  toShellScript,
} from "../agent/session-export.ts";
import { toHistory } from "../agent/session-history.ts";
import {
  createSession,
  getModelRegistry,
  getModelRuntime,
  getSession,
  listSessions,
} from "../agent/session-registry.ts";
import { parseThinkingLevel } from "../agent/thinking.ts";
import { compactionOverrideFor, readCompactionSettings, validateCompactionPatch, writeCompactionSettings } from "../agent/compaction-settings.ts";
import {
  isCompactionCommandName,
  parseCompactionCommand,
  resolveAutocompactValue,
  type CompactionCommand,
} from "../../../web/src/lib/compaction-commands.ts";
import { readRetrySettings } from "../agent/retry-settings.ts";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
  emptySnapshot,
  isBudgetExceeded,
  recordRun,
  sessionCostSummary,
  snapshotDelta,
} from "../cost/ledger.ts";
import { EMPTY_SPEED, sessionSpeed } from "../cost/tokens-per-second.ts";
import {
  billingCountsTowardBudget,
  billingForModel,
  type BillingContext,
} from "../cost/billing.ts";

interface RunBody {
  message?: string;
  model?: string;
  thinkingLevel?: string;
  /** Full OpenRouter Fusion request body for a "fusion/<id>" model selection. */
  fusionConfig?: Record<string, unknown>;
  /** Default Modal compute instance id for `modal_run` this run ("local" / unset = none). */
  computeTarget?: string;
  /** Optional defaults attached to the selected Modal target. */
  computeOptions?: SessionComputeOptions;
  /** Inline image attachments (base64 + mime type); ride the user message as image blocks. */
  images?: unknown;
}

/**
 * Expand a leading `/skill:name args` or `/template args` from disk (project
 * entries win), so a just-installed skill or just-edited template works
 * without a session reload. Returns the text unchanged when it is not a command.
 */
function expandChatCommand(paths: ReturnType<typeof activePaths>, text: string): string {
  if (!text.startsWith("/")) return text;
  const skills = new Map<string, { name: string; filePath: string; baseDir: string }>();
  for (const root of [globalSkillRoot(), projectSkillRoot(paths)]) {
    for (const skill of listProjectSkills(root)) skills.set(skill.name, skill);
  }
  return expandLeadingCommand(text, {
    skills: [...skills.values()],
    templates: expandableTemplates(paths),
  }).text;
}

/**
 * Execute an action-shaped chat command (`/compact`, `/autocompact`) without
 * calling the model.
 *
 * Takes the whole parsed command rather than the raw text so the browser and
 * this route cannot drift on what counts as a valid argument.
 */
async function runKadyCommand(
  command: CompactionCommand,
  session: AgentSession,
  sessionId: string,
  paths: ReturnType<typeof activePaths>,
): Promise<{ status: 200 | 400 | 402 | 409 | 502; body: Record<string, unknown> }> {
  if (command.kind === "compact") {
    const outcome = await runManualCompaction(session, sessionId, command.instructions);
    return { status: outcome.status, body: { ...outcome.body, command: "compact" } };
  }

  const window = session.model?.contextWindow ?? 0;
  let value = command.value;
  let resolvedFromPercent: number | null = null;
  if (value !== null && command.unit === "percent") {
    resolvedFromPercent = value;
    const resolved = resolveAutocompactValue({ ...command, value }, window);
    if (resolved === null) {
      // Writing 0 would clamp to MIN_REPLY_HEADROOM and compact every turn.
      return {
        status: 400,
        body: {
          detail:
            "This session's model context window is unknown, so a percentage cannot be resolved. Use a token count instead.",
          reason: "no_context_window",
        },
      };
    }
    value = resolved;
  }
  // The switch is part of the setting, not a separate step: writing a trigger
  // while `enabled` stayed false would leave Settings showing "off" beside a
  // number that looks live, and clearing the trigger the user just set by
  // hand would read as "off" while the legacy reserve below still compacted.
  const patch = value === null ? { autoCompactWindow: null, enabled: false } : { autoCompactWindow: value, enabled: true };
  const invalid = validateCompactionPatch(patch);
  if (invalid) {
    return { status: 400, body: { detail: invalid, reason: "invalid_value" } };
  }
  const written = writeCompactionSettings(paths, patch);
  if (!written) {
    return {
      status: 409,
      body: {
        detail: "The project settings file could not be read, so it was left untouched.",
        reason: "settings_unreadable",
      },
    };
  }
  // The trigger reaches live sessions through the run route's per-run
  // override, so nothing else has to be pushed here.
  return {
    status: 200,
    body: {
      ok: true,
      command: "autocompact",
      autoCompactWindow: written.autoCompactWindow,
      enabled: written.enabled,
      // A percentage was resolved against this session's model; Settings shows
      // one absolute number applied to every model, so say which one it now is.
      ...(resolvedFromPercent !== null && value !== null
        ? { resolvedFromPercent, resolvedWindow: window }
        : {}),
    },
  };
}

/**
 * Compact a session now, outside any run, and ledger the summary call.
 *
 * Shared by `POST /sessions/:id/compact` (the scissors button) and the
 * `/compact` chat command, so both paths claim the session, check the budget
 * and record the cost identically. Returns an HTTP status alongside the body
 * rather than touching `reply`, because one caller is a route and the other is
 * a command branch inside the run route.
 */
async function runManualCompaction(
  session: AgentSession,
  sessionId: string,
  rawInstructions: unknown,
): Promise<{ status: 200 | 402 | 409 | 502; body: Record<string, unknown> }> {
  const projectId = currentProjectId();
  // Claim before billing/auth awaits, just like a chat run. Pi's compact()
  // aborts existing work, so a second compaction must never enter it.
  const claim = session.isStreaming || session.isCompacting
    ? null
    : claimRun(projectId, sessionId);
  if (!claim) {
    return {
      status: 409,
      body: { detail: "Wait for the current run to finish before compacting", reason: "streaming" },
    };
  }
  const resumeMessages = deferSessionMessages(session, projectId);
  try {
    const instructions =
      typeof rawInstructions === "string" ? rawInstructions.slice(0, 2_000) : undefined;
    const billing = session.model
      ? await billingForModel(session.model, getModelRuntime())
      : { provider: "unknown", authType: "none" as const, billingMode: "payg" as const };
    const budget = isBudgetExceeded(projectId);
    if (billingCountsTowardBudget(billing) && budget.exceeded) {
      return {
        status: 402,
        body: {
          detail:
            `Project spend limit reached ($${budget.totalUsd.toFixed(2)} / ` +
            `$${(budget.limitUsd ?? 0).toFixed(2)}). Raise the limit in project settings.`,
          reason: "budget",
        },
      };
    }
    const before = snapshot(session);
    let result: Awaited<ReturnType<typeof session.compact>>;
    try {
      result = await session.compact(instructions);
    } catch (err) {
      const message = (err as Error).message;
      // Pi refuses when every message fits inside `keepRecentTokens`; that
      // is a normal state, not a failure.
      if (/nothing to compact/i.test(message)) {
        return {
          status: 409,
          body: {
            detail:
              "Nothing to compact yet: the whole conversation still fits inside the recent-context window.",
            reason: "too_small",
          },
        };
      }
      return { status: 502, body: { detail: `Compaction failed: ${message}` } };
    }
    const entry = recordRun({
      sessionId,
      projectId,
      model: session.model ? modelReference(session.model) : "unknown",
      role: "agent",
      before: emptySnapshot(),
      after: snapshotDelta(before, snapshot(session)),
      billing,
    });
    return {
      status: 200,
      body: {
        ok: true,
        tokensBefore: result.tokensBefore,
        estimatedTokensAfter: result.estimatedTokensAfter ?? null,
        costUsd: entry?.costUsd ?? 0,
        billingMode: billing.billingMode,
        contextUsage: contextUsageForClient(session) ?? null,
      },
    };
  } finally {
    claim.release();
    resumeMessages();
  }
}

/**
 * Hand this session's compaction trigger to Pi for the coming run.
 *
 * The stored `autoCompactWindow` is a token count ("compact once we reach
 * 400K"); Pi's trigger is `tokens > window - reserveTokens`, so the two are
 * related by the model's window, which the run may have just changed. A
 * session-scoped override is used rather than a file write because the file is
 * shared by every tab and every child process.
 *
 * Children are separate processes and cannot see overrides, so the same
 * numbers also reach them through `compaction.modelOverrides` — written at
 * subagent launch, in `subagent-control.ts`, from the same `reserveForWindow`.
 */
function applyCompactionTrigger(session: AgentSession, paths: ReturnType<typeof activePaths>): void {
  const settings = readCompactionSettings(paths);
  session.settingsManager?.applyOverrides({
    compaction: compactionOverrideFor(settings, session.model?.contextWindow),
  });
}

/**
 * Hand this project's retry policy to the session before the run.
 *
 * Pi re-reads `sandbox/.pi/settings.json` only in its constructor, and the
 * card writes the file from a different request, so an already-open chat
 * would otherwise keep retrying under the policy it started with. Same
 * reasoning as the compaction trigger above: a session-scoped override, not a
 * file write.
 */
function applyRetrySettings(session: AgentSession, paths: ReturnType<typeof activePaths>): void {
  const retry = readRetrySettings(paths);
  // Best-effort: a real AgentSession always has a settingsManager, but this is
  // a push of a saved preference, not part of accepting the run — a session
  // that somehow lacks it keeps Pi's defaults rather than failing the request.
  session.settingsManager?.applyOverrides({
    retry: {
      enabled: retry.enabled,
      maxRetries: retry.maxRetries,
      baseDelayMs: retry.baseDelayMs,
      maxAgentDelayMs: retry.maxAgentDelayMs,
    },
  });
}

/**
 * Where this session will compact, in tokens.
 *
 * Read back from the settings Pi actually resolved rather than recomputed:
 * the route applies the project trigger just before the run, and a session
 * without one keeps whatever Pi's own default resolves to.
 */
function compactAtFor(session: AgentSession): number | null {
  const window = session.model?.contextWindow;
  if (!window || window <= 0) return null;
  const settings = session.settingsManager.getCompactionSettings(session.model ?? undefined);
  if (!settings.enabled || !settings.reserveTokens) return null;
  return Math.max(0, window - settings.reserveTokens);
}

/** Attach one HTTP response to a broker-owned run. Closing the response only
 * removes this observer; the run itself remains owned by the broker. */
function streamRun(
  req: FastifyRequest,
  reply: FastifyReply,
  handle: RunHandle,
  after = 0,
): void {
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    ...corsResponseHeaders(req.headers.origin),
  });

  let unsubscribe = () => {};
  const detach = () => unsubscribe();
  raw.on("close", detach);
  unsubscribe = handle.subscribe({
    after,
    onFrame(frame) {
      if (!raw.writableEnded && !raw.destroyed) {
        raw.write(`data: ${JSON.stringify(frame)}\n\n`);
      }
    },
    onComplete() {
      if (!raw.writableEnded && !raw.destroyed) raw.end();
    },
  });
  // The socket may have closed while a completed handle replayed
  // synchronously, before `unsubscribe` received its real function.
  if (raw.destroyed) unsubscribe();
}

export async function registerSessionRoutes(app: FastifyInstance): Promise<void> {
  app.post("/sessions", async () => {
    const session = await createSession(currentProjectId(), activePaths());
    return { id: session.sessionId, sessionFile: session.sessionFile };
  });

  app.get("/sessions", async () => {
    const paths = activePaths();
    const infos = await listSessions(paths);
    // Kady-owned resident sessions (the scheduler host) are not chats.
    const hidden = schedulerSessionId(paths);
    return infos.filter((i) => i.id !== hidden).map((i) => ({
      id: i.id,
      name: i.name ?? null,
      created: i.created,
      modified: i.modified,
      messageCount: i.messageCount,
      firstMessage: i.firstMessage,
    }));
  });

  // Whether closing the app would interrupt work. The desktop shell asks this
  // before quitting so the confirm dialog can name what is at stake; a plain
  // "are you sure" would train users to click through it.
  app.get("/runtime-status", async () => {
    const paths = activePaths();
    const infos = await listSessions(paths);
    const hidden = schedulerSessionId(paths);
    const running = infos
      .filter((i) => i.id !== hidden && isRunClaimed(paths.id, i.id))
      .map((i) => ({ id: i.id, name: i.name ?? null }));
    return { runningSessions: running.length, sessions: running };
  });

  // Full transcript of a stored session, replayed as client frames so the UI
  // can rebuild a past chat after a reload ("reopen session").
  app.get<{ Params: { id: string } }>("/sessions/:id/history", async (req, reply) => {
    try {
      const paths = activePaths();
      const file = findSessionFile(paths, req.params.id);
      if (!file) {
        reply.code(404);
        return { detail: "No such session" };
      }
      const session = await getSession(currentProjectId(), paths, req.params.id);
      return {
        messages: toHistory(file, paths.sandbox),
        contextUsage: session ? contextUsageForClient(session) ?? null : null,
      };
    } catch (err) {
      reply.code(400);
      return { detail: (err as Error).message };
    }
  });

  app.get<{ Params: { id: string } }>("/sessions/:id/costs", async (req, reply) => {
    try {
      const summary = sessionCostSummary(req.params.id, currentProjectId());
      // The ledger has no timing — `costs.jsonl` stores one row per finished
      // run, with tokens but no duration — so the output-rate summary has to
      // read the session log. Kept out of `sessionCostSummary` itself because
      // the budget checks call that on every admission and must stay cheap; a
      // 3 MB log parses in ~25 ms, which is fine once per hover.
      const file = findSessionFile(activePaths(), req.params.id);
      return { ...summary, speed: file ? sessionSpeed(file) : EMPTY_SPEED };
    } catch (err) {
      reply.code(400);
      return { detail: (err as Error).message };
    }
  });

  app.get<{ Params: { id: string } }>("/sessions/:id/notebook", async (req, reply) => {
    try {
      reply.header("Cache-Control", "no-store");
      const projectId = currentProjectId();
      return { entries: withNotebookPlanHistory(await withNotebookArtifactHealth(readNotebookEntries(req.params.id, projectId), projectId), projectId, req.params.id) };
    } catch (exc) {
      reply.code(400);
      return { detail: (exc as Error).message };
    }
  });

  app.get<{ Params: { id: string }; Querystring: { format?: string } }>(
    "/sessions/:id/notebook/export",
    async (req, reply) => {
      const format = req.query.format ?? "md";
      if (format !== "md" && format !== "json" && format !== "zip") {
        reply.code(400);
        return { detail: "format must be md, json, or zip (PDF is exported client-side)" };
      }
      try {
        const projectId = currentProjectId();
        const entries = withNotebookPlanHistory(await withNotebookArtifactHealth(readNotebookEntries(req.params.id, projectId), projectId), projectId, req.params.id);
        reply.header("Cache-Control", "no-store");
        const projectName = getProject(projectId)?.name ?? projectId;
        // Pins, comments and standalone notes live in a sidecar. Leaving them
        // out made every export silently drop the user's own layer.
        const { doc: annotationsDoc } = readNotebookAnnotations(req.params.id, projectId);
        const annotations = annotationsDoc.annotations;
        const attachment = (ext: string) =>
          reply.header(
            "Content-Disposition",
            `attachment; filename="lab-notebook-${req.params.id}.${ext}"`,
          );
        if (format === "json") {
          reply.header("Content-Type", "application/json; charset=utf-8");
          attachment("json");
          return { sessionId: req.params.id, projectName, entries, annotations };
        }
        if (format === "zip") {
          const { buffer } = buildNotebookZip(entries, {
            sessionId: req.params.id,
            projectName,
            sandboxRoot: activePaths().sandbox,
            annotations,
          });
          reply.type("application/zip");
          attachment("zip");
          return buffer;
        }
        const md = notebookToMarkdown(entries, {
          sessionId: req.params.id,
          projectName,
          annotations,
        });
        reply.header("Content-Type", "text/markdown; charset=utf-8");
        attachment("md");
        return md;
      } catch (exc) {
        reply.code(400);
        return { detail: (exc as Error).message };
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    "/sessions/:id/notebook/annotations",
    async (req, reply) => {
      try {
        reply.header("Cache-Control", "no-store");
        const { doc, mtime, etag } = readNotebookAnnotations(req.params.id, currentProjectId());
        if (mtime) reply.header("Last-Modified", mtime.toUTCString());
        if (etag) reply.header("ETag", etag);
        return doc;
      } catch (err) {
        if (err instanceof SandboxError) {
          reply.code(err.statusCode);
          return { detail: err.message };
        }
        throw err;
      }
    },
  );

  app.put<{ Params: { id: string }; Body: unknown }>(
    "/sessions/:id/notebook/annotations",
    async (req, reply) => {
      try {
        const projectId = currentProjectId();
        const { mtime, etag } = readNotebookAnnotations(req.params.id, projectId);
        const ifMatch = req.headers["if-match"] ? String(req.headers["if-match"]) : null;
        const ifUnmodifiedSince = req.headers["if-unmodified-since"];
        if (ifMatch) {
          // Exact check. The Last-Modified fallback below can only compare
          // whole seconds, so a same-second edit would slip through it.
          if (ifMatch === "*" ? !etag : ifMatch !== etag) {
            reply.code(412);
            return { detail: "Sidecar modified; re-read and retry" };
          }
        } else if (ifUnmodifiedSince && mtime) {
          const since = new Date(String(ifUnmodifiedSince)).getTime();
          if (
            !Number.isNaN(since) &&
            Math.floor(mtime.getTime() / 1000) > Math.floor(since / 1000)
          ) {
            reply.code(412);
            return { detail: "Sidecar modified; re-read and retry" };
          }
        }
        const doc = normalizeNotebookAnnotations(req.body);
        const saved = writeNotebookAnnotations(req.params.id, doc, projectId);
        touchProject(projectId);
        reply.header("Last-Modified", saved.mtime.toUTCString());
        if (saved.etag) reply.header("ETag", saved.etag);
        return { saved: req.params.id, count: doc.annotations.length };
      } catch (err) {
        if (err instanceof SandboxError) {
          reply.code(err.statusCode);
          return { detail: err.message };
        }
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { model?: string } | null }>(
    "/sessions/:id/notebook/methods-draft",
    async (req, reply) => {
      try {
        return await runMethodsDraft(req.params.id, currentProjectId(), {
          model: req.body?.model,
        });
      } catch (err) {
        if (err instanceof MethodsDraftError) {
          reply.code(err.status);
          return err.status === 402
            ? { detail: "budget-exceeded", message: err.message }
            : { detail: "methods-draft-failed", message: err.message };
        }
        throw err;
      }
    },
  );

  // Compact snapshot of a chat for another chat to reference (composer + →
  // Research → Chats). POST because it writes into the project sandbox.
  app.post<{ Params: { id: string }; Body: { title?: unknown } }>(
    "/sessions/:id/snapshot",
    async (req, reply) => {
      try {
        const title = typeof req.body?.title === "string" ? req.body.title.slice(0, 500) : undefined;
        const snapshot = snapshotChat(activePaths(), req.params.id, { title });
        if (!snapshot) {
          reply.code(404);
          return { detail: "No such session" };
        }
        return snapshot;
      } catch (err) {
        reply.code(400);
        return { detail: (err as Error).message };
      }
    },
  );

  // Reproducibility export: a runnable shell script (?format=sh) or a markdown
  // lab notebook (?format=md) reconstructed from the Pi session log.
  app.get<{ Params: { id: string }; Querystring: { format?: string } }>(
    "/sessions/:id/export",
    async (req, reply) => {
      try {
        const format = req.query.format === "md" ? "md" : "sh";
        const paths = activePaths();
        const file = findSessionFile(paths, req.params.id);
        if (!file) {
          reply.code(404);
          return { detail: "No such session" };
        }
        const body =
          format === "md"
            ? toNotebook(file, req.params.id, paths.sandbox)
            : toShellScript(file, req.params.id, paths.sandbox);
        const ext = format === "md" ? "md" : "sh";
        reply.type(format === "md" ? "text/markdown" : "text/x-shellscript");
        reply.header(
          "Content-Disposition",
          `attachment; filename="session-${req.params.id}.${ext}"`,
        );
        return body;
      } catch (err) {
        reply.code(400);
        return { detail: (err as Error).message };
      }
    },
  );

  // The interview tool blocks its run until the user answers here (or the
  // form is dismissed). 404 = nothing waiting (answered, timed out, aborted);
  // 400 = fixable submission problem — the pending interview is NOT consumed,
  // so the form can correct and resubmit.
  app.post<{ Params: { id: string; toolCallId: string }; Body: InterviewAnswer }>(
    "/sessions/:id/interview/:toolCallId",
    async (req, reply) => {
      const body = (req.body ?? {}) as { cancelled?: boolean; responses?: unknown };
      const answer = (
        body.cancelled ? { cancelled: true } : { responses: body.responses ?? [] }
      ) as InterviewAnswer;
      const invalid = validateAnswer(answer);
      if (invalid) {
        reply.code(400);
        return { detail: invalid };
      }
      const ok = resolveInterview(
        currentProjectId(),
        req.params.id,
        req.params.toolCallId,
        answer,
      );
      if (!ok) {
        reply.code(404);
        return { detail: "No pending interview for this tool call" };
      }
      return { ok: true };
    },
  );

  // Data-guard permission decisions (destructive shell commands).
  app.post<{ Params: { id: string; requestId: string }; Body: { allow?: unknown } }>(
    "/sessions/:id/permissions/:requestId",
    async (req, reply) => {
      const allow = req.body?.allow;
      if (typeof allow !== "boolean") {
        reply.code(400);
        return { detail: "allow must be a boolean" };
      }
      const ok = resolvePermission(currentProjectId(), req.params.id, req.params.requestId, allow);
      if (!ok) {
        reply.code(404);
        return { detail: "No pending permission request for this id" };
      }
      return { ok: true };
    },
  );

  app.get<{ Params: { id: string } }>("/sessions/:id/permissions", async (req) => {
    return { pending: pendingPermissionFor(currentProjectId(), req.params.id) };
  });

  // Pending interview for a session (lets a reconnecting UI re-render the form).
  app.get<{ Params: { id: string } }>("/sessions/:id/interview", async (req) => {
    return { pending: pendingInterviewFor(currentProjectId(), req.params.id) };
  });

  // `?frames=0` returns metadata only (no replay buffer/baseline) so an idle
  // tab can poll cheaply for a run it did not start (system-initiated runs).
  app.get<{ Params: { id: string }; Querystring: { frames?: string } }>(
    "/sessions/:id/run/state",
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const includeFrames = req.query.frames !== "0";
      return runBroker.state(currentProjectId(), req.params.id, { includeFrames });
    },
  );

  app.get<{ Params: { id: string }; Querystring: { after?: string; runId?: string } }>(
    "/sessions/:id/run/events",
    async (req, reply) => {
      const rawAfter = req.query.after;
      const after = rawAfter === undefined ? 0 : Number(rawAfter);
      if (!Number.isSafeInteger(after) || after < 0) {
        reply.code(400);
        return { detail: "after must be a non-negative integer" };
      }
      const handle = runBroker.get(currentProjectId(), req.params.id);
      if (!handle) {
        reply.code(404);
        return { detail: "No retained run for this session" };
      }
      // A new system/user run can replace the retained handle after the client
      // reads /run/state. Sequence cursors belong to one run, never its successor.
      if (req.query.runId !== undefined && req.query.runId !== handle.runId) {
        reply.code(409);
        return { detail: "The retained run changed; refresh its state before reconnecting", runId: handle.runId };
      }
      streamRun(req, reply, handle, after);
    },
  );

  app.post<{ Params: { id: string } }>("/sessions/:id/abort", async (req) => {
    const projectId = currentProjectId();
    // Mark first so an abort racing with pre-prompt model setup prevents that
    // detached owner from entering prompt() after session.abort() returns.
    runBroker.get(projectId, req.params.id)?.requestAbort();
    // Release any interview blocking the turn before aborting: a form still
    // waiting on user input would otherwise keep the run alive.
    cancelInterviewsForSession(projectId, req.params.id);
    cancelPermissionsForSession(projectId, req.params.id);
    const session = await getSession(projectId, activePaths(), req.params.id);
    if (!session) return { ok: true, restored: [] };
    // Clear BEFORE abort so a pending steer can't be delivered into the
    // dying loop; the texts go back to the composer client-side.
    const cleared = session.clearQueue();
    await session.abort();
    return { ok: true, restored: [...cleared.steering, ...cleared.followUp] };
  });

  // Steering side-channel: queue a message into the LIVE run (delivered by Pi
  // after the current tool calls, before the next LLM call). Never creates a
  // run or an SSE stream — the /run stream carries the delivery + queue_update
  // frames. 409 reason "not_streaming" tells the client to fall back to a
  // normal run.
  app.post<{ Params: { id: string }; Body: { message?: string } }>(
    "/sessions/:id/steer",
    async (req, reply) => {
      const projectId = currentProjectId();
      const session = await getSession(projectId, activePaths(), req.params.id);
      if (!session) {
        reply.code(404);
        return { detail: "No such session" };
      }
      const message = req.body?.message;
      if (!message || !message.trim()) {
        reply.code(400);
        return { detail: "message is required" };
      }
      if (!session.isStreaming) {
        reply.code(409);
        return { detail: "No run in flight", reason: "not_streaming" };
      }
      // A steer extends a live run's spend past what the run-start check
      // gated, so re-check the cap here.
      const budget = isBudgetExceeded(projectId);
      const steeringBilling = session.model
        ? await billingForModel(session.model, getModelRuntime())
        : { provider: "unknown", authType: "none" as const, billingMode: "payg" as const };
      if (billingCountsTowardBudget(steeringBilling) && budget.exceeded) {
        reply.code(403);
        return {
          detail:
            `Project spend limit reached ($${budget.totalUsd.toFixed(2)} / ` +
            `$${(budget.limitUsd ?? 0).toFixed(2)}).`,
          reason: "budget",
        };
      }
      await session.steer(expandChatCommand(activePaths(), message));
      // The run can end between the guard and the queue write; a steer left
      // behind would silently deliver into the NEXT run, so pull it back out.
      if (!session.isStreaming) {
        const cleared = session.clearQueue();
        reply.code(409);
        return {
          detail: "Run ended before the message was delivered",
          reason: "not_streaming",
          // Hand every dropped message back so the client can restore them;
          // clearQueue also discards anything queued before this steer.
          restored: [...cleared.steering, ...cleared.followUp],
        };
      }
      return { ok: true, pending: [...session.getSteeringMessages()] };
    },
  );

  // Manual context compaction ("Compact now"). Runs outside a run: Pi's
  // compact() aborts any live turn first, so refuse while streaming instead.
  // The summary call's usage lands on the compaction entry and in
  // getSessionStats(), so the before/after delta is ledgered like a turn.
  app.post<{ Params: { id: string }; Body: { instructions?: string } }>(
    "/sessions/:id/compact",
    async (req, reply) => {
      const session = await getSession(currentProjectId(), activePaths(), req.params.id);
      if (!session) {
        reply.code(404);
        return { detail: "No such session" };
      }
      const result = await runManualCompaction(session, req.params.id, req.body?.instructions);
      reply.code(result.status);
      return result.body;
    },
  );

  // Follow-up side-channel: queue a message that Pi delivers once the live
  // run has no more tool calls or steering messages, still inside the same
  // run (same SSE stream, same ledger row). Unlike steering it may carry
  // images. Same 409/403 contract as /steer.
  app.post<{ Params: { id: string }; Body: { message?: string; images?: unknown } }>(
    "/sessions/:id/follow-up",
    async (req, reply) => {
      const projectId = currentProjectId();
      const session = await getSession(projectId, activePaths(), req.params.id);
      if (!session) {
        reply.code(404);
        return { detail: "No such session" };
      }
      const message = req.body?.message;
      if (!message || !message.trim()) {
        reply.code(400);
        return { detail: "message is required" };
      }
      const parsedImages = parseRunImages(req.body?.images);
      if ("error" in parsedImages) {
        reply.code(400);
        return { detail: parsedImages.error };
      }
      if (!session.isStreaming) {
        reply.code(409);
        return { detail: "No run in flight", reason: "not_streaming" };
      }
      const budget = isBudgetExceeded(projectId);
      const followUpBilling = session.model
        ? await billingForModel(session.model, getModelRuntime())
        : { provider: "unknown", authType: "none" as const, billingMode: "payg" as const };
      if (billingCountsTowardBudget(followUpBilling) && budget.exceeded) {
        reply.code(403);
        return {
          detail:
            `Project spend limit reached ($${budget.totalUsd.toFixed(2)} / ` +
            `$${(budget.limitUsd ?? 0).toFixed(2)}).`,
          reason: "budget",
        };
      }
      await session.followUp(
        expandChatCommand(activePaths(), message),
        parsedImages.images.length > 0 ? parsedImages.images : undefined,
      );
      if (!session.isStreaming) {
        const cleared = session.clearQueue();
        reply.code(409);
        return {
          detail: "Run ended before the message was delivered",
          reason: "not_streaming",
          restored: [...cleared.steering, ...cleared.followUp],
        };
      }
      return { ok: true, pending: [...session.getFollowUpMessages()] };
    },
  );

  app.post<{ Params: { id: string }; Body: RunBody }>(
    "/sessions/:id/run",
    async (req, reply) => {
      const projectId = currentProjectId();
      const paths = activePaths();
      const session = await getSession(projectId, paths, req.params.id);
      if (!session) {
        reply.code(404);
        return { detail: "No such session" };
      }
      // One run at a time per session. The frontend blocks sending while a tab
      // is streaming, so this is a guard against races/double-submits rather
      // than a normal path. (Pi's followUp queueing returns immediately, which
      // would orphan the SSE stream and abort the live turn — so we reject.)
      const sessionId = req.params.id;
      const retained = runBroker.get(projectId, sessionId);
      if (
        session.isStreaming ||
        isRunClaimed(projectId, sessionId) ||
        (retained && !retained.isComplete)
      ) {
        reply.code(409);
        // The client adopts the live run (usually an extension-initiated
        // system turn) and queues the message as a follow-up instead.
        return {
          detail: "Session is already streaming a response",
          reason: "streaming",
          runId: retained && !retained.isComplete ? retained.runId : null,
        };
      }

      const body = req.body ?? {};
      if (!body.message || !body.message.trim()) {
        reply.code(400);
        return { detail: "message is required" };
      }
      // Kady expands slash commands itself (see expandChatCommand) and tells Pi
      // not to, so composer-appended context never becomes `$ARGUMENTS`. A
      // leading `/command` Kady did not recognize is left for Pi to dispatch:
      // extension commands such as pi-subagents' `/subagents-watchdog status`
      // answer with a custom message (a notice card) instead of a model turn.
      const prompt = expandChatCommand(paths, body.message);
      const dispatchExtensionCommand = prompt === body.message && /^\/[a-z]/i.test(prompt);
      // Action commands never reach the model: `/compact` summarizes now and
      // `/autocompact` edits the project trigger. The browser composer
      // intercepts these before the request is made, so this branch exists for
      // API scripts and child agents driving the same endpoint — the answer is
      // a JSON result rather than an SSE stream, which those callers can read.
      const compactionCommand = parseCompactionCommand(prompt);
      if (compactionCommand) {
        const outcome = await runKadyCommand(compactionCommand, session, sessionId, paths);
        reply.code(outcome.status);
        return outcome.body;
      }
      // A reserved name that did not parse (bare `/autocompact`) is still ours:
      // letting it fall through as an extension command would have Pi answer
      // "unknown command" for something Kady owns.
      if (isCompactionCommandName(prompt)) {
        reply.code(400);
        return {
          detail: "Usage: /autocompact 400k · /autocompact 70% · /autocompact off",
          reason: "invalid_value",
        };
      }
      const parsedImages = parseRunImages(body.images);
      if ("error" in parsedImages) {
        reply.code(400);
        return { detail: parsedImages.error };
      }
      // This baseline remains valid through model/thinking setup because Pi
      // does not append conversation messages until prompt() starts.
      const historyFile = findSessionFile(paths, sessionId);
      const baseline = {
        messages: historyFile ? toHistory(historyFile, paths.sandbox) : [],
        contextUsage: contextUsageForClient(session) ?? null,
      };
      // Claim before the first awaited auth check so concurrent requests cannot
      // both pass the run guard. Preflight failures release the claim below.
      const claim = claimRun(projectId, session.sessionId);
      if (!claim) {
        reply.code(409);
        return { detail: "Session is already streaming a response" };
      }
      const isFusion = Boolean(body.model && body.model.startsWith("fusion/"));
      let requestedModel: ReturnType<typeof resolveModel>;
      let runBilling: BillingContext;
      try {
        requestedModel = body.model
          ? resolveModel(body.model, getModelRegistry(), body.fusionConfig)
          : session.model ?? resolveModel(undefined, getModelRegistry());
        await assertModelAuthentication(requestedModel, getModelRuntime());
        runBilling = await billingForModel(requestedModel, getModelRuntime());
      } catch (error) {
        claim.release();
        reply.code(error instanceof ModelAuthenticationError ? 401 : 400);
        return {
          detail:
            error instanceof Error ? error.message : "The selected model could not be prepared",
          reason:
            error instanceof ModelAuthenticationError ? "provider_not_connected" : "invalid_model",
        };
      }
      // For a Fusion run we disable Pi's local tools for the turn (see below).
      // Remember the real active set so we can restore it in cleanup; `null`
      // means "not a fusion run, nothing to restore".
      let savedToolNames: string[] | null = null;
      let opened: OpenedRun;
      try {
        opened = openRun(claim, {
          origin: "user",
          kind: "turn",
          prompt,
          images: parsedImages.images.map(({ data, mimeType }) => ({ data, mimeType })),
          baseline,
          session,
          // Lazy: the run is opened before the model is chosen, and the
          // trigger depends on that model's window.
          compactAt: () => compactAtFor(session),
          onCleanup: () => {
            if (savedToolNames !== null) {
              session.setActiveToolsByName(savedToolNames);
              savedToolNames = null;
            }
          },
        });
      } catch (err) {
        // openRun released the claim; without that the tab would stay
        // permanently 409-locked until the process restarts.
        reply.code(500);
        return { detail: (err as Error).message };
      }
      const { handle } = opened;
      try {
        // Stash this run's selected compute instance so the modal_run tool uses
        // it as the default when the agent doesn't name one ("local"/unset clears it).
        setSessionComputeTarget(projectId, session.sessionId, body.computeTarget ?? null);
        setSessionComputeOptions(
          projectId,
          session.sessionId,
          body.computeTarget ? body.computeOptions : null,
        );
        if (isFusion) {
          // Fusion is load-bearing for the spend cap: the cost-bearing Model
          // (priced from the panel sum) and the body-rewrite must be applied
          // together for THIS run. If resolution fails (e.g. catalogue priced
          // no panel model), do NOT swallow it and run at the prior model's
          // cost — abort, since the body would still be rewritten to fusion.
          try {
            await session.setModel(requestedModel);
            setFusionConfig(projectId, session.sessionId, body.fusionConfig ?? null);
            // Disable Pi's local agentic tools for this turn so OpenRouter Fusion
            // runs deterministically. Stripping `tools` from the wire body (in
            // fusion-bridge's before_provider_request) is NOT enough: Pi executes
            // any tool_call the model returns by name-matching against the live
            // tool registry (agent.state.tools / the loop's context.tools
            // snapshot), independent of what the HTTP body advertised. With the
            // registry non-empty, the model is still offered ls/read/etc. and any
            // returned tool_call still executes — so the agent keeps looping
            // instead of producing the single fused answer. setActiveToolsByName
            // is the supported API: it empties agent.state.tools (so the loop's
            // snapshot carries no tools and any stray tool_call resolves to "not
            // found") AND rebuilds the system prompt without tool guidelines.
            // Restored in cleanup so non-fusion runs keep all tools.
            savedToolNames = session.getActiveToolNames();
            session.setActiveToolsByName([]);
          } catch (err) {
            // Make sure no stale fusion config rewrites this run's body.
            // (The outer finally abandons the run and releases the claim.)
            setFusionConfig(projectId, session.sessionId, null);
            handle.publish({
              type: "error",
              message: `Fusion model could not be prepared: ${(err as Error).message}`,
            });
            reply.code(400);
            return {
              detail: `Fusion model could not be prepared: ${(err as Error).message}`,
            };
          }
        } else {
          // Non-fusion run: clear any fusion config so the extension passes the
          // payload through untouched.
          setFusionConfig(projectId, session.sessionId, null);
          if (body.model) {
            try {
              await session.setModel(requestedModel);
            } catch (err) {
              handle.publish({
                type: "error",
                message: `Model could not be selected: ${(err as Error).message}`,
              });
              reply.code(400);
              return {
                detail: `Model could not be selected: ${(err as Error).message}`,
              };
            }
          }
        }
        if (body.thinkingLevel !== undefined) {
          const level = parseThinkingLevel(body.thinkingLevel);
          if (level) session.setThinkingLevel(level);
          else req.log.warn({ thinkingLevel: body.thinkingLevel }, "ignoring invalid thinkingLevel");
        }

        // The trigger the user set is a token count, but Pi only knows
        // `reserveTokens` ("keep this much free"), so it is resolved against
        // the model this run will actually use. Applied per session, per run:
        // writing it to the shared file instead would make every other tab's
        // models compact at a point computed for this one.
        applyCompactionTrigger(session, paths);

        // A saved retry change must reach tabs that are already open: Pi reads
        // the settings file once, when the session is built.
        applyRetrySettings(session, paths);

        // Model selection can change the context window. Refresh the baseline
        // value and publish the configured model's usage before prompt().
        baseline.contextUsage = contextUsageForClient(session) ?? null;
        opened.publishContextUsage();

        // The detached task owns the Pi run and every finalizer. HTTP responses
        // below are observers only, so browser refresh/socket close cannot abort
        // or skip ledger/tool restoration. projectId/paths/sessionId are already
        // captured; no AsyncLocalStorage-backed project lookup occurs here.
        void executeRun(opened, {
          session,
          paths,
          billing: runBilling,
          budgetPolicy: "refuse",
          log: req.log,
          run: () =>
            session.prompt(prompt, {
              expandPromptTemplates: dispatchExtensionCommand,
              ...(parsedImages.images.length > 0 ? { images: parsedImages.images } : {}),
            }),
        });

        // POST /run remains an SSE endpoint, now subscribed to the same replay
        // buffer used by reconnecting GET /run/events clients.
        streamRun(req, reply, handle);
      } catch (err) {
        opened.abandon(err as Error);
        throw err;
      } finally {
        // Once handed off, the detached owner performs cleanup after Pi and
        // ledger finalization. Preparation failures still clean up here.
        opened.abandon();
      }
    },
  );
}
