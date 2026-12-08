/**
 * The test.request governed lane: executes a project's configured `test:`
 * commands on behalf of a mechanically auto-granted test.request staged
 * intent (see maybeAutoApproveTestRequest in routes/stagedIntents.ts).
 *
 * Two properties this module owns, neither of which the staged-intent layer
 * itself can provide:
 *  - Coalescing: two concurrent requests for the same (project, content-hash)
 *    pair share one execution — the second waits on the first's promise
 *    rather than starting a duplicate run.
 *  - Bounded concurrency: a single host-wide Semaphore (the same class
 *    tasks/deferralClassifier.ts uses to bound classify subprocesses) caps
 *    how many test runs can be in flight at once, across every project —
 *    there is no per-project cap, only one shared FIFO budget — and
 *    admission additionally folds in the host memory-headroom check
 *    (orchestration/memoryAdmission.ts) so a burst of test.request intents
 *    can't starve the host the way an unbounded session launch could.
 *
 * admitTestRequest (the entry point maybeAutoApproveTestRequest uses) makes
 * that Semaphore's waiter queue directly observable: a caller learns whether
 * it's running or queued — and at what position/depth — synchronously at
 * admission time, before the run itself starts, and a session that already
 * has one pending request against the same tree gets that request's
 * position back instead of enqueuing a second one.
 *
 * Every run is durably recorded in test_request_runs before it starts, so a
 * backend crash mid-run leaves a `running` row recoverInterruptedTestRequestRuns
 * (called once at boot — see bootSequence.ts) sweeps into `failed` rather than
 * leaving it silently stuck forever — the run is treated as failed/retryable,
 * never silently re-queued.
 */

import { createHash, randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { LaneRunWithdrawnError } from '../tasks/deferralClassifier';
import {
  PriorityLaneQueue,
  type LaneEligibility,
  SKIP_EXPIRED_REASON,
  type LaneWaiterKey,
} from './laneQueue';
import { acquireMergeHold, releaseMergeHold } from './mergeHold';
import { withGateInFlight } from './gateInFlight';
import {
  fetchBaseBranch,
  mergeBaseIntoSessionBranch,
} from './localBranchHelpers';
import {
  loadExecutionRanks,
  executionRankKey,
  type ExecutionRank,
} from './executionPriority';
import { getProjectById } from '../config';
import { resolveAutoLaunchMilestoneId } from './autoLaunchMilestone';
import { normalizeTaskId } from '../tasks/taskId';
import type { NotionTask } from '../notion/types';
import { recordEvent } from '../audit/AuditLog';
import { findHeadroomBreaches } from './testRunMemoryHeadroom';
import { loadAutofixCommands, runAutofix } from '../session/autofix-runner';
import {
  runTestCommands,
  collectStructuredTestResultOffMainThread,
  collectTestReportDeclaration,
  clearReportFiles,
  type TestCommandResult,
} from '../session/test-runner';
import type { TestReportDeclaration } from '../session/testReportCollector';
import {
  validateRunnerResultPackage,
  type RunnerResultPackage,
} from './runnerResultPackage';
import { computeWholeTreeContentHash } from '../session/analyzeGating';
import {
  loadOrchestratorConfig,
  type ToolVersionCheck,
  type OrchestratorConfig,
} from '../session/orchestrator-config';
import {
  withCheckoutTestRunLock,
  sharesCheckoutNodeModules,
} from './checkoutInstallLock';
import { checkToolchainVersions, formatToolchainMismatch } from './gateEnv';
import {
  detectCrashSignature,
  matchesEnvironmentFailureSignature,
} from './workerCrashDetection';
import { typedGetSetting } from '../config/settings';
import {
  insertTestRequestRun,
  getTaskCache,
  getSession,
  recordTestRequestRunMerge,
  markTestRequestRunRunning,
  setTestRequestRunConcurrentCount,
  completeTestRequestRun,
  clearSupersededStructuredResults,
  clearExtractedStructuredResultsBatch,
  STRUCTURED_RESULT_CLEAR_BATCH_CAP,
  listRunningTestRequestRuns,
  listQueuedTestRequestRuns,
  listTestRequestRunsNeedingExtraction,
  countTestRequestRunsNeedingExtraction,
  runHasExtractedReport,
  ingestTestRunResultsTx,
  upsertTestPerfBaseline,
  computeTestFlipRateFlag,
  listRecentValidTestDurations,
  computeTestFailureBreadthFlag,
  type BreadthOwnTree,
  getFailingTestIdsForRun,
  getProjectRowById,
  listMilestonesByProject,
  getLatestTestRequestRun,
  listQueuedTestRequestRunsForWorktree,
  listQueuedTestRequestRunsForSessionWorktree,
  rebindTestRequestRunContentHash,
  withdrawTestRequestRun,
  cancelQueuedTestRequestRun,
  ingestTestRunResultsOffMainThread,
  listSettledPassedTestRequestRunsForCoverage,
  insertCoverageTestRequestRun,
  getTestRequestRunById,
  updateTestRequestRunState,
  getTestRequestRunOutput,
  clearTaskExecuteNow,
  TERMINAL_SESSION_STATUSES,
} from '../db/queries';
import { db } from '../db/db';
import type {
  TestRequestFailureReason,
  TestRequestRunRow,
  StructuredTestResult,
  NewTestRunResultRow,
  RunOrigin,
  TestRunProducer,
  TestRunKind,
} from '../db/types';
import type { TestPerfDigestSampleResult } from '../db/queries';
import {
  getRunIngestionPromise,
  readRunTestOutcomes,
  trackRunIngestion,
} from './runTestOutcomes';
import { logger } from '../logger';
import { filterBaseAttributableFailuresForF2Gate } from './baseAttributableFilter';
import { hasFailureMessage } from './failureSignature';
import { isTestIdTouchedByChangedFiles } from '../session/testReportCollector';
import { dispatchPreTestMergeConflict } from '../github/conflictNudge';
import {
  formatPreTestMergeDirtyRefused,
  formatPreTestMergeSuccess,
} from '../github/reviewUtils';
import type { SessionManager } from '../session/SessionManager';
import type { ServerMessage, TestRequestRunStatusPayload } from '../ws/types';

// ── Broadcast infrastructure ─────────────────────────────────────────────────
// Mirrors stagedIntents.ts's staged_intent_changed wiring: WS only notifies
// clients that a lane run transitioned, REST (GET /test-request-runs) stays
// the fetch/apply source of truth.
let broadcastFn: ((msg: ServerMessage) => void) | null = null;

export function setTestRequestLaneBroadcast(
  fn: (msg: ServerMessage) => void,
): void {
  broadcastFn = fn;
}

let conflictSessions: SessionManager | null = null;

export function setTestRequestLaneSessionManager(sm: SessionManager): void {
  conflictSessions = sm;
}

/** A lane write still hit SQLITE_BUSY after every bounded retry. */
export class LaneDbLockError extends Error {
  constructor(
    readonly operation: string,
    readonly cause: unknown,
  ) {
    super(
      `[testRequestLane] ${operation} failed: database is locked after retries`,
    );
    this.name = 'LaneDbLockError';
  }
}

const BUSY_RETRY_BACKOFF_MS = [250, 1000, 3000];

function isSqliteBusy(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith('SQLITE_BUSY');
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Bounded retry of a synchronous DB write on SQLITE_BUSY (each attempt already
 * waits the connection's busy_timeout). The write must be idempotent: callers
 * generate any row id before calling.
 */
function withBusyRetry<T>(operation: string, fn: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (!isSqliteBusy(err)) throw err;
      if (attempt >= BUSY_RETRY_BACKOFF_MS.length) {
        throw new LaneDbLockError(operation, err);
      }
      logger.warn(
        { err, attempt: attempt + 1 },
        `[testRequestLane] ${operation} hit SQLITE_BUSY — retrying`,
      );
      sleepSync(BUSY_RETRY_BACKOFF_MS[attempt]);
    }
  }
}

function broadcastRunStatus(payload: TestRequestRunStatusPayload): void {
  broadcastFn?.({ type: 'test_request_run_status', ...payload });
}

/**
 * In-process settle notifications, parallel to (never a replacement for) the
 * WS broadcast above — a same-process reader like PRMergeWatcher that wants
 * to react to a settle immediately can subscribe here instead of waiting for
 * its own poll tick to re-read test_request_runs. Emitted right alongside
 * every broadcastRunStatus call that reports a genuinely fresh settle
 * (passed/failed), never for 'running' or for the boot-time interrupted-run
 * recovery sweep, which settles rows nothing is live to react to.
 */
interface TestRequestLaneSettledEvent {
  projectId: string;
  contentHash: string;
  runKind: TestRunKind;
  state: 'passed' | 'failed';
}

export const testRequestLaneEvents = new EventEmitter();

function emitSettled(event: TestRequestLaneSettledEvent): void {
  testRequestLaneEvents.emit('settled', event);
}

/** Emitted once a run's per-test results have landed in test_run_results. */
export interface TestRequestLaneIngestedEvent {
  runId: string;
  projectId: string;
  contentHash: string;
  state: 'passed' | 'failed';
}

function emitIngested(event: TestRequestLaneIngestedEvent): void {
  testRequestLaneEvents.emit('ingested', event);
}

export interface TestRequestRunSpec {
  projectId: string;
  contentHash: string;
  worktreePath: string;
  commands: string[];
  /** Parallel to `commands`: index of the test_scoped template each command was expanded from, or -1 when it is not an expansion. */
  commandTemplateIdx?: number[];
  /** The lane's expanded changed-files list the scoped commands were built from; used to compute unclaimed_paths at settle. */
  changedFiles?: string[];
  timeoutSec: number;
  maxRssMb: number;
  /** Originating session, persisted onto the run row for per-request attribution. */
  sessionId: string | null;
  /**
   * Task the run is for (sessions.task_id / pull_requests.task_id), used to
   * rank it in the lane queue and persisted on the run row. Omitted/null when
   * no task is resolvable — such a run ranks in the Priority group, unset.
   */
  taskId?: string | null;
  /**
   * Explicit identity the caller states about the run it's originating —
   * 'base_health_probe' is historical only (the now-deleted baseHealthCheck.ts
   * was its sole producer), 'pr_pipeline' for PreReviewPipeline.ts/
   * ReviewOrchestrator.ts, null for an ordinary session-attributed
   * test.request. Required so every call site states its own identity
   * rather than relying on sessionId's absence — sessionId is null for both
   * a historical base-probe row and a PR-branch run, and only run_origin
   * distinguishes them.
   */
  runOrigin: RunOrigin;
  /** Which lane call site is originating this run — set at insert time onto every row; see TestRunProducer in db/types.ts. */
  producer: TestRunProducer;
  /**
   * 'full' (the default when omitted) or 'scoped' — see TestRunKind in
   * db/types.ts. Distinguishes `commands` a project declares as its unscoped
   * `test:` set from a narrower `test_scoped:` set, so the two can never
   * coalesce or replay each other's settled result under the same
   * content_hash.
   */
  runKind?: TestRunKind;
  /**
   * Base commit sha `commands` was computed against, when runKind is
   * 'scoped' and the scoping mechanism is base-relative (e.g.
   * `vitest --changed <base_sha>`). Omitted/null for a 'full' run and for a
   * marker-exclusion scoped run that has no base dependency.
   */
  baseSha?: string | null;
  /**
   * The command set a same-hash run of a *different* run_kind must cover for
   * this request to be satisfiable without executing — see admitTestRequest's
   * coverage-reuse layer. Omitted defaults to `commands`, which is already
   * correct for 'full' and 'verify' (their own `commands` already is the
   * project's declared test:/verify: set). A 'scoped' request must pass its
   * project's full `test:` command set here explicitly: its own `commands`
   * is the narrower test_scoped subset actually about to execute, and a
   * passing scoped run proves nothing about the full suite, but a passing
   * *full* run proves the scoped subset drawn from it — so a scoped
   * request's coverage target is the full set, not its own commands.
   */
  coverageCommands?: string[];
  /**
   * Stop running subsequent commands after the first failure — forwarded to
   * runTestCommands, which otherwise always runs every declared command
   * (see that function's own doc comment on why: a session/base-probe run
   * wants a complete per-command failing set). A verify run wants the
   * opposite — it fails fast, same as runVerifyAsGate did — so this
   * defaults to false, preserving every existing caller's behavior, and only
   * PreReviewPipeline's verify stage passes true.
   */
  failFast?: boolean;
  /**
   * Env to spawn each command with, instead of `process.env` — see
   * gateEnv.ts's buildScopedEnv. Omitted (default) = today's
   * inherited-environment behavior, unchanged.
   */
  env?: NodeJS.ProcessEnv;
  /**
   * Toolchain versions this run expects (see gateEnv.ts's
   * checkToolchainVersions) — checked once, before any command runs, right
   * after the semaphore permit is acquired. A mismatch completes the run as
   * `failed` with failure_reason 'tool_infra_failure' and no command is ever
   * spawned. Omitted/empty (default) skips the check entirely, unchanged
   * from today's behavior.
   */
  expectedToolVersions?: ToolVersionCheck[];
}

/**
 * runProjectTestRequest's result: the underlying TestCommandResult plus the
 * durable run's id and whether this particular call joined an already
 * in-flight run (coalesced) rather than originating it. Two concurrent
 * callers for the same (project, content-hash) key share one `runId` but
 * only one of them gets `joined: false`.
 */
export interface TestRequestRunResult extends TestCommandResult {
  runId: string;
  joined: boolean;
  /**
   * True when this result was never freshly executed — it's the most recent
   * settled run for this exact (project, content-hash), handed back as-is
   * because the tree hasn't changed since it ran. Set by the settled-run
   * guard in admitTestRequest; see that function's doc comment. A session
   * that sees this on a failing result must not simply re-request — it
   * cannot get a different verdict that way — and should route through the
   * sanctioned flaky path (F2's flaky disposition / flaky.confirm) instead.
   */
  unchangedReplay: boolean;
  /**
   * True when this run was withdrawn while still queued — never executed —
   * because a newer request superseded it: either a same-worktree request
   * with a different content_hash (see admitTestRequest's stale-run
   * withdrawal), or a PR-driven event (merge/close/new-head, see
   * withdrawQueuedRunsForWorktree). A caller must treat this as neither a
   * pass nor a genuine fail — see this module's doc comment on the reverse
   * of the "stale run keeps executing" decision.
   */
  superseded?: boolean;
  /** The newer run's id, or a PR-driven marker ('pr_merged' | 'pr_closed' | 'head_moved'). Present only when `superseded` is true. */
  supersededBy?: string;
  /** True when an operator cancelled this run (queued withdraw or running abort) — no verdict. Every caller joined to the run receives it. */
  cancelled?: boolean;
  /** Operator actor who cancelled the run. Present only when `cancelled` is true. */
  cancelledBy?: string;
}

/** A caller's live standing in the lane: running now, or queued behind others. */
export type TestRequestAdmissionStatus = 'running' | 'queued';

/**
 * What admitTestRequest reports back the moment a request is admitted —
 * before the underlying test run has even started, let alone finished — so
 * a caller waiting on the eventual `result` can still learn its standing
 * immediately: running, or queued at `position` of `queueDepth` waiters.
 */
export interface TestRequestAdmission {
  runId: string;
  status: TestRequestAdmissionStatus;
  /** 1-indexed position among queued waiters; 0 while running. */
  position: number;
  /** Count of requests currently waiting for a permit (not yet running). */
  queueDepth: number;
  /**
   * True when this call was folded into an already-pending request from the
   * same session against the same tree, rather than admitting a new one —
   * see the sessionId-keyed dedupe in admitTestRequest.
   */
  reused: boolean;
  /**
   * True when no execution happened at all — the most recent settled run
   * for this exact (project, content-hash) was handed back as-is because the
   * tree is unchanged since it last ran. Mutually exclusive with `reused`
   * (that's a pending-request fold; this is a settled-result replay) — see
   * the settled-run guard in admitTestRequest.
   */
  unchangedReplay: boolean;
  /** Resolves once the underlying test run (fresh, content-hash-coalesced, session-reused, or settled-replay) finishes. */
  result: Promise<TestRequestRunResult>;
}

function recordHeadroomWarnings(
  spec: TestRequestRunSpec,
  runId: string,
  commandStats: { command: string; peakRssMb: number | null }[] | undefined,
  maxRssMb: number,
): void {
  const breaches = findHeadroomBreaches(commandStats, maxRssMb);
  if (breaches.length === 0) return;
  const now = new Date();
  const dayStart = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const existing = db.prepare(
    `SELECT payload FROM audit_log
     WHERE event_type = 'test_memory_headroom_low' AND project_id = ? AND ts >= ?`,
  );
  const seen = new Set<string>();
  for (const row of existing.all(spec.projectId, dayStart) as {
    payload: string;
  }[]) {
    try {
      const p = JSON.parse(row.payload) as { command?: unknown };
      if (typeof p.command === 'string') seen.add(p.command);
    } catch {
      // malformed payload cannot match a command
    }
  }
  for (const b of breaches) {
    if (seen.has(b.command)) continue;
    seen.add(b.command);
    recordEvent({
      event_type: 'test_memory_headroom_low',
      actor_type: 'system',
      project_id: spec.projectId,
      payload: {
        runId,
        command: b.command,
        peakRssMb: b.peakRssMb,
        maxRssMb: b.maxRssMb,
        fraction: b.fraction,
        runKind: spec.runKind ?? 'full',
        contentHash: spec.contentHash,
      },
    });
  }
}

function failureReasonFor(
  result: TestCommandResult,
  crashSignatures: string[],
  environmentSignatures: string[] = [],
): TestRequestFailureReason {
  if (result.isToolInfraFailure) return 'tool_infra_failure';
  if (result.spawnFailed) return 'execution_failed';
  // Checked ahead of timedOut/oomKilled: a surviving process means teardown
  // itself failed, which is the more actionable/alarming fact regardless of
  // what triggered the teardown attempt in the first place.
  if (result.teardownVerificationFailed) return 'teardown_failed';
  // The abort itself drives the timeout/OOM-looking exit; it is no verdict.
  if (result.cancelled) return 'cancelled';
  // Checked ahead of the generic 'timeout': a timeout whose output matches a
  // project-declared crash signature is a worker crash the suite stalled
  // behind, not a hung/wedged process — see workerCrashDetection.ts.
  if (result.timedOut && detectCrashSignature(result.output, crashSignatures)) {
    return 'worker_crash';
  }
  if (result.timedOut) return 'timeout';
  if (result.oomKilled) return 'oom_killed';
  // Shell "command not found": a missing tool on the host, not a code verdict.
  if (result.failedExitCode === 127) return 'environment_failure';
  if (
    matchesEnvironmentFailureSignature(result.output, environmentSignatures)
  ) {
    return 'environment_failure';
  }
  return 'generic';
}

/**
 * The host-wide concurrency cap: runtimeSettings.test_request_max_concurrent.
 * Every project shares this single budget — there is no per-project override.
 */
export function getGlobalTestRunLimit(): number {
  const maxConcurrent = typedGetSetting('test_request_max_concurrent');
  const ceilingMb = typedGetSetting('test_request_memory_ceiling_mb');
  if (ceilingMb === 0) return maxConcurrent;
  const perRunMb = typedGetSetting('test_request_per_run_memory_mb');
  const budget = Math.max(1, Math.floor(ceilingMb / perRunMb));
  // Targeted runs actually executing are charged against the same memory
  // ceiling, so the full-suite lane yields their slots (never below one).
  const targetedInUse = targetedTestRunQueue?.inUse() ?? 0;
  return Math.min(maxConcurrent, Math.max(1, budget - targetedInUse));
}

/**
 * Capacity of the dedicated targeted-retest lane: test_targeted_max_concurrent
 * (0 = lane disabled), capped by what the host memory ceiling can hold.
 */
function getTargetedLaneCapacity(): number {
  const targetedMax = typedGetSetting('test_targeted_max_concurrent');
  if (targetedMax === 0) return 0;
  const ceilingMb = typedGetSetting('test_request_memory_ceiling_mb');
  if (ceilingMb === 0) return targetedMax;
  const perRunMb = typedGetSetting('test_request_per_run_memory_mb');
  return Math.min(
    targetedMax,
    Math.max(1, Math.floor(ceilingMb / perRunMb) - 1),
  );
}

/** Maximum failing-test ids one targeted re-run request may carry. */
export const TARGETED_RETEST_MAX_IDS = 500;

let globalTestRunSemaphore: PriorityLaneQueue | null = null;
let targetedTestRunQueue: PriorityLaneQueue | null = null;

/** Queued runs' task linkage, kept so the queue can re-rank them from fresh board/flag inputs at each slot release. */
const queuedRunMeta = new Map<
  string,
  {
    taskId: string | null;
    requestedAt: number;
    runKind: TestRunKind;
    /** Owning session whose worktree the pre-test merge mutates; null for a run that never merges. */
    mergeSessionId: string | null;
    worktreePath: string;
  }
>();

/** The one run currently holding a permit per worktree (grant → permit release). */
const executingByWorktree = new Map<string, string>();

function markRunExecuting(runId: string): void {
  const worktreePath = queuedRunMeta.get(runId)?.worktreePath;
  if (worktreePath) executingByWorktree.set(worktreePath, runId);
}

/** Runs whose owner's merge hold was taken at grant time, mapped to that session. */
const mergeHoldByRun = new Map<string, string>();

/** Wall-clock ceiling on how long a run is passed over for a busy owner before it is withdrawn. */
const SESSION_NOT_IDLE_CEILING_MS = 3 * 60 * 60 * 1000;

const BUSY_SESSION_STATUSES = new Set([
  'starting',
  'running',
  'needs_permission',
]);

/**
 * Grant-time eligibility: a run whose owner session is mid-turn is passed
 * over (keeping its rank). For an idle owner the merge hold is taken here,
 * synchronously with the idle check, so no wake can land between them.
 */
function isRunEligible(runId: string): LaneEligibility {
  const meta = queuedRunMeta.get(runId);
  if (meta) {
    const executing = executingByWorktree.get(meta.worktreePath);
    if (executing !== undefined && executing !== runId) return 'worktree_busy';
  }
  const sessionId = meta?.mergeSessionId;
  if (!sessionId) return 'eligible';
  const session = getSession(sessionId);
  if (!session) return 'eligible';
  if (BUSY_SESSION_STATUSES.has(session.status)) return 'session_busy';
  if (!acquireMergeHold(sessionId)) return 'session_busy';
  mergeHoldByRun.set(runId, sessionId);
  return 'eligible';
}

function withdrawSkippedRun(runId: string): void {
  withdrawTestRequestRun(runId, SKIP_EXPIRED_REASON);
  const run = getTestRequestRunById(runId);
  if (!run) return;
  broadcastRunStatus({
    runId,
    projectId: run.project_id,
    contentHash: run.content_hash,
    status: 'withdrawn',
    sessionId: run.session_id,
    requestedAt: run.requested_at ?? undefined,
    startedAt: run.started_at,
    finishedAt: Date.now(),
  });
  recordEvent({
    event_type: 'test_run_withdrawn',
    actor_type: 'system',
    project_id: run.project_id,
    payload: {
      runId,
      reason: SKIP_EXPIRED_REASON,
      supersededBy: SKIP_EXPIRED_REASON,
    },
  });
}

const DEFAULT_PRIORITY_RANK: ExecutionRank = {
  group: 'priority',
  urgent: false,
  urgentInherited: false,
  urgentVia: [],
  blocksCount: 0,
  priority: null,
  executeNowSetAt: null,
};

/**
 * The task_cache keys a project's runs are ranked against: the board
 * AutoLauncher dispatches from (resolveAutoLaunchMilestoneId) plus the
 * non-milestone board. Not `project.boardId` — that is the first milestone by
 * display order, typically long wrapped, so no live run's task is on it.
 */
function rankBoardCacheKeys(projectId: string): string[] {
  const project = getProjectRowById(projectId);
  if (!project) return [];
  // Same milestone list, in the same order, that hydrateProject builds
  // ProjectConfig.boards from.
  const boards = listMilestonesByProject(projectId).map((m) => ({
    id: m.id,
    sourceId: m.source_id ?? '',
    name: m.name,
  }));
  const milestoneId =
    resolveAutoLaunchMilestoneId({
      autoLaunchMilestoneId: project.auto_launch_milestone_id,
      boards,
    }) ??
    boards[0]?.id ??
    null;
  return [
    ...(milestoneId ? [`board:${milestoneId}`] : []),
    `non_milestone:${projectId}`,
  ];
}

function loadBoardTasks(cacheKeys: string[]): NotionTask[] {
  const tasks: NotionTask[] = [];
  for (const cacheKey of cacheKeys) {
    const row = getTaskCache(cacheKey);
    if (!row) continue;
    try {
      tasks.push(...(JSON.parse(row.raw_json) as NotionTask[]));
    } catch {
      // ignore malformed cache entry
    }
  }
  return tasks;
}

/**
 * Ranks each task id (null = unresolvable) for one project from fresh board +
 * flag inputs. `onUnranked` is called for a non-null id absent from the loaded
 * boards, which then ranks as DEFAULT_PRIORITY_RANK.
 */
function resolveExecutionRanks(
  projectId: string,
  taskIds: (string | null)[],
  onUnranked?: (taskId: string, boardKeys: string[]) => void,
): ExecutionRank[] {
  let boardKeys: string[] = [];
  let ranks: Map<string, ExecutionRank> | null = null;
  try {
    boardKeys = rankBoardCacheKeys(projectId);
    ranks = loadExecutionRanks(projectId, loadBoardTasks(boardKeys));
  } catch (err) {
    logger.warn(`[testRequestLane] rank load failed for ${projectId}: ${err}`);
  }
  return taskIds.map((id) => {
    if (!id) return DEFAULT_PRIORITY_RANK;
    const rank = ranks?.get(normalizeTaskId(id));
    if (rank) return rank;
    if (ranks) onUnranked?.(id, boardKeys);
    return DEFAULT_PRIORITY_RANK;
  });
}

/** 0 for scoped runs, or for full/verify runs aged past the cap; 1 otherwise. The targeted lane has no tier. */
function runKindTier(
  runKind: TestRunKind,
  requestedAt: number,
): number | undefined {
  if (runKind === 'targeted') return undefined;
  if (runKind === 'scoped') return 0;
  const capMs = typedGetSetting('test_lane_long_run_age_cap_min') * 60_000;
  return Date.now() - requestedAt >= capMs ? 0 : 1;
}

function toWaiterKey(
  projectId: string,
  rank: ExecutionRank,
  requestedAt: number,
  runKind: TestRunKind,
): LaneWaiterKey {
  return {
    projectId,
    group: rank.group,
    rankKey: executionRankKey(rank),
    tier: runKindTier(runKind, requestedAt),
    requestedAt,
  };
}

function rerankQueuedRuns(
  projectId: string,
  runIds: string[],
): Map<string, LaneWaiterKey> {
  const metas = runIds.map((id) => queuedRunMeta.get(id));
  const ranks = resolveExecutionRanks(
    projectId,
    metas.map((m) => m?.taskId ?? null),
  );
  const out = new Map<string, LaneWaiterKey>();
  runIds.forEach((id, i) => {
    const meta = metas[i];
    if (meta)
      out.set(
        id,
        toWaiterKey(projectId, ranks[i], meta.requestedAt, meta.runKind),
      );
  });
  return out;
}

/** Refreshes a project's queued-run ordering after an execution flag changed — display only, release-time re-rank still decides who runs. */
export function rerankTestLaneProject(projectId: string): void {
  globalTestRunSemaphore?.rerankProject(projectId);
  targetedTestRunQueue?.rerankProject(projectId);
}

/**
 * Returns the single module-level lane queue shared by every project,
 * resizing it in place whenever the configured global limit
 * (getGlobalTestRunLimit) has changed since it was created — so editing the
 * setting takes effect on the very next acquire, no backend restart needed.
 * Waiters are held per project in rank order and served round-robin by
 * project (see laneQueue.ts).
 */
function getGlobalTestRunSemaphore(): PriorityLaneQueue {
  const limit = getGlobalTestRunLimit();
  if (!globalTestRunSemaphore) {
    globalTestRunSemaphore = new PriorityLaneQueue(limit, {
      rerank: rerankQueuedRuns,
      eligible: isRunEligible,
      onGrant: markRunExecuting,
      skipCeilingMs: SESSION_NOT_IDLE_CEILING_MS,
      onSkipExpired: withdrawSkippedRun,
    });
  } else if (globalTestRunSemaphore.capacity() !== limit) {
    globalTestRunSemaphore.resize(limit);
  }
  return globalTestRunSemaphore;
}

/**
 * The separate queue targeted re-runs acquire from: its own capacity, so a
 * saturated full-suite queue never delays a targeted run and vice versa.
 * Created lazily with capacity floored at 1 — a disabled lane (capacity 0) is
 * refused at admission (admitTargetedRetest), never queued.
 */
function getTargetedTestRunQueue(): PriorityLaneQueue {
  const limit = Math.max(1, getTargetedLaneCapacity());
  if (!targetedTestRunQueue) {
    targetedTestRunQueue = new PriorityLaneQueue(limit, {
      rerank: rerankQueuedRuns,
      eligible: isRunEligible,
      onGrant: markRunExecuting,
      skipCeilingMs: SESSION_NOT_IDLE_CEILING_MS,
      onSkipExpired: withdrawSkippedRun,
    });
  } else if (targetedTestRunQueue.capacity() !== limit) {
    targetedTestRunQueue.resize(limit);
  }
  return targetedTestRunQueue;
}

function getQueueForRunKind(runKind: TestRunKind): PriorityLaneQueue {
  return runKind === 'targeted'
    ? getTargetedTestRunQueue()
    : getGlobalTestRunSemaphore();
}

/**
 * Expands a `test_targeted` command template: `{{test_ids}}` becomes the
 * requested ids, each single-quoted and space-joined (same quoting as
 * expandAutofixCommand's `{{changed_files}}`). A template without the
 * placeholder runs unchanged.
 */
export function expandTargetedCommand(cmd: string, testIds: string[]): string {
  const quoted = testIds
    .map((id) => `'${id.replace(/'/g, "'\\''")}'`)
    .join(' ');
  return cmd.replace(/\{\{test_ids\}\}/g, () => quoted);
}

export type TargetedRetestRefusal =
  | 'no_test_ids'
  | 'too_many_test_ids'
  | 'lane_disabled'
  | 'no_targeted_command';

/** Per-project targeted-lane command resolution: no template configured means no targeted lane. */
export function resolveTargetedCommands(
  config: Pick<OrchestratorConfig, 'test_targeted'>,
): string[] | null {
  if (getTargetedLaneCapacity() === 0) return null;
  return config.test_targeted?.length ? config.test_targeted : null;
}

/**
 * Admits a targeted re-run of an exact set of failing test ids on the
 * dedicated targeted queue. Refuses (never truncates) a request with no ids,
 * more than TARGETED_RETEST_MAX_IDS ids, or for a project/host with no
 * targeted lane. The id set is folded into the run's base_sha discriminator so
 * two different id sets on one tree never coalesce or replay each other.
 */
export function admitTargetedRetest(
  spec: Omit<TestRequestRunSpec, 'commands' | 'runKind' | 'baseSha'> & {
    testIds: string[];
    targetedCommands: string[];
  },
):
  | { ok: true; admission: TestRequestAdmission }
  | {
      ok: false;
      reason: TargetedRetestRefusal;
    } {
  const { testIds, targetedCommands, ...rest } = spec;
  const ids = [...new Set(testIds)].sort();
  if (ids.length === 0) return { ok: false, reason: 'no_test_ids' };
  if (ids.length > TARGETED_RETEST_MAX_IDS)
    return { ok: false, reason: 'too_many_test_ids' };
  if (getTargetedLaneCapacity() === 0)
    return { ok: false, reason: 'lane_disabled' };
  if (targetedCommands.length === 0)
    return { ok: false, reason: 'no_targeted_command' };
  const digest = createHash('sha256').update(ids.join('\n')).digest('hex');
  return {
    ok: true,
    admission: admitTestRequest({
      ...rest,
      commands: targetedCommands.map((c) => expandTargetedCommand(c, ids)),
      runKind: 'targeted',
      baseSha: `targeted:${digest}`,
    }),
  };
}

/**
 * Count of in-flight (running) runs belonging to a project other than
 * `projectId`, computed from the lane's own inFlightRuns map rather than
 * from any per-project semaphore (there is only the one global semaphore
 * now). "In-flight" here means admitted and past the permit wait — a queued
 * run isn't occupying a slot yet, so isn't a foreign peer.
 */
function getForeignConcurrentRunCount(projectId: string): number {
  let total = 0;
  for (const entry of inFlightRuns.values()) {
    if (entry.projectId === projectId) continue;
    if (entry.admission().status === 'running') total++;
  }
  return total;
}

/**
 * Test-only: clears the cached global semaphore and the lane's in-flight
 * bookkeeping (inFlightRuns/pendingBySession). All three are deliberately
 * process-lifetime state in production (host-wide occupancy must persist
 * across runs), but that means a single test elsewhere in the suite that
 * intentionally never resolves its mocked run (to exercise queued/running
 * state) leaves a permanently nonzero inUse() and a dangling inFlightRuns
 * entry — the latter would otherwise silently poison every later test's
 * getForeignConcurrentRunCount, which sums across every entry regardless of
 * which test created it. Call from a suite's beforeEach to isolate tests
 * from each other.
 */
export function __resetProjectSemaphoresForTest(): void {
  globalTestRunSemaphore = null;
  targetedTestRunQueue = null;
  queuedRunMeta.clear();
  mergeHoldByRun.clear();
  executingByWorktree.clear();
  inFlightRuns.clear();
  pendingBySession.clear();
  abortControllersByRun.clear();
  cancelActorByRun.clear();
}

/**
 * Withdraws one still-queued row: removes it from the global
 * Semaphore's wait queue (rejecting its parked executeTestRequestRun's
 * permitPromise with LaneRunWithdrawnError — caught there and resolved as a
 * `superseded: true` result, never a hard failure/reject the caller has to
 * handle), marks the durable row failed/superseded, broadcasts a
 * 'withdrawn' status, and records one test_run_withdrawn audit event.
 * Returns false (no-op) when the row is no longer queued (already running,
 * or already withdrawn by a race) — Semaphore.withdraw is the single source
 * of truth for that race, not a separate DB read.
 */
function withdrawQueuedRun(
  run: TestRequestRunRow,
  reason: 'same_worktree' | 'pr_merged' | 'pr_closed' | 'head_moved',
  supersededBy: string,
  prContext?: { prNumber: number; repo: string },
): boolean {
  const semaphore = getQueueForRunKind(run.run_kind);
  if (!semaphore.withdraw(run.id, supersededBy)) return false;
  withBusyRetry('withdraw run', () =>
    withdrawTestRequestRun(run.id, supersededBy),
  );
  broadcastRunStatus({
    runId: run.id,
    projectId: run.project_id,
    contentHash: run.content_hash,
    status: 'withdrawn',
    sessionId: run.session_id,
    requestedAt: run.requested_at ?? undefined,
    startedAt: run.started_at,
    finishedAt: Date.now(),
  });
  recordEvent({
    event_type: 'test_run_withdrawn',
    actor_type: 'system',
    project_id: run.project_id,
    payload: {
      runId: run.id,
      reason,
      supersededBy,
      ...(prContext
        ? { prNumber: prContext.prNumber, repo: prContext.repo }
        : {}),
    },
  });
  return true;
}

/**
 * Same-worktree supersession: withdraws every still-queued run for
 * (projectId, worktreePath) whose content_hash differs from the arriving
 * request's — those runs were staged against a tree that's since moved on
 * and would produce a verdict nobody reads. A queued run with the *same*
 * content_hash (a scoped run alongside a full run, e.g.) is left alone —
 * that's a distinct execution against the identical tree, not stale.
 * Applies regardless of session_id/producer: a session's own queued full
 * run and the pipeline's pr_gate request share this same worktree-scoped
 * check.
 */
function withdrawStaleSameWorktreeRuns(
  projectId: string,
  worktreePath: string,
  contentHash: string,
  newRunId: string,
): void {
  const queued = listQueuedTestRequestRunsForWorktree(projectId, worktreePath);
  for (const run of queued) {
    if (run.content_hash === contentHash) continue;
    withdrawQueuedRun(run, 'same_worktree', newRunId);
  }
}

/**
 * PR-driven withdrawal: withdraws every still-queued run for (projectId,
 * worktreePath) regardless of content_hash — called on pr_merged/pr_closed
 * (PRMergeWatcher's state-change path and AutoMerger's merge path) and on
 * push_detected with a new head (PRMergeWatcher.handlePushDetected), where
 * every queued run against that worktree is stale the moment the PR
 * terminalized or its head moved. Returns the count actually withdrawn, for
 * callers that want to log/short-circuit.
 */
export function withdrawQueuedRunsForWorktree(
  projectId: string,
  worktreePath: string,
  reason: 'pr_merged' | 'pr_closed' | 'head_moved',
  prContext?: { prNumber: number; repo: string },
): number {
  const queued = listQueuedTestRequestRunsForSessionWorktree(
    projectId,
    worktreePath,
  );
  let count = 0;
  for (const run of queued) {
    if (withdrawQueuedRun(run, reason, reason, prContext)) count++;
  }
  return count;
}

const CANCELLED = 'cancelled';
/** Per-run abort handle, held from permit grant until the run settles. */
const abortControllersByRun = new Map<string, AbortController>();
/** Operator actor for an in-progress cancel, read when the run settles. */
const cancelActorByRun = new Map<string, string>();

export type CancelTestRequestRunOutcome =
  | 'withdrawn'
  | 'aborted'
  | 'noop'
  | 'settled'
  | 'not_found';

/**
 * Operator cancel, acting on the run's current state: a queued run is
 * withdrawn from the lane queue and settled failed / 'cancelled'; an
 * executing run is aborted (its executor escalates and settles it through
 * the normal path). Abort is a no-op once escalation has begun. A run that
 * already settled reports 'settled'. Cancel targets the execution, so every
 * caller joined to it receives the cancelled result.
 */
export function cancelTestRequestRun(
  runId: string,
  actor: string,
): CancelTestRequestRunOutcome {
  const run = getTestRequestRunById(runId);
  if (!run) return 'not_found';
  if (run.state !== 'queued' && run.state !== 'running') return 'settled';

  cancelActorByRun.set(runId, actor);
  if (getQueueForRunKind(run.run_kind).withdraw(runId, CANCELLED)) {
    const output = '[testRequestLane] cancelled by operator while queued';
    cancelQueuedTestRequestRun(runId, output);
    broadcastRunStatus({
      runId,
      projectId: run.project_id,
      contentHash: run.content_hash,
      status: 'cancelled',
      sessionId: run.session_id,
      requestedAt: run.requested_at ?? undefined,
      startedAt: run.started_at,
      finishedAt: Date.now(),
    });
    recordEvent({
      event_type: 'test_run_cancelled',
      actor_type: 'operator',
      actor_id: actor,
      project_id: run.project_id,
      task_id: run.task_id ?? null,
      payload: { runId, phase: 'queued' },
    });
    return 'withdrawn';
  }

  const controller = abortControllersByRun.get(runId);
  if (controller && !controller.signal.aborted) {
    controller.abort();
    return 'aborted';
  }
  cancelActorByRun.delete(runId);
  return 'noop';
}

/**
 * Rebinds the executing run and every still-queued same-hash sibling for
 * (projectId, worktreePath) from oldHash to newHash after a successful
 * pre-test merge: coalescing keys, the in-memory entry and run spec (so the
 * execution-start content check and settle paths read newHash), and the
 * durable row. Other worktrees/hashes are untouched. Returns runs rebound.
 */
export function rebindWorktreeContentHash(
  projectId: string,
  worktreePath: string,
  oldHash: string,
  newHash: string,
): number {
  if (oldHash === newHash) return 0;
  const moved: [string, InFlightEntry][] = [];
  for (const [k, e] of inFlightRuns) {
    if (
      e.projectId === projectId &&
      e.worktreePath === worktreePath &&
      e.contentHash === oldHash
    ) {
      moved.push([k, e]);
    }
  }
  for (const [k, e] of moved) {
    inFlightRuns.delete(k);
    e.contentHash = newHash;
    e.execSpec.contentHash = newHash;
    inFlightRuns.set(
      coalesceKey(e.projectId, newHash, e.runKind, e.baseSha),
      e,
    );
  }
  rebindTestRequestRunContentHash(projectId, worktreePath, oldHash, newHash);
  return moved.length;
}

interface InFlightEntry {
  runId: string;
  projectId: string;
  contentHash: string;
  worktreePath: string;
  /** The live spec the executor reads — mutated in place by rebindWorktreeContentHash. */
  execSpec: TestRequestRunSpec;
  runKind: TestRunKind;
  baseSha: string | null;
  /** This entry's own command set — what the coverage-reuse layer checks a waiting request's coverageCommands against. */
  commands: string[];
  /** Live admission status, re-derived from the semaphore on every call — never a fixed snapshot. */
  admission: () => {
    status: TestRequestAdmissionStatus;
    position: number;
    queueDepth: number;
  };
  promise: Promise<
    TestCommandResult & {
      runId: string;
      superseded?: boolean;
      supersededBy?: string;
      cancelledBy?: string;
    }
  >;
}

const inFlightRuns = new Map<string, InFlightEntry>();
const pendingBySession = new Map<string, InFlightEntry>();

/**
 * Includes runKind/baseSha alongside (project, content-hash) so a scoped run
 * and a full run against the identical tree never coalesce into one
 * execution, and so a base-relative scoped run against a since-superseded
 * base is never folded into one still running against the current base.
 */
function coalesceKey(
  projectId: string,
  contentHash: string,
  runKind: TestRunKind,
  baseSha: string | null,
): string {
  return `${projectId}:${contentHash}:${runKind}:${baseSha ?? ''}`;
}

function sessionKey(projectId: string, sessionId: string): string {
  return `${projectId}:${sessionId}`;
}

/**
 * True when every command in `required` (trimmed) also appears (trimmed) in
 * `candidateCommands` — the coverage-reuse test: a run whose own command set
 * is a superset of what a request needs can satisfy that request without a
 * fresh execution. Mirrors PreReviewPipeline.ts's commandsAreSubset, which
 * this task's sibling retires in favor of this lane-level check. A `null`
 * candidate (a row predating the `commands` column, or a coverage row that
 * carries no comparable command list of its own) never covers anything.
 */
export function commandsCovered(
  required: string[],
  candidateCommands: string[] | null,
): boolean {
  if (!candidateCommands) return false;
  const have = new Set(candidateCommands.map((c) => c.trim()));
  return required.every((c) => have.has(c.trim()));
}

/**
 * Writes a 'full' coverage row at the tree carrying `source`'s (failed,
 * all-failures-excused) verify verdict, so 'full'-only readers (F2 gate,
 * AutoMerger) see a run for the tree. readRunTestOutcomes follows
 * coverage_source_run_id to the source's per-test outcomes.
 */
export function insertExcusedVerifyCoverageRun(params: {
  projectId: string;
  contentHash: string;
  worktreePath: string;
  commands: string[];
  source: TestRequestRunRow;
}): string {
  const newId = randomUUID();
  insertCoverageTestRequestRun(
    newId,
    params.projectId,
    params.contentHash,
    null,
    'full',
    null,
    params.worktreePath,
    'pr_pipeline',
    'pr_gate',
    params.commands,
    Date.now(),
    params.source,
  );
  return newId;
}

function parseCommands(json: string | null): string[] | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as string[]) : null;
  } catch {
    return null;
  }
}

/**
 * A settled passed run at (projectId, contentHash) — of any run_kind — whose
 * own commands cover `coverageTarget`, and whose base_sha (when it carries
 * one) matches `baseSha`. Coverage rows are excluded at the query layer
 * (listSettledPassedTestRequestRunsForCoverage) so a coverage hit can never
 * itself become a covering source for a later request.
 */
function findCoveringSettledRun(
  projectId: string,
  contentHash: string,
  coverageTarget: string[],
  baseSha: string | null,
): TestRequestRunRow | undefined {
  const candidates = listSettledPassedTestRequestRunsForCoverage(
    projectId,
    contentHash,
  );
  return candidates.find((r) => {
    if (!commandsCovered(coverageTarget, parseCommands(r.commands)))
      return false;
    if (baseSha !== null && r.base_sha !== null && r.base_sha !== baseSha)
      return false;
    return true;
  });
}

/**
 * Per-command coverage: splits `commands` into those a passed same-hash run
 * (any run_kind, never a coverage row — enforced by the query) already ran,
 * and those it did not. Same base_sha rule as findCoveringSettledRun.
 */
function splitCommandsByCoverage(
  projectId: string,
  contentHash: string,
  commands: string[],
  baseSha: string | null,
): { uncovered: string[]; sources: TestRequestRunRow[] } {
  const candidates = listSettledPassedTestRequestRunsForCoverage(
    projectId,
    contentHash,
  )
    .filter(
      (r) => baseSha === null || r.base_sha === null || r.base_sha === baseSha,
    )
    .map((r) => ({
      row: r,
      have: new Set((parseCommands(r.commands) ?? []).map((c) => c.trim())),
    }));
  const uncovered: string[] = [];
  const sources = new Map<string, TestRequestRunRow>();
  for (const cmd of commands) {
    const hit = candidates.find((c) => c.have.has(cmd.trim()));
    if (hit) sources.set(hit.row.id, hit.row);
    else uncovered.push(cmd);
  }
  return { uncovered, sources: [...sources.values()] };
}

/** Builds the result a coverage hit (in-flight join or settled reuse) resolves with, from the covering run's verdict. */
function buildCoverageResult(
  runId: string,
  source: TestRequestRunRow,
  joined: boolean,
): TestRequestRunResult {
  return {
    passed: source.state === 'passed',
    output: getTestRequestRunOutput(source.id),
    timedOut: source.state === 'failed' && source.failure_reason === 'timeout',
    oomKilled: !!source.oom_killed,
    failedCommand: source.failed_command ?? undefined,
    isToolInfraFailure:
      source.state === 'failed' &&
      source.failure_reason === 'tool_infra_failure',
    runId,
    joined,
    unchangedReplay: !joined,
  };
}

/**
 * Joins an in-flight run of a different run_kind that would cover this
 * request, instead of admitting a concurrent execution against the
 * identical tree — waits for it to settle, then decides: a pass satisfies
 * this request (a session-attributed coverage row is written, copying its
 * verdict); a fail or withdrawal is not shareable, so this request falls
 * through to fresh admission exactly as if no coverage had been found.
 */
function admitFromCoverageWait(
  spec: TestRequestRunSpec,
  runKind: TestRunKind,
  baseSha: string | null,
  otherEntry: InFlightEntry,
): TestRequestAdmission {
  const result: Promise<TestRequestRunResult> = otherEntry.promise.then(
    async (r) => {
      let passed = r.passed;
      if (
        !passed &&
        !r.superseded &&
        !r.cancelled &&
        !r.isToolInfraFailure &&
        !r.timedOut &&
        !r.oomKilled
      ) {
        // Decide on the filtered verdict every consumer acts on: wait for the
        // source's ingestion, then run the same base-attribution filter.
        try {
          await getRunIngestionPromise(otherEntry.runId);
          const failedSource = getTestRequestRunById(otherEntry.runId);
          const project = getProjectById(spec.projectId);
          if (failedSource && project && failedSource.state === 'failed') {
            const { result: filtered } =
              await filterBaseAttributableFailuresForF2Gate(
                project,
                failedSource,
                failedSource.task_id ?? null,
              );
            if (filtered.outcome === 'filtered_pass') {
              updateTestRequestRunState(failedSource.id, 'passed');
              passed = true;
            }
          } else if (failedSource?.state === 'passed') {
            passed = true;
          }
        } catch (err) {
          logger.warn(
            `[testRequestLane] coverage filter failed for source ${otherEntry.runId}: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
      if (passed && !r.superseded) {
        const source = getTestRequestRunById(otherEntry.runId);
        if (source) {
          const newId = randomUUID();
          insertCoverageTestRequestRun(
            newId,
            spec.projectId,
            spec.contentHash,
            spec.sessionId,
            runKind,
            baseSha,
            spec.worktreePath,
            spec.runOrigin,
            spec.producer,
            spec.commands,
            Date.now(),
            source,
          );
          emitSettled({
            projectId: spec.projectId,
            contentHash: spec.contentHash,
            runKind,
            state: 'passed',
          });
          return buildCoverageResult(newId, source, true);
        }
      }
      return admitTestRequest(spec).result;
    },
  );
  return {
    runId: otherEntry.runId,
    reused: false,
    unchangedReplay: false,
    result,
    ...otherEntry.admission(),
  };
}

/**
 * Admits a test.request into the lane, synchronously — before the run has
 * even started, let alone finished — reporting whether it's running or
 * queued (and at what position/depth), rather than making a caller find out
 * only once the (possibly much later) result promise settles. This is what
 * lets a session's test_request tool call return a live queue position
 * instead of a bare "queued" the caller has to take on faith (the observed
 * gap this closes: see the module-level task history).
 *
 * Three layers, checked in this order:
 *  1. Session-scoped dedupe (sessionId given, matching contentHash): a
 *     session that already has one pending request against the *same* tree
 *     gets that request's identity/position back — `reused: true` — rather
 *     than admitting a second one. A pending request whose tree has since
 *     changed (different contentHash) is treated as stale and superseded:
 *     this call proceeds to admit fresh rather than handing back a position
 *     that would resolve to a stale result. Never applies when sessionId is
 *     null (every non-staged-intent caller — PreReviewPipeline,
 *     ReviewOrchestrator, baseHealthCheck — always passes null here).
 *  2. Content-hash coalescing (unchanged from before this function existed):
 *     two callers for the same (project, content-hash) — regardless of
 *     session — share one execution, for the duration that execution is
 *     in flight.
 *  3. Settled-run guard: once nothing is pending or in-flight, a prior
 *     *finished* run for the same (project, content-hash) — found via
 *     getLatestTestRequestRun, no time bound — is handed back as-is
 *     (`unchangedReplay: true`, no new test_request_runs row, no fresh
 *     execution) rather than re-running an unchanged tree. Layers 1 and 2
 *     only cover concurrent requests; this is what covers a request that
 *     arrives after its own identical predecessor has already settled.
 *
 * Never throws — a runTestCommands failure surfaces as a `passed: false`
 * result on the returned `result` promise, matching runTestCommands' own
 * contract; only a durable-write failure around it would throw, and even
 * that is caught so a caller awaiting a coalesced run never sees an
 * unhandled rejection.
 */
export function admitTestRequest(
  spec: TestRequestRunSpec,
): TestRequestAdmission {
  const runKind: TestRunKind = spec.runKind ?? 'full';
  const baseSha = spec.baseSha ?? null;
  const sKey = spec.sessionId
    ? sessionKey(spec.projectId, spec.sessionId)
    : null;

  if (sKey) {
    const pending = pendingBySession.get(sKey);
    if (pending) {
      if (
        pending.contentHash === spec.contentHash &&
        pending.runKind === runKind &&
        pending.baseSha === baseSha
      ) {
        withdrawStaleSameWorktreeRuns(
          spec.projectId,
          spec.worktreePath,
          spec.contentHash,
          pending.runId,
        );
        return {
          runId: pending.runId,
          reused: true,
          unchangedReplay: false,
          result: pending.promise.then((r) => ({
            ...r,
            joined: true,
            unchangedReplay: false,
          })),
          ...pending.admission(),
        };
      }
      // Stale: this session's pending request was staged against a tree
      // that's since moved on. Per the locked design, a stale pending entry
      // never gets handed back as if current — drop it and fall through to
      // admit fresh. The stale run itself keeps executing to completion in
      // the background; it simply stops being this session's "pending" one.
      pendingBySession.delete(sKey);
    }
  }

  const key = coalesceKey(spec.projectId, spec.contentHash, runKind, baseSha);
  const existing = inFlightRuns.get(key);
  if (existing) {
    const result = existing.promise.then((r) => ({
      ...r,
      joined: true,
      unchangedReplay: false,
    }));
    if (sKey) pendingBySession.set(sKey, existing);
    withdrawStaleSameWorktreeRuns(
      spec.projectId,
      spec.worktreePath,
      spec.contentHash,
      existing.runId,
    );
    return {
      runId: existing.runId,
      reused: false,
      unchangedReplay: false,
      result,
      ...existing.admission(),
    };
  }

  // Settled-run guard: nothing is pending or in-flight for this tree, but a
  // prior run for this exact (project, content-hash) may have already
  // finished. Re-executing an identical tree can't produce a different
  // verdict except through flakiness — which has its own path (F2's flaky
  // disposition / flaky.confirm, which invalidates this cache via
  // deleteTestRequestRunsForContentHash before re-requesting) — so hand back
  // that settled result instead of scheduling a fresh run. No time bound: an
  // unchanged tree's result doesn't become valid again with age. Keyed on
  // spec.contentHash, which every caller derives server-side from the live
  // worktree (computeWholeTreeContentHash) — a caller has no way to assert
  // "unchanged" independent of what the server itself recomputed.
  // A settled run that never actually executed (failure_reason ===
  // 'execution_failed', e.g. spawn ENOENT, or 'runner_unreachable') carries no verdict about this
  // tree at all — it must never be replayed as if it were one. Nor does a
  // settled 'passed' run whose structured_result never got extracted despite
  // a report glob being configured (test_report_acquisition_attempted = 1):
  // that's the same shape AgentSession's PR-open gate treats as
  // isVacuousResult(null) and refuses to open a PR against, so replaying it
  // forever would permanently block PR creation for this tree with no
  // escape path. getLatestTestRequestRun's own squat-guard SQL excludes both
  // shapes from the lookup below. Falling through here means admission
  // proceeds to a fresh execution, same as if no settled run existed.
  const settled = getLatestTestRequestRun(
    spec.projectId,
    spec.contentHash,
    runKind,
    baseSha,
  );
  if (
    settled &&
    settled.failure_reason !== 'execution_failed' &&
    settled.failure_reason !== 'interrupted_running' &&
    settled.failure_reason !== 'runner_unreachable' &&
    settled.failure_reason !== 'environment_failure' &&
    settled.failure_reason !== 'superseded'
  ) {
    withdrawStaleSameWorktreeRuns(
      spec.projectId,
      spec.worktreePath,
      spec.contentHash,
      settled.id,
    );
    const replayResult: TestRequestRunResult = {
      passed: settled.state === 'passed',
      output: getTestRequestRunOutput(settled.id),
      timedOut:
        settled.state === 'failed' && settled.failure_reason === 'timeout',
      oomKilled: !!settled.oom_killed,
      failedCommand: settled.failed_command ?? undefined,
      isToolInfraFailure:
        settled.state === 'failed' &&
        settled.failure_reason === 'tool_infra_failure',
      runId: settled.id,
      joined: false,
      unchangedReplay: true,
    };
    return {
      runId: settled.id,
      status: 'running',
      position: 0,
      queueDepth: 0,
      reused: false,
      unchangedReplay: true,
      result: Promise.resolve(replayResult),
    };
  }

  // Coverage layer: exact run_kind coalescing/settled-replay above found
  // nothing, but a same-hash run of a *different* run_kind may already
  // cover what this request needs — a passed verify run's commands are a
  // superset of test:'s, or a passed full run proves the scoped subset
  // drawn from it. See TestRequestRunSpec.coverageCommands's doc comment
  // for what a scoped request must pass here to be checked against the
  // project's full command set rather than its own narrower one.
  const coverageTarget = spec.coverageCommands ?? spec.commands;

  // 4a. In-flight coverage: wait on an already-running/queued run rather
  // than starting a concurrent execution against the identical tree. Its
  // eventual pass satisfies this request; its failure/withdrawal falls
  // through to fresh admission exactly as today.
  for (const otherEntry of inFlightRuns.values()) {
    if (otherEntry.projectId !== spec.projectId) continue;
    if (otherEntry.contentHash !== spec.contentHash) continue;
    if (!commandsCovered(coverageTarget, otherEntry.commands)) continue;
    if (
      baseSha !== null &&
      otherEntry.baseSha !== null &&
      otherEntry.baseSha !== baseSha
    )
      continue;
    withdrawStaleSameWorktreeRuns(
      spec.projectId,
      spec.worktreePath,
      spec.contentHash,
      otherEntry.runId,
    );
    return admitFromCoverageWait(spec, runKind, baseSha, otherEntry);
  }

  // 4b. Settled coverage: a passed run of a different run_kind already
  // proves this request's commands. Only a *passed* covering run is ever
  // reused this way — see findCoveringSettledRun's own doc comment.
  const coveringSettled = findCoveringSettledRun(
    spec.projectId,
    spec.contentHash,
    coverageTarget,
    baseSha,
  );
  if (coveringSettled) {
    withdrawStaleSameWorktreeRuns(
      spec.projectId,
      spec.worktreePath,
      spec.contentHash,
      coveringSettled.id,
    );
    const newId = randomUUID();
    const coverageRequestedAt = Date.now();
    // The insert is an IMMEDIATE transaction, so contention waits on
    // busy_timeout; no main-thread sleep-retry here.
    const insertCoverage = (): void => {
      try {
        insertCoverageTestRequestRun(
          newId,
          spec.projectId,
          spec.contentHash,
          spec.sessionId,
          runKind,
          baseSha,
          spec.worktreePath,
          spec.runOrigin,
          spec.producer,
          spec.commands,
          coverageRequestedAt,
          coveringSettled,
        );
      } catch (err) {
        if (isSqliteBusy(err)) {
          throw new LaneDbLockError('insert coverage run', err);
        }
        throw err;
      }
    };
    // A pending ingestion of the covering run holds the write lock for
    // ~10–25 s: order the insert after it settles instead of racing it.
    const pendingIngestion = getRunIngestionPromise(coveringSettled.id);
    let coverageResult: Promise<TestRequestRunResult>;
    if (pendingIngestion) {
      coverageResult = pendingIngestion
        .then(
          () => undefined,
          () => undefined,
        )
        .then(() => {
          insertCoverage();
          return buildCoverageResult(newId, coveringSettled, false);
        });
    } else {
      insertCoverage();
      coverageResult = Promise.resolve(
        buildCoverageResult(newId, coveringSettled, false),
      );
    }
    return {
      runId: newId,
      status: 'running',
      position: 0,
      queueDepth: 0,
      reused: false,
      unchangedReplay: true,
      result: coverageResult,
    };
  }

  // Partial coverage: some (not all) requested commands were already run by
  // passed same-hash runs — execute only the rest. The row still records the
  // full requested list; the output notes which commands were reused.
  let execSpec: TestRequestRunSpec = { ...spec };
  let outputPrefix = '';
  if (spec.coverageCommands === undefined) {
    const split = splitCommandsByCoverage(
      spec.projectId,
      spec.contentHash,
      spec.commands,
      baseSha,
    );
    if (split.sources.length > 0 && split.uncovered.length > 0) {
      const reused = spec.commands.filter((c) => !split.uncovered.includes(c));
      execSpec = {
        ...spec,
        commands: split.uncovered,
        commandTemplateIdx: spec.commandTemplateIdx
          ? split.uncovered.map(
              (c) => spec.commandTemplateIdx![spec.commands.indexOf(c)] ?? -1,
            )
          : undefined,
      };
      outputPrefix =
        `[testRequestLane] reused from passed run(s) ${split.sources.map((s) => s.id).join(', ')}: ${reused.join('; ')}\n` +
        `[testRequestLane] executed: ${split.uncovered.join('; ')}\n`;
    }
  }

  const requestedAt = Date.now();
  const runId = randomUUID();
  const taskId = spec.taskId ?? null;
  const [rank] = resolveExecutionRanks(
    spec.projectId,
    [taskId],
    (unranked, boardKeys) =>
      logger.warn(
        `[testRequestLane] run ${runId} task ${unranked} not on ranked boards (${boardKeys.join(', ')}) for ${spec.projectId} — ranking as Priority/unset`,
      ),
  );
  // Durably recorded as 'queued' before the semaphore permit is even
  // requested — a caller can query this row (and a boot-time crash mid-queue
  // is recoverable) from the moment of admission, not just from the moment
  // execution actually starts. See markTestRequestRunRunning below for the
  // transition once the permit is acquired.
  withBusyRetry('insert queued run', () =>
    insertTestRequestRun(
      runId,
      spec.projectId,
      spec.contentHash,
      spec.sessionId,
      requestedAt,
      null,
      spec.runOrigin,
      spec.producer,
      'queued',
      runKind,
      baseSha,
      spec.worktreePath,
      spec.commands,
      runnerExecutorOverride !== null,
      taskId,
      rank.group,
    ),
  );
  withdrawStaleSameWorktreeRuns(
    spec.projectId,
    spec.worktreePath,
    spec.contentHash,
    runId,
  );
  const semaphore = getQueueForRunKind(runKind);
  queuedRunMeta.set(runId, {
    taskId,
    requestedAt,
    runKind,
    mergeSessionId:
      spec.sessionId && spec.runOrigin == null ? spec.sessionId : null,
    worktreePath: spec.worktreePath,
  });
  const permitPromise = semaphore
    .acquire(runId, toWaiterKey(spec.projectId, rank, requestedAt, runKind))
    .then((release) => {
      if (taskId) {
        try {
          clearTaskExecuteNow(taskId, 'consumed', Date.now());
        } catch (err) {
          logger.warn(
            { err, runId },
            '[testRequestLane] execute-now consume failed',
          );
        }
      }
      return () => {
        if (executingByWorktree.get(spec.worktreePath) === runId)
          executingByWorktree.delete(spec.worktreePath);
        release();
      };
    })
    .finally(() => queuedRunMeta.delete(runId));
  const admission = () => {
    const queuedPosition = semaphore.positionOf(runId);
    return queuedPosition == null
      ? {
          status: 'running' as const,
          position: 0,
          queueDepth: semaphore.queueDepth(),
        }
      : {
          status: 'queued' as const,
          position: queuedPosition,
          queueDepth: semaphore.queueDepth(),
        };
  };
  const initialAdmission = admission();

  const promise = executeTestRequestRun(
    execSpec,
    runId,
    requestedAt,
    permitPromise,
    spec.commands,
    outputPrefix,
  ).finally(() => {
    for (const [k, e] of inFlightRuns) {
      if (e.runId === runId) inFlightRuns.delete(k);
    }
    if (sKey && pendingBySession.get(sKey)?.runId === runId)
      pendingBySession.delete(sKey);
  });

  const entry: InFlightEntry = {
    runId,
    projectId: spec.projectId,
    contentHash: spec.contentHash,
    worktreePath: spec.worktreePath,
    execSpec,
    runKind,
    baseSha,
    commands: spec.commands,
    admission,
    promise,
  };
  inFlightRuns.set(key, entry);
  if (sKey) pendingBySession.set(sKey, entry);

  return {
    runId,
    reused: false,
    unchangedReplay: false,
    result: promise.then((r) => ({
      ...r,
      joined: false,
      unchangedReplay: false,
    })),
    ...initialAdmission,
  };
}

/**
 * What checkTestRequestHold reports: whether a test.request for this exact
 * lane key (project, content-hash, run_kind, base_sha) should be held for
 * operator approval rather than admitted for a fresh execution, because the
 * most recent settled run against this same tree broke (timed out, crashed,
 * OOM-killed, failed to spawn — anything the replay guard below refuses to
 * hand back as a cached verdict) rather than genuinely failing with a report.
 */
export type TestRequestHoldCheck =
  | { held: false }
  | {
      held: true;
      /** The broken run this request would otherwise re-execute against. */
      priorRunId: string;
      failureReason: TestRequestFailureReason | null;
      priorState: TestRequestRunRow['state'];
    };

/**
 * Side-effect-free predicate a caller (maybeAutoApproveTestRequest) runs
 * *before* calling admitTestRequest, so a held request never inserts a
 * queued row or takes a semaphore slot. Mirrors admitTestRequest's own three
 * layers just far enough to know whether this request would be satisfied
 * without a fresh execution:
 *
 *  - A pending same-session request against the identical tree, or an
 *    in-flight (coalescing) run for this exact key, is never held — it was
 *    always going to join rather than execute fresh.
 *  - Otherwise, a prior settled row exists for this lane key and the normal
 *    getLatestTestRequestRun lookup (includeUnsettledCrashRows=false) would
 *    not replay it — or it would, but its failure_reason is
 *    'execution_failed' — the tree's last run broke rather than genuinely
 *    passed/failed, and admission would otherwise proceed to a fresh
 *    execution. See the module task history: re-running is legitimate here,
 *    but spending another full-suite run on an unchanged tree is the
 *    operator's call, not an unattended auto-grant's.
 *  - A superseded row never executed and never triggers a hold; nor does a
 *    report-bearing failed run, which replays as unchangedReplay today.
 */
export function checkTestRequestHold(params: {
  projectId: string;
  sessionId: string | null;
  contentHash: string;
  runKind: TestRunKind;
  baseSha: string | null;
}): TestRequestHoldCheck {
  const { projectId, sessionId, contentHash, runKind, baseSha } = params;

  const sKey = sessionId ? sessionKey(projectId, sessionId) : null;
  if (sKey) {
    const pending = pendingBySession.get(sKey);
    if (
      pending &&
      pending.contentHash === contentHash &&
      pending.runKind === runKind &&
      pending.baseSha === baseSha
    ) {
      return { held: false };
    }
  }

  const key = coalesceKey(projectId, contentHash, runKind, baseSha);
  if (inFlightRuns.has(key)) return { held: false };

  const withCrashRows = getLatestTestRequestRun(
    projectId,
    contentHash,
    runKind,
    baseSha,
    true,
  );
  if (
    !withCrashRows ||
    withCrashRows.failure_reason === 'superseded' ||
    withCrashRows.failure_reason === 'cancelled'
  ) {
    return { held: false };
  }

  if (
    withCrashRows.failure_reason === 'interrupted_running' ||
    withCrashRows.failure_reason === 'interrupted_queued'
  ) {
    return { held: false };
  }

  const wouldReplay = getLatestTestRequestRun(
    projectId,
    contentHash,
    runKind,
    baseSha,
  );
  const isBroken =
    wouldReplay?.id !== withCrashRows.id ||
    withCrashRows.failure_reason === 'execution_failed';
  if (!isBroken) return { held: false };

  return {
    held: true,
    priorRunId: withCrashRows.id,
    failureReason: withCrashRows.failure_reason,
    priorState: withCrashRows.state,
  };
}

/**
 * The settle-time nothing-exercised marker: set only when every command
 * declared and none claimed a changed path. unclaimed_paths is the changed
 * files no command claimed (JSON), NULL when any command did not declare.
 */
export function resolveNothingExercised(
  declaration: TestReportDeclaration | undefined,
  changedFiles: string[] | undefined,
): { nothingExercised: boolean; unclaimedPaths: string | null } {
  if (!declaration?.allDeclared) {
    return { nothingExercised: false, unclaimedPaths: null };
  }
  const claimed = new Set(declaration.claimedPaths);
  const unclaimed = (changedFiles ?? []).filter((f) => !claimed.has(f));
  return {
    nothingExercised: claimed.size === 0,
    unclaimedPaths: JSON.stringify(unclaimed),
  };
}

/** A caller-facing snapshot of an in-flight lane entry — see findQueuedOrRunningTestRequest. */
export interface QueuedOrRunningTestRequest {
  runId: string;
  runKind: TestRunKind;
  status: TestRequestAdmissionStatus;
  /** 1-indexed position among queued waiters; 0 while running. */
  position: number;
  queueDepth: number;
}

/**
 * Read-only lookup of whether a run for (projectId, contentHash) is already
 * queued/running in this lane, without admitting a new request — for a
 * caller that wants to *tell* a session about an in-flight run rather than
 * join or start one (AgentSession's PR-open gate refusal message). Matches
 * any run_kind/base_sha for the pair, since the PR-open gate itself checks
 * both a full and a scoped run and just needs to know "something is already
 * in flight for this tree" to avoid telling a session to re-request one.
 */
export function findQueuedOrRunningTestRequest(
  projectId: string,
  contentHash: string,
): QueuedOrRunningTestRequest | undefined {
  const keyPrefix = `${projectId}:${contentHash}:`;
  for (const [key, entry] of inFlightRuns) {
    if (!key.startsWith(keyPrefix)) continue;
    return {
      runId: entry.runId,
      runKind: entry.runKind,
      ...entry.admission(),
    };
  }
  return undefined;
}

/**
 * Runs (or joins an already-running/queued) test.request execution for
 * (spec.projectId, spec.contentHash) and resolves once it finishes — the
 * plain awaitable most callers want. A thin wrapper over admitTestRequest
 * for callers that only care about the eventual result, not the live
 * admission status (see admitTestRequest's doc comment for that).
 */
export function runProjectTestRequest(
  spec: TestRequestRunSpec,
): Promise<TestRequestRunResult> {
  return admitTestRequest(spec).result;
}

interface LaneExecutorCtx {
  runId: string;
  spec: TestRequestRunSpec;
  startedAt: number;
  concurrentRunCount: number;
  testReportGlob: string | undefined;
  /** Aborted on operator cancel; a local executor escalates the in-flight command and starts no more. */
  signal: AbortSignal;
}

type LaneRunnerExecutor = (
  ctx: LaneExecutorCtx,
) => Promise<RunnerResultPackage>;

let runnerExecutorOverride: LaneRunnerExecutor | null = null;

/** Injects a remote executor supplying the runner's own result package; null restores the local one. */
export function setTestRequestRunnerExecutor(
  fn: LaneRunnerExecutor | null,
): void {
  runnerExecutorOverride = fn;
}

// Default executor: today's local run, reporting the semaphore-derived count.
// failFast is false for ordinary callers (full per-command failing set) and
// true for verify runs; timeoutSec applies per command.
const localRunnerExecutor: LaneRunnerExecutor = async ({
  runId,
  spec,
  startedAt,
  concurrentRunCount,
  testReportGlob,
  signal,
}) => {
  const runCommands = () =>
    runTestCommands(
      spec.worktreePath,
      spec.commands,
      spec.timeoutSec,
      (msg) => logger.info(`[testRequestLane] ${msg}`),
      // runId keys the per-run cgroup leaf teardown is verified against.
      {
        maxRssMb: spec.maxRssMb,
        failFast: spec.failFast ?? false,
        runId,
        env: spec.env,
        signal,
      },
    );
  // A worktree with no bootstrap_script resolves modules through the project
  // checkout's node_modules; serialize against a concurrent install-deps.
  const checkoutDir = getProjectRowById(spec.projectId)?.project_dir;
  const raw =
    checkoutDir && sharesCheckoutNodeModules(spec.worktreePath)
      ? await withCheckoutTestRunLock(checkoutDir, runCommands)
      : await runCommands();
  let structuredResult: StructuredTestResult | null = null;
  let declaration: TestReportDeclaration | undefined;
  if (testReportGlob) {
    try {
      // Only commands that actually ran and are report-producers (members of
      // test:/test_scoped:) owe a report; pyright-style verify-only commands
      // and fail-fast-skipped commands don't.
      const cfg = loadOrchestratorConfig(spec.worktreePath);
      const producers = new Set([
        ...(cfg.test ?? []),
        ...(cfg.test_scoped ?? []),
      ]);
      const failedIdx =
        !raw.passed && raw.failedCommand !== undefined
          ? spec.commands.indexOf(raw.failedCommand)
          : -1;
      const ranCount =
        (spec.failFast ?? false) && failedIdx >= 0
          ? failedIdx + 1
          : spec.commands.length;
      const expectedReports =
        producers.size === 0
          ? spec.commands.length
          : spec.commands
              .slice(0, ranCount)
              .filter(
                (c, i) =>
                  (spec.commandTemplateIdx?.[i] ?? -1) >= 0 || producers.has(c),
              ).length;
      // Awaited so structured_result is computed before the run settles.
      structuredResult = await collectStructuredTestResultOffMainThread(
        spec.worktreePath,
        testReportGlob,
        expectedReports,
        startedAt,
      );
      declaration = collectTestReportDeclaration(
        spec.worktreePath,
        testReportGlob,
        expectedReports,
        startedAt,
      );
    } catch (err) {
      logger.warn(
        `[testRequestLane] structured_result acquisition failed for run ${runId}:`,
        err,
      );
    }
  }
  return {
    passed: raw.passed,
    output: raw.output,
    commandResults: spec.commands.map((command) => ({
      command,
      passed: raw.passed ? true : command === raw.failedCommand ? false : null,
    })),
    failedCommand: raw.passed ? undefined : raw.failedCommand,
    failedExitCode: raw.passed ? undefined : raw.failedExitCode,
    oomKilled: raw.oomKilled ?? false,
    timedOut: raw.timedOut,
    spawnFailed: raw.spawnFailed,
    teardownVerificationFailed: raw.teardownVerificationFailed,
    cancelled: raw.cancelled,
    startedAt,
    finishedAt: Date.now(),
    runnerConcurrentRunCount: concurrentRunCount,
    structuredResult,
    declaration,
    commandStats: raw.commandStats,
  };
};

/**
 * Runs the project's autofix commands against the worktree while the merge
 * hold is still held. Commits locally only (never pushes). Never throws.
 */
async function runPreTestAutofix(
  spec: TestRequestRunSpec,
  runId: string,
  baseBranch: string,
): Promise<{ note: string; committed: boolean }> {
  try {
    const project = getProjectById(spec.projectId);
    if (!project) return { note: '', committed: false };
    const cmds = loadAutofixCommands(project.projectDir);
    if (cmds.length === 0) return { note: '', committed: false };
    const cfg = loadOrchestratorConfig(project.projectDir);
    const result = await runAutofix(
      spec.worktreePath,
      project.projectDir,
      cmds,
      (msg) =>
        logger.info(`[testRequestLane] pre-test autofix ${runId}: ${msg}`),
      baseBranch,
      cfg.autofix_skip_ci ?? false,
      {
        cacheEnv: cfg.cache_env,
        expectedToolVersions: cfg.expected_tool_versions,
        noPush: true,
      },
    );
    logger.info(
      { runId, success: result.success, commitSha: result.commitSha },
      `[testRequestLane] pre-test autofix: ${result.summary}`,
    );
    recordEvent({
      event_type: 'test_run_autofix_applied',
      actor_type: 'system',
      actor_id: null,
      project_id: spec.projectId,
      task_id: spec.taskId ?? null,
      payload: {
        runId,
        success: result.success,
        commitSha: result.commitSha ?? null,
        summary: result.summary,
        touchedFiles: result.touchedFiles ?? [],
      },
    });
    const note = result.unfixableViolations
      ? `[testRequestLane] pre-test autofix left unfixable violations:\n${result.unfixableViolations}\n`
      : '';
    return { note, committed: Boolean(result.commitSha) };
  } catch (err) {
    logger.warn({ err, runId }, '[testRequestLane] pre-test autofix failed');
    return { note: '', committed: false };
  }
}

/**
 * Runs the pre-test merge for a run whose grant took its owner's merge hold,
 * releasing the hold when the merge finishes (or throws). Returns a note to
 * prefix onto the run's output when the merge could not be applied.
 */
async function runPreTestMerge(
  spec: TestRequestRunSpec,
  runId: string,
): Promise<string> {
  const sessionId = mergeHoldByRun.get(runId);
  if (!sessionId) return '';
  mergeHoldByRun.delete(runId);
  try {
    const baseBranch = getProjectById(spec.projectId)?.baseBranch;
    if (!baseBranch) return '';
    return await withGateInFlight(spec.worktreePath, () =>
      applyPreTestMerge(spec, runId, sessionId, baseBranch),
    );
  } catch (err) {
    logger.warn({ err, runId }, '[testRequestLane] pre-test merge failed');
    return '';
  } finally {
    releaseMergeHold(sessionId);
  }
}

async function applyPreTestMerge(
  spec: TestRequestRunSpec,
  runId: string,
  sessionId: string,
  baseBranch: string,
): Promise<string> {
  {
    await fetchBaseBranch(spec.worktreePath, baseBranch);
    const result = await mergeBaseIntoSessionBranch(
      spec.worktreePath,
      `origin/${baseBranch}`,
    );
    recordTestRequestRunMerge(runId, result.mergedSha ?? null, result.outcome);
    if (result.outcome === 'merged' || result.outcome === 'up_to_date') {
      const mergeNote =
        result.outcome === 'merged'
          ? `${formatPreTestMergeSuccess({ baseBranch, mergedSha: result.mergedSha ?? null })}\n`
          : '';
      const autofix = await runPreTestAutofix(spec, runId, baseBranch);
      if (result.outcome === 'merged' || autofix.committed) {
        try {
          const newHash = await computeWholeTreeContentHash(spec.worktreePath);
          if (newHash) {
            rebindWorktreeContentHash(
              spec.projectId,
              spec.worktreePath,
              spec.contentHash,
              newHash,
            );
          }
        } catch (err) {
          logger.warn(
            { err, runId },
            '[testRequestLane] post-merge content hash failed — run will withdraw on the content check',
          );
        }
      }
      return `${autofix.note}${mergeNote}`;
    }
    if (result.outcome === 'dirty_refused') {
      return `${formatPreTestMergeDirtyRefused({ baseBranch, detail: result.detail })}\n`;
    }
    if (result.outcome === 'conflict') {
      dispatchPreTestMergeConflict(conflictSessions, {
        sessionId,
        projectId: spec.projectId,
        baseBranch,
        producer: spec.producer,
      });
    }
    return `[testRequestLane] pre-test merge of origin/${baseBranch} not applied (${result.outcome}); testing the unmerged tree${result.detail ? `: ${result.detail.split('\n')[0]}` : ''}\n`;
  }
}

async function executeTestRequestRun(
  spec: TestRequestRunSpec,
  runId: string,
  requestedAt: number,
  permitPromise: Promise<() => void>,
  recordedCommands: string[] = spec.commands,
  outputPrefix = '',
): Promise<
  TestCommandResult & {
    runId: string;
    superseded?: boolean;
    supersededBy?: string;
    cancelledBy?: string;
  }
> {
  let release: () => void;
  try {
    release = await permitPromise;
  } catch (err) {
    if (
      err instanceof LaneRunWithdrawnError &&
      err.supersededBy === CANCELLED
    ) {
      const cancelledBy = cancelActorByRun.get(runId) ?? 'operator';
      cancelActorByRun.delete(runId);
      return {
        passed: false,
        output: '[testRequestLane] cancelled by operator while queued',
        runId,
        cancelled: true,
        cancelledBy,
      };
    }
    if (err instanceof LaneRunWithdrawnError) {
      // The durable row/broadcast/audit event were already written by
      // whichever withdrawStaleSameWorktreeRuns/withdrawQueuedRunsForWorktree
      // call withdrew this run from the semaphore's queue — nothing left to
      // record here, just resolve (never reject) so admitTestRequest's
      // `result` promise settles with a superseded verdict instead of an
      // unhandled rejection.
      return {
        passed: false,
        output: `[testRequestLane] withdrawn — superseded by ${err.supersededBy}`,
        runId,
        superseded: true,
        supersededBy: err.supersededBy,
      };
    }
    throw err;
  }

  // Pre-test merge of latest dev into the owner's worktree, strictly before
  // the content-hash check and the lane's executor — so a remote runner's
  // packed snapshot is always the merged tree.
  const abortController = new AbortController();
  abortControllersByRun.set(runId, abortController);
  const mergeNote = await runPreTestMerge(spec, runId);

  const semaphore = getQueueForRunKind(spec.runKind ?? 'full');
  const startedAt = Date.now();
  // Host-wide peer occupancy right after acquiring, excluding this run
  // itself, so 0 genuinely means "ran alone" — matching the
  // concurrent_run_count = 0 validity predicate consumers filter on
  // (listRecentValidTestDurations, computeTestFlipRateFlag). Now that the
  // semaphore is global, this already reflects every project's occupancy,
  // not just this run's own project.
  const concurrentRunCount = semaphore.inUse() - 1;
  // The other-project subset of that same host-wide occupancy — derived
  // from the lane's in-flight runs (there's only the one global semaphore
  // now, so it can't itself distinguish same- vs other-project peers).
  const foreignConcurrentRunCount = getForeignConcurrentRunCount(
    spec.projectId,
  );
  try {
    // Admission hashed the tree, but the queue wait can be long — re-verify
    // so a worktree edited while queued never records a result under the
    // stale hash. Hash failure fails closed.
    let currentHash: string | null = null;
    try {
      currentHash = await computeWholeTreeContentHash(spec.worktreePath);
    } catch (err) {
      logger.warn(
        { err, runId },
        '[testRequestLane] execution-start content hash failed — failing closed',
      );
    }
    if (currentHash !== spec.contentHash) {
      withBusyRetry('withdraw changed run', () =>
        withdrawTestRequestRun(runId, 'content_changed'),
      );
      broadcastRunStatus({
        runId,
        projectId: spec.projectId,
        contentHash: spec.contentHash,
        status: 'withdrawn',
        sessionId: spec.sessionId,
        requestedAt,
        startedAt: requestedAt,
        finishedAt: Date.now(),
      });
      recordEvent({
        event_type: 'test_run_withdrawn',
        actor_type: 'system',
        project_id: spec.projectId,
        payload: {
          runId,
          reason: 'content_changed',
          supersededBy: 'content_changed',
        },
      });
      return {
        passed: false,
        output:
          '[testRequestLane] withdrawn — worktree content changed since admission',
        runId,
        superseded: true,
        supersededBy: 'content_changed',
      };
    }
    withBusyRetry('mark run running', () =>
      markTestRequestRunRunning(
        runId,
        startedAt,
        concurrentRunCount,
        foreignConcurrentRunCount,
      ),
    );
    broadcastRunStatus({
      runId,
      projectId: spec.projectId,
      contentHash: spec.contentHash,
      status: 'running',
      sessionId: spec.sessionId,
      requestedAt,
      startedAt,
    });
    // Toolchain-version preflight, checked once before any command runs —
    // mirrors runVerifyAsGate's own pre-execution check. A mismatch reflects
    // the invoking host's toolchain, not the code under review, so it
    // completes the run without ever spawning a command.
    if (spec.expectedToolVersions && spec.expectedToolVersions.length > 0) {
      const mismatch = await checkToolchainVersions(
        spec.worktreePath,
        spec.expectedToolVersions,
      );
      if (mismatch) {
        const reason = formatToolchainMismatch(mismatch);
        withBusyRetry('settle toolchain mismatch', () =>
          completeTestRequestRun(runId, 'failed', reason, 'tool_infra_failure'),
        );
        clearSupersededStructuredResults(
          spec.projectId,
          spec.contentHash,
          runId,
        );
        broadcastRunStatus({
          runId,
          projectId: spec.projectId,
          contentHash: spec.contentHash,
          status: 'failed-with-cause',
          output: reason,
          sessionId: spec.sessionId,
          requestedAt,
          startedAt,
          finishedAt: Date.now(),
        });
        emitSettled({
          projectId: spec.projectId,
          contentHash: spec.contentHash,
          runKind: spec.runKind ?? 'full',
          state: 'failed',
        });
        return {
          passed: false,
          output: reason,
          runId,
          isToolInfraFailure: true,
          toolFailureReason: reason,
        };
      }
    }
    // Acquisition is attempted regardless of pass/fail — a failing test run
    // still writes its report file, and that's exactly the case structured
    // per-test detail matters most for. The glob is resolved here, from the
    // worktree's own config, rather than trusted from the caller — every
    // caller that runs against a project declaring test_report_glob gets
    // acquisition, with no call site able to silently opt out.
    const laneConfig = loadOrchestratorConfig(spec.worktreePath);
    const testReportGlob = laneConfig.test_report_glob;
    const crashSignatures = laneConfig.test_crash_signatures ?? [];
    const environmentSignatures =
      laneConfig.test_environment_failure_signatures ?? [];
    // Verify commands (tsc, build) never emit a test report, so a missing
    // report on a passed verify is not a squat signal and must stay replayable.
    const acquisitionAttempted =
      !!testReportGlob && (spec.runKind ?? 'full') !== 'verify';
    // Delete any report file left over from a previous run before this run's
    // commands execute — otherwise a command that fails/crashes before its
    // runner's teardown leaves a stale report on disk that would otherwise
    // be indistinguishable from one this run actually wrote.
    if (testReportGlob) {
      clearReportFiles(spec.worktreePath, testReportGlob);
    }
    const executor = runnerExecutorOverride ?? localRunnerExecutor;
    const rawPkg = await executor({
      runId,
      spec,
      startedAt,
      concurrentRunCount,
      testReportGlob,
      signal: abortController.signal,
    });
    const pkgProblems = validateRunnerResultPackage(rawPkg);
    if (pkgProblems.length > 0) {
      throw new Error(
        `invalid runner result package: ${pkgProblems.join('; ')}`,
      );
    }
    const pkg: RunnerResultPackage = rawPkg;
    const result: TestCommandResult = {
      passed: pkg.passed,
      output: outputPrefix + mergeNote + pkg.output,
      oomKilled: pkg.oomKilled,
      timedOut: pkg.timedOut,
      spawnFailed: pkg.spawnFailed,
      teardownVerificationFailed: pkg.teardownVerificationFailed,
      failedCommand: pkg.failedCommand,
      failedExitCode: pkg.failedExitCode,
      cancelled: pkg.cancelled === true,
    };
    const oomKilled = pkg.oomKilled;
    const structuredResult = pkg.structuredResult;
    const runConcurrentRunCount = pkg.runnerConcurrentRunCount;
    if (runConcurrentRunCount !== concurrentRunCount) {
      withBusyRetry('update run concurrent count', () =>
        setTestRequestRunConcurrentCount(runId, runConcurrentRunCount),
      );
    }
    const cancelledBy = result.cancelled
      ? (cancelActorByRun.get(runId) ?? 'operator')
      : undefined;
    cancelActorByRun.delete(runId);
    if (result.cancelled && !result.teardownVerificationFailed) {
      // Operator abort: settles through the normal path (row, broadcast,
      // audit, slot release in finally) but yields no verdict — no result
      // ingestion, and no clearing of earlier runs' structured results.
      withBusyRetry('settle cancelled run', () =>
        completeTestRequestRun(
          runId,
          'failed',
          result.output,
          'cancelled',
          null,
          false,
          acquisitionAttempted,
          result.failedCommand ?? null,
          pkg.commandStats ? JSON.stringify(pkg.commandStats) : null,
        ),
      );
      broadcastRunStatus({
        runId,
        projectId: spec.projectId,
        contentHash: spec.contentHash,
        status: 'cancelled',
        sessionId: spec.sessionId,
        requestedAt,
        startedAt,
        finishedAt: Date.now(),
      });
      recordEvent({
        event_type: 'test_run_cancelled',
        actor_type: 'operator',
        actor_id: cancelledBy ?? null,
        project_id: spec.projectId,
        task_id: spec.taskId ?? null,
        payload: { runId, phase: 'running' },
      });
      emitSettled({
        projectId: spec.projectId,
        contentHash: spec.contentHash,
        runKind: spec.runKind ?? 'full',
        state: 'failed',
      });
      return { ...result, runId, cancelled: true, cancelledBy };
    }
    const structuredResultJson = structuredResult
      ? JSON.stringify(structuredResult)
      : null;
    const exercise = result.passed
      ? resolveNothingExercised(pkg.declaration, spec.changedFiles)
      : { nothingExercised: false, unclaimedPaths: null };
    withBusyRetry('settle run', () =>
      completeTestRequestRun(
        runId,
        result.passed ? 'passed' : 'failed',
        result.output,
        result.passed
          ? null
          : failureReasonFor(result, crashSignatures, environmentSignatures),
        structuredResultJson,
        oomKilled,
        acquisitionAttempted,
        result.passed ? null : (result.failedCommand ?? null),
        pkg.commandStats ? JSON.stringify(pkg.commandStats) : null,
        exercise.nothingExercised,
        exercise.unclaimedPaths,
      ),
    );
    clearSupersededStructuredResults(spec.projectId, spec.contentHash, runId);
    if (!oomKilled) {
      try {
        recordHeadroomWarnings(spec, runId, pkg.commandStats, spec.maxRssMb);
      } catch (err) {
        logger.warn(
          { err, runId },
          '[testRequestLane] headroom warning failed — ignoring',
        );
      }
    }
    broadcastRunStatus({
      runId,
      projectId: spec.projectId,
      contentHash: spec.contentHash,
      status: result.passed ? 'passed' : 'failed-with-cause',
      output: result.passed ? undefined : result.output,
      sessionId: spec.sessionId,
      requestedAt,
      startedAt,
      finishedAt: Date.now(),
    });
    emitSettled({
      projectId: spec.projectId,
      contentHash: spec.contentHash,
      runKind: spec.runKind ?? 'full',
      state: result.passed ? 'passed' : 'failed',
    });
    // Fire-and-forget from this completion handler's own point of view:
    // dispatch is off the main thread (worker thread for a file-backed db)
    // and single-flighted per project, so a large suite's extraction/baseline
    // recompute never delays this handler's return. The promise itself is
    // tracked in runIngestionPromises (keyed by runId) so a downstream reader
    // of this run's failing set — the base-attribution filter — can await
    // this run's own ingestion before it reads test_run_results, without
    // this handler ever blocking on it. Errors are logged, not thrown — an
    // ingestion failure never fails the run itself, and sweepTestRunResultsExtraction
    // picks up anything left unextracted.
    const ingestionPromise = ingestTestRunResults({
      id: runId,
      project_id: spec.projectId,
      content_hash: spec.contentHash,
      session_id: spec.sessionId,
      state: result.passed ? 'passed' : 'failed',
      requested_at: requestedAt,
      started_at: pkg.startedAt,
      finished_at: pkg.finishedAt,
      failure_reason: result.passed
        ? null
        : failureReasonFor(result, crashSignatures, environmentSignatures),
      structured_result: structuredResultJson,
      command_stats: pkg.commandStats ? JSON.stringify(pkg.commandStats) : null,
      concurrent_run_count: runConcurrentRunCount,
      oom_killed: oomKilled ? 1 : 0,
      test_report_acquisition_attempted: acquisitionAttempted ? 1 : 0,
      run_origin: spec.runOrigin,
      producer: spec.producer,
      run_kind: spec.runKind ?? 'full',
      base_sha: spec.baseSha ?? null,
      foreign_concurrent_run_count: foreignConcurrentRunCount,
      worktree_path: spec.worktreePath,
      superseded_by: null,
      failed_command: result.passed ? null : (result.failedCommand ?? null),
      commands: JSON.stringify(recordedCommands),
      coverage_source_run_id: null,
      awaiting_disposition_at: null,
      runner_executed: runnerExecutorOverride !== null ? 1 : 0,
      task_id: spec.taskId ?? null,
      priority_group: null,
    });
    trackRunIngestion(runId, ingestionPromise);
    ingestionPromise.then(
      () =>
        emitIngested({
          runId,
          projectId: spec.projectId,
          contentHash: spec.contentHash,
          state: result.passed ? 'passed' : 'failed',
        }),
      (err) => {
        logger.error(
          `[testRequestLane] ingestion dispatch failed for run ${runId}:`,
          err,
        );
      },
    );
    return { ...result, runId, ...(cancelledBy ? { cancelledBy } : {}) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const output = `[testRequestLane] execution error: ${message}`;
    // Matched by name: importing runnerJobQueue here would be circular.
    const unreachable =
      err instanceof Error &&
      (err.name === 'RunnerUnreachableError' ||
        err.name === 'SnapshotTooLargeError');
    logger.error(
      { err, runId },
      '[testRequestLane] run execution failed — settling as failed',
    );
    try {
      withBusyRetry('settle failed run', () =>
        completeTestRequestRun(
          runId,
          'failed',
          output,
          unreachable ? 'runner_unreachable' : 'generic',
          null,
          false,
        ),
      );
    } catch (settleErr) {
      if (settleErr instanceof LaneDbLockError) {
        throw new LaneDbLockError(
          `settle failed run (original error: ${message})`,
          err,
        );
      }
      throw settleErr;
    }
    clearSupersededStructuredResults(spec.projectId, spec.contentHash, runId);
    broadcastRunStatus({
      runId,
      projectId: spec.projectId,
      contentHash: spec.contentHash,
      status: 'failed-with-cause',
      output,
      sessionId: spec.sessionId,
      requestedAt,
      startedAt,
      finishedAt: Date.now(),
    });
    emitSettled({
      projectId: spec.projectId,
      contentHash: spec.contentHash,
      runKind: spec.runKind ?? 'full',
      state: 'failed',
    });
    return { passed: false, output, runId };
  } finally {
    abortControllersByRun.delete(runId);
    cancelActorByRun.delete(runId);
    release();
  }
}

/** Announces a row the runner-unreachability sweep just settled as failed — mirrors recoverInterruptedTestRequestRuns' per-row side effects. */
export function announceRunnerUnreachableRun(
  run: TestRequestRunRow,
  output: string,
): void {
  clearSupersededStructuredResults(run.project_id, run.content_hash, run.id);
  broadcastRunStatus({
    runId: run.id,
    projectId: run.project_id,
    contentHash: run.content_hash,
    status: 'failed-with-cause',
    output,
    sessionId: run.session_id,
    requestedAt: run.requested_at ?? undefined,
    startedAt: run.started_at,
    finishedAt: Date.now(),
  });
  emitSettled({
    projectId: run.project_id,
    contentHash: run.content_hash,
    runKind: run.run_kind,
    state: 'failed',
  });
}

/**
 * Boot-time crash recovery: a `running` row left over from a prior process
 * (the backend was killed/crashed mid-run) can never resolve its own
 * coalescing promise again — that in-memory state died with the process —
 * so it is marked `failed` (failure_reason 'interrupted_running') rather than
 * left stuck. The request that started it already spent its cycle-counter
 * increment at stage time, so this does not grant a free retry against the
 * escalation budget.
 *
 * A 'queued' row is exactly as stranded as a 'running' one: its waiter lived
 * only in the crashed process's in-memory Semaphore, so it can never acquire
 * a permit on its own — but it never dequeued, so its test commands never
 * started. It is marked `failed` with failure_reason 'interrupted_queued'
 * rather than 'interrupted_running', so the durable record still distinguishes
 * "was executing when the backend restarted" from "was merely waiting for a
 * concurrency slot" — collapsing the two into one output/reason made the two
 * cases indistinguishable after the fact (started_at is populated on a
 * queued row too, so it can't stand in for "began executing" either).
 *
 * Deliberately boot-only: "every row still 'running'/'queued' is stale" is
 * only true immediately after the process starts, when nothing could have
 * legitimately begun executing (or still be waiting to) yet. Do not call
 * this from a periodic, mid-uptime sweep — a genuinely in-flight run's row
 * would get force-failed out from under its still-executing subprocess, and
 * a genuinely queued row out from under its still-live waiter. See
 * SessionManager.reapMainCgroupOrphans's doc comment for why the periodic
 * main/ orphan sweep does not call this.
 */
export function recoverInterruptedTestRequestRuns(): void {
  const sweeps: Array<{
    runs: TestRequestRunRow[];
    failureReason: TestRequestFailureReason;
    output: string;
  }> = [
    {
      runs: listRunningTestRequestRuns(),
      failureReason: 'interrupted_running',
      output: '[testRequestLane] backend restarted mid-run — treated as failed',
    },
    {
      runs: listQueuedTestRequestRuns(),
      failureReason: 'interrupted_queued',
      output:
        '[testRequestLane] backend restarted while queued — run never began executing',
    },
  ];
  for (const { runs, failureReason, output } of sweeps) {
    for (const run of runs) {
      logger.warn(
        `[testRequestLane] recovering interrupted run ${run.id} (project ${run.project_id}) as failed (${failureReason})`,
      );
      completeTestRequestRun(run.id, 'failed', output, failureReason);
      clearSupersededStructuredResults(
        run.project_id,
        run.content_hash,
        run.id,
      );
      broadcastRunStatus({
        runId: run.id,
        projectId: run.project_id,
        contentHash: run.content_hash,
        status: 'failed-with-cause',
        output,
        sessionId: run.session_id,
        requestedAt: run.requested_at ?? undefined,
        startedAt: run.started_at,
        finishedAt: Date.now(),
      });
      deliverInterruptedRunToSession(run);
    }
  }
}

const INTERRUPTED_RUN_FEEDBACK_OUTPUT =
  'The backend restarted while this test run was in progress, so it was interrupted. This is not a test failure. Re-request test.request on the current tree.';

function deliverInterruptedRunToSession(run: TestRequestRunRow): void {
  if (!run.session_id || !conflictSessions) return;
  try {
    const session = getSession(run.session_id);
    if (!session || TERMINAL_SESSION_STATUSES.has(session.status)) return;
    conflictSessions
      .enqueueFeedback(
        run.session_id,
        'test_request',
        JSON.stringify({
          runId: run.id,
          passed: false,
          interrupted: true,
          output: INTERRUPTED_RUN_FEEDBACK_OUTPUT,
        }),
      )
      .catch((err) => {
        logger.error(
          `[testRequestLane] failed to deliver interrupted run ${run.id} to session ${run.session_id}: ${err}`,
        );
      });
  } catch (err) {
    logger.error(
      `[testRequestLane] failed to deliver interrupted run ${run.id} to session ${run.session_id}: ${err}`,
    );
  }
}

/**
 * Per-project FIFO queue for ingestTestRunResults dispatches — two runs of
 * the same project settling within the same tick must not race two
 * worker-thread connections against the same on-disk file:
 * recordTestPerfDigestSample's read-modify-write of a test's digest would
 * last-writer-wins across connections otherwise (see
 * db/testRunIngestionWorker.ts's own doc comment). Unrelated projects
 * ingest independently — this is per-project, not global. A rejected task
 * is swallowed on the queue itself (so a failed dispatch never wedges every
 * later dispatch for the same project) but still surfaces to its own
 * caller, since `next` (the value returned to the caller) is the
 * unswallowed promise.
 */
const projectIngestionQueues = new Map<string, Promise<void>>();

// A completed run's in-flight ingestion dispatch is tracked in
// runTestOutcomes.ts (trackRunIngestion), which getRunTestOutcomes awaits
// before reading test_run_results.
export { getRunIngestionPromise };

function enqueueProjectIngestion(
  projectId: string,
  task: () => Promise<void>,
): Promise<void> {
  const prior = projectIngestionQueues.get(projectId) ?? Promise.resolve();
  const next = prior.then(task, task);
  projectIngestionQueues.set(
    projectId,
    next.catch(() => undefined),
  );
  return next;
}

/**
 * Extracts a completed run's structured_result into a test_run_summaries row
 * (outcome counts), a test_run_results row per *non-passing* test, and a
 * test_perf_baselines digest sample per test (passing included) —
 * denormalizing the run's concurrent_run_count/oom_killed validity signals
 * onto every write. No-op if there's nothing to extract (no
 * structured_result, no tests, or already extracted) — safe to call
 * unconditionally after every run and again from the boot sweep below, which
 * is what makes extraction re-derivable/idempotent rather than a one-shot
 * step that data loss can slip past. runHasExtractedReport (not
 * hasTestRunResults) is the idempotency check — an all-passing run writes
 * zero test_run_results rows, so that table alone can no longer answer
 * "already extracted".
 *
 * The actual extraction/digest/baseline writes are dispatched off the main
 * thread via ingestTestRunResultsOffMainThread (db/queries.ts) — a large
 * suite's baseline recompute was measured blocking the main thread's event
 * loop for tens of seconds; see db/testRunIngestionWorker.ts. Dispatch is
 * serialized per project through enqueueProjectIngestion above. Falls back
 * to the synchronous in-process path (unchanged from before this worker
 * existed) for a `:memory:`/test-mode database, which has no on-disk file a
 * worker thread could open.
 */
export async function ingestTestRunResults(
  run: TestRequestRunRow,
): Promise<void> {
  if (!run.structured_result) return;

  let parsed: StructuredTestResult;
  try {
    parsed = JSON.parse(run.structured_result) as StructuredTestResult;
  } catch (err) {
    logger.warn(
      `[testRequestLane] failed to parse structured_result for run ${run.id}:`,
      err,
    );
    return;
  }

  const tests: NewTestRunResultRow[] = (parsed.suites ?? []).flatMap((suite) =>
    (suite.tests ?? []).map((test) => ({
      test_id: test.id,
      name: test.name,
      outcome: test.outcome,
      duration_ms: test.durationMs,
      failureMessage: test.failureMessage,
      failureTraceExcerpt: test.failureTraceExcerpt,
      markers: test.markers,
    })),
  );
  // A zero-test run still writes a (zero-count) test_run_summaries row: it is
  // the durable "extracted" marker the extraction drain's backlog predicate
  // checks, and for an incomplete merge it also preserves the incomplete
  // signal once structured_result is nulled. See classifyFailedRun, below.
  const incomplete = !!parsed.incomplete;

  await enqueueProjectIngestion(run.project_id, () =>
    dispatchIngestion(run, tests, incomplete),
  );
}

async function dispatchIngestion(
  run: TestRequestRunRow,
  tests: NewTestRunResultRow[],
  reportIncomplete: boolean,
): Promise<void> {
  // A killed run (timeout/crash/OOM) has no complete verdict even when every
  // expected report file exists, since pytest writes its JUnit file on SIGTERM.
  const incomplete =
    reportIncomplete ||
    run.failure_reason === 'timeout' ||
    run.failure_reason === 'worker_crash' ||
    !!run.oom_killed;
  const windowN = typedGetSetting('flip_rate_window_n');
  const thresholdK = typedGetSetting('flip_rate_threshold_k');
  await ingestTestRunResultsOffMainThread(
    db.name,
    {
      testRequestRunId: run.id,
      projectId: run.project_id,
      tests,
      concurrentRunCount: run.concurrent_run_count ?? null,
      oomKilled: !!run.oom_killed,
      incomplete,
      foreignConcurrentRunCount: run.foreign_concurrent_run_count ?? null,
      timedOut: run.failure_reason === 'timeout',
      contentHash: run.content_hash,
      flipRateWindowN: windowN,
      flipRateThresholdK: thresholdK,
    },
    // Synchronous in-process fallback for a `:memory:`/test-mode database —
    // ingestTestRunResultsTx's onDigestSample callback only fires for a
    // test whose sample recordTestPerfDigestSample actually recorded — a
    // non-solo run (a concurrent peer, an OOM kill, or a foreign concurrent
    // run) never updates its digests, so recomputing baselines/flip-rate
    // flags from those unchanged digests would just be wasted work reading/
    // writing what's already on disk. Skipping this loop entirely for those
    // runs is the fix: 284 of 297 runs ingested since deploy were non-solo.
    () => {
      if (runHasExtractedReport(run.id)) return;
      const sampledTests = new Map<string, TestPerfDigestSampleResult>();
      ingestTestRunResultsTx(
        run.id,
        run.project_id,
        tests,
        run.concurrent_run_count ?? null,
        !!run.oom_killed,
        incomplete,
        run.foreign_concurrent_run_count ?? null,
        run.content_hash,
        (testId, sample) => {
          sampledTests.set(testId, sample);
          if (sample.durationAdmitted) {
            computeTestPerfBaseline(
              testId,
              listRecentValidTestDurations(testId, 32),
            );
          }
        },
        run.failure_reason === 'timeout',
      );
      recomputeFlipRateFlags(sampledTests);
    },
  );
}

/**
 * A failed run has a per-test breakdown (`partial_fail`) only when one
 * exists for it AND that breakdown is complete — otherwise (no breakdown at
 * all, or a partial multi-command merge missing an expected suite's report
 * entirely, e.g. an OOM-kill before that report was written) it's
 * `total_fail`. Relocated from the deleted baseHealthCheck.ts (this was its
 * classifyFailedRun) — classifyTestRunOutcome (below) is its sole surviving
 * consumer.
 *
 * Per-test outcomes come from readRunTestOutcomes (runTestOutcomes.ts),
 * which survives the structured_result clear. An incomplete merge (missing
 * an expected report file, e.g. a command crashed/OOM-killed before writing
 * its report) is never a mere partial failure of the suites it did capture —
 * an entire suite never ran — so it classifies as total_fail.
 */
function classifyFailedRun(
  run: TestRequestRunRow,
): 'partial_fail' | 'total_fail' {
  const outcomes = readRunTestOutcomes(run);
  if (outcomes.incomplete) return 'total_fail';
  return hasNoPerTestReport(run) ? 'total_fail' : 'partial_fail';
}

/**
 * True when a failed run carries no per-test rows at all (no breadth evidence
 * possible). countFailedRunsWithoutPerTestReport in db/queries.ts is its SQL twin.
 */
export function hasNoPerTestReport(run: TestRequestRunRow): boolean {
  const outcomes = readRunTestOutcomes(run);
  return outcomes.source === 'none' || outcomes.totals.total === 0;
}

/**
 * The Tests tab's run outcome taxonomy — reuses classifyFailedRun's
 * clean/partial/total split, splitting `total_fail` further via
 * failure_reason and oom_killed (both already recorded per run) into its
 * three distinct causes. Each outcome carries its own next-action string
 * for the tab to render alongside the run.
 *
 * `passed-scoped` is its own outcome, not `passed` — a scoped run (run_kind
 * = 'scoped', see TestRunKind) only ever exercised the tests its base-diff
 * scoping selected, so a clean result from it is not the same confirmation
 * a full-suite `passed` is. Collapsing the two would let a scoped pass read
 * as "the whole suite is green" when it never ran the whole suite.
 */
type TestRunOutcome =
  | 'passed'
  | 'passed-scoped'
  | 'passed-targeted'
  | 'failed-with-named-tests'
  | 'failed-with-no-report-acquired'
  | 'crashed-oom'
  | 'crashed-worker'
  | 'environment-failure'
  | 'timed-out'
  | 'execution-failed'
  | 'cancelled'
  | 'running'
  | 'queued';

export interface TestRunOutcomeInfo {
  outcome: TestRunOutcome;
  nextAction: string;
}

const TEST_RUN_NEXT_ACTIONS: Record<TestRunOutcome, string> = {
  passed: 'No action needed — all tests passed.',
  'passed-scoped':
    'The tests scoped to this diff passed — this is not a full-suite confirmation.',
  'passed-targeted':
    'The re-run of the requested failing tests passed — this is not a full-suite confirmation.',
  'failed-with-named-tests':
    'Review the named failing tests below and fix them.',
  'failed-with-no-report-acquired':
    'No per-test report was produced — check the raw run output for a crash before any report was written.',
  'crashed-oom':
    'The test run was OOM-killed — reduce test memory usage/parallelism, or retry.',
  'crashed-worker':
    'A test crashed its worker — re-running the unchanged tree will not help; fix the crash.',
  'environment-failure':
    'The test run failed because of the test environment, not because of this diff — do not edit code or assume flakiness. Retry later or ask the operator.',
  'timed-out':
    'The test run exceeded its time limit — investigate a hang or split the run.',
  'execution-failed':
    'The test runner could not be started (e.g. spawn failure) — no test ever ran. This is an infrastructure failure, not a test result; retry.',
  cancelled:
    'An operator cancelled this run — it is not a test result. Do not re-request it without a new reason.',
  running: 'Run is still in progress — wait for it to finish.',
  queued: 'Run is queued — waiting for a lane concurrency slot to open.',
};

export function classifyTestRunOutcome(
  run: TestRequestRunRow,
  crashSignatures: string[] = [],
): TestRunOutcomeInfo {
  let outcome: TestRunOutcome;
  if (run.state === 'queued') {
    outcome = 'queued';
  } else if (run.state === 'running') {
    outcome = 'running';
  } else if (run.state === 'passed') {
    outcome =
      run.run_kind === 'scoped'
        ? 'passed-scoped'
        : run.run_kind === 'targeted'
          ? 'passed-targeted'
          : 'passed';
  } else if (run.failure_reason === 'cancelled') {
    outcome = 'cancelled';
  } else if (
    run.failure_reason === 'execution_failed' ||
    run.failure_reason === 'interrupted_queued' ||
    run.failure_reason === 'interrupted_running' ||
    run.failure_reason === 'runner_unreachable'
  ) {
    outcome = 'execution-failed';
  } else if (run.failure_reason === 'worker_crash') {
    outcome = 'crashed-worker';
  } else if (run.failure_reason === 'environment_failure') {
    outcome = 'environment-failure';
  } else if (run.oom_killed || run.failure_reason === 'oom_killed') {
    outcome = 'crashed-oom';
  } else if (run.failure_reason === 'timeout') {
    outcome = 'timed-out';
  } else if (classifyFailedRun(run) === 'partial_fail') {
    outcome = 'failed-with-named-tests';
  } else {
    outcome = 'failed-with-no-report-acquired';
  }
  if (outcome === 'crashed-worker') {
    const nodeId = detectCrashSignature(
      getTestRequestRunOutput(run.id),
      crashSignatures,
    )?.nodeId;
    return {
      outcome,
      nextAction: nodeId
        ? `A test crashed its worker while running '${nodeId}' — re-running the unchanged tree will not help; fix the crash.`
        : TEST_RUN_NEXT_ACTIONS[outcome],
    };
  }
  return { outcome, nextAction: TEST_RUN_NEXT_ACTIONS[outcome] };
}

/**
 * The lane-side f2-only auto-disposition eligibility check (see
 * PRMergeWatcher.tryF2LaneAutoDisposition, the sole caller): a failing F2 run
 * is only eligible for auto-recovery when EVERY one of its failing tests
 * (getFailingTestIdsForRun) is flagged as unrelated-to-this-diff by either
 * signal, using only samples predating this PR's own runs (`beforeMs`, keyed
 * off the PR's created_at):
 *  - flip-rate flagged (pass<->fail alternation), or
 *  - breadth flagged (failed across `breadthN`+ distinct content hashes
 *    within the lookback window)
 * There is no touched-file locality check (superseded by the unified
 * breadth-only attribution design).
 *
 * A run with no per-test detail (structured_result never ingested) is never
 * eligible — there's nothing to individually clear, so it must route through
 * the unmodified session pause+nudge path per the locked design.
 *
 * `baseExcusedTestIds` (default empty) is the set of test ids the gate-level
 * baseAttributableFilter (see orchestration/baseAttributableFilter.ts's
 * filterBaseAttributableFailuresForF2Gate) already excused for this same run — the two
 * filters are independent per-test checks over the same failing-test set, so
 * a test in this set is skipped here entirely rather than re-evaluated: it's
 * already excused, and this function must not veto it just because it
 * doesn't separately clear the flip-rate/breadth signal.
 */
export function evaluateF2LaneFlakyDisposition(
  testRequestRunId: string,
  beforeMs: number,
  flipRateWindowN: number,
  flipRateThresholdK: number,
  breadthN: number,
  breadthWindowHours: number,
  ownTree: BreadthOwnTree,
  baseExcusedTestIds: ReadonlySet<string> = new Set(),
  changedFiles: string[] | null = null,
): boolean {
  const failing = getFailingTestIdsForRun(testRequestRunId).filter(
    (t) => !baseExcusedTestIds.has(t.test_id),
  );
  if (failing.length === 0) return baseExcusedTestIds.size > 0;

  for (const test of failing) {
    const flipFlag = computeTestFlipRateFlag(
      test.test_id,
      flipRateWindowN,
      flipRateThresholdK,
      beforeMs,
    );
    const message = test.outcome === 'error' ? null : test.failure_message;
    const diffTouched =
      !hasFailureMessage(message) &&
      changedFiles !== null &&
      (() => {
        const r = isTestIdTouchedByChangedFiles(
          test.test_id,
          test.name,
          changedFiles,
        );
        return r.confident && r.touched;
      })();
    const breadthFlagged =
      !diffTouched &&
      computeTestFailureBreadthFlag(
        test.test_id,
        breadthWindowHours,
        breadthN,
        Date.now(),
        ownTree,
        message,
      ).flagged;
    if (!flipFlag.flagged && !breadthFlagged) return false;
  }

  return true;
}

// ─── per-test rolling median/MAD duration baseline ─────────────────────────
// Locked by the "Design per-test performance monitoring" design task: a
// rolling median + MAD baseline over the last N *valid* samples
// (concurrent_run_count = 0, oom_killed = false — see
// listRecentValidTestDurations), flagging a regression only once a minimum
// run of MIN_CONSECUTIVE_REGRESSED_SAMPLES consecutive valid samples all
// exceed median + REGRESSION_K * MAD. The consecutive-run guard is what
// keeps a single noisy sample from tripping a regression.

/** Size of the trailing valid-sample window the median/MAD baseline is computed over. */
const BASELINE_WINDOW_SAMPLES = 20;
/** How many of the most recent valid samples must all exceed the threshold to flag a regression. */
const MIN_CONSECUTIVE_REGRESSED_SAMPLES = 3;
/** Number of MADs above the median a sample must be to count as "high". */
const REGRESSION_K = 3;

function median(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function medianAbsoluteDeviation(values: number[], center: number): number {
  const deviations = values
    .map((v) => Math.abs(v - center))
    .sort((a, b) => a - b);
  return median(deviations);
}

/**
 * Recomputes and persists the rolling baseline for a single test_id from a
 * caller-supplied newest-first window of its most recent valid durations
 * (see listRecentValidTestDurations's contract, which this used to read
 * directly — the ingestion path now passes the post-record digest state it
 * already has in memory instead, so this never touches the database itself
 * beyond the upsert). A no-op (no write) if `durations` is empty. Called
 * inline for every test_id a just-extracted run recorded a digest sample
 * for, per the locked design's "updated per ingestion" language.
 */
export function computeTestPerfBaseline(
  testId: string,
  durations: number[],
): void {
  const samples = durations.slice(
    0,
    BASELINE_WINDOW_SAMPLES + MIN_CONSECUTIVE_REGRESSED_SAMPLES,
  );
  if (samples.length === 0) return;

  const lastDuration = samples[0];

  if (samples.length <= MIN_CONSECUTIVE_REGRESSED_SAMPLES) {
    // Not enough history yet to separate a baseline window from a
    // consecutive-run check — persist the aggregate over what exists, never
    // flagged, so the summary is still queryable once pruning kicks in.
    const sorted = [...samples].sort((a, b) => a - b);
    const med = median(sorted);
    upsertTestPerfBaseline({
      test_id: testId,
      median_duration_ms: med,
      mad_duration_ms: medianAbsoluteDeviation(samples, med),
      sample_count: samples.length,
      last_duration_ms: lastDuration,
      is_regressed: false,
    });
    return;
  }

  const recent = samples.slice(0, MIN_CONSECUTIVE_REGRESSED_SAMPLES);
  const baselineSamples = samples.slice(MIN_CONSECUTIVE_REGRESSED_SAMPLES);
  const sortedBaseline = [...baselineSamples].sort((a, b) => a - b);
  const baselineMedian = median(sortedBaseline);
  const baselineMad = medianAbsoluteDeviation(baselineSamples, baselineMedian);
  const threshold = baselineMedian + REGRESSION_K * baselineMad;
  const isRegressed = recent.every((d) => d > threshold);

  upsertTestPerfBaseline({
    test_id: testId,
    median_duration_ms: baselineMedian,
    mad_duration_ms: baselineMad,
    sample_count: baselineSamples.length,
    last_duration_ms: lastDuration,
    is_regressed: isRegressed,
  });
}

/**
 * Re-evaluates the flip-rate flag for every test id that got a recorded
 * sample from this ingestion, reading its newest test_sample outcome rows
 * via computeTestFlipRateFlag. The flag is never persisted (see
 * computeTestFlipRateFlag) — this just surfaces the freshly recomputed state
 * to the log, since a fresh ingestion is exactly the moment a test's window
 * (and therefore its flag) can change.
 */
function recomputeFlipRateFlags(
  sampledTests: Map<string, TestPerfDigestSampleResult>,
): void {
  const windowN = typedGetSetting('flip_rate_window_n');
  const thresholdK = typedGetSetting('flip_rate_threshold_k');
  for (const testId of sampledTests.keys()) {
    const flag = computeTestFlipRateFlag(testId, windowN, thresholdK);
    if (flag.flagged) {
      logger.info(
        `[testRequestLane] test ${testId} flagged flaky: ${flag.transitionCount} transitions in last ${flag.sampleCount} valid samples`,
      );
    }
  }
}

/** Default per-call cap for sweepTestRunResultsExtraction — see its doc comment. */
export const EXTRACTION_SWEEP_DEFAULT_CAP = 50;

export interface ExtractionSweepResult {
  /** Number of runs this call actually extracted. */
  processed: number;
  /** True total still needing extraction after this call, across the whole table. */
  remaining: number;
}

/**
 * Re-derivation sweep: catches runs with a structured_result but no
 * extracted test_run_results rows — a crash mid-ingestion, or a run
 * completed before this extraction step existed — and ingests them. A
 * delay, never data loss, since extraction is fully re-derivable from the
 * run row.
 *
 * Bounded per call by `cap` (default EXTRACTION_SWEEP_DEFAULT_CAP) rather
 * than draining the whole work list inline — the boot chain calls this once
 * with the boot cap, and a Scheduler job (see server.ts's
 * test_run_results_extraction_drain registration) drains whatever the boot
 * pass left behind over subsequent ticks. Yields to the event loop between
 * each unit of work (`setImmediate`) so a synchronous, potentially
 * long-running sweep never blocks the accept queue the way the prior
 * unbounded inline loop did.
 *
 * Also realizes the lone-key own-row structured_result clear: a run whose
 * (project_id, content_hash) key has no other row is never touched by
 * clearSupersededStructuredResults (the synchronous completion path's own
 * clear, which only ever clears an *other* row), so without this pass its
 * blob would be retained forever once extracted. This must stay a
 * boot/scheduler-tick concern — clearing it inline right after
 * ingestTestRunResults in the synchronous completion path would race
 * stagedIntents.ts's session-feedback digest read of that same row. The
 * clearing phase below scans for *every* already-extracted-but-uncleared row
 * (not just the ones this call happened to extract), so it also catches rows
 * extracted synchronously by the hot completion path itself.
 */
export async function sweepTestRunResultsExtraction(
  opts: { cap?: number; onProgress?: (remaining: number) => void } = {},
): Promise<ExtractionSweepResult> {
  const cap = opts.cap ?? EXTRACTION_SWEEP_DEFAULT_CAP;
  const pending = listTestRequestRunsNeedingExtraction(cap);
  let processed = 0;
  for (const run of pending) {
    logger.info(
      `[testRequestLane] extracting test_run_results for run ${run.id} (project ${run.project_id})`,
    );
    await ingestTestRunResults(run);
    processed++;
    opts.onProgress?.(pending.length - processed);
    // Yield between units — this is a boot/scheduler-tick step, not a route
    // handler, but it still shares the event loop with anything the server
    // is doing while it runs (accept(), health checks, other jobs).
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const remaining = countTestRequestRunsNeedingExtraction();

  let clearedInBatch: number;
  do {
    clearedInBatch = clearExtractedStructuredResultsBatch(
      STRUCTURED_RESULT_CLEAR_BATCH_CAP,
    );
    if (clearedInBatch > 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } while (clearedInBatch === STRUCTURED_RESULT_CLEAR_BATCH_CAP);

  return { processed, remaining };
}
