import { EventEmitter } from 'events';
import { execSync, execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { GITHUB_REPO, runtimeSettings, getProjectById } from '../config';
import { getCorporateMode } from '../config/corporateMode';
import type { GateItemClassification, TestRequestRunRow } from '../db/types';
import { readRunTestOutcomes } from '../orchestration/runTestOutcomes';
import { getOrchestratorConfig } from '../config/appConfig';
import { mintStageCredential } from '../auth/SessionStageAuth';
import { routeCredentialFilePath } from '../auth/SessionRouteAuth';
import {
  upsertSessionEvent,
  updateSessionStatus,
  markSessionIdle,
  markSessionDone,
  getEventsBySession,
  insertPermissionDenial,
  upsertPullRequest,
  incrementTokens,
  incrementCompactionCount,
  setContextOccupancy,
  incrementCacheTokens,
  setSessionModel,
  setSessionEffort,
  setSessionModelSettingKey,
  setSessionEffortSettingKey,
  setSessionMetadata,
  getPRBySessionId,
  getPRByReviewSessionId,
  isRepoConfigured,
  setHeadSha,
  setLastSignalledHeadSha,
  setPauseReason,
  setSessionPauseReason,
  clearSessionPauseReasonIf,
  insertPauseInterval,
  getSessionTags,
  setSessionTags,
  resetTaskCrashCount,
  ackPendingComments,
  listUndeliveredInboxItems,
  markInboxItemsDelivered,
  getSession,
  getSessionMilestoneId,
  markSessionInitiatedPRClose,
  getGrantedCapabilities,
  setTaskPauseReason,
  setHumanMergeOnly,
  getLatestTestRequestRun,
  getFailingTestIdsForRun,
  getUnexcusedFailingTestIdsForRun,
  setSessionLastErrorDetail,
  setSessionParkedAt,
  TERMINAL_SESSION_STATUSES,
} from '../db/queries';
import { groomSessionConcludedWithDecision } from '../orchestration/planningDecisionKinds';
import type { ServerMessage, PermissionDenial } from '../ws/types';
import { getTaskBackend } from '../tasks/TaskBackend';
import type { TaskBackend } from '../tasks/TaskBackend';
import type { GitHubClient } from '../github/GitHubClient';
import {
  validatePRBody,
  buildValidationComment,
  type PrBodySectionsConfig,
} from '../github/PRBodyValidator';
import { runFilePollutionCheck as filePollutionCheckFn } from './filePollutionCheck';
import { findQueuedOrRunningTestRequest } from '../orchestration/testRequestLane';
import { computeWholeTreeContentHash } from './analyzeGating';
import {
  loadOrchestratorConfig,
  getSessionAllowedTools,
} from './orchestrator-config';
import { checkCommitAttribution } from '../github/CommitAttributionWatcher';
import { recordEvent, countPushFailureEvents } from '../audit/AuditLog';
import { isSystemOnlyUserEvent } from '../utils/eventFilters';
import type { ISessionManager } from './SessionAuditor';
import { detectInFlightEscape } from './SessionAuditor';
import type { ISessionRunner } from './SessionRunner';
import { CliSessionRunner } from './CliSessionRunner';
import { recoverSession } from './sessionRecovery';
import { handleTurnEnd, type TurnEndWakeState } from './turnEndWakeCheck';
import {
  isCodeSession,
  isPlanningSession,
  isGateVerifySession,
  isInvestigateSession,
  opensPr,
} from './sessionPredicates';
import { stageIntent, type StagedIntent } from '../routes/stagedIntents';
import { getGateItem } from '../gate/gateService';
import {
  parseDeployAgenticTaskId,
  type AgenticVerdict,
} from '../deploy/DeployOrchestrator';
import {
  VALID_EVENT_TYPES,
  SILENT_SKIP_TYPES,
  toEventType,
} from './eventTypes';
import { eventKind, isUsageLimitResult, isAuthFailureEvent } from './eventKind';
import { recordAuthLapse } from '../orchestration/authAdmission';
import { recordObservedUsageLimit } from '../orchestration/usageAdmission';
import { isContextOverflow } from './contextOverflow';
import { logger } from '../logger';
import {
  pauseReasonFromCanonical,
  serializePauseReason,
} from '../db/pauseReason';
import { matchesWorkflowScopeDenylist } from './workflowScopeDenylist';
import { resolveStartingPoint } from './branchModel';
import type {
  ParsedDispositionItem,
  DispositionsParsedPayload,
  ReviewVerdictItem,
  ReviewVerdictRecordedPayload,
} from '../github/types';

/** Reasons asserting "this session is not progressing" — disproved by a completed turn. */
const LIVENESS_PAUSE_REASONS = [
  'runner_killed_unexpected',
  'stalled_idle',
  'orphaned_at_boot',
] as const;

const NON_BOUNDARY_PAYLOAD_TYPES = new Set([
  'tool_progress',
  'thinking_tokens',
  'rate_limit_event',
]);

function isNonBoundaryEvent(row: {
  event_type: string;
  payload: string;
}): boolean {
  if (row.event_type === 'rate_limit') return true;
  try {
    const p = JSON.parse(row.payload) as Record<string, unknown>;
    if (typeof p.type !== 'string') return false;
    if (NON_BOUNDARY_PAYLOAD_TYPES.has(p.type)) return true;
    if (p.type === 'system' && typeof p.subtype === 'string') {
      return p.subtype === 'status' || p.subtype.startsWith('hook_');
    }
  } catch {
    // unparseable rows count as turn-level
  }
  return false;
}

/** Newest event that is a turn boundary or content, skipping progress/status noise. */
function lastTurnLevelEvent<T extends { event_type: string; payload: string }>(
  events: readonly T[],
): T | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (!isNonBoundaryEvent(events[i])) return events[i];
  }
  return undefined;
}

const GIT_NETWORK_TIMEOUT_MS = 60_000;

/** Non-blocking git (argv form, no shell); resolves trimmed stdout. */
function gitAsync(
  args: string[],
  cwd: string,
  timeout?: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, ...(timeout ? { timeout } : {}) },
      (err, out) => {
        if (err) return reject(err);
        const stdout = (out as { stdout?: unknown } | string | undefined) ?? '';
        resolve(
          (typeof stdout === 'string' ? stdout : String(stdout.stdout ?? ''))
            .toString()
            .trim(),
        );
      },
    );
  });
}

const PR_URL_REGEX = /https:\/\/github\.com\/([^/"\\]+\/[^/"\\]+)\/pull\/\d+/;
const PR_BODY_MARKER_REGEX = /<pr-body>([\s\S]*?)<\/pr-body>/;

/**
 * Classifications a gate-verify session may propose reclassifying its item
 * to — a self-correction channel, not a free-form retag. Human-Observation
 * and needs-triage add oversight (route the item out of auto-run) and are
 * the only targets a verifier may propose; Read-Only and Prod-Mutating
 * remain off limits — a verifier can never propose either auto-run tier.
 */
export const VERIFIER_RECLASSIFY_TARGETS = new Set<GateItemClassification>([
  'Human-Observation',
  'needs-triage',
]);

export interface GateVerifyReclassifyProposal {
  to: GateItemClassification;
  reason: string;
}

export interface GateVerifyDisposition {
  gateItemId: string;
  disposition: 'pass' | 'fail' | 'needs-setup' | 'not-yet-triggerable';
  evidence?: unknown;
  /** The session's self-correction: "this item is mis-classified" — see gateItemVerifier's report contract. */
  reclassify?: GateVerifyReclassifyProposal;
  /** A failing session's proposed follow-up fix task title/summary — see gateVerifyProposedFixSchema in mcp/tools/schemas.ts. Fail-only. */
  proposedFix?: import('../mcp/tools/schemas').GateVerifyProposedFix;
}

export interface GateVerifyDispositionPayload {
  sessionId: string;
  disposition: GateVerifyDisposition;
}

/** Emitted by recordDeployAgenticVerdict — the deploy-agentic-step spawner's dispatch settlement signal. */
export interface DeployAgenticVerdictPayload {
  sessionId: string;
  projectId: string;
  runId: string;
  stepId: string;
  verdict: AgenticVerdict;
  detail?: string;
}

/** Maximum number of rebase nudges sent to a session before escalating to needs_attention. */
export const MAX_REBASE_NUDGES = 3;

/**
 * Returns true when the git push error message contains GitHub's workflow-scope
 * refusal signature. The PAT deliberately lacks the `workflow` scope so code
 * sessions cannot modify .github/workflows/ files.
 * Exported for unit testing.
 */
export function isWorkflowScopeDenied(msg: string): boolean {
  return /refusing to allow.*without `workflow` scope/.test(msg);
}

/**
 * Whether a test_request run satisfies the pre-PR test gate: either it
 * passed outright, or it failed but every one of its failing test_ids
 * carries the excused marker (markTestResultExcused, written by
 * flaky.confirm(gate:'test_request') or the base-attributable filter) —
 * see the "Pre-PR flaky marking" design amendment. A failed run with no
 * per-test detail at all (nothing recorded as failed/errored) never
 * satisfies the gate through this path — there is nothing to have excused,
 * so it falls back to requiring a genuine pass. Any single un-marked
 * failing test still blocks. Exported for unit testing.
 */
export function testRequestRunSatisfiesGate(
  run: TestRequestRunRow | undefined,
): boolean {
  if (!run) return false;
  // A targeted re-run only exercised an exact failing-id set; it is never
  // full-suite proof, whatever its verdict or excused-failure state.
  if (run.run_kind === 'targeted') return false;
  if (run.state === 'passed') return true;
  if (run.state !== 'failed') return false;
  const failing = getFailingTestIdsForRun(run.id);
  if (failing.length === 0) return false;
  return getUnexcusedFailingTestIdsForRun(run.id).length === 0;
}

/**
 * Returns true if the tool call represents a git push operation.
 * Exported for unit testing.
 */
export function isPushCommand(toolName: string, toolInput: string): boolean {
  if (toolName === 'mcp__github__push_files') return true;
  if (
    toolName === 'Bash' &&
    /git\s+push/.test(toolInput) &&
    !toolInput.includes('--dry-run')
  )
    return true;
  return false;
}

/**
 * Returns true if the tool call represents a `gh pr create` invocation.
 * Exported for unit testing.
 */
export function isPRCreateCommand(
  toolName: string,
  toolInput: string,
): boolean {
  if (toolName !== 'Bash') return false;
  return /\bgh\s+pr\s+create\b/.test(toolInput);
}

/**
 * Returns true if the tool call represents a `gh pr close` or `gh pr reopen`
 * invocation — a session closing or reopening its own PR.
 * Exported for unit testing.
 */
export function isPRCloseCommand(toolName: string, toolInput: string): boolean {
  if (toolName !== 'Bash') return false;
  return /\bgh\s+pr\s+(close|reopen)\b/.test(toolInput);
}

/**
 * Returns true if the PR is parked in a pre-review gate-failure state
 * (autofix/verify/analyze blocked, or a failure verdict already recorded)
 * with no review session yet established. The turn-complete push signal is
 * normally gated on review_session_id existing; this lets a self-fix push
 * made while blocked still surface push_detected so PRMergeWatcher's
 * post-gate-failure recovery can fire instead of stranding the PR.
 * Exported for unit testing.
 */
export function isPreReviewBlocked(pr: {
  review_session_id?: string | null;
  pre_review_stage?: string | null;
  review_result?: string | null;
}): boolean {
  if (pr.review_session_id) return false;
  if (pr.pre_review_stage?.startsWith('blocked_')) return true;
  if (pr.review_result) {
    try {
      const verdict = (JSON.parse(pr.review_result) as { verdict?: string })
        .verdict;
      if (typeof verdict === 'string' && /_failed$/.test(verdict)) {
        return true;
      }
    } catch {
      // malformed review_result — ignore
    }
  }
  return false;
}

/**
 * True when a session's orchestrator MCP server is unreachable — the
 * CLI-side stall SessionManager.reconcileMcpUnreachableSessions recovers
 * via a bounded in-place respawn (see that method's doc comment). Keyed on
 * `orchestratorMcpStatus`, the most recently reported status off the CLI's
 * init event (see getOrchestratorMcpStatus), not on whether a connection was
 * ever established — a connection that opens and then immediately closes
 * with an error still leaves the session with no orchestrator tools, so it
 * must not suppress detection.
 *
 * Once an init has reported a status, that status is authoritative and
 * decides the result outright, regardless of elapsed time: anything other
 * than 'connected' means unreachable. Only when no init has reported yet
 * (`orchestratorMcpStatus === undefined`, i.e. the session is still
 * starting up) does the grace window apply, so a session that hasn't had a
 * chance to initialise isn't flagged prematurely.
 *
 * Pure predicate, kept alongside AgentSession's other exported
 * classification helpers for unit testing; `lastSpawnMs` is the session's
 * original started_at, or its latest respawn attempt's timestamp once one
 * has happened, so the grace window restarts on each fresh spawn.
 */
export function isMcpUnreachable(params: {
  orchestratorMcpStatus: string | undefined;
  nowMs: number;
  lastSpawnMs: number;
  graceMs: number;
}): boolean {
  if (params.orchestratorMcpStatus !== undefined) {
    return params.orchestratorMcpStatus !== 'connected';
  }
  return params.nowMs - params.lastSpawnMs >= params.graceMs;
}

/**
 * Reads the CLI's authoritative per-server connection status off an init
 * event's `mcp_servers` array (e.g. `{ name: 'orchestrator', status:
 * 'connected' }`) and returns the orchestrator server's reported status, or
 * undefined if the array is absent, malformed, or has no orchestrator entry.
 * Pure predicate, exported for unit testing; deliberately tolerant of any
 * shape mismatch — a session must never throw or spuriously pause on a
 * malformed payload.
 */
export function getOrchestratorMcpStatus(
  event: Record<string, unknown>,
): string | undefined {
  const servers = event.mcp_servers;
  if (!Array.isArray(servers)) return undefined;
  for (const entry of servers) {
    if (!entry || typeof entry !== 'object') continue;
    const { name, status } = entry as Record<string, unknown>;
    if (name === 'orchestrator' && typeof status === 'string') {
      return status;
    }
  }
  return undefined;
}

export interface GitHubPRShape {
  number?: number;
  html_url?: string;
  url?: string;
  title?: string;
  body?: string | null;
  head?: { ref?: string; sha?: string };
  base?: { ref?: string };
  state?: string;
  created_at?: string;
  updated_at?: string;
  draft?: boolean;
}

/** Extract plain text from a tool_result event's content (string or content blocks). */
export function extractTextFromToolResultEvent(
  event: Record<string, unknown>,
): string {
  const content = event.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return (content as Array<Record<string, unknown>>)
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('');
  }
  return '';
}

/** Max size (bytes, serialized) of a subagent tool_result's content kept in full. */
export const MAX_SUBAGENT_RESULT_BYTES = 4000;

/**
 * Bound the content of a single tool_result block if its tool_use_id belongs to a
 * subagent (Task/Agent) invocation and its serialized content exceeds the size cap.
 * Preserves the invocation fact (tool_use_id, is_error) plus a bounded head of the
 * output rather than the full dump. Deletes the id from `subagentToolUseIds` once
 * matched so the set doesn't grow unbounded across a long session.
 */
function capSubagentToolResultBlock(
  block: Record<string, unknown>,
  subagentToolUseIds: Set<string>,
): Record<string, unknown> {
  const toolUseId = block.tool_use_id as string | undefined;
  if (!toolUseId || !subagentToolUseIds.has(toolUseId)) return block;
  subagentToolUseIds.delete(toolUseId);

  const original = block.content;
  const serialized =
    typeof original === 'string' ? original : JSON.stringify(original);
  if (Buffer.byteLength(serialized, 'utf8') <= MAX_SUBAGENT_RESULT_BYTES) {
    return block;
  }

  const head = serialized.slice(0, MAX_SUBAGENT_RESULT_BYTES);
  return {
    ...block,
    content: `${head}\n… [subagent result truncated: ${serialized.length} chars elided of ${serialized.length} total]`,
    subagent_result_capped: true,
  };
}

/**
 * Bound subagent (Task/Agent) tool_result content in an event before it is persisted
 * to SQLite / broadcast, so a large subagent output doesn't bloat the context
 * re-hydrated into a resumed session or fed into a downstream prompt (e.g. the no-op
 * investigator, which re-serializes stored session_events into a new session's prompt).
 * Returns the original event unchanged (same reference) when no subagent tool_use_id
 * is currently pending, or when the event has nothing to cap.
 */
export function capSubagentToolResults(
  event: Record<string, unknown>,
  subagentToolUseIds: Set<string>,
): Record<string, unknown> {
  if (subagentToolUseIds.size === 0) return event;

  if (event.type === 'tool_result') {
    return capSubagentToolResultBlock(event, subagentToolUseIds);
  }

  if (event.type === 'user') {
    const msg = event.message as Record<string, unknown> | undefined;
    const content = (msg?.content ?? event.content) as unknown;
    if (!Array.isArray(content)) return event;

    let changed = false;
    const newContent = (content as Array<Record<string, unknown>>).map((b) => {
      if (b?.type !== 'tool_result') return b;
      const capped = capSubagentToolResultBlock(b, subagentToolUseIds);
      if (capped !== b) changed = true;
      return capped;
    });
    if (!changed) return event;

    return msg?.content
      ? { ...event, message: { ...msg, content: newContent } }
      : { ...event, content: newContent };
  }

  return event;
}

function sessionLog(sessionId: string, ...args: unknown[]) {
  logger.info(`[Session ${sessionId.slice(0, 8)}]`, ...args);
}

export {
  parseNotionPageId,
  parseNotionPageIdDashed,
} from '../tasks/deriveTaskId';

/**
 * Attempt to extract an existing PR number from a GitHub 422 "already exists" error
 * body or message. Returns null when the number cannot be parsed.
 */
function extractPRNumberFromError(msg: string): number | null {
  const m = msg.match(/pull\/(\d+)/i);
  return m ? parseInt(m[1], 10) : null;
}

/**
 * Resolves a project's task source for gating Notion read tools into a
 * spawned session's allow-list (see getSessionAllowedTools). getProjectById
 * lazily requires ProjectService — this runs on every session spawn/resume,
 * so a transient resolution failure must not take the whole spawn down.
 */
function resolveProjectTaskSource(
  projectId: string,
): 'notion' | 'yaml' | 'jira' | 'github' | undefined {
  try {
    return getProjectById(projectId)?.taskSource;
  } catch {
    return undefined;
  }
}

/**
 * Merge assistant message content blocks so that text blocks emitted in earlier
 * streaming events are not lost when later streaming events contain only tool_use
 * blocks. The Claude CLI can stream multiple `assistant` events for the same message
 * turn (sharing the same `message.id`) — first text, then tool_use — so we must
 * accumulate rather than replace.
 */
export function mergeAssistantContent(
  existing: Array<Record<string, unknown>>,
  incoming: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const existingText = existing.filter((b) => b.type === 'text');
  const incomingText = incoming.filter((b) => b.type === 'text');

  // If the incoming event has no text blocks, preserve the existing ones.
  // Otherwise, decide whether incoming text is a cumulative re-send of the
  // in-progress text run (the common streaming case — replace the last
  // segment) or a genuinely new, non-contiguous segment because a tool_use
  // (or other non-text block) intervened since the last text arrived (keep
  // both, in arrival order, so neither is lost).
  let textBlocks: Array<Record<string, unknown>>;
  if (incomingText.length === 0) {
    textBlocks = existingText;
  } else {
    const lastExistingBlock = existing[existing.length - 1];
    textBlocks =
      lastExistingBlock?.type === 'text'
        ? [...existingText.slice(0, -1), ...incomingText]
        : [...existingText, ...incomingText];
  }

  // Merge tool_use blocks by id so we don't duplicate them across streaming events.
  const toolUseById = new Map<string, Record<string, unknown>>();
  for (const b of existing) {
    if (b.type === 'tool_use' && typeof b.id === 'string')
      toolUseById.set(b.id, b);
  }
  for (const b of incoming) {
    if (b.type === 'tool_use' && typeof b.id === 'string')
      toolUseById.set(b.id, b);
  }

  return [...textBlocks, ...toolUseById.values()];
}

export class AgentSession extends EventEmitter {
  private isKilling = false;
  /** Set by gracefulPause() so the run loop exits without updating DB status. */
  private isPausingForShutdown = false;
  public prUrl: string | undefined;
  /** True once a session_ended message has been broadcast. */
  public hasEnded = false;
  private readonly turnEndWakeState: TurnEndWakeState = {
    consecutiveNoWake: 0,
    needsSeed: true,
  };
  /** Maps message_id → DB row id for deduplicating streaming assistant events. */
  private messageIdMap = new Map<string, number>();
  /** Maps message_id → accumulated content blocks, so text is not lost when
   *  tool_use arrives in a later streaming event for the same message. */
  private messageContentMap = new Map<string, Array<Record<string, unknown>>>();
  /** Maps tool_use_id → tool_name for PR creation tools, for real-time detection. */
  private pendingGHToolUseIds = new Map<string, string>();
  /** Maps tool_use_id → Bash command string, for push detection. */
  private pendingBashCommands = new Map<string, string>();
  /** Tracks mcp__github__push_files tool_use IDs awaiting a successful tool_result. */
  private pendingPushFileToolUseIds = new Set<string>();
  /** Tracks Task/Agent (subagent) tool_use IDs so their tool_result payload can be
   *  bounded before persisting/broadcasting — a subagent's full output would otherwise
   *  bloat the context re-hydrated into a resumed session. */
  private subagentToolUseIds = new Set<string>();
  /** True once a PR was detected and inserted during the live session. */
  private prDetectedLive = false;
  /** Accumulated token counts for this session (in-memory, synced to SQLite). */
  private totalInputTokens = 0;
  private totalOutputTokens = 0;
  /** Count of compact_boundary events seen this session (in-memory, synced to SQLite). */
  private compactionCount = 0;
  static contextWindowForModel(model: string | null): number {
    return model?.includes('[1m]') ? 1_000_000 : 200_000;
  }
  /** Model name extracted from the first assistant event (e.g. 'claude-sonnet-4-6'). */
  public model: string | null = null;
  /** Count of consecutive transient-error retries for this session instance. Resets on clean exit. */
  private retryCount = 0;
  /** Guard: prevents re-entrant handling while a retry/escalation is already in flight for this instance. */
  private inSessionOverloadHandling = false;
  /** Set when a context-overflow result event is detected; suppresses generic retry. */
  private contextOverflowDetected = false;
  private authFailureDetected = false;
  /** Set by tryEscalateForOverflow() — target model for the escalated spawn. */
  private _escalationModel: string | undefined = undefined;
  /** Set by tryEscalateForOverflow() — disableAutoCompact override for the escalated spawn. */
  private _escalationDisableAutoCompact: boolean | null = null;
  /** One-cycle injection skip lock set by PRFileReverter.
   *  Each entry is consumed (deleted) the first time injectContextFile checks it,
   *  blocking exactly one injection attempt per reverted file before resetting. */
  private readonly _revertLock = new Set<string>();
  /** SHA of the last orchestrator-revert commit pushed by runFilePollutionCheck.
   *  Used as a loop guard: if the PR's HEAD equals this SHA, the check is skipped
   *  so we don't re-revert our own revert commit. */
  private lastFilePollutionRevertSha: string | null = null;
  /** Tracks message IDs whose <pr-body> marker has already been processed (deduplicate streaming chunks). */
  private readonly processedPRBodyMessageIds = new Set<string>();
  /** Last-recorded verdict per key, serialized — MCP verdict tools dedup a
   *  same-content repeat call against these before emitting (see recordReviewDisposition,
   *  below). */
  private readonly recordedDispositions = new Map<number, string>();
  private recordedReviewVerdict: string | null = null;
  /** tool_use_ids already warned for worktree escape (deduplicate across streaming chunks). */
  private readonly warnedEscapeToolUseIds = new Set<string>();
  /** In-flight promise from handlePRBodyMarker; awaited by handleCleanExit before markSessionIdle. */
  private prBodyMarkerPromise: Promise<void> | null = null;
  private heldPrBody: { body: string; contentHash: string } | null = null;
  private lastGateRefusal: {
    contentHash: string;
    kind: 'queued' | 'running' | 'no_run' | 'vacuous';
  } | null = null;
  /** Continuation nudge to deliver via stdin on the first event of the escalated session. */
  private _pendingEscalationNudge: string | null = null;
  /** Text that triggered an overflow on this resume; re-delivered to the escalated session. */
  private _pendingOverflowText: string | null = null;
  /** True from tryEscalateForOverflow() until the escalated process emits its first event or the escalation gives up. */
  private _escalationAwaitingFirstEvent = false;
  /** True once the continuation nudge has been written to the escalated process. */
  private _escalationNudgeDelivered = false;
  /** Set by setProactiveEscalation() — skip waiting for overflow and enter escalation spawn on the first run iteration. */
  private _proactiveEscalation = false;
  /** Number of rebase nudges sent for diverged-branch recovery. Bounded by MAX_REBASE_NUDGES. */
  private rebaseNudgeCount = 0;
  /**
   * True while a turn is in flight (from the moment input is sent — initial
   * prompt or a follow-up sendMessage — until the matching 'result' event is
   * processed). Starts true for a freshly constructed session that carries
   * an initial prompt, since it is always about to begin its first turn.
   * Exception: a prompt-less respawn (hasInitialPrompt=false — used by
   * respawnSession for every respawn path, since the CLI/SDK is invoked with
   * --resume and no prompt argument, see AgentSession.run()'s
   * `resumeIdForSpawn ? undefined : initialPrompt`) starts false — no turn
   * begins until something explicitly sends input. Used by
   * SessionManager.enqueueFeedback to decide whether a live in-map session
   * can be woken immediately or must wait for the next turn boundary.
   */
  private _turnInFlight: boolean;

  /** The underlying I/O adapter (CLI subprocess or Agent SDK). */
  private runner: ISessionRunner;
  private _interruptRequested = false;
  private _lastTurnInterrupted = false;

  constructor(
    public readonly sessionId: string,
    public readonly taskUrl: string,
    public readonly projectContextUrl: string,
    /**
     * Optional fixed task backend used by tests. In production this is undefined
     * and the backend is resolved per-call via `getTaskBackend(projectId)`.
     */
    private readonly taskBackendOverride: TaskBackend | undefined,
    public readonly worktreePath: string,
    public readonly taskId: string,
    private readonly resumeSessionId?: string,
    private readonly customPrompt?: string,
    public readonly sessionType: string = 'standard',
    private readonly sessionManager?: ISessionManager,
    private readonly githubClient?: GitHubClient,
    private readonly extraAllowedTools: string[] = [],
    /**
     * System prompt content for API mode only.
     * In CLI mode the content is delivered via --append-system-prompt-file
     * (see systemPromptFilePath). In API mode this is passed directly to
     * the Agent SDK as systemPrompt.
     */
    private readonly systemPromptContent?: string,
    /**
     * The session runner to use. Defaults to CliSessionRunner.
     * Pass an ApiSessionRunner instance when SESSION_MODE=api.
     */
    runner?: ISessionRunner,
    /**
     * Project id used to resolve the task backend at call time when
     * `taskBackendOverride` is undefined. Appended at the end so legacy
     * positional callers (tests) need not be touched.
     */
    public readonly projectId: string = '',
    /**
     * Absolute path to the per-session MCP config JSON file written by
     * SessionManager when `mcp_servers` is set in the orchestrator config.
     * Forwarded to the runner as `mcpConfigPath`.
     */
    private readonly mcpConfigPath?: string,
    /**
     * Absolute path to a per-session orchestrator system-prompt file written
     * outside the worktree. When set, CLI mode passes
     * --append-system-prompt-file <path> so the session receives its rules
     * without any file written inside the managed git repo.
     */
    private readonly systemPromptFilePath?: string,
    /**
     * Per-launch model/effort override, threaded from StartOptions.model /
     * StartOptions.effort (e.g. the Ops(N)/Groom(N)/Design(N) launch picker).
     * Takes precedence over the runtimeSettings.*_session_model/_effort
     * default when set to a non-empty value.
     */
    private readonly launchModel?: string,
    private readonly launchEffort?: string,
    /**
     * True when this construction carries an initial prompt that will
     * actually be sent to the runner on the first spawn — i.e. a fresh
     * start, not a --resume respawn (see AgentSession.run()'s
     * `resumeIdForSpawn ? undefined : initialPrompt`). Every respawnSession
     * call in SessionManager passes false here: it always constructs with
     * resumeSessionId set, so the runner is invoked with --resume and no
     * prompt, and no turn begins until something explicitly sends input.
     * Defaults to true so existing fresh-start call sites are unaffected.
     */
    hasInitialPrompt: boolean = true,
  ) {
    super();
    this.runner = runner ?? new CliSessionRunner(sessionId);
    this._turnInFlight = hasInitialPrompt;
  }

  /** Resolve the per-project task backend, preferring the test override when present. */
  private taskBackend(): TaskBackend {
    return this.taskBackendOverride ?? getTaskBackend(this.projectId);
  }

  /**
   * Resolve this session's project's configured PR body sections/length
   * ceilings (`.claude-orchestrator.yml`'s `pr_body` block — see
   * OrchestratorConfig.pr_body), for passing to validatePRBody. Undefined
   * project → validatePRBody's own default (DEFAULT_PR_BODY_SECTIONS, no
   * ceilings). A project/config lookup failure (e.g. ProjectService not
   * initialised) is caught the same way the base-branch resolution below
   * tolerates it — falling back to the default rather than throwing out of
   * handlePRBodyMarker before it ever reaches PR creation.
   */
  private getPrBodyConfig(): PrBodySectionsConfig | undefined {
    try {
      const project = getProjectById(this.projectId);
      if (!project?.projectDir) return undefined;
      const orchConfig = loadOrchestratorConfig(project.projectDir);
      return {
        sections: orchConfig.pr_body.sections,
        maxSectionChars: orchConfig.pr_body.max_section_chars,
      };
    } catch {
      return undefined;
    }
  }

  async run(): Promise<void> {
    this.broadcast({
      type: 'session_status',
      sessionId: this.sessionId,
      status: 'running',
    });
    updateSessionStatus(this.sessionId, 'running');

    const initialPrompt =
      this.customPrompt ??
      (this.sessionType === 'ops'
        ? `
You are a Claude Code session managed by Claude Code Orchestrator, running a
dispatched ops session.

## Task
Task page: ${this.taskUrl}

The ops procedure, digest, and all rules are in your system prompt. Run the
workflow it describes directly.

## Lifecycle
1. Follow the injected ops procedure end to end for this single task.
2. Stage every proposed change via the staged-intent transport described in
   your system prompt. Opening a PR requires first staging and getting an
   operator-approved PR-intent declaration — see your system prompt for the
   staged-intent kind. Never open a PR without one.
3. If you hold the PR-open tool grant and open a PR, WAIT after opening it —
   do not end the turn. The dashboard will send review feedback as
   follow-up messages; address findings by pushing additional commits, then
   wait again.
4. Otherwise, when you reach a natural stopping point (every open item
   presented and either staged or explicitly deferred), end the turn
   instead of waiting.

## What the dashboard handles (do NOT do these yourself)
- Applying staged intents — a human reviews and applies them.
- Task status updates — the backend manages these.
- PR review — automated after you publish a PR.

## Rules
- One task per session. No scope creep.
- Never commit to the base branch directly.
- Never merge your own PR.
`.trim()
        : isPlanningSession(this.sessionType)
          ? `
You are a Claude Code session managed by Claude Code Orchestrator, running a
dispatched planning session.

## Task
Task page: ${this.taskUrl}

The planning procedure, digest, and all rules are in your system prompt. Run
the workflow it describes directly.

## Lifecycle
1. Follow the injected planning procedure end to end for this single task.
2. Stage every proposed change via the staged-intent transport described in
   your system prompt — never write code, open a branch, or open a pull
   request.
3. When you reach a natural stopping point (every open item presented and
   either staged or explicitly deferred), end the turn instead of waiting.

## What the dashboard handles (do NOT do these yourself)
- Applying staged intents — a human reviews and applies them.
- Task status updates — the backend manages these.

## Rules
- One task per session. No scope creep.
- This session has no worktree and no feature branch — never attempt to
  commit, branch, or open a PR.
`.trim()
          : `
You are a Claude Code session managed by Claude Code Orchestrator.

## Task
Task page: ${this.taskUrl}

The full task spec and all rules are in your system prompt. Begin implementing directly.

## Lifecycle
1. Verify your branch: \`git branch --show-current\` → it should match the task name.
2. Implement the task per the acceptance criteria in your system prompt.
3. Pass the pre-PR gate as specified in your system prompt.
4. Open a draft PR targeting the base branch using the required body template.
5. After the PR is open, WAIT. Do not merge.
   The dashboard will send review feedback as follow-up messages.
   Address findings by pushing additional commits, then wait again.

## What the dashboard handles (do NOT do these yourself)
- Task status updates — the backend manages these.
- PR review — automated after you publish the PR.

## Rules
- One task per session. No scope creep.
- Never commit to the base branch directly.
- Never merge your own PR.
`.trim());

    // Backoff schedule for transient API errors: 5s, 10s, 20s, 40s, 80s (5 attempts).
    const BACKOFF_DELAYS_MS = [5_000, 10_000, 20_000, 40_000, 80_000];
    // Escalation re-spawn: proactive nudge delay and first-event watchdog.
    const ESCALATION_NUDGE_DELAY_MS = 2_000;
    const ESCALATION_WATCHDOG_MS = 30_000;
    const MAX_ESCALATION_RETRIES = 2; // 3 total attempts
    // resumeIdForSpawn: undefined on first run, set to this.sessionId on each retry.
    let resumeIdForSpawn: string | undefined = this.resumeSessionId;

    const modelSetting =
      this.launchModel ||
      (isGateVerifySession(this.taskId)
        ? runtimeSettings.gate_verify_session_model ||
          runtimeSettings.ops_session_model
        : isInvestigateSession(this.taskId)
          ? runtimeSettings.investigate_session_model ||
            runtimeSettings.ops_session_model
          : this.sessionType === 'ops'
            ? runtimeSettings.ops_session_model
            : this.sessionType === 'groom'
              ? runtimeSettings.groom_session_model ||
                runtimeSettings.planning_session_model
              : this.sessionType === 'design'
                ? runtimeSettings.design_session_model ||
                  runtimeSettings.planning_session_model
                : this.sessionType === 'docs'
                  ? runtimeSettings.docs_session_model ||
                    runtimeSettings.planning_session_model
                  : this.sessionType === 'split'
                    ? runtimeSettings.planning_session_model
                    : isCodeSession(this.sessionType)
                      ? runtimeSettings.code_session_model
                      : runtimeSettings.review_session_model);
    const effortSetting =
      this.launchEffort ||
      (isGateVerifySession(this.taskId)
        ? runtimeSettings.gate_verify_session_effort ||
          runtimeSettings.ops_session_effort
        : isInvestigateSession(this.taskId)
          ? runtimeSettings.investigate_session_effort ||
            runtimeSettings.ops_session_effort
          : this.sessionType === 'ops'
            ? runtimeSettings.ops_session_effort
            : this.sessionType === 'groom'
              ? runtimeSettings.groom_session_effort ||
                runtimeSettings.planning_session_effort
              : this.sessionType === 'design'
                ? runtimeSettings.design_session_effort ||
                  runtimeSettings.planning_session_effort
                : this.sessionType === 'docs'
                  ? runtimeSettings.docs_session_effort ||
                    runtimeSettings.planning_session_effort
                  : this.sessionType === 'split'
                    ? runtimeSettings.planning_session_effort
                    : isCodeSession(this.sessionType)
                      ? runtimeSettings.code_session_effort
                      : runtimeSettings.review_session_effort);
    if (effortSetting) {
      setSessionEffort(this.sessionId, effortSetting);
    }

    // Which settings key each resolved value actually came from — dedicated
    // key vs. shared fallback — so provenance is recoverable even when the
    // resolved values happen to be identical across keys (see AgentSession
    // model/effort resolution above; mirrors that same ternary structure).
    const modelSettingKey = this.launchModel
      ? null
      : isGateVerifySession(this.taskId)
        ? runtimeSettings.gate_verify_session_model
          ? 'gate_verify_session_model'
          : 'ops_session_model'
        : isInvestigateSession(this.taskId)
          ? runtimeSettings.investigate_session_model
            ? 'investigate_session_model'
            : 'ops_session_model'
          : this.sessionType === 'ops'
            ? 'ops_session_model'
            : this.sessionType === 'groom'
              ? runtimeSettings.groom_session_model
                ? 'groom_session_model'
                : 'planning_session_model'
              : this.sessionType === 'design'
                ? runtimeSettings.design_session_model
                  ? 'design_session_model'
                  : 'planning_session_model'
                : this.sessionType === 'docs'
                  ? runtimeSettings.docs_session_model
                    ? 'docs_session_model'
                    : 'planning_session_model'
                  : this.sessionType === 'split'
                    ? 'planning_session_model'
                    : isCodeSession(this.sessionType)
                      ? 'code_session_model'
                      : 'review_session_model';
    const effortSettingKey = this.launchEffort
      ? null
      : isGateVerifySession(this.taskId)
        ? runtimeSettings.gate_verify_session_effort
          ? 'gate_verify_session_effort'
          : 'ops_session_effort'
        : isInvestigateSession(this.taskId)
          ? runtimeSettings.investigate_session_effort
            ? 'investigate_session_effort'
            : 'ops_session_effort'
          : this.sessionType === 'ops'
            ? 'ops_session_effort'
            : this.sessionType === 'groom'
              ? runtimeSettings.groom_session_effort
                ? 'groom_session_effort'
                : 'planning_session_effort'
              : this.sessionType === 'design'
                ? runtimeSettings.design_session_effort
                  ? 'design_session_effort'
                  : 'planning_session_effort'
                : this.sessionType === 'docs'
                  ? runtimeSettings.docs_session_effort
                    ? 'docs_session_effort'
                    : 'planning_session_effort'
                  : this.sessionType === 'split'
                    ? 'planning_session_effort'
                    : isCodeSession(this.sessionType)
                      ? 'code_session_effort'
                      : 'review_session_effort';
    if (modelSettingKey) {
      setSessionModelSettingKey(this.sessionId, modelSettingKey);
    }
    if (effortSettingKey) {
      setSessionEffortSettingKey(this.sessionId, effortSettingKey);
    }

    // Per-iteration overrides set by tryEscalateForOverflow() (T3b).
    // Instance fields _escalationModel and _escalationDisableAutoCompact hold these
    // so they're accessible from the helper without parameter threading.

    // Escalation state — persisted across loop iterations.
    let isEscalationSpawn = false;
    let escalationRetryCount = 0;
    let escalationNudgeText: string | null = null;

    // Loop is exited by an explicit return on every terminal path: clean exit,
    // kill/spawn error, or non-transient failure. Only a transient API error
    // continues to the next iteration to retry with backoff.

    while (true) {
      // Clear per-run pending tool-call maps so stale IDs from a previous run
      // do not interfere with the retried transport's tool events.
      if (resumeIdForSpawn === this.sessionId) {
        this.pendingGHToolUseIds.clear();
        this.pendingBashCommands.clear();
        this.pendingPushFileToolUseIds.clear();
      }

      sessionLog(
        this.sessionId,
        `starting session: runner=${this.runner.constructor.name} worktree=${this.worktreePath}`,
      );

      // Proactive ceiling-escalation: activated by setProactiveEscalation() when
      // SessionManager detected context-at-ceiling before the first spawn. Immediately
      // enter escalation spawn mode so the large model gets the nudge via the 2s timer.
      if (this._proactiveEscalation) {
        this._proactiveEscalation = false;
        isEscalationSpawn = true;
        escalationNudgeText = this._pendingEscalationNudge;
        this._pendingEscalationNudge = null;
        sessionLog(
          this.sessionId,
          `proactive ceiling-escalation: spawning on ${this._escalationModel ?? 'large model'} from the first iteration`,
        );
      }

      // Per-attempt escalation watchdog + proactive nudge state.
      let watchdogFiredThisAttempt = false;
      let nudgeSentThisAttempt = false;
      let escalationWatchdog: ReturnType<typeof setTimeout> | null = null;
      let escalationNudgeTimer: ReturnType<typeof setTimeout> | null = null;

      if (isEscalationSpawn && escalationNudgeText !== null) {
        const capturedNudge = escalationNudgeText;

        // Proactive nudge: send ~2s after spawn without waiting for a first event.
        // Mirrors the resumeSession fix in SessionManager — a --resumed CLI in
        // stream-json mode deadlocks waiting for stdin, so we must not gate on events.
        escalationNudgeTimer = setTimeout(() => {
          if (!nudgeSentThisAttempt) {
            nudgeSentThisAttempt = true;
            this.sendEscalationNudge(capturedNudge);
          }
        }, ESCALATION_NUDGE_DELAY_MS);
        escalationNudgeTimer.unref?.();

        // First-event watchdog: if no event arrives within 30s, kill and retry.
        escalationWatchdog = setTimeout(async () => {
          watchdogFiredThisAttempt = true;
          sessionLog(
            this.sessionId,
            `escalation watchdog fired (attempt ${escalationRetryCount + 1}/${MAX_ESCALATION_RETRIES + 1}) — killing hung subprocess`,
          );
          await this.runner.kill();
        }, ESCALATION_WATCHDOG_MS);
        escalationWatchdog.unref?.();
      }

      const stageToken = mintStageCredential(this.sessionId);
      const exitCode = await this.runner.run(
        resumeIdForSpawn ? undefined : initialPrompt,
        resumeIdForSpawn,
        {
          worktreePath: this.worktreePath,
          model: this._escalationModel ?? (modelSetting || undefined),
          effort:
            (this._escalationModel
              ? runtimeSettings.large_task_effort
              : effortSetting) || undefined,
          allowedTools: getSessionAllowedTools(
            this.sessionType,
            { allowed_tools: this.extraAllowedTools },
            getGrantedCapabilities(this.sessionId),
            resolveProjectTaskSource(this.projectId),
            undefined,
            this.taskId,
          ),
          sessionType: this.sessionType,
          granted: getGrantedCapabilities(this.sessionId),
          systemPrompt: this.systemPromptContent,
          mcpConfigPath: this.mcpConfigPath,
          systemPromptFilePath: this.systemPromptFilePath,
          disableAutoCompact:
            this._escalationDisableAutoCompact !== null
              ? this._escalationDisableAutoCompact
              : !!runtimeSettings.large_task_model,
          extraEnv: {
            ORCHESTRATOR_BACKEND_PORT: String(
              getOrchestratorConfig().server.port,
            ),
            // Sessions stage task-write intents, deliver verdicts, and read
            // their own-record/audit-log grants (session.getRecord /
            // auditLog.query) through the orchestrator MCP tool surface (see
            // mcpConfigPath above), authenticated by this same per-session
            // stage credential.
            ORCHESTRATOR_STAGE_TOKEN: stageToken,
            // Path to this session's route-client credential file (see
            // SessionRouteAuth.ts) — the sanctioned route-client scripts
            // (ops-client.mjs, gate-state-client.mjs, staged-intents-client.mjs,
            // etc.) read their bearer token from this file instead of the
            // shared $ORCHESTRATOR_DEVICE_TOKEN, so a granted
            // Bash(node packages/backend/scripts/<x>-client.mjs ...)
            // capability can actually authenticate. A path, never the secret
            // itself, crosses into the child's env.
            ORCHESTRATOR_ROUTE_CREDENTIAL_FILE: routeCredentialFilePath(
              this.sessionId,
            ),
          },
        },
        (event) => {
          // On the first event of an escalated spawn: cancel pending timers and
          // deliver the nudge immediately if the 2s timer hasn't fired yet.
          if (isEscalationSpawn && escalationWatchdog !== null) {
            clearTimeout(escalationWatchdog);
            escalationWatchdog = null;
            if (!nudgeSentThisAttempt && escalationNudgeText !== null) {
              nudgeSentThisAttempt = true;
              if (escalationNudgeTimer !== null) {
                clearTimeout(escalationNudgeTimer);
                escalationNudgeTimer = null;
              }
              this.sendEscalationNudge(escalationNudgeText);
            }
          }
          if (isEscalationSpawn) this._escalationAwaitingFirstEvent = false;
          this.handleRawEvent(event);
        },
      );

      // Clear any timers that outlived the run (normal exits, non-watchdog kills).
      if (escalationNudgeTimer !== null) clearTimeout(escalationNudgeTimer);
      if (escalationWatchdog !== null) clearTimeout(escalationWatchdog);

      if (
        this.runner.hasSpawnError ||
        this.isKilling ||
        this.isPausingForShutdown
      )
        return;

      // Watchdog fired: the escalated subprocess never emitted a first event.
      // Retry up to MAX_ESCALATION_RETRIES times; on exhaustion mark as error
      // so the session surfaces in Needs Attention rather than staying idle.
      if (watchdogFiredThisAttempt) {
        if (escalationRetryCount < MAX_ESCALATION_RETRIES) {
          escalationRetryCount++;
          sessionLog(
            this.sessionId,
            `escalation watchdog: retrying large-model spawn (attempt ${escalationRetryCount + 1}/${MAX_ESCALATION_RETRIES + 1})`,
          );
          resumeIdForSpawn = this.sessionId;
          continue;
        }
        this._escalationAwaitingFirstEvent = false;
        sessionLog(
          this.sessionId,
          `escalation deadlock: all ${MAX_ESCALATION_RETRIES + 1} attempts exhausted — surfacing to operator`,
        );
        if (!this.hasEnded) {
          this.surfaceUnresolvedToOperator(
            'escalation_deadlock',
            `context overflow: all ${MAX_ESCALATION_RETRIES + 1} escalation attempts exhausted`,
          );
        }
        return;
      }

      // Check overflow FIRST — clean exit must not bypass escalation.
      if (await this.tryEscalateForOverflow()) {
        resumeIdForSpawn = this.sessionId;
        isEscalationSpawn = true;
        escalationRetryCount = 0;
        // Capture the nudge text and clear the instance field — proactive delivery
        // (timer + first-event handler above) replaces the old first-event gating.
        escalationNudgeText = this._pendingEscalationNudge;
        this._pendingEscalationNudge = null;
        continue;
      }

      // Overflow detected but escalation not possible (no model or already on it)
      // — error the session regardless of exit code.
      if (this.contextOverflowDetected) {
        if (!this.hasEnded) {
          this.sessionManager?.markSessionErrored?.(
            this.sessionId,
            'error',
            'context_overflow',
            'context window full; no large-task model available to escalate',
          );
          if (!this.hasEnded) {
            updateSessionStatus(this.sessionId, 'error', Date.now());
            this.broadcast({
              type: 'session_ended',
              sessionId: this.sessionId,
              status: 'error',
              ...(this.taskId && { taskId: this.taskId }),
            });
          }
        }
        return;
      }

      // The CLI's own result event, when it carries is_error: true, is a
      // definitive CLI-authored failure verdict — it must win over exit-code
      // inference entirely, including a null exit code from a post-result
      // grace kill/watchdog. This is checked ahead of the exitCode===null
      // branch below (which is reserved for "no verdict at all") so an
      // is_error result is never mistaken for an unexplained death and
      // machine_park'd via surfaceUnresolvedToOperator.
      if (this.authFailureDetected) {
        this.retryCount = 0;
        this.recordAuthFailureTermination();
        await this.handleCleanExit();
        return;
      }

      // A 429 result carries is_error: true, so it must park here, ahead of
      // the generic cli_result_error branch, to keep the session's worktree
      // progress and inform the usage-admission gate.
      if (this.isUsageLimitTermination()) {
        this.retryCount = 0;
        this.recordUsageLimitTermination();
        await this.handleCleanExit();
        return;
      }

      const cliErrorDetail = this.getLastResultErrorDetail();
      if (cliErrorDetail !== undefined) {
        this.retryCount = 0;
        const status = 'error';
        const reason = 'cli_result_error';
        if (!this.hasEnded) {
          // Written directly (not only passed to markSessionErrored) so the
          // CLI's own failure text lands in last_error_detail even when
          // sessionManager is absent, mirroring surfaceUnresolvedToOperator.
          try {
            setSessionLastErrorDetail(this.sessionId, cliErrorDetail);
          } catch {
            // Best-effort — DB may be unavailable or mocked without this function.
          }
          this.sessionManager?.markSessionErrored?.(
            this.sessionId,
            status,
            reason,
            cliErrorDetail,
          );
          if (!this.hasEnded) {
            updateSessionStatus(this.sessionId, status, Date.now());
            this.broadcast({
              type: 'session_ended',
              sessionId: this.sessionId,
              status,
              ...(this.taskId && { taskId: this.taskId }),
            });
          }
        }
        return;
      }

      // exitCode === null is only ever reached via a kill() call — this
      // runner's own post-result grace-timeout kill, the first-event
      // escalation watchdog, or StuckSessionMonitor's hard-stop. Gating the
      // broadened branch on wasLastEventSuccessfulResult() (rather than
      // treating every null exit as clean) is what separates "we force-killed
      // a subprocess that had already told us it was done" from "we killed a
      // subprocess that never got that far" — the latter must keep falling
      // through to the killed/runner_killed_unexpected classification below.
      if (
        exitCode === 0 ||
        (exitCode === null && this.wasLastEventSuccessfulResult())
      ) {
        this.retryCount = 0;
        await this.handleCleanExit();
        return;
      }

      // Non-zero exit — check whether this is a transient Anthropic API error
      // (500 api_error or 529 overloaded_error). If so, retry with exponential backoff
      // using --resume to restore conversation history. Non-transient errors (bad config,
      // permission issues, etc.) fall through to permanent error immediately.
      //
      // Delivery-race backstop: a non-zero exit immediately preceded by a successful
      // turn (or with a feedback-inbox item still undelivered) means the crash likely
      // landed in the post-turn/teardown window rather than reflecting a genuine
      // failure. Resume rather than terminally error — deliverInboxItems() re-delivers
      // any pending item once the resumed session completes its next turn.
      const isTransientError = this.isTransientApiError();
      const isDeliveryRaceExit =
        exitCode !== null &&
        exitCode !== 0 &&
        !isTransientError &&
        (this.wasLastEventSuccessfulResult() ||
          listUndeliveredInboxItems(this.sessionId).length > 0);

      if (
        this.retryCount < BACKOFF_DELAYS_MS.length &&
        (isTransientError || isDeliveryRaceExit)
      ) {
        const delay = BACKOFF_DELAYS_MS[this.retryCount];
        this.retryCount++;
        sessionLog(
          this.sessionId,
          isDeliveryRaceExit
            ? `non-zero exit (code=${exitCode}) after a successful turn/pending delivery — resuming (retry ${this.retryCount}/${BACKOFF_DELAYS_MS.length}) after ${delay}ms`
            : `transient API error — retry ${this.retryCount}/${BACKOFF_DELAYS_MS.length} after ${delay}ms`,
        );
        this.broadcast({
          type: 'session_status',
          sessionId: this.sessionId,
          status: 'retrying',
        });
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
        if (this.isKilling || this.isPausingForShutdown) return;
        resumeIdForSpawn = this.sessionId;
        this.broadcast({
          type: 'session_status',
          sessionId: this.sessionId,
          status: 'running',
        });
      } else if (exitCode === null) {
        // A null exit code is only ever reached via a kill() call that did
        // not land on a successful-result boundary (see the comment above
        // wasLastEventSuccessfulResult()) — this runner's own post-result
        // grace kill, the escalation watchdog, or an external hard-stop.
        // Per the operator ruling, process/kill absence of an exit code is
        // still a machine-side inference, not evidence the session is
        // actually done or abandoned — it must never be graded to a
        // terminal status here. Surface it to the operator instead.
        if (!this.hasEnded) {
          this.surfaceUnresolvedToOperator(
            'runner_killed_unexpected',
            this.buildExitDetail(exitCode),
          );
        }
        return;
      } else {
        const status = 'error';
        const reason = 'runner_non_zero';
        if (!this.hasEnded) {
          this.sessionManager?.markSessionErrored?.(
            this.sessionId,
            status,
            reason,
            this.buildExitDetail(exitCode),
          );
          if (!this.hasEnded) {
            // Fallback when sessionManager is absent (e.g. unit tests without a manager)
            updateSessionStatus(this.sessionId, status, Date.now());
            this.broadcast({
              type: 'session_ended',
              sessionId: this.sessionId,
              status,
              ...(this.taskId && { taskId: this.taskId }),
            });
          }
        }
        return;
      }
    }
  }

  /**
   * Surfaces a session AgentSession itself cannot resolve (an unexplained
   * null exit code, an exhausted context-overflow escalation ladder) to the
   * operator, without ever writing a terminal (killed/error) status —
   * terminalizing a session is an operator action only (see the governing
   * ruling in procedures.md this method exists to satisfy). Drains the
   * session out of *occupancy* counts non-terminally (setSessionParkedAt —
   * excluded from countLivePlanningSessions and listLive*SessionRows,
   * without asserting the session concluded or hiding it as archived; it
   * stays archived = 0, idle, and resumable — see the operator ruling that
   * process/kill absence is never grounds to archive it) and records a
   * pause reason + audit event so it is visible in Needs Attention. The
   * task, if any, keeps whatever status it already has — OrphanedTaskSweeper
   * still sees this as the task's active session (dedup unaffected) and
   * sendOrResume can respawn it at any time.
   */
  private surfaceUnresolvedToOperator(reason: string, detail?: string): void {
    this.hasEnded = true;
    try {
      setSessionParkedAt(this.sessionId, Date.now(), 'surfaced');
    } catch {
      // Best-effort — DB may be unavailable or mocked without this function.
    }
    try {
      setSessionPauseReason(this.sessionId, reason);
    } catch {
      // Best-effort — DB may be unavailable or mocked without this function.
    }
    if (detail) {
      try {
        setSessionLastErrorDetail(this.sessionId, detail);
      } catch {
        // Best-effort — DB may be unavailable or mocked without this function.
      }
    }
    recordEvent({
      event_type: 'session_surfaced_to_operator',
      actor_type: 'system',
      actor_id: this.sessionId,
      project_id: null,
      task_id: this.taskId ?? null,
      payload: { sessionId: this.sessionId, reason, detail },
    });
    this.broadcast({
      type: 'session_action_failed',
      sessionId: this.sessionId,
      action: 'run',
      reason,
      detail: detail ?? '',
    });
  }

  /**
   * A coding session's init event reported the orchestrator MCP server as
   * not connected — every mcp__orchestrator__* tool, including
   * test_request, is unavailable for the session's whole life, so it has no
   * route to test its own work before opening a PR. Records the distinct
   * orchestrator_mcp_connect_failed pause reason (recoverable+automatic —
   * see pauseReason.ts) rather than letting the turn continue toward a PR
   * with no way to have run tests. Does not kill or otherwise interrupt the
   * running process: SessionManager.reconcileMcpUnreachableSessions already
   * treats this session as live-and-unreachable and drives the bounded
   * in-place respawn independently of this pause reason.
   */
  private pauseForOrchestratorMcpConnectFailure(status: string): void {
    try {
      setSessionPauseReason(this.sessionId, 'orchestrator_mcp_connect_failed');
    } catch {
      // Best-effort — DB may be unavailable or mocked without this function.
    }
    try {
      insertPauseInterval(this.sessionId, 'orchestrator_mcp_connect_failed');
    } catch {
      // Best-effort — DB may be unavailable or mocked without this function.
    }
    recordEvent({
      event_type: 'session_orchestrator_mcp_connect_failed',
      actor_type: 'system',
      actor_id: this.sessionId,
      project_id: null,
      task_id: this.taskId ?? null,
      payload: { sessionId: this.sessionId, server: 'orchestrator', status },
    });
    sessionLog(
      this.sessionId,
      `orchestrator MCP server reported status="${status}" at init — paused (orchestrator_mcp_connect_failed)`,
    );
  }

  /**
   * Return true if the session's last DB event is an error event whose payload
   * contains a transient Anthropic API error type (api_error = 500,
   * overloaded_error = 529). These are the only error types we should retry.
   * Non-transient types (authentication_error, invalid_request_error,
   * permission_error) return false so they fail permanently.
   */
  private isTransientApiError(): boolean {
    const events = getEventsBySession(this.sessionId);
    if (events.length === 0) return false;
    const lastEvent = events[events.length - 1];
    if (eventKind(lastEvent) !== 'error') return false;
    const payload = lastEvent.payload.toLowerCase();
    return (
      payload.includes('api_error') || payload.includes('overloaded_error')
    );
  }

  /**
   * Return true if the session's last DB event is a result event with
   * is_error !== true — i.e., the process completed a turn successfully
   * immediately before exiting. Used by the exit handler's delivery-race
   * backstop to distinguish a crash landing right after a turn boundary from
   * a genuine failure.
   */
  private wasLastEventSuccessfulResult(): boolean {
    if (this._lastTurnInterrupted) return true;
    const events = getEventsBySession(this.sessionId);
    const lastEvent = lastTurnLevelEvent(events);
    if (!lastEvent) return false;
    if (eventKind(lastEvent) !== 'result') return false;
    try {
      const payload = JSON.parse(lastEvent.payload) as Record<string, unknown>;
      return payload.is_error !== true;
    } catch {
      return false;
    }
  }

  /**
   * Returns the result text when the session's last DB event is a 'result'
   * event carrying is_error: true — the CLI's own definitive failure
   * verdict for its final turn. Returns undefined for every other case
   * (no events, last event isn't a result, or is_error !== true), which
   * callers treat as "no CLI-authored verdict, fall through to exit-code
   * inference."
   */
  private getLastResultErrorDetail(): string | undefined {
    if (this._lastTurnInterrupted) return undefined;
    try {
      const events = getEventsBySession(this.sessionId);
      const lastEvent = lastTurnLevelEvent(events);
      if (!lastEvent) return undefined;
      if (eventKind(lastEvent) !== 'result') return undefined;
      const payload = JSON.parse(lastEvent.payload) as Record<string, unknown>;
      if (payload.is_error !== true) return undefined;
      return typeof payload.result === 'string'
        ? payload.result
        : JSON.stringify(payload);
    } catch {
      // A DB read failure here must not block the clean-exit/error path —
      // treat it the same as "no CLI-authored verdict on record" and fall
      // through to exit-code inference (mirrors isUsageLimitTermination).
      return undefined;
    }
  }

  /**
   * Return true if the session's last DB event is a terminating 'result'
   * event carrying api_error_status: 429 — the CLI's own usage-limit signal.
   * The CLI exits 0 on this path, so isTransientApiError (which only fires
   * on 'error' events) never catches it; without this check the death is
   * indistinguishable from a normal clean park.
   */
  private isUsageLimitTermination(): boolean {
    try {
      const lastEvent = lastTurnLevelEvent(getEventsBySession(this.sessionId));
      return lastEvent !== undefined && isUsageLimitResult(lastEvent);
    } catch {
      // A DB read failure here must not block the clean-exit path — worst
      // case a usage-limit death goes unrecorded this once; handleCleanExit
      // has its own (also best-effort) event read right after this.
      return false;
    }
  }

  /**
   * Records the distinct session-scoped usage_limit_deferred pause reason
   * and an observed-limit deferral before the normal clean-exit park runs,
   * so a usage-limit death is visible in session_pause_intervals rather than
   * left as an unmarked idle park indistinguishable from stalled_idle. Does
   * not alter the clean-exit park itself (still idle, not error/killed) —
   * this is a clean park, not a crash.
   */
  private recordAuthFailureTermination(): void {
    insertPauseInterval(this.sessionId, 'auth_failed');
    recordAuthLapse();
    recordEvent({
      event_type: 'session_auth_failed',
      actor_type: 'system',
      actor_id: this.sessionId,
      project_id: null,
      task_id: this.taskId ?? null,
      payload: {
        sessionId: this.sessionId,
        sessionType: this.sessionType,
        taskId: this.taskId ?? null,
      },
    });
    sessionLog(
      this.sessionId,
      'CLI authentication failure — parking idle with auth_failed',
    );
  }

  private recordUsageLimitTermination(): void {
    insertPauseInterval(this.sessionId, 'usage_limit_deferred');
    let resultMessage: string | undefined;
    const lastEvent = lastTurnLevelEvent(getEventsBySession(this.sessionId));
    if (lastEvent) {
      try {
        const parsed = JSON.parse(lastEvent.payload) as Record<string, unknown>;
        if (typeof parsed.result === 'string') resultMessage = parsed.result;
      } catch {
        // Fall through with resultMessage undefined — recordObservedUsageLimit
        // falls back to a bounded deferral interval in that case.
      }
    }
    recordObservedUsageLimit(resultMessage);
    sessionLog(
      this.sessionId,
      'usage-limit termination detected on clean exit — recorded usage_limit_deferred',
    );
  }

  /**
   * Build a concise one-line reason for a non-zero/null process exit, suitable for
   * last_error_detail. Appends a short snippet of the last error event when present.
   */
  private buildExitDetail(exitCode: number | null): string {
    if (exitCode === null) return 'process killed unexpectedly';
    const base = `process exited with code ${exitCode}`;
    const events = getEventsBySession(this.sessionId);
    if (events.length === 0) return base;
    const last = events[events.length - 1];
    if (eventKind(last) !== 'error') return base;
    const snippet = last.payload.slice(0, 120).replace(/\n/g, ' ');
    return `${base}; last error: ${snippet}`;
  }

  /**
   * Called when a transient API error (529/500) is detected in a live session
   * that has not exited. The CLI process is still running, so there is no
   * exit-code retry path to fall into (that path only fires post-exit) — this
   * kills the process and respawns it in place via --resume, on a shared
   * per-session escalating-backoff budget (SessionManager.inSessionOverloadBudget,
   * keyed by sessionId so the count survives the respawn even though this
   * AgentSession instance does not). Once the bounded retry budget is
   * exhausted, falls back to a distinct needs-attention pause
   * (api_overloaded_exhausted) instead of parking silently under the
   * original 'api_overloaded' reason forever.
   */
  private handleInSessionApiError(): void {
    if (this.inSessionOverloadHandling) return;
    this.inSessionOverloadHandling = true;

    if (!this.sessionManager?.recordInSessionOverloadEvent) {
      this.pauseForManualOverloadRecovery();
      return;
    }

    const { count, escalated, cooldownMs } =
      this.sessionManager.recordInSessionOverloadEvent(this.sessionId);

    if (escalated) {
      this.escalateExhaustedOverloadRetries();
      return;
    }

    sessionLog(
      this.sessionId,
      `in-session transient API error — auto-retry ${count} after ${cooldownMs}ms`,
    );
    insertPauseInterval(this.sessionId, 'api_overloaded');
    this.broadcast({
      type: 'session_status',
      sessionId: this.sessionId,
      status: 'retrying',
    });
    setTimeout(() => {
      void this.retryAfterInSessionOverload();
    }, cooldownMs);
  }

  /** Kill+respawn this session in place once the backoff delay elapses. Falls back to escalation on any failure. */
  private async retryAfterInSessionOverload(): Promise<void> {
    if (this.isKilling || this.isPausingForShutdown || this.hasEnded) return;
    try {
      const respawned =
        (await this.sessionManager?.respawnForTransientOverload?.(
          this.sessionId,
        )) ?? false;
      if (!respawned) {
        this.escalateExhaustedOverloadRetries();
      }
    } catch (err) {
      logger.warn(
        `[AgentSession] respawnForTransientOverload failed for ${this.sessionId}: ${(err as Error).message}`,
      );
      this.escalateExhaustedOverloadRetries();
    }
  }

  /**
   * The retry budget for a mid-session 529/500 is exhausted (or a respawn
   * attempt itself failed) — pause with the distinct api_overloaded_exhausted
   * reason so this is visible as needing a human, not indistinguishable from
   * a clean park.
   */
  private escalateExhaustedOverloadRetries(): void {
    const pr = getPRBySessionId(this.sessionId);
    if (pr) {
      setPauseReason(pr.pr_number, pr.repo, 'api_overloaded_exhausted');
    }
    if (this.taskId && getSession(this.sessionId)?.session_type !== 'groom') {
      setTaskPauseReason(
        this.taskId,
        'api_overloaded_exhausted',
        'in-session 529/500 auto-retry budget exhausted',
      );
    }
    insertPauseInterval(this.sessionId, 'api_overloaded_exhausted');

    const pauseMessage =
      'The Anthropic API kept returning 529 Overloaded / 500 errors after ' +
      'several automatic retries. This session has been paused and flagged ' +
      'for manual attention.';
    if (this.sessionManager) {
      try {
        const delivered = this.sessionManager.send(
          this.sessionId,
          pauseMessage,
        );
        if (!delivered) {
          logger.warn(
            `[AgentSession] pause nudge not confirmed delivered for ${this.sessionId}`,
          );
          recordEvent({
            event_type: 'session_nudge_delivery_failed',
            actor_type: 'system',
            actor_id: this.sessionId,
            payload: {
              session_id: this.sessionId,
              reason: 'api_overloaded_exhausted',
            },
          });
        }
      } catch (err) {
        logger.warn(
          `[AgentSession] send failed for ${this.sessionId}: ${(err as Error).message}`,
        );
      }
    }

    this.broadcast({
      type: 'api_overloaded_paused',
      sessionId: this.sessionId,
      ...(pr ? { prNumber: pr.pr_number, repo: pr.repo } : {}),
    });
  }

  /** Fallback for environments with no sessionManager (e.g. unit tests) — no respawn target, so pause for manual recovery under the original reason. */
  private pauseForManualOverloadRecovery(): void {
    const pr = getPRBySessionId(this.sessionId);
    if (pr) {
      setPauseReason(pr.pr_number, pr.repo, 'api_overloaded');
    }
    insertPauseInterval(this.sessionId, 'api_overloaded');

    const pauseMessage =
      'The Anthropic API returned a 529 Overloaded or 500 error mid-session. ' +
      'This session has been paused. Please wait for the API to recover and then ' +
      'manually resume the session.';

    if (this.sessionManager) {
      try {
        const delivered = this.sessionManager.send(
          this.sessionId,
          pauseMessage,
        );
        if (!delivered) {
          logger.warn(
            `[AgentSession] pause nudge not confirmed delivered for ${this.sessionId}`,
          );
          recordEvent({
            event_type: 'session_nudge_delivery_failed',
            actor_type: 'system',
            actor_id: this.sessionId,
            payload: { session_id: this.sessionId, reason: 'api_overloaded' },
          });
        }
      } catch (err) {
        logger.warn(
          `[AgentSession] send failed for ${this.sessionId}: ${(err as Error).message}`,
        );
      }
    }

    this.broadcast({
      type: 'api_overloaded_paused',
      sessionId: this.sessionId,
      ...(pr ? { prNumber: pr.pr_number, repo: pr.repo } : {}),
    });
  }

  /**
   * Process a single raw JSON event from the session transport.
   * This is called for each event by both CliSessionRunner and ApiSessionRunner.
   */
  private handleRawEvent(event: Record<string, unknown>): void {
    const rawType = (event.type as string) ?? 'unknown';

    // Debug logging
    sessionLog(
      this.sessionId,
      `event type=${rawType} subtype=${event.subtype ?? '-'}`,
    );

    if (rawType === 'system' && (event.subtype as string) === 'init') {
      sessionLog(this.sessionId, `INIT permissionMode=${event.permissionMode}`);
      const orchestratorMcpStatus = getOrchestratorMcpStatus(event);
      if (orchestratorMcpStatus !== undefined) {
        recordEvent({
          event_type: 'session_orchestrator_mcp_status_reported',
          actor_type: 'system',
          actor_id: this.sessionId,
          project_id: null,
          task_id: this.taskId ?? null,
          payload: { sessionId: this.sessionId, status: orchestratorMcpStatus },
        });
        if (
          orchestratorMcpStatus !== 'connected' &&
          orchestratorMcpStatus !== 'pending' &&
          isCodeSession(this.sessionType)
        ) {
          this.pauseForOrchestratorMcpConnectFailure(orchestratorMcpStatus);
        }
      }
    }

    if (
      rawType === 'system' &&
      (event.subtype as string) === 'compact_boundary'
    ) {
      this.compactionCount++;
      incrementCompactionCount(this.sessionId);
      this.broadcast({
        type: 'session_updated',
        sessionId: this.sessionId,
        compactionCount: this.compactionCount,
      });
    }

    // ai-title: persist as session metadata only, no session event
    if (rawType === 'ai-title') {
      if (typeof event.aiTitle === 'string') {
        setSessionMetadata(this.sessionId, { aiTitle: event.aiTitle });
      }
      return;
    }

    // Silent-skip types: known but produce no session event
    if (SILENT_SKIP_TYPES.has(rawType)) {
      return;
    }

    // Log truly unknown types so they're diagnosable; still store as 'system'
    if (!VALID_EVENT_TYPES.has(rawType)) {
      sessionLog(
        this.sessionId,
        `unknown event type "${rawType}" — storing as system`,
      );
    }

    // Extract model name from first assistant event
    if (rawType === 'assistant' && this.model === null && event.message) {
      const msgForModel = event.message as Record<string, unknown>;
      if (typeof msgForModel.model === 'string' && msgForModel.model) {
        // An escalated process reports the base model id without the [1m] suffix.
        this.model = this._escalationModel ?? msgForModel.model;
        setSessionModel(this.sessionId, this.model);
        this.broadcast({
          type: 'session_updated',
          sessionId: this.sessionId,
          model: this.model,
        });
      }
    }

    // Log tool_use blocks from assistant messages and track PR creation tool calls
    if (rawType === 'assistant' && event.message) {
      const msg = event.message as Record<string, unknown>;
      const content = msg.content as Array<Record<string, unknown>> | undefined;
      if (content) {
        for (const block of content) {
          if (block.type === 'tool_use') {
            this.turnEndWakeState.consecutiveNoWake = 0;
            this.turnEndWakeState.needsSeed = false;
            sessionLog(
              this.sessionId,
              `TOOL_USE name=${block.name} id=${block.id}`,
            );
            if (
              block.name === 'mcp__github__create_pull_request' &&
              typeof block.id === 'string'
            ) {
              this.pendingGHToolUseIds.set(block.id, block.name as string);
            }
            if (block.name === 'Bash' && typeof block.id === 'string') {
              const cmd =
                ((block.input as Record<string, unknown>)?.command as string) ??
                '';
              this.pendingBashCommands.set(block.id, cmd);
            }
            if (
              block.name === 'mcp__github__push_files' &&
              typeof block.id === 'string'
            ) {
              this.pendingPushFileToolUseIds.add(block.id);
            }
            if (
              (block.name === 'Task' || block.name === 'Agent') &&
              typeof block.id === 'string'
            ) {
              this.subagentToolUseIds.add(block.id);
            }

            // In-flight worktree-escape detection: warn and continue.
            if (this.worktreePath && typeof block.name === 'string') {
              const toolUseId =
                typeof block.id === 'string' ? block.id : undefined;
              const alreadyWarned =
                toolUseId != null && this.warnedEscapeToolUseIds.has(toolUseId);
              if (!alreadyWarned) {
                const input = (block.input ?? {}) as Record<string, unknown>;
                const escape = detectInFlightEscape(
                  block.name,
                  input,
                  this.worktreePath,
                );
                if (escape) {
                  if (toolUseId != null)
                    this.warnedEscapeToolUseIds.add(toolUseId);
                  sessionLog(
                    this.sessionId,
                    `worktree_escape detected in-flight: ${escape.tool} → ${escape.path}`,
                  );
                  this.sendMessage(
                    `⚠️ Worktree escape detected: \`${escape.tool}\` is writing to \`${escape.path}\` which is outside your assigned worktree (\`${this.worktreePath}\`). Please only write files inside the worktree.`,
                  );
                }
              }
            }
          }
        }
      }
    }

    // Real-time PR detection: handle tool_result events for mcp__github__create_pull_request
    // Also detect git push for push_detected event.
    if (rawType === 'tool_result') {
      const toolUseId = event.tool_use_id as string | undefined;
      if (toolUseId && this.pendingGHToolUseIds.has(toolUseId)) {
        this.pendingGHToolUseIds.delete(toolUseId);
        const content = event.content as
          | Array<Record<string, unknown>>
          | undefined;
        void this.handlePRCreatedFromContent(content ?? []);
      }
      if (toolUseId && this.pendingPushFileToolUseIds.has(toolUseId)) {
        this.pendingPushFileToolUseIds.delete(toolUseId);
        void this.handlePushDetected();
      }
      if (toolUseId && this.pendingBashCommands.has(toolUseId)) {
        const cmd = this.pendingBashCommands.get(toolUseId)!;
        this.pendingBashCommands.delete(toolUseId);
        if (isPushCommand('Bash', cmd)) {
          void this.handlePushDetected();
        }
        if (isPRCreateCommand('Bash', cmd) && !this.prDetectedLive) {
          const text = extractTextFromToolResultEvent(event);
          void this.handlePRCreatedFromBashOutput(text);
        }
        if (isPRCloseCommand('Bash', cmd)) {
          this.handlePRCloseCommand();
        }
      }
    }

    // Also handle tool_result blocks embedded in user events. Not gated on
    // prDetectedLive: PR-creation sub-handlers already no-op once a PR exists,
    // but gh pr close/reopen detection below must still fire post-creation.
    if (rawType === 'user') {
      const msg = event.message as Record<string, unknown> | undefined;
      const content = (msg?.content ?? event.content) as
        | Array<Record<string, unknown>>
        | undefined;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'tool_result') {
            const toolUseId = block.tool_use_id as string | undefined;
            if (toolUseId && this.pendingGHToolUseIds.has(toolUseId)) {
              this.pendingGHToolUseIds.delete(toolUseId);
              const innerContent = block.content as
                | Array<Record<string, unknown>>
                | undefined;
              void this.handlePRCreatedFromContent(innerContent ?? []);
            }
            if (toolUseId && this.pendingBashCommands.has(toolUseId)) {
              const cmd = this.pendingBashCommands.get(toolUseId)!;
              this.pendingBashCommands.delete(toolUseId);
              if (isPushCommand('Bash', cmd)) {
                void this.handlePushDetected();
              }
              if (isPRCreateCommand('Bash', cmd) && !this.prDetectedLive) {
                const innerText = extractTextFromToolResultEvent(block);
                void this.handlePRCreatedFromBashOutput(innerText);
              }
              if (isPRCloseCommand('Bash', cmd)) {
                this.handlePRCloseCommand();
              }
            }
          }
        }
      }
    }

    // Extract permission_denials from result event and broadcast to UI.
    // Also signal turn completion so the server can check for new commits.
    if (rawType === 'result') {
      this._turnInFlight = false;
      const interruptedTurn = this._interruptRequested;
      this._interruptRequested = false;
      this._lastTurnInterrupted = interruptedTurn;
      if (interruptedTurn) {
        try {
          updateSessionStatus(this.sessionId, 'idle');
        } catch {
          // Best-effort — DB may be unavailable or mocked without this function.
        }
        this.broadcast({
          type: 'session_status',
          sessionId: this.sessionId,
          status: 'idle',
        });
      }
      if (event.is_error !== true || interruptedTurn) {
        try {
          clearSessionPauseReasonIf(
            this.sessionId,
            LIVENESS_PAUSE_REASONS,
            'turn_completed',
          );
        } catch {
          // Best-effort — DB may be unavailable or mocked without this function.
        }
      }
      const pr = getPRBySessionId(this.sessionId);
      if (pr?.review_session_id || (pr && isPreReviewBlocked(pr))) {
        // Gate on actual HEAD SHA advance — skip when no new commits were made.
        void (async () => {
          let currentHeadSha: string | null = null;
          if (this.worktreePath) {
            try {
              currentHeadSha = await gitAsync(
                ['rev-parse', 'HEAD'],
                this.worktreePath,
              );
            } catch {
              // git unavailable — proceed unconditionally
            }
          }
          if (
            currentHeadSha === null ||
            currentHeadSha !== pr.last_signalled_head_sha
          ) {
            sessionLog(
              this.sessionId,
              `turn complete — PR #${pr.pr_number} eligible for push signal, signalling push_detected (head=${currentHeadSha?.slice(0, 7) ?? 'unknown'})`,
            );
            await this.handlePushDetected();
          } else {
            sessionLog(
              this.sessionId,
              `turn complete — PR #${pr.pr_number} eligible for push signal, skipping push_detected (head unchanged at ${currentHeadSha.slice(0, 7)})`,
            );
          }
        })();
      }

      // Ack pending review comments on successful turn completion so the
      // next poll doesn't re-deliver already-consumed feedback.
      if (pr && event.is_error !== true) {
        ackPendingComments(pr.pr_number, pr.repo);
      }

      // Deliver any undelivered inbox items at the turn boundary.
      if (event.is_error !== true) {
        void this.deliverInboxItems();
      }

      const denials = event.permission_denials as
        | PermissionDenial[]
        | undefined;
      sessionLog(
        this.sessionId,
        `RESULT stop_reason=${event.stop_reason} denials=${JSON.stringify(denials)}`,
      );
      if (denials && denials.length > 0) {
        const ts = Date.now();
        for (const d of denials) {
          insertPermissionDenial({
            session_id: this.sessionId,
            tool_name: d.tool_name,
            tool_use_id: d.tool_use_id,
            tool_input: JSON.stringify(d.tool_input),
            timestamp: ts,
          });
        }
        this.broadcast({
          type: 'permission_denials',
          sessionId: this.sessionId,
          denials,
        });
      }

      if (isAuthFailureEvent(event)) {
        if (!this.authFailureDetected) {
          this.authFailureDetected = true;
          sessionLog(this.sessionId, 'CLI authentication failure detected');
        }
        // is_error results leave the CLI hanging on stdin; close it so it exits.
        if (event.type === 'result') {
          Promise.resolve(this.runner.endSession()).catch((err) => {
            sessionLog(
              this.sessionId,
              `endSession (auth-failure close) failed: ${(err as Error).message}`,
            );
          });
        }
      }

      // Detect context overflow before the session exits (or mid-session).
      if (!this.contextOverflowDetected && isContextOverflow(event)) {
        this.contextOverflowDetected = true;
        sessionLog(this.sessionId, 'context overflow detected');
        this.broadcast({
          type: 'context_overflow_detected',
          sessionId: this.sessionId,
        });
        // The 'prompt is too long' variant (is_error=true) causes the CLI to emit
        // the error result then hang waiting for more stdin input.  Close stdin now
        // so the subprocess exits and runner.run() returns, allowing the escalation
        // path to fire.
        if (event.is_error === true) {
          Promise.resolve(this.runner.endSession()).catch((err) => {
            sessionLog(
              this.sessionId,
              `endSession (context-overflow close) failed: ${(err as Error).message}`,
            );
          });
        }
      }
    }

    // Persist event to SQLite then broadcast
    const eventType = toEventType(rawType);
    const cappedEvent = capSubagentToolResults(event, this.subagentToolUseIds);
    let payload = JSON.stringify(cappedEvent);

    // Extract message ID from assistant/message events for deduplication.
    // The Claude CLI emits multiple incremental streaming events per message,
    // all sharing the same message.id. We keep only the latest payload.
    let messageId: string | undefined;
    if (rawType === 'assistant' || rawType === 'message') {
      const msg = event.message as Record<string, unknown> | undefined;
      if (msg?.id && typeof msg.id === 'string') {
        messageId = msg.id;
      }
    }

    // Merge content blocks for assistant events: accumulate text and tool_use
    // across all streaming events for this message so neither is dropped.
    if (
      messageId != null &&
      (rawType === 'assistant' || rawType === 'message')
    ) {
      const msg = event.message as Record<string, unknown> | undefined;
      if (msg && Array.isArray(msg.content)) {
        const incomingContent = msg.content as Array<Record<string, unknown>>;
        const existingContent = this.messageContentMap.get(messageId) ?? [];
        const mergedContent = mergeAssistantContent(
          existingContent,
          incomingContent,
        );
        this.messageContentMap.set(messageId, mergedContent);
        payload = JSON.stringify({
          ...event,
          message: { ...msg, content: mergedContent },
        });

        // Detect the <pr-body>…</pr-body> marker in session text, guarded by
        // message ID so streaming chunks don't fire multiple times.
        if (!this.processedPRBodyMessageIds.has(messageId)) {
          const accumulatedText = mergedContent
            .filter((b) => b.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text as string)
            .join('');
          const markerMatch = accumulatedText.match(PR_BODY_MARKER_REGEX);
          if (markerMatch) {
            this.processedPRBodyMessageIds.add(messageId);
            this.prBodyMarkerPromise = this.handlePRBodyMarker(
              markerMatch[1].trim(),
            );
          }
        }
      }
    }

    const existingRowId =
      messageId != null ? this.messageIdMap.get(messageId) : undefined;
    const rowId = upsertSessionEvent(
      {
        session_id: this.sessionId,
        event_type: eventType,
        payload,
        timestamp: Date.now(),
        message_id: messageId ?? null,
      },
      existingRowId,
    );
    if (messageId != null) {
      this.messageIdMap.set(messageId, rowId);
    }

    // On each assistant text event, update live context occupancy so the
    // frontend can display it during long single-turn sessions that emit no
    // result events until the very end.
    if (rawType === 'assistant' || rawType === 'message') {
      const msg = event.message as
        | {
            usage?: {
              input_tokens?: number;
              cache_read_input_tokens?: number;
              cache_creation_input_tokens?: number;
            };
          }
        | undefined;
      const usage = msg?.usage;
      if (usage) {
        const occupancy =
          (usage.input_tokens ?? 0) +
          (usage.cache_read_input_tokens ?? 0) +
          (usage.cache_creation_input_tokens ?? 0);
        if (occupancy > 0) {
          setContextOccupancy(this.sessionId, occupancy);
          this.broadcast({
            type: 'session_updated',
            sessionId: this.sessionId,
            totalInputTokens: this.totalInputTokens,
            totalOutputTokens: this.totalOutputTokens,
            contextOccupancyTokens: occupancy,
            contextOccupancyFraction:
              occupancy / AgentSession.contextWindowForModel(this.model),
            cacheReadTokens: usage.cache_read_input_tokens ?? 0,
            cacheCreationTokens: usage.cache_creation_input_tokens ?? 0,
          });
        }
      }
    }

    // After each result event (one per turn), update token counters and broadcast
    // session_updated so the frontend receives live totals during execution.
    // NOTE: do NOT call setContextOccupancy here — result.usage.cache_read_input_tokens
    // is the SUM across every API call in the turn (cumulative), not a single-call
    // prompt size, so it would produce wildly inflated occupancy values. The
    // assistant-event handler above keeps context_occupancy_tokens correct.
    if (rawType === 'result') {
      const usageData = event.usage as
        | {
            input_tokens?: number;
            output_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          }
        | undefined;
      const inputTokens = usageData?.input_tokens ?? 0;
      const outputTokens = usageData?.output_tokens ?? 0;
      if (inputTokens > 0 || outputTokens > 0) {
        this.totalInputTokens += inputTokens;
        this.totalOutputTokens += outputTokens;
        incrementTokens(this.sessionId, inputTokens, outputTokens);
      }
      const cacheReadTokens = usageData?.cache_read_input_tokens ?? 0;
      const cacheCreationTokens = usageData?.cache_creation_input_tokens ?? 0;
      if (cacheReadTokens > 0 || cacheCreationTokens > 0) {
        incrementCacheTokens(
          this.sessionId,
          cacheReadTokens,
          cacheCreationTokens,
        );
      }
      this.broadcast({
        type: 'session_updated',
        sessionId: this.sessionId,
        totalInputTokens: this.totalInputTokens,
        totalOutputTokens: this.totalOutputTokens,
      });
      // A completed turn means the API has recovered — reset the in-session
      // overload retry budget so a future 529/500 gets the full bounded
      // retry allowance again instead of inheriting an exhausted count.
      if (event.is_error !== true) {
        this.sessionManager?.clearInSessionOverloadBudget?.(this.sessionId);
        const enqueue = this.sessionManager?.enqueueFeedback?.bind(
          this.sessionManager,
        );
        if (enqueue && !this.hasEnded) {
          void handleTurnEnd(
            this.sessionId,
            this.turnEndWakeState,
            enqueue,
          ).catch((err) =>
            logger.warn(
              `[AgentSession] turn-end wake check failed for ${this.sessionId}: ${(err as Error).message}`,
            ),
          );
        }
      }
    }

    // Skip broadcasting user events that contain only system-injected content
    // (CLAUDE.md bootstrap, system reminders). They are stored in DB for debugging
    // but are noise in the transcript UI.
    if (rawType === 'user' && isSystemOnlyUserEvent(payload)) {
      return;
    }

    this.broadcast({
      type: 'session_event',
      sessionId: this.sessionId,
      eventType: eventKind({ event_type: eventType, payload }),
      content: payload,
      ...(messageId != null && { messageId }),
    });

    // Detect in-session transient API error (529/500) in a live session.
    // The CLI may surface these without exiting, so the normal exit-based retry
    // path never fires. Pause immediately instead.
    if (rawType === 'error' && this.isTransientApiError()) {
      this.handleInSessionApiError();
    }
  }

  /**
   * Parse PR data from the content blocks of a mcp__github__create_pull_request tool_result,
   * upsert the PR to SQLite with full metadata, and broadcast pr_created.
   */
  private async handlePRCreatedFromContent(
    contentBlocks: Array<Record<string, unknown>>,
  ): Promise<void> {
    if (this.prDetectedLive) return;

    let text = '';
    for (const block of contentBlocks) {
      if (block.type === 'text' && typeof block.text === 'string') {
        text += block.text;
      }
    }

    let prShape: GitHubPRShape = {};
    try {
      const parsed = JSON.parse(text) as GitHubPRShape;
      if (parsed && typeof parsed === 'object' && parsed.html_url) {
        prShape = parsed;
      }
    } catch {
      // Not JSON — fall back to regex extraction of URL only
    }

    const prUrl = prShape.html_url ?? text.match(PR_URL_REGEX)?.[0];
    if (!prUrl) return;
    await this.handlePRDetected(prUrl, prShape);
  }

  /**
   * Extract the PR URL from the stdout of a `gh pr create` Bash invocation
   * and upsert the PR row (without full GitHub API metadata).
   */
  private async handlePRCreatedFromBashOutput(text: string): Promise<void> {
    if (this.prDetectedLive) return;

    let prShape: GitHubPRShape = {};
    try {
      const parsed = JSON.parse(text) as GitHubPRShape;
      if (parsed && typeof parsed === 'object') {
        // gh pr create --json url emits {"url":"..."}, MCP shape uses html_url
        const resolvedUrl = parsed.html_url ?? parsed.url;
        if (resolvedUrl) {
          prShape = { ...parsed, html_url: resolvedUrl };
        }
      }
    } catch {
      // Not JSON — fall back to regex
    }

    const prUrl = prShape.html_url ?? text.match(PR_URL_REGEX)?.[0];
    if (!prUrl) return;
    await this.handlePRDetected(prUrl, prShape);
  }

  /**
   * Called when a `gh pr close`/`gh pr reopen` Bash command completes for
   * this session's own PR. Marks the PR row so PRMergeWatcher can defer
   * terminalization of a session-initiated close while the session is live,
   * instead of treating it the same as a human close.
   */
  private handlePRCloseCommand(): void {
    const pr = getPRBySessionId(this.sessionId);
    if (!pr) return;
    markSessionInitiatedPRClose(pr.pr_number, pr.repo);
    sessionLog(
      this.sessionId,
      `gh pr close/reopen detected — marked PR #${pr.pr_number} session_initiated_close_at`,
    );
  }

  /**
   * Called when this session's test run settles. Opens the PR from a held
   * body if the run passed for the held tree; otherwise just drops the hold.
   */
  async openHeldPullRequest(passedContentHash: string | null): Promise<void> {
    const held = this.heldPrBody;
    this.heldPrBody = null;
    if (!held || passedContentHash !== held.contentHash) return;
    await this.handlePRBodyMarker(held.body);
  }

  /** True when this (tree, kind) refusal was not already messaged; records it. */
  private shouldSendGateRefusal(
    contentHash: string | null,
    kind: 'queued' | 'running' | 'no_run' | 'vacuous',
  ): boolean {
    const hash = contentHash ?? '';
    const last = this.lastGateRefusal;
    if (last && last.contentHash === hash && last.kind === kind) return false;
    this.lastGateRefusal = { contentHash: hash, kind };
    return true;
  }

  /**
   * Handle a <pr-body>…</pr-body> marker emitted by the session.
   * Validates the body, then either creates a new PR or updates an existing one.
   * Invalid body → re-prompts the session over stdin; no PR opened.
   */
  private async handlePRBodyMarker(body: string): Promise<void> {
    this.heldPrBody = null;
    if (!this.githubClient) {
      sessionLog(
        this.sessionId,
        '<pr-body> marker found but githubClient not configured — skipping',
      );
      return;
    }

    // Validate before creating — invalid body re-prompts; no PR opened.
    const validation = validatePRBody(body, this.getPrBodyConfig());
    if (!validation.valid) {
      const oversizedSections = validation.oversizedSections ?? [];
      sessionLog(
        this.sessionId,
        `PR creation failed: validation — missing required sections: ${validation.missingSections.join(', ')}` +
          (oversizedSections.length > 0
            ? `; oversized sections: ${oversizedSections.join(', ')}`
            : ''),
      );
      const messageParts: string[] = [];
      if (validation.missingSections.length > 0) {
        const missing = validation.missingSections
          .map((s) => `\`${s}\``)
          .join(', ');
        messageParts.push(
          `The PR body is missing required sections: ${missing}.`,
        );
      }
      if (oversizedSections.length > 0) {
        const oversized = oversizedSections.map((s) => `\`${s}\``).join(', ');
        messageParts.push(
          `The following sections exceed their configured length limit: ${oversized}.`,
        );
      }
      messageParts.push(
        `Please fix the body and re-emit it inside a <pr-body>…</pr-body> marker in your next message.`,
      );
      this.sendMessage(messageParts.join('\n\n'));
      return;
    }

    // Check for an existing PR for this session (idempotent update path).
    const existingPR = getPRBySessionId(this.sessionId);
    if (existingPR) {
      sessionLog(
        this.sessionId,
        `<pr-body> marker — updating body of existing PR #${existingPR.pr_number}`,
      );
      try {
        await this.githubClient.updatePR(
          existingPR.repo,
          existingPR.pr_number,
          {
            body,
          },
        );
        recordEvent({
          event_type: 'pr_body_updated_via_marker',
          actor_type: 'ai',
          actor_id: this.sessionId,
          project_id: this.projectId || null,
          task_id: this.taskId || null,
          payload: { pr_number: existingPR.pr_number, repo: existingPR.repo },
        });
      } catch (e) {
        logger.warn(
          `[AgentSession] updatePR #${existingPR.pr_number} failed: ${(e as Error).message}`,
        );
      }
      return;
    }

    // No existing PR — create one.
    sessionLog(this.sessionId, '<pr-body> marker — creating PR via REST');

    let baseBranch = 'dev';
    try {
      const project = getProjectById(this.projectId);
      baseBranch = project?.baseBranch ?? 'dev';
      if (project) {
        try {
          // Resolved separately from the project lookup above so that a
          // milestone-id lookup failure (e.g. no `sessions` row/table in a
          // narrower test harness) falls back to the already-resolved
          // project.baseBranch instead of clobbering it back to 'dev'.
          const milestoneId = getSessionMilestoneId(this.sessionId) ?? null;
          baseBranch = resolveStartingPoint(project, milestoneId).startingPoint;
        } catch {
          // milestone resolution failed — keep project.baseBranch above
        }
      }
    } catch {
      // project lookup failed — keep 'dev' default
    }

    let branch: string;
    let repo: string;
    try {
      branch = execSync('git branch --show-current', {
        cwd: this.worktreePath,
        encoding: 'utf-8',
        stdio: 'pipe',
      }).trim();

      const remoteUrl = execSync('git remote get-url origin', {
        cwd: this.worktreePath,
        encoding: 'utf-8',
        stdio: 'pipe',
      }).trim();
      const repoMatch = remoteUrl.match(
        /github\.com[:/]([^/]+\/[^.]+?)(?:\.git)?$/,
      );
      repo = repoMatch ? repoMatch[1] : GITHUB_REPO;
    } catch (e) {
      sessionLog(
        this.sessionId,
        `PR creation failed: could not read git info — ${(e as Error).message}`,
      );
      return;
    }

    if (!branch) {
      sessionLog(
        this.sessionId,
        `PR creation failed: detached HEAD — no current branch. Run git checkout -b feature/<task-name> first.`,
      );
      recordEvent({
        event_type: 'pr_creation_failed',
        actor_type: 'system',
        actor_id: this.sessionId,
        project_id: this.projectId || null,
        task_id: this.taskId || null,
        payload: {
          stage: 'branch',
          error: 'detached HEAD — no current branch',
        },
      });
      this.sendMessage(
        `The worktree is in detached HEAD state — there is no current branch, so I cannot open a PR.\n\n` +
          `Please run \`git checkout -b feature/<task-name>\` to create a branch, then re-emit the ` +
          `\`<pr-body>\` marker so I can push and open the PR.`,
      );
      return;
    }

    // Gate: require a passing test.request cache entry for this exact tree
    // before pushing/opening a PR. This is the sole path that pushes a
    // branch and opens a PR for a standard coding session — create_pull_request
    // itself is never in a standard session's tool allowlist — so this is
    // the one place that needs to enforce it.
    let contentHash: string | null = null;
    try {
      contentHash = await computeWholeTreeContentHash(this.worktreePath);
    } catch (e) {
      logger.warn(
        `[AgentSession] worktree content hash failed for PR gate: ${(e as Error).message}`,
      );
    }
    const fullRun = contentHash
      ? getLatestTestRequestRun(this.projectId, contentHash, 'full')
      : undefined;
    const scopedRun = contentHash
      ? getLatestTestRequestRun(this.projectId, contentHash, 'scoped')
      : undefined;
    const fullRunSatisfiesGate = testRequestRunSatisfiesGate(fullRun);
    const scopedRunSatisfiesGate = testRequestRunSatisfiesGate(scopedRun);
    // A scoped pass whose base_sha is set (base-relative scoping) only
    // satisfies the gate if it still matches the branch's current base —
    // otherwise it was computed against a since-superseded base. A scoped
    // pass with base_sha unset (base-independent scoping) is unaffected by
    // base drift. Best-effort: a failed lookup here just makes a base-sha'd
    // scoped row not satisfy the gate, falling back to requiring a full pass.
    let currentBaseSha: string | null = null;
    if (scopedRunSatisfiesGate && scopedRun?.base_sha != null) {
      try {
        execSync(`git fetch origin ${baseBranch}`, {
          cwd: this.worktreePath,
          encoding: 'utf-8',
          stdio: 'pipe',
        });
        currentBaseSha = execSync(`git rev-parse origin/${baseBranch}`, {
          cwd: this.worktreePath,
          encoding: 'utf-8',
          stdio: 'pipe',
        }).trim();
      } catch (e) {
        logger.warn(
          `[AgentSession] base sha resolution failed for scoped test-request gate check: ${(e as Error).message}`,
        );
      }
    }
    const scopedPasses =
      scopedRunSatisfiesGate &&
      (scopedRun?.base_sha == null || scopedRun?.base_sha === currentBaseSha);
    const gatePasses = fullRunSatisfiesGate || scopedPasses;
    if (!gatePasses) {
      sessionLog(
        this.sessionId,
        'PR creation blocked: no passing test.request cache entry for the current tree',
      );
      recordEvent({
        event_type: 'pr_creation_failed',
        actor_type: 'system',
        actor_id: this.sessionId,
        project_id: this.projectId || null,
        task_id: this.taskId || null,
        payload: {
          stage: 'test_request_gate',
          error: 'no passing test.request cache entry for the current tree',
        },
      });
      const queued = contentHash
        ? findQueuedOrRunningTestRequest(this.projectId, contentHash)
        : undefined;
      if (queued && contentHash) {
        this.heldPrBody = { body, contentHash };
        if (this.shouldSendGateRefusal(contentHash, queued.status)) {
          this.sendMessage(
            `Run ${queued.runId} for this exact tree is ${queued.status}` +
              (queued.status === 'queued'
                ? ` (position ${queued.position} of ${queued.queueDepth})`
                : '') +
              `; your PR body is held and ` +
              `the PR opens automatically when it passes — end your turn and do not re-emit the ` +
              `\`<pr-body>\` marker.`,
          );
        }
      } else if (this.shouldSendGateRefusal(contentHash, 'no_run')) {
        this.sendMessage(
          `I can't open a PR yet — there's no passing test.request result recorded for the current ` +
            `tree. Please request a test run (test.request) for this tree, wait for it to pass, then ` +
            `re-emit the \`<pr-body>\` marker so I can push and open the PR.`,
        );
      }
      return;
    }

    // The passing run above only proves the process exited 0 — it doesn't
    // prove any assertion actually executed. A run whose structured JUnit
    // result collected zero passed/failed/errored cases (nothing ran, or
    // every case was skipped) is a "pass" that verifies nothing, so it must
    // not satisfy this gate on its own. Only applied when the project
    // actually attempted JUnit-XML acquisition for this run
    // (test_report_acquisition_attempted) — a project with no
    // test_report_glob configured never has a structured_result to check,
    // and that absence must not be conflated with an attempted-but-empty
    // acquisition (isVacuousResult(null) === true), or every project
    // without structured reporting would be permanently blocked here.
    const winningRun = fullRunSatisfiesGate ? fullRun : scopedRun;
    const acquisitionAttempted = Boolean(
      winningRun?.test_report_acquisition_attempted,
    );
    // Per-test outcomes via the accessor, which survives the transient
    // structured_result clear. A parse failure means vacuousness is genuinely
    // unknown, not vacuous — folding it into the vacuous verdict would block
    // a legitimate passing PR on a misleading "zero assertions" message, so
    // fail open (same as this function's other infra-failure handling above).
    const outcomes = winningRun ? readRunTestOutcomes(winningRun) : null;
    const structuredResultParseFailed = outcomes?.parseFailed ?? false;
    const nothingExercised = outcomes?.nothingExercised === true;
    const isVacuous =
      outcomes && outcomes.source !== 'none'
        ? outcomes.totals.passed +
            outcomes.totals.failed +
            outcomes.totals.errors ===
          0
        : true;
    if (nothingExercised) {
      sessionLog(
        this.sessionId,
        'PR creation proceeding: the passing test.request run is a declared nothing-exercised outcome (every command declared, none claimed a changed path)',
      );
    } else if (
      acquisitionAttempted &&
      !structuredResultParseFailed &&
      isVacuous
    ) {
      sessionLog(
        this.sessionId,
        'PR creation blocked: the passing test.request run executed zero assertions (nothing collected, or fully skipped)',
      );
      recordEvent({
        event_type: 'pr_creation_failed',
        actor_type: 'system',
        actor_id: this.sessionId,
        project_id: this.projectId || null,
        task_id: this.taskId || null,
        payload: {
          stage: 'test_request_gate',
          error: 'passing test.request run executed zero assertions (vacuous)',
        },
      });
      if (this.shouldSendGateRefusal(contentHash, 'vacuous')) {
        this.sendMessage(
          `I can't open a PR yet — the passing test.request result for the current tree executed zero ` +
            `assertions (nothing was collected, or every test case was skipped). Please make sure your ` +
            `new/modified test actually runs and asserts something, request a test run, then re-emit the ` +
            `\`<pr-body>\` marker so I can push and open the PR.`,
        );
      }
      return;
    }

    // Proactive workflow-scope check: diff the branch against base and skip
    // the doomed push entirely if it touches a credential-ceiling path — the
    // reactive isWorkflowScopeDenied match below stays in place as a
    // backstop for whatever this diff-based check misses (e.g. base branch
    // resolution failures upstream). Fetch the base first: the worktree's
    // local baseBranch ref only advances when someone merges/deploys into
    // the shared repo it shares refs with, so a stale local ref can make a
    // three-dot diff attribute other PRs' merged commits to this branch.
    try {
      execSync(`git fetch origin ${baseBranch}`, {
        cwd: this.worktreePath,
        encoding: 'utf-8',
        stdio: 'pipe',
      });
      const changedFiles = execSync(
        `git diff --name-only origin/${baseBranch}...${branch}`,
        { cwd: this.worktreePath, encoding: 'utf-8', stdio: 'pipe' },
      )
        .split('\n')
        .map((f) => f.trim())
        .filter(Boolean);
      if (matchesWorkflowScopeDenylist(changedFiles)) {
        setSessionPauseReason(
          this.sessionId,
          serializePauseReason(
            pauseReasonFromCanonical(
              'workflow_scope_denied',
              'This branch edits .github/workflows/ but the auto-dispatch PAT lacks the `workflow` scope. ' +
                'Push requires a workflow-scoped credential; land this change via an interactive ' +
                'remote-control session (its `gh` credential carries `workflow` scope), or once ' +
                'available, stage the ops PR-creation intent path instead.',
            ),
          ),
        );
        return;
      }
    } catch (e) {
      // Diff computation failed (e.g. base ref not fetched locally) — fall
      // through to the push attempt; the reactive isWorkflowScopeDenied
      // match below still catches an actual workflow-scope rejection.
      logger.warn(
        `[AgentSession] proactive workflow-scope diff check failed: ${(e as Error).message}`,
      );
    }

    // Push the branch to origin so GitHub can find it when createPR is called.
    // Re-pushing an already-current branch is a harmless fast-forward no-op.
    try {
      execSync(`git push -u origin ${branch}`, {
        cwd: this.worktreePath,
        encoding: 'utf-8',
        stdio: 'pipe',
      });
    } catch (e) {
      const msg = (e as Error).message;
      sessionLog(
        this.sessionId,
        `PR creation failed: git push of branch "${branch}" to origin rejected — ${msg.slice(0, 200)}`,
      );
      logger.error(
        `[AgentSession] git push for <pr-body> marker failed: ${msg}`,
      );
      recordEvent({
        event_type: 'pr_creation_failed',
        actor_type: 'system',
        actor_id: this.sessionId,
        project_id: this.projectId || null,
        task_id: this.taskId || null,
        payload: { stage: 'push', error: msg },
      });
      // Workflow-scope rejection: the PAT cannot push .github/workflows/ files.
      // No retry can fix this credential gap — pause immediately as needs_attention.
      if (isWorkflowScopeDenied(msg)) {
        setSessionPauseReason(
          this.sessionId,
          serializePauseReason(
            pauseReasonFromCanonical(
              'workflow_scope_denied',
              'This task edits .github/workflows/ but the auto-dispatch PAT lacks the `workflow` scope. ' +
                'Push requires a workflow-scoped credential; land this change via an interactive ' +
                'remote-control session (its `gh` credential carries `workflow` scope), or once ' +
                'available, stage the ops PR-creation intent path instead.',
            ),
          ),
        );
        return;
      }
      // Bounded retry: derive count from persisted events so it survives re-prompts.
      // The event recorded above is already included, so priorCount >= 1 here.
      const priorCount = countPushFailureEvents(this.sessionId);
      const PUSH_RETRY_LIMIT = 2;
      if (priorCount <= PUSH_RETRY_LIMIT) {
        this.sendMessage(
          `I couldn't push your branch \`${branch}\` to origin (${msg}). ` +
            `Please run \`git push -u origin ${branch}\` yourself, then re-emit the ` +
            `\`<pr-body>\` marker so I can open the PR.`,
        );
      } else {
        setSessionPauseReason(this.sessionId, 'pr_creation_failed');
      }
      return;
    }

    const persistedTaskName = getSession(this.sessionId)?.task_name;
    const taskName = persistedTaskName || branch.replace(/^feature\//, '');
    const title = `feat: ${taskName}`;

    await this.createPRWithRetry(
      repo,
      { title, body, head: branch, base: baseBranch },
      branch,
    );
  }

  private async createPRWithRetry(
    repo: string,
    params: { title: string; body: string; head: string; base: string },
    branch: string,
  ): Promise<void> {
    const MAX_ATTEMPTS = 3;
    const BACKOFF_MS = [2000, 4000, 8000];

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        const created = await this.githubClient!.createPR(repo, {
          ...params,
          draft: true,
        });

        const prShape: GitHubPRShape = {
          number: created.number,
          html_url: created.html_url,
          title: created.title,
          body: created.body,
          head: { ref: created.head.ref, sha: created.head.sha },
          base: { ref: created.base.ref },
          state: created.state,
          created_at: created.created_at,
          updated_at: created.updated_at,
          draft: created.draft,
        };

        await this.handlePRDetected(created.html_url, prShape);
        sessionLog(
          this.sessionId,
          `PR creation succeeded: PR #${created.number} at ${created.html_url}`,
        );
        return;
      } catch (e) {
        const msg = (e as Error).message;

        // 422 "A pull request already exists" → divert to update path.
        if (/422/.test(msg) && /pull request already exists/i.test(msg)) {
          const existingPR = getPRBySessionId(this.sessionId);
          const parsedNum = extractPRNumberFromError(msg);
          const existingNum = existingPR?.pr_number ?? parsedNum;
          sessionLog(
            this.sessionId,
            `PR creation failed: duplicate PR on branch "${branch}" (existing PR #${existingNum ?? '?'}). ` +
              `If the existing PR is stale, the operator must close it before this session can create a new one.`,
          );
          if (existingPR) {
            try {
              await this.githubClient!.updatePR(
                existingPR.repo,
                existingPR.pr_number,
                {
                  body: params.body,
                },
              );
            } catch (ue) {
              logger.warn(
                `[AgentSession] updatePR fallback #${existingPR.pr_number} failed: ${(ue as Error).message}`,
              );
            }
          }
          return;
        }

        // 422 "head branch not found" → divert to push-failure path.
        if (/422/.test(msg) && /head.*not found|head branch/i.test(msg)) {
          sessionLog(
            this.sessionId,
            `PR creation failed: branch "${branch}" not found on origin — GitHub rejected the head ref. Did the prior push step succeed?`,
          );
          logger.error(
            `[AgentSession] createPR 422 head-not-found — diverting to push-failure path: ${msg}`,
          );
          recordEvent({
            event_type: 'pr_creation_failed',
            actor_type: 'system',
            actor_id: this.sessionId,
            project_id: this.projectId || null,
            task_id: this.taskId || null,
            payload: { stage: 'push', error: msg },
          });
          const priorCount = countPushFailureEvents(this.sessionId);
          const PUSH_RETRY_LIMIT = 2;
          if (priorCount <= PUSH_RETRY_LIMIT) {
            this.sendMessage(
              `I couldn't push your branch \`${branch}\` to origin (${msg}). ` +
                `Please run \`git push -u origin ${branch}\` yourself, then re-emit the ` +
                `\`<pr-body>\` marker so I can open the PR.`,
            );
          } else {
            setSessionPauseReason(this.sessionId, 'pr_creation_failed');
          }
          return;
        }

        // Any other 422 is a terminal client error — don't retry.
        if (/422/.test(msg)) {
          sessionLog(
            this.sessionId,
            `PR creation failed: GitHub 422 client error — ${msg.slice(0, 300)}`,
          );
          logger.error(`[AgentSession] createPR terminal 422: ${msg}`);
          recordEvent({
            event_type: 'pr_creation_failed',
            actor_type: 'system',
            actor_id: this.sessionId,
            project_id: this.projectId || null,
            task_id: this.taskId || null,
            payload: { stage: 'create', error: msg },
          });
          setSessionPauseReason(this.sessionId, 'pr_creation_failed');
          return;
        }

        // 404 — branch or repo not found on GitHub.
        if (/\b404\b/.test(msg)) {
          sessionLog(
            this.sessionId,
            `PR creation failed: branch "${branch}" not found on origin (GitHub 404). Did the prior push step succeed?`,
          );
          logger.error(`[AgentSession] createPR 404 not-found: ${msg}`);
          recordEvent({
            event_type: 'pr_creation_failed',
            actor_type: 'system',
            actor_id: this.sessionId,
            project_id: this.projectId || null,
            task_id: this.taskId || null,
            payload: { stage: 'create', error: msg },
          });
          setSessionPauseReason(this.sessionId, 'pr_creation_failed');
          return;
        }

        // 401/403 auth errors — terminal, never retry.
        if (/\b40[13]\b/.test(msg)) {
          sessionLog(
            this.sessionId,
            `PR creation failed: GitHub auth/permission denied (${msg.slice(0, 200)}). Check GITHUB_TOKEN scope.`,
          );
          logger.error(`[AgentSession] createPR auth error: ${msg}`);
          recordEvent({
            event_type: 'pr_creation_failed',
            actor_type: 'system',
            actor_id: this.sessionId,
            project_id: this.projectId || null,
            task_id: this.taskId || null,
            payload: { stage: 'create', error: msg },
          });
          setSessionPauseReason(this.sessionId, 'pr_creation_failed');
          return;
        }

        // Transient error (5xx / network / timeout / fetch) — retry with backoff.
        const isTransient =
          /5\d\d/.test(msg) ||
          /ECONNRESET|ETIMEDOUT|ENOTFOUND|network|socket|timeout|fetch failed/i.test(
            msg,
          );

        if (!isTransient || attempt === MAX_ATTEMPTS - 1) {
          sessionLog(
            this.sessionId,
            `PR creation failed with unexpected error: ${msg.slice(0, 300)}`,
          );
          logger.error(
            `[AgentSession] createPR via <pr-body> marker failed (attempt ${attempt + 1}/${MAX_ATTEMPTS}): ${msg}`,
          );
          recordEvent({
            event_type: 'pr_creation_failed',
            actor_type: 'system',
            actor_id: this.sessionId,
            project_id: this.projectId || null,
            task_id: this.taskId || null,
            payload: { stage: 'create', error: msg },
          });
          setSessionPauseReason(this.sessionId, 'pr_creation_failed');
          return;
        }

        sessionLog(
          this.sessionId,
          `PR creation failed: GitHub server error (transient, attempt ${attempt + 1}/${MAX_ATTEMPTS}). Retrying in ${BACKOFF_MS[attempt]}ms.`,
        );
        logger.warn(
          `[AgentSession] createPR transient error (attempt ${attempt + 1}/${MAX_ATTEMPTS}), retrying in ${BACKOFF_MS[attempt]}ms: ${msg}`,
        );
        await new Promise((r) => setTimeout(r, BACKOFF_MS[attempt]));
      }
    }
  }

  /**
   * Core PR detection: upsert the pull_requests row, broadcast pr_created,
   * and emit the pr_opened event. Shared by MCP and Bash detection paths.
   */
  private async handlePRDetected(
    prUrl: string,
    prShape: GitHubPRShape,
  ): Promise<void> {
    if (this.prDetectedLive) return;

    const repoMatch = prUrl.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
    if (!repoMatch) return;

    const repo = repoMatch[1];
    const prNumber = prShape.number ?? parseInt(repoMatch[2], 10);
    const now = new Date().toISOString();

    // A resumed session constructs a fresh AgentSession, so prDetectedLive
    // starts false even though pull_requests already has a row for this
    // session's PR (the earlier session instance already emitted pr_opened
    // for it). Re-detecting the same PR here must not re-emit pr_opened —
    // that would re-enqueue a review job for an already-tracked PR on every
    // resume. Audit-only signal instead.
    const existingPR = getPRBySessionId(this.sessionId);
    if (
      existingPR &&
      existingPR.pr_number === prNumber &&
      existingPR.repo === repo
    ) {
      this.prUrl = prUrl;
      this.prDetectedLive = true;
      recordEvent({
        event_type: 'pr_detected_again',
        actor_type: 'ai',
        actor_id: this.sessionId,
        project_id: this.projectId || null,
        task_id: this.taskId || null,
        payload: { pr_number: prNumber, repo, pr_url: prUrl },
      });
      return;
    }

    this.prUrl = prUrl;
    this.prDetectedLive = true;

    if (this.taskId) resetTaskCrashCount(this.taskId);

    let upsertSucceeded = true;
    if (opensPr(this.sessionType)) {
      this.taskBackend()
        .attachPR(this.taskId, prUrl)
        .catch((e) => logger.error(`[AgentSession] attachPR failed: ${e}`));

      if (!prShape.title && this.githubClient) {
        try {
          const backfilled = await this.githubClient.fetchPR(repo, prNumber);
          prShape = {
            ...prShape,
            title: backfilled.title,
            body: prShape.body ?? backfilled.body,
            head: {
              ...prShape.head,
              ref: backfilled.headBranch,
              sha: prShape.head?.sha ?? backfilled.headSha ?? undefined,
            },
            base: { ...prShape.base, ref: backfilled.baseBranch },
          };
        } catch (e) {
          logger.warn(
            `[AgentSession] handlePRDetected: failed to backfill PR #${prNumber} metadata from GitHub — proceeding with URL-only upsert:`,
            e,
          );
        }
      }

      const upsertResult = upsertPullRequest({
        pr_number: prNumber,
        pr_url: prUrl,
        task_id: this.taskId,
        session_id: this.sessionId,
        repo,
        title: prShape.title ?? null,
        body: prShape.body ?? null,
        head_branch: prShape.head?.ref ?? null,
        base_branch: prShape.base?.ref ?? null,
        state: prShape.state ?? 'open',
        draft: prShape.draft ? 1 : 0,
        review_result: null,
        review_at: null,
        created_at: prShape.created_at ?? now,
        updated_at: prShape.updated_at ?? now,
        synced_at: now,
        node_id: null,
        head_sha: prShape.head?.sha ?? null,
        conflict_nudge_sha: null,
      });
      if (upsertResult === null) {
        // Repo not configured — no PR row written. Skip pr_created broadcast
        // and pr_opened emit so StuckSessionMonitor sees no PR row and routes
        // correctly (idle, not done) when the subprocess is still alive.
        logger.warn(
          `[AgentSession] handlePRDetected: upsertPullRequest rejected for repo "${repo}" — skipping pr_created broadcast`,
        );
        upsertSucceeded = false;
      }

      if (upsertSucceeded && this.sessionType === 'docs') {
        setHumanMergeOnly(prNumber, repo, true);
      }

      // If head_sha or body was missing from the tool response (live-detection path
      // where gh pr create does not include body in its stream output), fetch the
      // full PR from GitHub for accurate head_sha backfill and/or body validation.
      const needsHeadSha = !prShape.head?.sha;
      const needsBodyValidation = !prShape.body;
      if ((needsHeadSha || needsBodyValidation) && this.githubClient) {
        const ghClient = this.githubClient;
        void (async () => {
          try {
            const freshPR = await ghClient.fetchPR(repo, prNumber);
            if (needsHeadSha && freshPR.headSha) {
              setHeadSha(prNumber, repo, freshPR.headSha);
            }
            if (needsBodyValidation) {
              const bodyValidation = validatePRBody(
                freshPR.body,
                this.getPrBodyConfig(),
              );
              if (!bodyValidation.valid) {
                const isCorporate = getCorporateMode().gates.validatePRBody;
                recordEvent({
                  event_type: isCorporate
                    ? 'pr_body_invalid'
                    : 'pr_body_invalid_warning',
                  actor_type: 'ai',
                  actor_id: this.sessionId,
                  project_id: this.projectId || null,
                  task_id: this.taskId || null,
                  payload: {
                    pr_number: prNumber,
                    repo,
                    missing_sections: bodyValidation.missingSections,
                  },
                });
                if (isCorporate) {
                  setPauseReason(prNumber, repo, 'pr_body_invalid');
                  const comment = buildValidationComment(
                    bodyValidation.missingSections,
                  );
                  void ghClient
                    .createIssueComment(repo, prNumber, comment)
                    .catch((e) =>
                      logger.warn(
                        `[AgentSession] createIssueComment failed: ${e}`,
                      ),
                    );
                }
              }
            }
          } catch (e) {
            logger.warn(
              `[AgentSession] handlePRDetected: failed to fetch PR #${prNumber}:`,
              e,
            );
            if (needsBodyValidation) {
              logger.warn(
                `[AgentSession] handlePRDetected: skipping PR body validation for PR #${prNumber} — GitHub fetch failed (fail-open)`,
              );
            }
          }
        })();
      }

      // Validate PR body against required template (marker path: body present at detection time).
      if (prShape.body) {
        const bodyValidation = validatePRBody(
          prShape.body,
          this.getPrBodyConfig(),
        );
        if (!bodyValidation.valid) {
          const isCorporate = getCorporateMode().gates.validatePRBody;
          recordEvent({
            event_type: isCorporate
              ? 'pr_body_invalid'
              : 'pr_body_invalid_warning',
            actor_type: 'ai',
            actor_id: this.sessionId,
            project_id: this.projectId || null,
            task_id: this.taskId || null,
            payload: {
              pr_number: prNumber,
              repo,
              missing_sections: bodyValidation.missingSections,
            },
          });
          if (isCorporate) {
            setPauseReason(prNumber, repo, 'pr_body_invalid');
            if (this.githubClient) {
              const ghClient = this.githubClient;
              const comment = buildValidationComment(
                bodyValidation.missingSections,
              );
              void ghClient
                .createIssueComment(repo, prNumber, comment)
                .catch((e) =>
                  logger.warn(`[AgentSession] createIssueComment failed: ${e}`),
                );
            }
          }
        }
      }

      // File pollution check + auto-revert runs inline so AutoMerger never
      // sees a contaminated diff (must complete before pr_created WS broadcast).
      if (this.githubClient) {
        await this.runFilePollutionCheck(
          repo,
          prNumber,
          prShape.base?.ref ?? 'dev',
        );
      }

      // Apply ai-authored label server-side after PR creation.
      if (this.githubClient) {
        const ghClient = this.githubClient;
        void (async () => {
          try {
            await ghClient.ensureLabelExists(
              repo,
              'ai-authored',
              '0075ca',
              'Opened by an AI coding session',
            );
            await ghClient.addLabelToPR(repo, prNumber, 'ai-authored');
          } catch (e) {
            logger.warn(`[AgentSession] ai-authored label failed: ${e}`);
          }
        })();
      }
    }

    if (!upsertSucceeded) return;

    this.broadcast({
      type: 'pr_created',
      sessionId: this.sessionId,
      prUrl,
      ...(this.taskId && { taskId: this.taskId }),
    });
    logger.info(
      `[AgentSession] emitting pr_opened for PR #${prNumber} (${repo}) session=${this.sessionId}`,
    );
    this.emit('pr_opened', {
      prNumber,
      repo,
      taskId: this.taskId,
      taskUrl: this.taskUrl,
      contextUrl: this.projectContextUrl,
    });
    recordEvent({
      event_type: 'pr_opened',
      actor_type: 'ai',
      actor_id: this.sessionId,
      project_id: this.projectId || null,
      task_id: this.taskId || null,
      payload: { pr_number: prNumber, repo, pr_url: prUrl },
    });
    sessionLog(this.sessionId, `PR detected live: ${prUrl}`);
  }

  /**
   * Emit the push_detected EventEmitter event (always, for ReviewOrchestrator) and,
   * if a PR row exists for this session, also broadcast the WS push_detected message
   * with prNumber and repo included.
   */
  private async handlePushDetected(): Promise<void> {
    // SHA known to be on origin (already there, or just pushed); null when unknown.
    let confirmedHeadSha: string | null = null;
    // Auto-push any local commits ahead of origin before signalling.
    if (this.worktreePath) {
      try {
        const cwd = this.worktreePath;
        const branch = await gitAsync(
          ['rev-parse', '--abbrev-ref', 'HEAD'],
          cwd,
        );
        const localHead = await gitAsync(['rev-parse', 'HEAD'], cwd);
        const remoteHead =
          (
            await gitAsync(
              ['ls-remote', 'origin', branch],
              cwd,
              GIT_NETWORK_TIMEOUT_MS,
            )
          )
            .split(/\s+/)[0]
            ?.trim() || '';

        if (localHead && localHead === remoteHead) {
          confirmedHeadSha = localHead;
        }
        if (localHead && localHead !== remoteHead) {
          const aheadBehind = await gitAsync(
            ['rev-list', '--left-right', '--count', `origin/${branch}...HEAD`],
            cwd,
          );
          const [behind, ahead] = aheadBehind.split(/\s+/).map(Number);
          if (ahead > 0 && behind === 0) {
            sessionLog(
              this.sessionId,
              `auto-pushing ${ahead} local commit(s) on ${branch} (origin was at ${remoteHead.slice(0, 7)}, local at ${localHead.slice(0, 7)})`,
            );
            await gitAsync(
              ['push', 'origin', branch],
              cwd,
              GIT_NETWORK_TIMEOUT_MS,
            );
            confirmedHeadSha = localHead;
            this.broadcast({
              type: 'session_auto_pushed',
              sessionId: this.sessionId,
              branch,
              commits: ahead,
            });
          } else if (behind > 0) {
            const pr = getPRBySessionId(this.sessionId);
            if (this.rebaseNudgeCount < MAX_REBASE_NUDGES) {
              this.rebaseNudgeCount++;
              sessionLog(
                this.sessionId,
                `auto-push skipped: branch ${branch} has diverged (ahead=${ahead}, behind=${behind}) — sending rebase nudge ${this.rebaseNudgeCount}/${MAX_REBASE_NUDGES}`,
              );
              if (pr) {
                setPauseReason(pr.pr_number, pr.repo, 'diverged_branch');
              }
              const nudgeMsg =
                `Your branch has diverged from origin/${branch} (${behind} commit(s) behind). ` +
                `Run: git fetch origin && git rebase origin/${branch}, resolve any conflicts, then ` +
                `git push --force-with-lease origin ${branch} (a bare push will be rejected after a rebase).`;
              void this.sessionManager?.sendOrResume?.(
                this.sessionId,
                nudgeMsg,
              );
            } else {
              sessionLog(
                this.sessionId,
                `auto-push skipped: branch ${branch} has diverged — rebase nudge limit reached (${MAX_REBASE_NUDGES}), escalating to needs_attention`,
              );
              if (pr) {
                setPauseReason(
                  pr.pr_number,
                  pr.repo,
                  'diverged_branch_unresolved',
                );
              }
            }
            this.broadcast({
              type: 'session_auto_pushed',
              sessionId: this.sessionId,
              branch,
              commits: 0,
            });
          }
        }
      } catch (err) {
        sessionLog(
          this.sessionId,
          `auto-push check failed (non-fatal): ${(err as Error).message}`,
        );
      }
    }

    this.emit('push_detected', {
      sessionId: this.sessionId,
      headSha: confirmedHeadSha,
    });
    const pr = getPRBySessionId(this.sessionId);

    // Persist the HEAD SHA at emission time so the turn-end gate can skip
    // redundant push_detected signals when no new commits were made — stored
    // on the PR row (not an instance field) so a resumed session, which
    // starts with fresh in-memory state, still sees the last signalled head.
    if (pr && this.worktreePath) {
      try {
        const headSha = await gitAsync(
          ['rev-parse', 'HEAD'],
          this.worktreePath,
        );
        setLastSignalledHeadSha(pr.pr_number, pr.repo, headSha);
      } catch {
        // non-fatal — leave last_signalled_head_sha unchanged
      }
    }

    if (pr) {
      this.broadcast({
        type: 'push_detected',
        sessionId: this.sessionId,
        prNumber: pr.pr_number,
        repo: pr.repo,
      });

      // File pollution check + auto-revert runs inline on every push.
      if (this.githubClient) {
        await this.runFilePollutionCheck(
          pr.repo,
          pr.pr_number,
          pr.base_branch ?? 'dev',
        );
      }

      // Fire-and-forget: verify commit attribution trailers.
      if (this.githubClient) {
        const ghClient = this.githubClient;
        void checkCommitAttribution(
          ghClient,
          pr.repo,
          pr.pr_number,
          this.sessionId,
          this.projectId || null,
          this.taskId || null,
          getCorporateMode().enabled,
        ).catch((e) =>
          logger.warn(`[AgentSession] checkCommitAttribution failed: ${e}`),
        );
      }
    }
  }

  /** Fetch the PR's changed files, validate for banned/gitignored paths, and revert if needed. */
  private async runFilePollutionCheck(
    repo: string,
    prNumber: number,
    baseBranch: string,
  ): Promise<void> {
    if (!this.githubClient) return;
    const project = getProjectById(this.projectId);
    const sessionConfig = project
      ? loadOrchestratorConfig(project.projectDir)
      : null;
    const { revertCommitSha } = await filePollutionCheckFn({
      github: this.githubClient,
      worktreePath: this.worktreePath,
      repo,
      prNumber,
      baseBranch,
      sessionId: this.sessionId,
      projectId: this.projectId || null,
      taskId: this.taskId || null,
      skipCi: sessionConfig?.autofix_skip_ci ?? false,
      onReverted: (files) => {
        for (const f of files) this._revertLock.add(f);
      },
      registerRevertSync: (pr, r, p) =>
        this.sessionManager?.registerRevertSync?.(pr, r, p),
      lastRevertSha: this.lastFilePollutionRevertSha,
    });
    if (revertCommitSha) {
      this.lastFilePollutionRevertSha = revertCommitSha;
    }
  }

  /**
   * Register the feedback text that is being delivered via sendOrResume.
   * If the session overflows and escalates, this text is re-delivered to the
   * escalated session so it is never lost.
   */
  setPendingOverflowText(text: string): void {
    this._pendingOverflowText = text;
  }

  /**
   * Coalesce all undelivered inbox items for this session and deliver them
   * as a single combined message via sendOrResume. Called at each successful
   * turn-completion boundary so feedback never interrupts an in-progress turn.
   */
  private async deliverInboxItems(): Promise<void> {
    const items = listUndeliveredInboxItems(this.sessionId);
    if (items.length === 0) return;
    const combined = items
      .map((item) => `[${item.source}]\n${item.payload}`)
      .join('\n\n');
    let delivered: string | null;
    try {
      delivered =
        (await this.sessionManager?.sendOrResume?.(this.sessionId, combined)) ??
        null;
    } catch (err) {
      sessionLog(
        this.sessionId,
        `deliverInboxItems: sendOrResume failed: ${err}`,
      );
      return;
    }
    if (!delivered) {
      sessionLog(
        this.sessionId,
        'deliverInboxItems: sendOrResume did not deliver (resolved null) — leaving items undelivered for retry',
      );
      return;
    }
    markInboxItemsDelivered(items.map((item) => item.id));
  }

  /**
   * True while a context overflow has been detected and the escalated
   * large-model process has not yet emitted its first event (or given up).
   * sendOrResume must not respawn on the stored model during this window.
   */
  get isOverflowEscalationPending(): boolean {
    return this.contextOverflowDetected || this._escalationAwaitingFirstEvent;
  }

  /**
   * Called by SessionManager when new inbox text lands during the escalation
   * window. Items still undelivered are folded into the nudge when it is sent;
   * if the nudge already went out, flush them to the escalated process now.
   */
  noteInboxDuringEscalation(): void {
    if (this._escalationNudgeDelivered) {
      const text = this.drainInboxText();
      if (text) this.runner.sendMessage(text);
    }
  }

  private drainInboxText(): string {
    const items = listUndeliveredInboxItems(this.sessionId);
    if (items.length === 0) return '';
    markInboxItemsDelivered(items.map((item) => item.id));
    return items
      .map((item) => `[${item.source}]\n${item.payload}`)
      .join('\n\n');
  }

  private sendEscalationNudge(nudge: string): void {
    this._escalationNudgeDelivered = true;
    const inbox = this.drainInboxText();
    this.runner.sendMessage(inbox ? `${nudge}\n\n${inbox}` : nudge);
  }

  /**
   * Configures this session for proactive ceiling-escalation. Called by
   * SessionManager._doSendOrResume when the persisted context occupancy is at/over
   * the ceiling before the first spawn. On the first run-loop iteration the session
   * immediately enters escalation spawn mode (large model + proactive nudge timer)
   * rather than waiting for an overflow event that may never arrive.
   */
  /** Respawn directly on an already-escalated model (and its effort) without any nudge. */
  restoreEscalation(model: string): void {
    this._escalationModel = model;
    this._escalationDisableAutoCompact = false;
  }

  setProactiveEscalation(model: string, nudgeText: string): void {
    this._escalationModel = model;
    this._escalationDisableAutoCompact = false;
    this._pendingEscalationNudge = nudgeText;
    this._proactiveEscalation = true;
  }

  /**
   * If a context overflow was detected this run, attempt to escalate to the large model.
   * Returns true (caller should `continue` the run loop) when escalation is initiated.
   * Returns false when no overflow was detected OR when overflow was detected but escalation
   * is not possible (no large_task_model configured, or already on the large model).
   * In the false+overflow case, `this.contextOverflowDetected` remains true so the caller
   * can error the session regardless of exit code.
   */
  private async tryEscalateForOverflow(): Promise<boolean> {
    if (!this.contextOverflowDetected) return false;
    const largeModel = runtimeSettings.large_task_model;
    if (!largeModel || this.model === largeModel) {
      sessionLog(
        this.sessionId,
        largeModel
          ? `context overflow — already on large model ${largeModel}, no re-escalation`
          : 'context overflow — large_task_model not configured, exiting without retry',
      );
      return false;
    }
    sessionLog(
      this.sessionId,
      `context overflow — escalating to large model ${largeModel} (was: ${this.model ?? 'unknown'})`,
    );
    const currentTags = getSessionTags(this.sessionId);
    const updatedTags = currentTags.includes('large-model')
      ? currentTags
      : [...currentTags, 'large-model'];
    setSessionTags(this.sessionId, updatedTags);
    this.broadcast({
      type: 'session_updated',
      sessionId: this.sessionId,
      tags: updatedTags,
    });
    // Signal escalation so listeners (e.g. PRMergeWatcher) can reset timeouts.
    this.broadcast({
      type: 'large_model_escalation_started',
      sessionId: this.sessionId,
    });
    // Reset overflow flag and model; set escalation overrides for the next spawn.
    this.contextOverflowDetected = false;
    this._escalationAwaitingFirstEvent = true;
    this._escalationNudgeDelivered = false;
    this.model = null;
    this._escalationModel = largeModel;
    this._escalationDisableAutoCompact = false;
    const pendingText = this._pendingOverflowText;
    this._pendingOverflowText = null; // consume — prevent double-delivery on re-escalation
    this._pendingEscalationNudge = pendingText
      ? `You exceeded the previous model's context window and have been resumed on a 1M-context model. The following message was pending delivery when the overflow occurred — please process it now:\n\n${pendingText}`
      : "You exceeded the previous model's context window and have been resumed on a 1M-context model. Continue the task from where you left off.";
    this.broadcast({
      type: 'session_status',
      sessionId: this.sessionId,
      status: 'running',
    });
    return true;
  }

  private async handleCleanExit(): Promise<void> {
    recordEvent({
      event_type: 'handle_clean_exit_entered',
      actor_type: 'system',
      actor_id: this.sessionId,
      project_id: this.projectId ?? null,
      task_id: this.taskId || null,
      payload: { session_id: this.sessionId },
    });
    const endedAt = Date.now();

    // Planning sessions (groom/design/ops, including gate-verify) never
    // enter the PR/recovery chain — they park into idle awaiting disposition
    // (human/dashboard action on the session's findings), not a merge.
    // A park that staged nothing counting as a decision (no task-write, no
    // ops_journal transition, no explicit no-op marker) is detected and
    // handled by PlanningOrchestrator.checkTerminal — the single authoritative
    // signal for this, on every park including the first, not just here.
    if (isPlanningSession(this.sessionType)) {
      // A finished groom session must reach a terminal state directly rather
      // than park idle and wait on PlanningOrchestrator's own (asynchronous,
      // event-driven) checkTerminal to catch up — idle is reserved for a
      // session genuinely still awaiting operator input, never a stand-in
      // for "concluded but not yet promoted". Scoped to groom only: unlike
      // groom, a design session's natural completion has the side effect of
      // closing its target task (PlanningOrchestrator.markTerminal's
      // completeDesignTask), which this fast path does not replicate — a
      // design session's completion still goes through the async park path.
      if (
        this.sessionType === 'groom' &&
        this.taskId &&
        groomSessionConcludedWithDecision(this.sessionId)
      ) {
        markSessionDone(
          this.sessionId,
          endedAt,
          null,
          'planning_no_pending_dispositions',
        );
        resetTaskCrashCount(this.taskId);
        recordEvent({
          event_type: 'handle_clean_exit_session_marked_done',
          actor_type: 'system',
          actor_id: this.sessionId,
          project_id: this.projectId ?? null,
          task_id: this.taskId || null,
          payload: { session_id: this.sessionId, pr_url: null },
        });
        this.broadcast({
          type: 'session_ended',
          sessionId: this.sessionId,
          status: 'done',
          ...(this.taskId && { taskId: this.taskId }),
        });
        return;
      }
      const effectiveStatus = markSessionIdle(this.sessionId, endedAt, null);
      if (this.taskId) resetTaskCrashCount(this.taskId);
      recordEvent({
        event_type: 'handle_clean_exit_session_marked_idle',
        actor_type: 'system',
        actor_id: this.sessionId,
        project_id: this.projectId ?? null,
        task_id: this.taskId || null,
        payload: { session_id: this.sessionId, pr_url: null },
      });
      this.broadcast({
        type: 'session_ended',
        sessionId: this.sessionId,
        status: effectiveStatus,
        ...(this.taskId && { taskId: this.taskId }),
      });
      return;
    }

    let prUrl: string | undefined;

    // Await any in-flight PR creation from the <pr-body> marker so that the PR
    // is registered before we scan for the URL and call markSessionIdle.
    if (this.prBodyMarkerPromise) {
      const MARKER_PR_TIMEOUT_MS = 30_000;
      await Promise.race([
        this.prBodyMarkerPromise,
        new Promise<void>((resolve) =>
          setTimeout(resolve, MARKER_PR_TIMEOUT_MS),
        ),
      ]);
    }

    try {
      const events = getEventsBySession(this.sessionId);
      // Exclude tool-call and user-message events — tool_use inputs (Write, Edit,
      // etc.) and tool_result outputs (e.g. a Read/Grep hit on this repo's own
      // test fixtures) may contain placeholder/fixture URLs producing phantom
      // pull_requests rows.
      const last20 = events
        .filter((ev) => {
          const k = eventKind(ev);
          return (
            k !== 'tool_use' && k !== 'tool_result' && k !== 'user_message'
          );
        })
        .slice(-20);

      for (const ev of last20) {
        const match = ev.payload.match(PR_URL_REGEX);
        if (!match) continue;
        // Even after event-kind filtering, only accept a URL whose repo
        // resolves to a configured project — the same guard upsertPullRequest
        // applies — so a fixture/placeholder URL for an unowned repo is
        // discarded rather than scraped into sessions.pr_url.
        const repo = match[1];
        if (!repo || !isRepoConfigured(repo)) continue;
        prUrl = match[0];
        break;
      }
    } catch (e) {
      logger.error(
        `[AgentSession] handleCleanExit pre-done failed for ${this.sessionId}:`,
        e,
      );
      // Fall through with prUrl=undefined — periodic recovery will retry PR extraction.
    }

    // Preserve URL detected live (e.g. via marker flow where the URL is never
    // emitted into session events — handlePRDetected sets this.prUrl directly).
    if (!prUrl) prUrl = this.prUrl;
    this.prUrl = prUrl;

    // Atomically persist idle + pr_url before any network or review-pipeline
    // calls. Session becomes done only when the PR merges (PRMergeWatcher).
    // Using idle (not done) prevents the post-hoc auditor from triggering review
    // on a stale SHA before the PR has been properly reviewed/merged.
    const effectiveStatus = markSessionIdle(
      this.sessionId,
      endedAt,
      prUrl ?? null,
    );
    if (this.taskId) resetTaskCrashCount(this.taskId);
    recordEvent({
      event_type: 'handle_clean_exit_session_marked_idle',
      actor_type: 'system',
      actor_id: this.sessionId,
      project_id: this.projectId ?? null,
      task_id: this.taskId || null,
      payload: { session_id: this.sessionId, pr_url: prUrl ?? null },
    });

    await recoverSession(this.sessionId, {
      scope: 'clean_exit',
      effectiveStatus,
      prUrl,
      prDetectedLive: this.prDetectedLive,
      sessionType: this.sessionType,
      taskId: this.taskId,
      projectId: this.projectId,
      worktreePath: this.worktreePath,
      taskUrl: this.taskUrl,
      projectContextUrl: this.projectContextUrl,
      githubClient: this.githubClient,
      taskBackend: this.taskBackend(),
      sessionManager: this.sessionManager,
      broadcast: (msg) => this.broadcast(msg),
      emitPrOpened: (data) => this.emit('pr_opened', data),
    });
  }

  /** Files reverted during this session that the injector must not overwrite (one cycle). */
  get revertedFiles(): ReadonlySet<string> {
    return this._revertLock;
  }

  /** Add a file to the one-cycle injection skip lock (called by the autofix path). */
  lockFileForNextInjection(filename: string): void {
    this._revertLock.add(filename);
  }

  /**
   * Write orchestrator context content to a file in the worktree.
   * If the file is in the revert lock, the write is suppressed for one cycle:
   * the lock entry is consumed so subsequent injections are allowed.
   */
  injectContextFile(filename: string, content: string): void {
    if (this._revertLock.has(filename)) {
      this._revertLock.delete(filename); // consume — one cycle only
      recordEvent({
        event_type: 'file_pollution_re_injected_blocked',
        actor_type: 'system',
        actor_id: this.sessionId,
        project_id: this.projectId || null,
        task_id: this.taskId || null,
        payload: { filename, session_id: this.sessionId },
      });
      return;
    }
    try {
      fs.writeFileSync(
        path.join(this.worktreePath, filename),
        content,
        'utf-8',
      );
    } catch (err) {
      logger.error(
        `[AgentSession] injectContextFile: failed to write ${filename}: ${err}`,
      );
    }
  }

  /** Current worktree HEAD SHA, or null if unavailable — best-effort, non-fatal on failure. */
  private currentHeadSha(): string | null {
    if (!this.worktreePath) return null;
    try {
      return execSync('git rev-parse HEAD', { cwd: this.worktreePath })
        .toString()
        .trim();
    } catch {
      return null;
    }
  }

  /**
   * Record a review-thread disposition delivered via the review.disposition
   * MCP tool and emit the same `dispositions_parsed` event the retired
   * stdout parser (parseDispositionBlock) used to emit, so ReviewOrchestrator
   * is unaffected. Idempotent per (session, comment_id): an identical repeat
   * call is a dedup no-op; a changed disposition for the same comment_id is
   * last-write-wins and re-emits.
   *
   * Confirmed session_id is the right lookup here: review.disposition is
   * called by the implementation session addressing review feedback (see
   * the "Responding to Review Comments" CLAUDE.md section), not by a review
   * session — session_id holds that caller's own id.
   */
  recordReviewDisposition(item: ParsedDispositionItem): void {
    const pr = getPRBySessionId(this.sessionId);
    if (!pr) return;
    const serialized = JSON.stringify(item);
    if (this.recordedDispositions.get(item.comment_id) === serialized) {
      return;
    }
    this.recordedDispositions.set(item.comment_id, serialized);
    const payload: DispositionsParsedPayload = {
      sessionId: this.sessionId,
      prNumber: pr.pr_number,
      repo: pr.repo,
      headSha: this.currentHeadSha(),
      dispositions: [item],
    };
    this.emit('dispositions_parsed', payload);
  }

  /**
   * Record this review session's PR conformance verdict, delivered via the
   * review.verdict MCP tool, and emit a `review_verdict_recorded` event that
   * PRReviewService.waitForVerdict listens for directly — in preference to,
   * but without removing, its legacy text/session_ended fallback parse, so a
   * session that never calls this tool still resolves. One verdict per
   * review iteration: a same-content repeat call is a dedup no-op; a changed
   * verdict is last-write-wins. waitForVerdict resolves a Promise and
   * unsubscribes on the first settlement, so a second emission — whether
   * from a genuine last-write-wins revision or replay — simply has no
   * listener left to reach; it never double-resolves.
   *
   * Only a review session's own AgentSession ever calls this method, and a
   * review session's id is stored on the PR row as review_session_id (set by
   * setReviewSessionId when the review session is launched) — never as
   * session_id, which holds the implementation session that opened the PR.
   * So this resolves via getPRByReviewSessionId, not getPRBySessionId (unlike
   * the sibling recordReviewDisposition below,
   * which is invoked by a standard/implementation session and correctly uses
   * session_id). If no PR resolves — e.g. review_session_id not yet
   * persisted at call time — a schema-validated verdict would otherwise be
   * silently dropped, so a review_verdict_pr_unresolved audit event is
   * recorded before returning.
   */
  recordReviewVerdict(verdict: ReviewVerdictItem): void {
    const pr = getPRByReviewSessionId(this.sessionId);
    if (!pr) {
      recordEvent({
        event_type: 'review_verdict_pr_unresolved',
        actor_type: 'system',
        actor_id: this.sessionId,
        task_id: null,
        payload: { sessionId: this.sessionId, verdict },
      });
      return;
    }
    const serialized = JSON.stringify(verdict);
    if (this.recordedReviewVerdict === serialized) {
      return;
    }
    this.recordedReviewVerdict = serialized;
    const payload: ReviewVerdictRecordedPayload = {
      sessionId: this.sessionId,
      prNumber: pr.pr_number,
      repo: pr.repo,
      headSha: this.currentHeadSha(),
      verdict,
    };
    this.emit('review_verdict_recorded', payload);
  }

  /**
   * Record a gate-verify disposition delivered via the gate.verify MCP tool:
   * stages it as a normal `gate.verify` intent (see stagedIntents.ts) — the
   * operator disposes it on the regular decision surface, with normal turns
   * and normal pushback, exactly like any other groom/design/ops staged
   * intent — never a direct gate_item_event write. Also emits the same
   * `gate_verify_disposition` event the retired stdout parser
   * (parseGateVerifyDisposition) used to emit, so GateItemVerifier's
   * in-flight `verify()` dispatch (a distinct concern — settling the
   * dispatch, not the verdict) is unaffected. Fires unconditionally (no PR
   * gating) — a read-only gate-verify session has no PR of its own.
   * Staging itself dedups on the gate item (see stageIntent/extractTaskId's
   * `gate-item:<id>` key), so no separate dedup is needed here — unlike
   * recordReviewDisposition above, a repeat
   * call with a changed disposition after a rejection must be allowed to
   * re-stage (superseding the prior staged/approved row), and an identical
   * repeat call is a no-op that returns the existing row.
   *
   * gateItemId must exact-match an existing gate_item row — getGateItem does
   * a plain `WHERE id = ?` lookup, so a truncated/short-form id (not
   * guaranteed unique on these boards, whose ids share long structured
   * prefixes) simply misses and is rejected here rather than silently
   * staging with milestone null. Returns the staged intent so the
   * gate.verify MCP tool can echo its id and recorded milestone back to the
   * caller — the same shape journal.setState already echoes.
   */
  recordGateVerifyDisposition(
    disposition: GateVerifyDisposition,
  ): StagedIntent {
    const item = getGateItem(disposition.gateItemId);
    if (!item) {
      throw new Error(
        `no gate item "${disposition.gateItemId}" — gateItemId must be the full gate_item id`,
      );
    }
    const summary =
      `Gate item ${disposition.gateItemId}: reported ${disposition.disposition}` +
      (disposition.reclassify
        ? ` (proposes reclassify -> ${disposition.reclassify.to})`
        : '');
    const staged = stageIntent(
      'gate.verify',
      disposition,
      this.projectId,
      null,
      this.sessionId,
      summary,
      null,
      null,
      item.milestone,
      null,
    );
    const payload: GateVerifyDispositionPayload = {
      sessionId: this.sessionId,
      disposition,
    };
    this.emit('gate_verify_disposition', payload);
    return staged;
  }

  /**
   * Record a deploy-agentic-step verdict delivered via the deploy.verdict
   * MCP tool. Unlike recordGateVerifyDisposition, this never stages an
   * intent for an operator to dispose on — the deploy engine gates its next
   * step directly on this report, so the payload goes straight to the
   * dispatching spawner (listening for `deploy_agentic_verdict`), which
   * calls DeployOrchestrator.reportAgenticVerdict() itself. The run/step
   * this session was dispatched for is recovered from this session's own
   * `task_id` (`deploy-agentic:<runId>:<stepId>`, see
   * DeployOrchestrator.buildDeployAgenticTaskId) rather than trusted from
   * the tool call, so a session cannot report a verdict for any step but
   * its own.
   */
  recordDeployAgenticVerdict(input: {
    verdict: AgenticVerdict;
    detail?: string;
  }): void {
    const parsed = parseDeployAgenticTaskId(this.taskId);
    if (!parsed) {
      throw new Error(
        `recordDeployAgenticVerdict: session task_id "${this.taskId}" is not a deploy-agentic task`,
      );
    }
    const payload: DeployAgenticVerdictPayload = {
      sessionId: this.sessionId,
      projectId: this.projectId,
      runId: parsed.runId,
      stepId: parsed.stepId,
      verdict: input.verdict,
      detail: input.detail,
    };
    this.emit('deploy_agentic_verdict', payload);
  }

  /** No-op — CLI does not support mid-session permission approval. */
  approve(): void {}

  /** No-op — CLI does not support mid-session permission denial. */
  deny(_reason?: string): void {}

  /**
   * Send a follow-up user message to the session.
   * Delegates to the underlying runner (stdin for CLI, message queue for API).
   *
   * @returns true if the runner confirmed the message reached the process
   * (or was queued). _turnInFlight is only set on a confirmed send — a
   * failed write (e.g. closed stdin on an already-exited process) must not
   * leave hasActiveTurn() stuck true, or every downstream consumer that
   * gates on it (enqueueFeedback, pendingApproveTerminal, the attention
   * signal) would believe a turn is running forever.
   */
  sendMessage(message: string): boolean {
    const delivered = this.runner.sendMessage(message);
    if (delivered) {
      this._turnInFlight = true;
      this._lastTurnInterrupted = false;
      this._interruptRequested = false;
    }
    return delivered;
  }

  /**
   * Cancel the in-flight turn (sub-agents included) without ending the
   * session. The result event that ends the turn is then treated as
   * operator-initiated: no error classification, no planning nudges.
   */
  interrupt(): boolean {
    // Only a turn actually in flight can be interrupted; arming the flag with
    // no turn to consume it would misclassify the next, unrelated turn.
    if (this.hasEnded || !this._turnInFlight) return false;
    const handed = this.runner.interrupt();
    if (handed) this._interruptRequested = true;
    return handed;
  }

  /** True when the most recent turn ended because the operator interrupted it. */
  get lastTurnInterrupted(): boolean {
    return this._lastTurnInterrupted;
  }

  /**
   * True while a turn is in flight (input sent, matching 'result' event not
   * yet processed). Used by SessionManager.enqueueFeedback to decide whether
   * a live in-map session is safe to wake immediately with a delivery turn.
   */
  hasActiveTurn(): boolean {
    return this._turnInFlight;
  }

  /**
   * Signal a clean session end. Delegates to the underlying runner, which
   * verifies the process actually exits and escalates to a forceful kill
   * if it does not — never touches DB status, only the OS process(es). A
   * forced escalation is audited here (naming this session and that the
   * graceful close failed) so a subprocess surviving its session leaves a
   * trace instead of going unnoticed.
   *
   * If the session's row already carries a terminal_completion_reason (set
   * by e.g. PlanningOrchestrator.markTerminal before it calls this), this
   * *is* the sanctioned conclusion path — a forced kill that follows is the
   * reap of a CLI that didn't honor stdin close, not a fault, and must not
   * be classified as runner_killed_unexpected/session_errored by the run()
   * loop's own exit handling. hasEnded is set synchronously, before any
   * await, specifically to win that race: once runner.endSession() sends a
   * kill signal, run()'s exit-handling continuation is queued as a
   * microtask ahead of anything after this method's first await, so the
   * guard has to already be in place before escalation starts, not after.
   */
  async endSession(): Promise<void> {
    const row = getSession(this.sessionId);
    const concludedCleanly = !!row?.terminal_completion_reason;
    if (concludedCleanly) {
      this.hasEnded = true;
    }
    await this._closeAndVerifyProcess(
      concludedCleanly,
      row?.terminal_completion_reason ?? null,
    );
  }

  /**
   * Reclaim this session's OS process without concluding the session —
   * unlike endSession(), hasEnded is set unconditionally (not gated on a
   * terminal_completion_reason already being recorded), so run()'s
   * exit-handling never writes a terminal DB status once the process
   * exits. The row is left exactly as it was (idle, archived = 0) for the
   * existing resume machinery (sendOrResume/resumeSession) to reattach —
   * see SessionManager.reclaimSessionProcess, used by StuckSessionMonitor's
   * alive-subprocess-park escalation to free the memory a lingering
   * subprocess holds without killing a legitimately-idle session. Marks the
   * session parked (setSessionParkedAt) so occupancy counts stop counting a
   * slot for it now that it has no live process, without hiding it as
   * archived — sendOrResume clears the marker again on successful resume.
   */
  async reclaimProcess(): Promise<void> {
    this.hasEnded = true;
    try {
      setSessionParkedAt(this.sessionId, Date.now(), 'reclaimed');
    } catch {
      // Best-effort — DB may be unavailable or mocked without this function.
    }
    await this._closeAndVerifyProcess(false, null);
  }

  private async _closeAndVerifyProcess(
    concludedCleanly: boolean,
    terminalCompletionReason: string | null,
  ): Promise<void> {
    const escalated = await this.runner.endSession(concludedCleanly);
    if (escalated) {
      recordEvent({
        event_type: 'session_teardown_escalated',
        actor_type: 'system',
        actor_id: this.sessionId,
        project_id: null,
        task_id: this.taskId ?? null,
        payload: {
          sessionId: this.sessionId,
          reason: 'graceful_stdin_close_timed_out',
          concludedCleanly,
          terminalCompletionReason,
        },
      });
    }
  }

  /**
   * hasEnded is deliberately NOT the gate here: reclaimProcess() and
   * surfaceUnresolvedToOperator() both set it unconditionally to stop
   * run()'s exit-handling from writing a terminal status of its own once
   * the OS process is gone, while leaving the session's DB row (and thus
   * its resumability) untouched. A manual kill() must still be able to
   * conclude that same session, so it reads the row's persisted status —
   * the actual terminal signal — instead of trusting the in-memory flag.
   *
   * There is no default `reason` — every caller that wants a terminal
   * session_errored write must name the reason it actually has (e.g.
   * 'user_kill' for the operator kill route); kill() never invents one.
   * suppressReap (an in-place respawn: MCP-unreachable / capability-grant)
   * is not a death at all — it skips every terminal write below, since the
   * respawn's own audit event (session_mcp_unreachable_respawned or its
   * capability-grant equivalent) is the durable record. Without this, the
   * respawn produced a spurious running→killed→running flicker and a
   * misleading last_error_detail = 'killed by user request' even though no
   * operator kill occurred.
   */
  async kill(opts?: {
    suppressReap?: boolean;
    reason?: string;
    errorDetail?: string;
  }): Promise<void> {
    if (this.isKilling) return;
    this.isKilling = true;
    await this.runner.kill();
    if (opts?.suppressReap) return;
    if (!opts?.reason) return;

    const priorRow = getSession(this.sessionId);
    const alreadyConcluded = priorRow
      ? TERMINAL_SESSION_STATUSES.has(priorRow.status)
      : this.hasEnded;
    if (alreadyConcluded) return;

    this.sessionManager?.markSessionErrored?.(
      this.sessionId,
      'killed',
      opts.reason,
      opts.errorDetail,
    );
    const rowAfter = getSession(this.sessionId);
    const stillOpen = rowAfter
      ? !TERMINAL_SESSION_STATUSES.has(rowAfter.status)
      : !this.hasEnded;
    if (stillOpen) {
      // Fallback when sessionManager is absent (e.g. unit tests without a manager)
      updateSessionStatus(this.sessionId, 'killed', Date.now());
      this.broadcast({
        type: 'session_ended',
        sessionId: this.sessionId,
        status: 'killed',
        ...(this.taskId && { taskId: this.taskId }),
      });
    }
  }

  /**
   * Pause the session for graceful server shutdown.
   * Stops the underlying process and awaits exit without touching DB status
   * or Notion — leaving status='running' so resumeOrphanSessions picks it up
   * on next boot. Uses runner.pause() rather than runner.kill() so that
   * Docker-mode sessions keep their container/network alive to reattach to
   * (kill() unconditionally destroys them, which is correct only for a real
   * termination).
   */
  async gracefulPause(): Promise<void> {
    if (this.isPausingForShutdown || this.isKilling) return;
    this.isPausingForShutdown = true;
    await this.runner.pause();
  }

  /** Persist to SQLite first, then emit. Caller (SessionManager) listens and broadcasts. */
  private broadcast(msg: ServerMessage): void {
    if (msg.type === 'session_ended') this.hasEnded = true;
    this.emit('message', msg);
  }
}
