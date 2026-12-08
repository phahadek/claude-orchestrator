import type Database from 'better-sqlite3';
import path from 'path';
import { Worker } from 'worker_threads';
import { createHash, randomUUID } from 'crypto';
import { db } from './db';
import { hasInlineRunOutputColumn } from './schema';
import { logger } from '../logger';
import {
  gateScratchPrefix,
  GATE_SCRATCH_SUFFIX_LENGTH,
  sessionWorktreeFromGateScratch,
} from '../orchestration/combinedTree';
import { recordEvent, hasTaskEditSinceTimestamp } from '../audit/AuditLog';
import {
  normalizeTaskId,
  normalizeBoardId,
  toExternalId,
} from '../tasks/taskId';
import {
  isCodeSession,
  isPlanningSession,
  PLANNING_SESSION_TYPES,
  type SessionType,
} from '../session/sessionPredicates';
import {
  pauseReasonFromCanonical,
  serializePauseReason,
  serializePauseReasonSet,
  parsePauseReason,
  parsePauseReasonSet,
  isMergeBlockingPause,
} from './pauseReason';
import type {
  Session,
  SessionStatus,
  NewSession,
  SessionEvent,
  NewSessionEvent,
  PermissionDenialRow,
  NewPermissionDenialRow,
  TaskCache,
  PullRequestRow,
  DepthReviewVerdictRow,
  NewDepthReviewVerdictRow,
  PauseReason,
  CanonicalPauseReason,
  PauseReasonStruct,
  ProjectRow,
  NewProjectRow,
  MilestoneRow,
  NewMilestoneRow,
  LocalBranchRow,
  NewLocalBranchRow,
  DeviceRow,
  NewDeviceRow,
  SessionPauseInterval,
  TaskRepoAssignmentRow,
  TaskExecutionFlagsRow,
  FeedbackInboxRow,
  TestRequestRunRow,
  TestRequestRunState,
  TestRequestFailureReason,
  RunOrigin,
  TestRunKind,
  TestRunProducer,
  DependencyCacheEntryRow,
  DependencyCacheEntryStatus,
  TestRunResultRow,
  NewTestRunResultRow,
  TestExcusalSource,
  TestRunSummaryRow,
  TestOutcomeCounts,
  TestPerfBaselineRow,
  NewTestPerfBaselineRow,
  OpsJournalRow,
  CapabilityDisqualificationRow,
  NewCapabilityDisqualificationRow,
  FlakyRemediationTrackingRow,
  GateItemRow,
  GateItemSourceRow,
  NewGateItemSourceRow,
  GateItemEventRow,
  NewGateItemEventRow,
  GateAccretionRow,
  GateItemClassification,
  DeployRunRow,
  DeployRunKind,
  DeployRunEventRow,
  NewDeployRunEventRow,
  SeedItemRow,
  SeedItemSourceRow,
  NewSeedItemSourceRow,
  SeedItemEventRow,
  NewSeedItemEventRow,
  SeedAccretionRow,
  ArchUnitRow,
  NewArchUnitRow,
  ArchUnitEventRow,
  NewArchUnitEventRow,
  ArchUnitQuery,
  CompletenessDispositionRow,
  NewCompletenessDispositionRow,
  CompletenessDispositionQuestion,
  CompletenessDispositionRecord,
  CompletenessProbedGapClass,
  StagedIntentRow,
  StagedIntentState,
  StagedIntentGroupRow,
  CompletingSignalLedgerRow,
  NewCompletingSignalLedgerRow,
  FlowArmRow,
  GateVerifyAutoCommitPolicyRow,
  ConvergenceSnapshotRow,
  NewConvergenceSnapshotRow,
  FlowHealthRegressionSnapshotRow,
  NewFlowHealthRegressionSnapshotRow,
  OpsJournalState,
} from './types';
import { FLOW_IDS, DEFAULT_ARM, type FlowId } from '../orchestration/flowArm';
import { deriveBranchSlug } from '../session/branchSlug';
import {
  insertTestSample,
  pruneTestSamples,
  readRecentTestDurations,
  readRecentTestOutcomes,
  verifyTestSamples,
  type TestSampleVerificationRow,
} from './testSampleStore';
import {
  hasFailureMessage,
  normalizeFailureMessage,
} from '../orchestration/failureSignature';

// ─── asOf reconstruction ────────────────────────────────────────────────────
// Point-in-time reads for the gate-verify read path (see gate/gateItemVerifier.ts
// and the mcp/tools/*ReadTools.ts it drives): "was X true at T" must never
// silently fall back to whatever the row says right now. A field with no
// historical record yet (sessions.status, pull_requests.*, deploy_run.status,
// gate_item.min_deployed_commit/next_attempt_at/pending_attempt_count — all
// pending the sibling point-in-time instrumentation task) is replaced with an
// explicit Unreconstructable marker rather than the live value.

/** Explicit "we don't know" marker for an asOf field with no history yet. */
export interface Unreconstructable {
  readonly __unreconstructable: true;
  readonly reason: string;
}

function unreconstructable(reason: string): Unreconstructable {
  return { __unreconstructable: true, reason };
}

export function isUnreconstructable(
  value: unknown,
): value is Unreconstructable {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Partial<Unreconstructable>).__unreconstructable === true
  );
}

// ─── sessions ──────────────────────────────────────────────────────────────

let _stmtInsertSession: Database.Statement | null = null;
let _stmtUpdateSessionStatus: Database.Statement | null = null;
let _stmtUpdateSessionWorktreePath: Database.Statement | null = null;
let _stmtGetSession: Database.Statement | null = null;
let _stmtGetAllSessionIds: Database.Statement | null = null;
let _stmtDeleteSession: Database.Statement | null = null;
let _stmtInsertSessionOrIgnore: Database.Statement | null = null;
let _stmtSetSessionFeatureBranch: Database.Statement | null = null;

/** Lazily-prepared `sessions` row lookup by id — shared across many functions below. */
function getStmtGetSession(): Database.Statement {
  _stmtGetSession ??= db.prepare<{ session_id: string }>(`
    SELECT * FROM sessions WHERE session_id = @session_id
  `);
  return _stmtGetSession;
}

/**
 * Canonical-PR write guard: a newly observed PR URL only replaces
 * sessions.pr_url when the row it currently points at is no longer open —
 * mirrors the "oldest open wins" resolution rule (getPRByNotionTaskId /
 * getPRBySessionId) so a session's already-open canonical PR can never be
 * displaced by a second PR the session opened later, only superseded once
 * the stored one is merged/closed. A null/undefined prUrl (nothing newly
 * observed) always resolves to null — the caller's COALESCE(@pr_url,
 * pr_url) already preserves the existing value in that case.
 */
function resolveGuardedSessionPrUrl(
  sessionId: string,
  prUrl: string | null,
): string | null {
  if (!prUrl) return null;
  const current = getStmtGetSession().get({ session_id: sessionId }) as
    | { pr_url: string | null }
    | undefined;
  if (!current?.pr_url || current.pr_url === prUrl) return prUrl;
  const stored = getPRByUrl(current.pr_url);
  if (stored && stored.state === 'open') return null;
  return prUrl;
}

export function insertSession(s: NewSession): void {
  _stmtInsertSession ??= db.prepare<NewSession>(`
    INSERT INTO sessions
      (session_id, task_id, task_url, project_context_url,
       project_id, status, started_at, ended_at, pr_url, worktree_path, session_type, task_name)
    VALUES
      (@session_id, @task_id, @task_url, @project_context_url,
       @project_id, @status, @started_at, @ended_at, @pr_url, @worktree_path, @session_type, @task_name)
  `);
  _stmtInsertSession.run({
    ended_at: null,
    pr_url: null,
    worktree_path: null,
    project_id: null,
    session_type: 'standard',
    ...s,
    task_name: s.task_name ?? null,
  });
}

/**
 * Mirrors a legacy sessions.status/archived write into completing_signal_ledger
 * as a 'legacy_status_write' signal — the dual-write bridge landed by the
 * shared-primitives migration task, ahead of any read-side cutover onto
 * session/sessionStatusDeriver.ts. Purely additive: never gates, alters, or
 * is awaited by the legacy write it mirrors, so it can never change that
 * write's observable behavior.
 */
function recordLegacyStatusSignal(
  sessionId: string,
  taskId: string | null,
  sessionType: SessionType,
  signalValue: string,
  recordedAt: number,
): void {
  insertCompletingSignal({
    session_id: sessionId,
    task_id: taskId,
    session_type: sessionType,
    signal_class: 'legacy_status_write',
    signal_value: signalValue,
    recorded_at: recordedAt,
  });
}

/** Session types whose terminal status is decided by a PR merge/close outcome — see completingSignalRegistry.ts. */
const PR_ANCHORED_SESSION_TYPES: ReadonlySet<SessionType> = new Set([
  'standard',
  'review',
]);

/**
 * Dual-write bridge for the PR-anchored session types (standard/code and
 * review — see completingSignalRegistry.ts's registry comment; depth_review
 * has no PR of its own to anchor to and is excluded here). Mirrors a PR
 * merge/close outcome into completing_signal_ledger as an 'external_pr_event'
 * signal, alongside the legacy markSessionDone/updateSessionStatus write it
 * accompanies at the call site (PRMergeWatcher/AutoMerger/
 * bootIdleReconciliation). Purely additive — never gates, alters, or is
 * awaited by the legacy write it accompanies, so it can never change that
 * write's observable behavior. No-ops for any other session type (docs/ops
 * PR outcomes are the planning-family sibling migration task's scope).
 */
export function recordPrAnchoredCompletingSignal(
  sessionId: string,
  reason: 'pr_merged' | 'pr_closed_without_merge',
  recordedAt: number,
): void {
  const current = getStmtGetSession().get({ session_id: sessionId }) as
    | { task_id: string | null; session_type: SessionType }
    | undefined;
  if (!current || !PR_ANCHORED_SESSION_TYPES.has(current.session_type)) {
    return;
  }
  insertCompletingSignal({
    session_id: sessionId,
    task_id: current.task_id ?? null,
    session_type: current.session_type,
    signal_class: 'external_pr_event',
    signal_value: reason,
    recorded_at: recordedAt,
  });
}

export function updateSessionStatus(
  sessionId: string,
  status: string,
  endedAt?: number,
): void {
  const current = getStmtGetSession().get({ session_id: sessionId }) as
    | { status: string; task_id: string | null; session_type: SessionType }
    | undefined;
  _stmtUpdateSessionStatus ??= db.prepare<{
    session_id: string;
    status: string;
    ended_at: number | null;
    terminalized_at: number | null;
    is_terminal: number;
  }>(`
    UPDATE sessions
    SET status = @status, ended_at = @ended_at,
        terminalized_at = COALESCE(terminalized_at, @terminalized_at),
        pause_reason = CASE
          WHEN @is_terminal = 1 AND pause_reason = 'test_request_cycle_exceeded'
          THEN NULL ELSE pause_reason END
    WHERE session_id = @session_id
  `);
  const isTerminal = TERMINAL_SESSION_STATUSES.has(status);
  _stmtUpdateSessionStatus.run({
    session_id: sessionId,
    status,
    ended_at: endedAt ?? null,
    terminalized_at: isTerminal ? (endedAt ?? Date.now()) : null,
    is_terminal: isTerminal ? 1 : 0,
  });
  if (isTerminal || status === 'running')
    closeOpenAuthFailedIntervals(sessionId);
  if (current && current.status !== status) {
    recordEvent({
      event_type: 'session_status_changed',
      actor_type: 'system',
      actor_id: sessionId,
      task_id: current.task_id ?? null,
      payload: { from: current.status, to: status },
    });
    recordLegacyStatusSignal(
      sessionId,
      current.task_id ?? null,
      current.session_type,
      status,
      endedAt ?? Date.now(),
    );
  }
}

export function updateSessionWorktreePath(
  sessionId: string,
  worktreePath: string,
): void {
  _stmtUpdateSessionWorktreePath ??= db.prepare<{
    session_id: string;
    worktree_path: string;
  }>(`
    UPDATE sessions
    SET worktree_path = @worktree_path
    WHERE session_id = @session_id
  `);
  _stmtUpdateSessionWorktreePath.run({
    session_id: sessionId,
    worktree_path: worktreePath,
  });
}

/**
 * Persists the branch actually created by `git worktree add -b` — see
 * resolveAvailableBranchSlug in branchModel.ts, which may return a
 * uniquified name (`<base>-2`, `<base>-3`, ...) when the deterministic
 * deriveBranchSlug name already exists locally. lookupSessionByBranch below
 * matches on this column before falling back to re-deriving.
 */
export function setSessionFeatureBranch(
  sessionId: string,
  featureBranch: string,
): void {
  _stmtSetSessionFeatureBranch ??= db.prepare<{
    session_id: string;
    feature_branch: string;
  }>(`
    UPDATE sessions
    SET feature_branch = @feature_branch
    WHERE session_id = @session_id
  `);
  _stmtSetSessionFeatureBranch.run({
    session_id: sessionId,
    feature_branch: featureBranch,
  });
}

/**
 * Session-level pause_reason for an implementation (standard/ops) session
 * left non-terminal because its conclusion requires an operator decision —
 * either an undispositioned planning.noOp, or a machine-detected path
 * (no PR + no live process, a closed-unmerged PR) that used to write `done`
 * on its own say-so. See sessionPredicates.ts's isOperatorConcludedSession.
 */
export const AWAITING_OPERATOR_CONCLUSION_PAUSE_REASON =
  'awaiting_operator_conclusion';

export function setSessionPauseReason(sessionId: string, reason: string): void {
  db.prepare<{ session_id: string; pause_reason: string }>(
    `UPDATE sessions SET pause_reason = @pause_reason WHERE session_id = @session_id`,
  ).run({ session_id: sessionId, pause_reason: reason });
}

/**
 * Compare-and-clear: nulls sessions.pause_reason only when its current value
 * is in `reasons`, so a reason set for another cause is never erased.
 * Returns true when a row changed.
 */
export function clearSessionPauseReasonIf(
  sessionId: string,
  reasons: readonly string[],
  cause: string,
): boolean {
  if (reasons.length === 0) return false;
  const row = db
    .prepare<{
      session_id: string;
    }>(`SELECT pause_reason FROM sessions WHERE session_id = @session_id`)
    .get({ session_id: sessionId }) as
    | { pause_reason: string | null }
    | undefined;
  const from = row?.pause_reason;
  if (!from || !reasons.includes(from)) return false;
  const placeholders = reasons.map(() => '?').join(', ');
  const res = db
    .prepare(
      `UPDATE sessions SET pause_reason = NULL WHERE session_id = ? AND pause_reason IN (${placeholders})`,
    )
    .run(sessionId, ...reasons);
  if (res.changes === 0) return false;
  recordEvent({
    event_type: 'session_pause_reason_cleared',
    actor_type: 'system',
    actor_id: sessionId,
    payload: { sessionId, from, cause },
  });
  return true;
}

export function setSessionLastErrorDetail(
  sessionId: string,
  detail: string,
): void {
  db.prepare<{ session_id: string; last_error_detail: string }>(
    `UPDATE sessions SET last_error_detail = @last_error_detail WHERE session_id = @session_id`,
  ).run({ session_id: sessionId, last_error_detail: detail });
}

let _stmtMarkSessionDone: Database.Statement | null = null;

/** Lazily-prepared done-transition write — shared by markSessionDone and applyPendingDone. */
function getStmtMarkSessionDone(): Database.Statement {
  _stmtMarkSessionDone ??= db.prepare<{
    session_id: string;
    ended_at: number;
    pr_url: string | null;
    terminalized_at: number;
  }>(`
    UPDATE sessions
    SET status = 'done', ended_at = @ended_at, pr_url = COALESCE(@pr_url, pr_url),
        terminalized_at = COALESCE(terminalized_at, @terminalized_at),
        pause_reason = CASE
          WHEN pause_reason = 'test_request_cycle_exceeded' THEN NULL ELSE pause_reason END
    WHERE session_id = @session_id
  `);
  return _stmtMarkSessionDone;
}

// pending_done_* are prepared lazily (inline, per-call) rather than as
// module-level consts — unlike the sessions table's long-standing columns,
// these are new, and some callers of queries.ts run against a `db` handle
// that was never taken through schema.ts's runMigrations (only db.ts's own
// bootstrap schema — see production callers vs. test fixtures that don't
// mock db.ts). A module-level db.prepare() against a column that handle
// doesn't have would fail at import time for every such caller, not just
// ones that actually use pending-done. Preparing inline defers that check to
// first actual use, matching the existing convention for other newer
// optional columns in this file (e.g. addGrantedCapability).
function setPendingDone(
  sessionId: string,
  endedAt: number,
  prUrl: string | null,
  callSite: string,
): void {
  db.prepare<{
    session_id: string;
    pending_done_ended_at: number;
    pending_done_pr_url: string | null;
    pending_done_call_site: string;
  }>(
    `UPDATE sessions
     SET pending_done_ended_at = @pending_done_ended_at,
         pending_done_pr_url = @pending_done_pr_url,
         pending_done_call_site = @pending_done_call_site
     WHERE session_id = @session_id`,
  ).run({
    session_id: sessionId,
    pending_done_ended_at: endedAt,
    pending_done_pr_url: prUrl,
    pending_done_call_site: callSite,
  });
}

function clearPendingDone(sessionId: string): void {
  db.prepare<{ session_id: string }>(
    `UPDATE sessions
     SET pending_done_ended_at = NULL, pending_done_pr_url = NULL, pending_done_call_site = NULL
     WHERE session_id = @session_id`,
  ).run({ session_id: sessionId });
}

/**
 * Durable record of *why* a session went terminal — written by
 * PlanningOrchestrator.markTerminal alongside its markSessionDone call, so
 * the reason survives past the session's own lifetime. Read by the
 * ops-journal route's deferred close: the operator-confirmed
 * applied-pending-confirm -> resolved journal transition typically settles
 * well after the session has gone terminal, so it needs a durable place to
 * ask "did this session's terminal reason justify closing the task?"
 * instead of relying on a log line or an in-memory value.
 */
export function setSessionTerminalCompletionReason(
  sessionId: string,
  reason: string,
): void {
  db.prepare<{ session_id: string; terminal_completion_reason: string }>(
    `UPDATE sessions
     SET terminal_completion_reason = @terminal_completion_reason
     WHERE session_id = @session_id`,
  ).run({ session_id: sessionId, terminal_completion_reason: reason });
}

/**
 * Durable copy of PlanningOrchestrator's in-memory pendingApproveTerminal
 * Set — written when an approve-driven terminal transition is deferred
 * because the session's turn is still in flight, cleared once that
 * transition is applied. Exported (unlike setPendingDone/clearPendingDone)
 * because PlanningOrchestrator writes/clears it directly and
 * SessionManager's boot-time sweep reads it to apply any transition that
 * never got its turn-boundary drain before a restart.
 */
export function setPendingApproveTerminal(sessionId: string, at: number): void {
  db.prepare<{ session_id: string; pending_approve_terminal_at: number }>(
    `UPDATE sessions
     SET pending_approve_terminal_at = @pending_approve_terminal_at
     WHERE session_id = @session_id`,
  ).run({ session_id: sessionId, pending_approve_terminal_at: at });
}

export function clearPendingApproveTerminal(sessionId: string): void {
  db.prepare<{ session_id: string }>(
    `UPDATE sessions
     SET pending_approve_terminal_at = NULL
     WHERE session_id = @session_id`,
  ).run({ session_id: sessionId });
}

/** Sessions with an unapplied deferred approve-terminal transition — read by the boot-time sweep. */
export function getSessionsWithPendingApproveTerminal(): Session[] {
  return db
    .prepare(
      `SELECT * FROM sessions WHERE pending_approve_terminal_at IS NOT NULL`,
    )
    .all() as Session[];
}

let _stmtMarkSessionIdle: Database.Statement | null = null;
let _stmtMarkSessionSuperseded: Database.Statement | null = null;

/**
 * Mark a session as superseded — used when sendOrResume creates a continuation
 * and another running row for the same task_id exists and must be retired.
 * Superseded rows are treated as terminal: excluded from active-session checks
 * and not resumed on next boot.
 */
export function markSessionSuperseded(
  sessionId: string,
  endedAt: number,
  reason?: string,
): void {
  const current = getStmtGetSession().get({ session_id: sessionId }) as
    | { status: string; task_id: string | null; session_type: SessionType }
    | undefined;
  _stmtMarkSessionSuperseded ??= db.prepare<{
    session_id: string;
    ended_at: number;
  }>(`
    UPDATE sessions
    SET status = 'superseded', ended_at = @ended_at
    WHERE session_id = @session_id
  `);
  _stmtMarkSessionSuperseded.run({ session_id: sessionId, ended_at: endedAt });
  closeOpenAuthFailedIntervals(sessionId);
  if (reason) {
    setSessionTerminalCompletionReason(sessionId, reason);
  }
  if (current && current.status !== 'superseded') {
    recordEvent({
      event_type: 'session_status_changed',
      actor_type: 'system',
      actor_id: sessionId,
      task_id: current.task_id ?? null,
      payload: { from: current.status, to: 'superseded' },
    });
    recordLegacyStatusSignal(
      sessionId,
      current.task_id ?? null,
      current.session_type,
      'superseded',
      endedAt,
    );
  }
}

/**
 * Returns other standard (non-review, non-planning) sessions in
 * status='running' for the same task_id, excluding the given session. Used
 * by sendOrResume to reconcile zombie rows before respawning.
 *
 * Only meaningful for a standard-session resume: a standard session's
 * resume is a continuation of a prior standard session's work on the same
 * task, so a stale running standard row is genuinely superseded. A
 * planning-session (groom/design/ops/split) resume is not a continuation of
 * a code session — e.g. resuming a groom session to deliver an operator
 * disposition must never retire the task's live code session — so
 * `resumingSessionType` gates the sweep to same-lineage resumes only; a
 * non-standard resuming type returns no rows.
 */
export function getOtherRunningSessionsForTask(
  taskId: string,
  excludeSessionId: string,
  resumingSessionType: string | null | undefined,
): Session[] {
  if (resumingSessionType && !isCodeSession(resumingSessionType)) return [];
  const norm = normalizeBoardId(taskId);
  const rows = db
    .prepare<{ session_id: string }>(
      `
    SELECT * FROM sessions
    WHERE session_id != @session_id
      AND status = 'running'
      AND (session_type = 'standard' OR session_type IS NULL)
  `,
    )
    .all({ session_id: excludeSessionId }) as Session[];
  return rows.filter((row) => normalizeBoardId(row.task_id ?? '') === norm);
}

/**
 * Atomically mark a session as done, setting ended_at and pr_url in a single
 * write. Preferred over updateSessionStatus for clean-exit paths because it
 * also persists pr_url without a second round-trip.
 * pr_url is only overwritten when non-null — existing value is preserved otherwise.
 *
 * In-flight guard: if the current session status is 'running', a turn may
 * still be in progress (or about to be — e.g. a resume race), so writing
 * 'done' now would either stomp an active turn or get silently reverted by
 * that turn's own terminal write once it finishes. Instead of writing, the
 * transition is deferred onto pending_done_* and a session_done_deferred_while_running
 * audit event is recorded. The deferred transition is applied once the
 * turn's boundary is reached — see applyPendingDone, primarily drained on
 * the turn-boundary result event (fires whether the session then parks
 * alive, the normal resting state, or exits), with SessionManager's
 * run()-settle handler and its boot-time sweep as backstops — so it is
 * never silently lost.
 *
 * opts.skipInFlightGuard bypasses the guard for callers that have already
 * independently confirmed there is no live process for this session (e.g.
 * SessionManager's boot-time orphan recovery, reconciling a row stuck at
 * 'running' from a crash before any process for it exists again this run) —
 * never set this from a caller that cannot make that guarantee.
 */
export function markSessionDone(
  sessionId: string,
  endedAt: number,
  prUrl?: string | null,
  callSite?: string,
  opts?: { skipInFlightGuard?: boolean; recordSignal?: 'result_reap' },
): void {
  const current = getStmtGetSession().get({ session_id: sessionId }) as
    | { status: string; task_id: string | null; session_type: SessionType }
    | undefined;
  // Terminal guard: a row that already concluded via another path (error,
  // killed, or superseded) must never be overwritten by a late-arriving
  // markSessionDone — e.g. a kill that races a clean-exit write queued
  // before the process was signaled. Without this, the row's status and
  // terminal_completion_reason would silently flip to 'done' with the
  // wrong reason, even though the session actually ended some other way.
  // Mirrors markSessionErrored's identically-named guard (SessionManager.ts).
  if (
    current &&
    TERMINAL_SESSION_STATUSES_WITH_SUPERSEDED.has(current.status)
  ) {
    recordEvent({
      event_type: 'session_done_write_skipped_terminal',
      actor_type: 'system',
      actor_id: sessionId,
      task_id: current.task_id ?? null,
      payload: {
        status_before: current.status,
        call_site: callSite ?? 'unknown',
      },
    });
    return;
  }
  if (current?.status === 'running' && !opts?.skipInFlightGuard) {
    logger.warn(
      `[markSessionDone] deferring running→done for ${sessionId.slice(0, 8)} call_site=${callSite ?? 'unknown'} — turn still in flight`,
    );
    recordEvent({
      event_type: 'session_done_deferred_while_running',
      actor_type: 'system',
      actor_id: sessionId,
      task_id: current.task_id ?? null,
      payload: { call_site: callSite ?? 'unknown', status_before: 'running' },
    });
    setPendingDone(sessionId, endedAt, prUrl ?? null, callSite ?? 'unknown');
    return;
  }
  getStmtMarkSessionDone().run({
    session_id: sessionId,
    ended_at: endedAt,
    pr_url: resolveGuardedSessionPrUrl(sessionId, prUrl ?? null),
    terminalized_at: endedAt,
  });
  closeOpenAuthFailedIntervals(sessionId);
  if (callSite) {
    setSessionTerminalCompletionReason(sessionId, callSite);
  }
  if (current && current.status !== 'done') {
    recordEvent({
      event_type: 'session_status_changed',
      actor_type: 'system',
      actor_id: sessionId,
      task_id: current.task_id ?? null,
      payload: {
        from: current.status,
        to: 'done',
        call_site: callSite ?? 'unknown',
      },
    });
    recordLegacyStatusSignal(
      sessionId,
      current.task_id ?? null,
      current.session_type,
      'done',
      endedAt,
    );
    if (opts?.recordSignal) {
      insertCompletingSignal({
        session_id: sessionId,
        task_id: current.task_id ?? null,
        session_type: current.session_type,
        signal_class: opts.recordSignal,
        signal_value: callSite ?? 'unknown',
        recorded_at: endedAt,
      });
    }
  }
}

/**
 * Applies a done-transition previously deferred by markSessionDone, once the
 * session's turn has reached its boundary — the turn-boundary result event
 * fires the instant a turn's result is processed, whether the session then
 * parks alive (the normal resting state — status stays 'running' with no
 * process exit) or exits. Process exit is NOT a precondition: a parked
 * session may never exit on its own, so waiting for exit would strand the
 * deferred transition forever. The caller is only responsible for invoking
 * this once the in-flight turn that justified the deferral has ended (the
 * result event, or an actual process exit as a backstop), never while that
 * turn might still be in flight. No-op if nothing is pending. If the session
 * already reached a terminal status via another path in the meantime, the
 * stale pending mark is dropped rather than applied (that other terminal
 * status wins — it reflects something more recent).
 * Returns true if a deferred done-transition was applied.
 */
export function applyPendingDone(sessionId: string): boolean {
  const current = getStmtGetSession().get({ session_id: sessionId }) as
    | {
        status: string;
        task_id: string | null;
        session_type: SessionType;
        pending_done_ended_at: number | null;
        pending_done_pr_url: string | null;
        pending_done_call_site: string | null;
      }
    | undefined;
  if (!current || current.pending_done_ended_at == null) return false;
  if (TERMINAL_SESSION_STATUSES.has(current.status)) {
    clearPendingDone(sessionId);
    return false;
  }
  const terminalizedAt = Date.now();
  getStmtMarkSessionDone().run({
    session_id: sessionId,
    ended_at: current.pending_done_ended_at,
    pr_url: resolveGuardedSessionPrUrl(sessionId, current.pending_done_pr_url),
    // The genuine terminal instant is now (the drain), not the original
    // deferral time preserved in ended_at for backwards compatibility.
    terminalized_at: terminalizedAt,
  });
  if (current.pending_done_call_site) {
    setSessionTerminalCompletionReason(
      sessionId,
      current.pending_done_call_site,
    );
  }
  clearPendingDone(sessionId);
  recordEvent({
    event_type: 'session_done_deferred_applied',
    actor_type: 'system',
    actor_id: sessionId,
    task_id: current.task_id ?? null,
    payload: { call_site: current.pending_done_call_site ?? 'unknown' },
  });
  recordEvent({
    event_type: 'session_status_changed',
    actor_type: 'system',
    actor_id: sessionId,
    task_id: current.task_id ?? null,
    payload: {
      from: current.status,
      to: 'done',
      call_site: current.pending_done_call_site ?? 'unknown',
    },
  });
  recordLegacyStatusSignal(
    sessionId,
    current.task_id ?? null,
    current.session_type,
    'done',
    terminalizedAt,
  );
  return true;
}

/**
 * Sessions with an unapplied deferred done-transition (pending_done_ended_at
 * set) that are not currently 'running' — these can arise if the backend
 * restarted between the pending write and applyPendingDone's own call (e.g.
 * mid-way through a clean-exit). Running rows are excluded because they are
 * already covered by the ordinary orphan-resume path: once resumed and the
 * turn completes again, applyPendingDone fires from the settle handler same
 * as any other session. Used by SessionManager's boot sweep to close the
 * loop on the rest.
 */
export function getSessionsWithUnappliedPendingDone(): Session[] {
  return db
    .prepare(
      `SELECT * FROM sessions WHERE pending_done_ended_at IS NOT NULL AND status != 'running'`,
    )
    .all() as Session[];
}

/**
 * Terminal session statuses shared across the codebase. A session in one of
 * these states has concluded and must never be reverted by a stale write
 * from an in-flight subprocess (e.g. a clean-exit that races a merge).
 * SessionManager's own TERMINAL_STATUSES additionally includes 'superseded'
 * for its branch-deletion gate — that's a distinct, wider vocabulary and is
 * derived from this one rather than duplicated.
 */
export const TERMINAL_SESSION_STATUSES = new Set(['done', 'error', 'killed']);

/**
 * TERMINAL_SESSION_STATUSES plus 'superseded' — the wider terminal vocabulary
 * used by consumers below (hasActiveSessionForTask, hasActivePlanningSessionForTask,
 * hasNonTerminalPlanningSessionForTask, archiveFinishedSessions) that also treat a
 * superseded session as concluded. Derived, never re-enumerated, so 'idle' can
 * never silently reappear in one of these collections.
 */
export const TERMINAL_SESSION_STATUSES_WITH_SUPERSEDED = new Set([
  ...TERMINAL_SESSION_STATUSES,
  'superseded',
]);

/** SQL `IN (...)`-ready literal list derived from TERMINAL_SESSION_STATUSES_WITH_SUPERSEDED. */
const TERMINAL_STATUS_SQL_LIST = [...TERMINAL_SESSION_STATUSES_WITH_SUPERSEDED]
  .map((s) => `'${s}'`)
  .join(', ');

/** SQL `IN (...)`-ready literal list derived from TERMINAL_SESSION_STATUSES (no 'superseded'). */
const BASE_TERMINAL_STATUS_SQL_LIST = [...TERMINAL_SESSION_STATUSES]
  .map((s) => `'${s}'`)
  .join(', ');

/**
 * SQL `IN (...)`-ready literal list derived from PLANNING_SESSION_TYPES —
 * the single source of truth for which session_type values count as
 * "planning" (see session/sessionPredicates.ts's isPlanningSession).
 * Interpolated rather than parameterized so query plans still use
 * idx_sessions_notion_task_id_session_type.
 */
const PLANNING_SESSION_TYPE_SQL_LIST = PLANNING_SESSION_TYPES.map(
  (t) => `'${t}'`,
).join(', ');

export interface TaskPlanningKindSessionRow {
  sessionId: string;
  sessionType: string;
  status: string;
  startedAt: number;
  endedAt: number | null;
  inputTokens: number;
  outputTokens: number;
  /** Earliest start among this task's sessions of the same kind — the chip ordering key. */
  firstStartedAt: number;
}

/**
 * One row per planning session kind a task has had: that kind's latest
 * session, ordered by the kind's first start.
 */
export function getTaskPlanningSessionsByKind(
  taskId: string,
): TaskPlanningKindSessionRow[] {
  const rows = db
    .prepare(
      `SELECT session_id, session_type, status, started_at, ended_at,
              total_input_tokens, total_output_tokens
       FROM sessions
       WHERE task_id = @task_id
         AND session_type IN (${PLANNING_SESSION_TYPE_SQL_LIST})
       ORDER BY started_at ASC`,
    )
    .all({ task_id: taskId }) as {
    session_id: string;
    session_type: string;
    status: string;
    started_at: number;
    ended_at: number | null;
    total_input_tokens: number | null;
    total_output_tokens: number | null;
  }[];
  const byKind = new Map<string, TaskPlanningKindSessionRow>();
  for (const r of rows) {
    const prev = byKind.get(r.session_type);
    byKind.set(r.session_type, {
      sessionId: r.session_id,
      sessionType: r.session_type,
      status: r.status,
      startedAt: r.started_at,
      endedAt: r.ended_at ?? null,
      inputTokens: r.total_input_tokens ?? 0,
      outputTokens: r.total_output_tokens ?? 0,
      firstStartedAt: prev ? prev.firstStartedAt : r.started_at,
    });
  }
  return [...byKind.values()].sort(
    (a, b) => a.firstStartedAt - b.firstStartedAt,
  );
}

let _stmtBackfillPrUrlIfNull: Database.Statement | null = null;

/**
 * Atomically mark a session as idle (process exited, PR open, waiting for
 * review/merge). Sets ended_at and pr_url in a single write. The session
 * remains resumable via sendOrResume; it becomes done only when the PR merges.
 *
 * Terminal guard: if the session has already concluded (done/error/killed —
 * e.g. its PR merged and PRMergeWatcher/_concludeSessions already marked it
 * done), a subsequent clean-exit write must not revert that terminal status
 * back to idle. The write is skipped and a session_idle_write_skipped_terminal
 * audit event is recorded. Any scraped pr_url is still backfilled onto the
 * row when it currently has none, so recoverSession/SessionAuditor can still
 * find it.
 *
 * Returns the row's effective status after the call — 'idle' when the write
 * landed, 'done' when a deferred pending_done was drained instead (see
 * below), or the pre-existing terminal status when the terminal guard fired
 * — so callers can broadcast what's actually in the database instead of
 * assuming the write always lands.
 *
 * Pending-done drain: reaching a non-running status is exactly the boundary
 * markSessionDone's docstring promises the deferred transition drains on
 * (see applyPendingDone) — a session that parks alive between turns never
 * exits and never settles a run() promise again, so without this drain
 * point a pending_done written after a session's last turn boundary is
 * never applied. Skipped when the session holds an undispositioned staged
 * intent (staged/approved) — see hasUndispositionedStagedIntentsForSession
 * — so a planning session parked awaiting operator disposition stays idle,
 * not done, per boot orphan recovery's same invariant.
 */
export function markSessionIdle(
  sessionId: string,
  endedAt: number,
  prUrl?: string | null,
  callSite?: string,
): SessionStatus {
  const current = getStmtGetSession().get({ session_id: sessionId }) as
    | {
        status: SessionStatus;
        task_id: string | null;
        session_type: SessionType;
        pending_done_ended_at: number | null;
      }
    | undefined;
  if (
    current &&
    TERMINAL_SESSION_STATUSES_WITH_SUPERSEDED.has(current.status)
  ) {
    recordEvent({
      event_type: 'session_idle_write_skipped_terminal',
      actor_type: 'system',
      actor_id: sessionId,
      task_id: current.task_id ?? null,
      payload: { status_before: current.status },
    });
    if (prUrl) {
      _stmtBackfillPrUrlIfNull ??= db.prepare<{
        session_id: string;
        pr_url: string | null;
      }>(`
        UPDATE sessions
        SET pr_url = COALESCE(pr_url, @pr_url)
        WHERE session_id = @session_id
      `);
      _stmtBackfillPrUrlIfNull.run({ session_id: sessionId, pr_url: prUrl });
    }
    return current.status;
  }
  if (
    current?.pending_done_ended_at != null &&
    !hasUndispositionedStagedIntentsForSession(sessionId)
  ) {
    applyPendingDone(sessionId);
    return 'done';
  }
  _stmtMarkSessionIdle ??= db.prepare<{
    session_id: string;
    ended_at: number;
    pr_url: string | null;
  }>(`
    UPDATE sessions
    SET status = 'idle', ended_at = @ended_at, pr_url = COALESCE(@pr_url, pr_url)
    WHERE session_id = @session_id
  `);
  _stmtMarkSessionIdle.run({
    session_id: sessionId,
    ended_at: endedAt,
    pr_url: resolveGuardedSessionPrUrl(sessionId, prUrl ?? null),
  });
  if (current && current.status !== 'idle') {
    recordEvent({
      event_type: 'session_status_changed',
      actor_type: 'system',
      actor_id: sessionId,
      task_id: current.task_id ?? null,
      payload: {
        from: current.status,
        to: 'idle',
        call_site: callSite ?? 'unknown',
      },
    });
    recordLegacyStatusSignal(
      sessionId,
      current.task_id ?? null,
      current.session_type,
      'idle',
      endedAt,
    );
  }
  return 'idle';
}

/**
 * Records the skip audit event for a would-be error/killed write onto an
 * already-terminal session row — the markSessionErrored counterpart to
 * markSessionIdle's session_idle_write_skipped_terminal event above.
 * SessionManager.markSessionErrored is the one deciding to skip (it reads
 * the persisted status via getSession, never the in-memory hasEnded flag —
 * that flag is exactly what's stale when sessionLivenessReconciler reaps an
 * orphaned process's OS-level SIGTERM outside the AgentSession object); this
 * only emits the audit trail for that decision.
 */
export function recordSessionErroredWriteSkipped(
  sessionId: string,
  taskId: string | null,
  statusBefore: string,
  attemptedStatus: string,
): void {
  recordEvent({
    event_type: 'session_errored_write_skipped_terminal',
    actor_type: 'system',
    actor_id: sessionId,
    task_id: taskId,
    payload: { status_before: statusBefore, attempted_status: attemptedStatus },
  });
}

/**
 * Records the skip audit event for a would-be task demotion onto a task
 * whose PR is already open — the markSessionErrored counterpart to
 * recordSessionErroredWriteSkipped above, for the sibling hazard: the task
 * isn't in a terminal *status* (that guard is isTaskStatusTerminal), but a
 * second implementation session can never land while a PR is already open
 * for this task, so the attempted demotion is skipped and recorded here
 * instead of silently dropped.
 */
export function recordTaskDemotionSkippedOpenPr(
  sessionId: string,
  taskId: string,
  attemptedStatus: string,
  prNumber: number,
): void {
  recordEvent({
    event_type: 'session_errored_write_skipped_open_pr',
    actor_type: 'system',
    actor_id: sessionId,
    task_id: taskId,
    payload: { attempted_status: attemptedStatus, pr_number: prNumber },
  });
}

export interface StuckResultSessionRow {
  session_id: string;
  task_id: string | null;
  task_url: string | null;
  project_context_url: string | null;
  project_id: string | null;
  pr_url: string | null;
  worktree_path: string | null;
  session_type: string;
  last_ts: number;
}

/**
 * Query sessions stuck at status='running' whose last recorded event is a
 * result event (the CLI's clean-exit signal). Does NOT update the DB.
 * Matches production storage: result events are persisted with event_type='system'
 * and payload.type='result' (i.e. eventKind(row) === 'result'), NOT event_type='result'.
 * If minAgeMs is provided, only returns sessions older than that threshold.
 *
 * Excludes a session mid-resume: if the most recent session_status_changed
 * audit row transitioning this session into 'running' is newer than its
 * newest result event, the --resume process was just spawned and simply
 * hasn't emitted its first hook event yet (that can take ~10s) — it is not
 * a stuck subprocess from the *previous* turn's result. Without this guard,
 * scanForStuckSessions re-parks the freshly-spawned process as
 * stuck_session_alive_subprocess, and the alive-park escalation can then
 * reclaim it mid-delivery of the very result it's meant to be resuming to
 * send. The correlated subquery is backed by idx_audit_log_actor_event_ts
 * (actor_id, event_type, ts) — one indexed lookup per candidate row, no
 * additional per-row query in the scan loop.
 */
export function getStuckResultSessionRows(
  minAgeMs?: number,
): StuckResultSessionRow[] {
  const notMidResumeClause = `
    AND NOT EXISTS (
      SELECT 1 FROM audit_log al
      WHERE al.actor_id = s.session_id
        AND al.event_type = 'session_status_changed'
        AND json_extract(al.payload, '$.to') = 'running'
        AND al.ts > e.timestamp
    )
  `;
  if (minAgeMs !== undefined) {
    return db
      .prepare(
        `
      SELECT s.session_id, s.task_id, s.task_url, s.project_context_url,
             s.project_id, s.pr_url, s.worktree_path, s.session_type,
             e.timestamp AS last_ts
      FROM sessions s
      JOIN session_events e ON e.session_id = s.session_id
      WHERE s.status = 'running'
        AND e.id = (SELECT MAX(id) FROM session_events WHERE session_id = s.session_id)
        AND e.event_type = 'system'
        AND json_extract(e.payload, '$.type') = 'result'
        AND s.started_at < (unixepoch('now') - @min_age_seconds) * 1000
        ${notMidResumeClause}
    `,
      )
      .all({
        min_age_seconds: Math.floor(minAgeMs / 1000),
      }) as StuckResultSessionRow[];
  }
  return db
    .prepare(
      `
    SELECT s.session_id, s.task_id, s.task_url, s.project_context_url,
           s.project_id, s.pr_url, s.worktree_path, s.session_type,
           e.timestamp AS last_ts
    FROM sessions s
    JOIN session_events e ON e.session_id = s.session_id
    WHERE s.status = 'running'
      AND e.id = (SELECT MAX(id) FROM session_events WHERE session_id = s.session_id)
      AND e.event_type = 'system'
      AND json_extract(e.payload, '$.type') = 'result'
      ${notMidResumeClause}
  `,
    )
    .all() as StuckResultSessionRow[];
}

export interface StuckAliveSubprocessParkRow {
  session_id: string;
  task_id: string | null;
  project_id: string | null;
  pr_url: string | null;
  worktree_path: string | null;
  session_type: string;
  /** audit_log.ts of the session_status_changed row that parked this session via stuck_session_alive_subprocess. */
  parked_at: number;
  /**
   * max(MAX(session_events.timestamp), <instant this session last entered
   * 'running'>) for this session right now; null if neither exists.
   * Escalation is bounded by silence since this timestamp, not by
   * sessions.ended_at (which for a resumed session still carries its
   * original clean-exit instant) or by parked_at alone (a resume's own hook
   * events can land up to ~10s after the process is spawned — folding in
   * the running-transition instant covers that gap even when no event has
   * landed yet).
   */
  latest_event_ts: number | null;
}

/**
 * Sessions currently idle whose *most recent* session_status_changed transition
 * was a stuck_session_alive_subprocess park (StuckSessionMonitor.scanForStuckSessions).
 * getStuckResultSessionRows only matches status='running', so once a session is
 * parked this way it drops out of that query forever — this is the query that
 * re-finds it so the park can be bounded. Filtering on the *latest* transition's
 * call_site (rather than merely "status is idle") is what excludes the
 * legitimately long-lived stuck_session_open_pr park, per the cascade check in
 * the task: a session idle for a PR-review reason must never be escalated here.
 *
 * latest_event_ts folds in the most recent transition into 'running' for
 * this session (backed by idx_audit_log_actor_event_ts) alongside
 * s.last_event_at, so a park sitting on a freshly-resumed process whose
 * first hook event hasn't landed yet is never mistaken for a session that's
 * been silent since its last result.
 */
export function getStuckAliveSubprocessParkRows(): StuckAliveSubprocessParkRow[] {
  return db
    .prepare(
      `
    SELECT s.session_id, s.task_id, s.project_id, s.pr_url, s.worktree_path,
           s.session_type, al.ts AS parked_at,
           CASE
             WHEN s.last_event_at IS NULL AND (
               SELECT MAX(al2.ts) FROM audit_log al2
               WHERE al2.actor_id = s.session_id
                 AND al2.event_type = 'session_status_changed'
                 AND json_extract(al2.payload, '$.to') = 'running'
             ) IS NULL THEN NULL
             ELSE MAX(
               COALESCE(s.last_event_at, 0),
               COALESCE((
                 SELECT MAX(al2.ts) FROM audit_log al2
                 WHERE al2.actor_id = s.session_id
                   AND al2.event_type = 'session_status_changed'
                   AND json_extract(al2.payload, '$.to') = 'running'
               ), 0)
             )
           END AS latest_event_ts
    FROM sessions s
    JOIN audit_log al ON al.actor_id = s.session_id
      AND al.event_type = 'session_status_changed'
    WHERE s.status = 'idle'
      AND s.archived = 0
      AND json_extract(al.payload, '$.call_site') = 'stuck_session_alive_subprocess'
      AND al.id = (
        SELECT MAX(id) FROM audit_log
        WHERE actor_id = s.session_id AND event_type = 'session_status_changed'
      )
  `,
    )
    .all() as StuckAliveSubprocessParkRow[];
}

/**
 * Query running sessions whose PR is already merged or closed — these should be
 * reaped on boot rather than resumed as orphans.
 * Covers both GitHub PRs (pull_requests table, state='merged'|'closed') and
 * local-only branches (local_branches table, status='merged').
 */
export function getRunningSessionsWithMergedOrClosedPR(): StuckResultSessionRow[] {
  return db
    .prepare(
      `
    SELECT s.session_id, s.task_id, s.task_url, s.project_context_url,
           s.project_id, s.pr_url, s.worktree_path, s.session_type,
           COALESCE(e.timestamp, s.started_at) AS last_ts
    FROM sessions s
    LEFT JOIN session_events e ON e.session_id = s.session_id
      AND e.id = (SELECT MAX(id) FROM session_events WHERE session_id = s.session_id)
    WHERE s.status = 'running'
      AND (
        EXISTS (
          SELECT 1 FROM pull_requests pr
          WHERE pr.session_id = s.session_id
            AND pr.state IN ('merged', 'closed')
        )
        OR EXISTS (
          SELECT 1 FROM local_branches lb
          WHERE lb.session_id = s.session_id
            AND lb.status = 'merged'
        )
      )
  `,
    )
    .all() as StuckResultSessionRow[];
}

export function getSession(sessionId: string): Session | undefined {
  return getStmtGetSession().get({ session_id: sessionId }) as
    | Session
    | undefined;
}

const SESSION_STATUS_UNRECONSTRUCTABLE_REASON =
  'sessions.status has no historical record until the point-in-time instrumentation task lands — cannot answer "what was this session\'s status at T", only "what is it now"';

export type SessionAsOf = Omit<Session, 'status'> & {
  status: Unreconstructable;
};

/**
 * Point-in-time read of a session row for the given `asOf` cutoff. `status`
 * is not reconstructable yet (see module header) and always comes back as an
 * Unreconstructable marker rather than the live value. Returns undefined both
 * when the session doesn't exist and when it wasn't started yet as of `asOf`.
 */
export function getSessionAsOf(
  sessionId: string,
  asOf: string,
): SessionAsOf | undefined {
  const current = getSession(sessionId);
  if (!current) return undefined;
  const asOfMs = Date.parse(asOf);
  if (current.started_at > asOfMs) return undefined;
  return {
    ...current,
    status: unreconstructable(SESSION_STATUS_UNRECONSTRUCTABLE_REASON),
  };
}

export function getAllSessionIds(): string[] {
  _stmtGetAllSessionIds ??= db.prepare(`
    SELECT session_id FROM sessions
  `);
  return (_stmtGetAllSessionIds.all() as { session_id: string }[]).map(
    (r) => r.session_id,
  );
}

/**
 * Session ids whose raw session_events have NOT been pruned — i.e. still
 * backfillable from their stored event payloads. Used by the one-off
 * cache-token backfill (scripts/backfill-cache-tokens.ts) to skip the
 * sessions it can no longer reconstruct.
 */
export function getUnprunedSessionIds(): string[] {
  return (
    db
      .prepare(`SELECT session_id FROM sessions WHERE events_pruned_at IS NULL`)
      .all() as { session_id: string }[]
  ).map((r) => r.session_id);
}

/**
 * Absolute (non-additive) overwrite of the session's cache-token totals.
 * Used only by the one-off cache-token backfill, which reconstructs the
 * full cumulative total from history in one pass — unlike incrementCacheTokens,
 * which is for the live per-turn accumulation path and must never be reused
 * here (re-running the backfill would double-count).
 */
export function setCacheTokensAbsolute(
  sessionId: string,
  cacheReadTokens: number,
  cacheCreationTokens: number,
): void {
  db.prepare(
    `UPDATE sessions SET cache_read_tokens = ?, cache_creation_tokens = ? WHERE session_id = ?`,
  ).run(cacheReadTokens, cacheCreationTokens, sessionId);
}

export function insertSessionOrIgnore(s: NewSession): void {
  _stmtInsertSessionOrIgnore ??= db.prepare<NewSession>(`
    INSERT OR IGNORE INTO sessions
      (session_id, task_id, task_url, project_context_url,
       project_id, status, started_at, ended_at, pr_url, worktree_path, session_type, task_name)
    VALUES
      (@session_id, @task_id, @task_url, @project_context_url,
       @project_id, @status, @started_at, @ended_at, @pr_url, @worktree_path, @session_type, @task_name)
  `);
  _stmtInsertSessionOrIgnore.run({
    ended_at: null,
    pr_url: null,
    worktree_path: null,
    project_id: null,
    session_type: 'standard',
    ...s,
    task_name: s.task_name ?? null,
  });
}

/**
 * The open (non-terminal) pull_requests row referencing this session id, if
 * any. A session anchoring an open PR is the durable-anchor invariant this
 * guards: pull_requests.session_id carries no foreign key, so nothing else
 * stops a session row from being deleted out from under a live PR — see
 * deleteSession/deleteGhostSessions, the sole two deleters.
 */
export function getOpenPRBySessionId(sessionId: string): PullRequestRow | null {
  return db
    .prepare<{
      session_id: string;
    }>(
      `SELECT * FROM pull_requests WHERE session_id = @session_id AND state = 'open' LIMIT 1`,
    )
    .get({ session_id: sessionId }) as PullRequestRow | null;
}

/**
 * Deletes a session row. Refuses (returns false, deletes nothing) when an
 * open PR still references this session id — that PR's recovery paths
 * (fixer relaunch, OrphanedTaskSweeper's open-PR protection) are anchored on
 * this row, and a bare session-id deletion has no task id to re-anchor to.
 */
export function deleteSession(sessionId: string): boolean {
  const blockingPR = getOpenPRBySessionId(sessionId);
  if (blockingPR) {
    logger.warn(
      `[deleteSession] refusing to delete ${sessionId} — referenced by open PR #${blockingPR.pr_number} (${blockingPR.repo})`,
    );
    return false;
  }
  _stmtDeleteSession ??= db.prepare<{ session_id: string }>(`
    DELETE FROM sessions WHERE session_id = @session_id
  `);
  const result = _stmtDeleteSession.run({ session_id: sessionId });
  return result.changes > 0;
}

/**
 * Delete sessions that have no events — these are "ghost sessions" created by
 * either empty JSONL imports or session starts that never ran the subprocess.
 * Skips (and logs) any zero-event session still referenced by an open PR,
 * for the same anchor-durability reason deleteSession refuses. Returns the
 * number of sessions actually deleted.
 */
export function deleteGhostSessions(): number {
  const protectedRows = db
    .prepare(
      `
    SELECT sessions.session_id AS session_id FROM sessions
    WHERE NOT EXISTS (
      SELECT 1 FROM session_events WHERE session_events.session_id = sessions.session_id
    )
    AND EXISTS (
      SELECT 1 FROM pull_requests
      WHERE pull_requests.session_id = sessions.session_id AND pull_requests.state = 'open'
    )
  `,
    )
    .all() as { session_id: string }[];
  for (const { session_id } of protectedRows) {
    logger.debug(
      `[deleteGhostSessions] skipping ghost session ${session_id} — referenced by an open PR`,
    );
  }

  const result = db
    .prepare(
      `
    DELETE FROM sessions
    WHERE NOT EXISTS (
      SELECT 1 FROM session_events WHERE session_events.session_id = sessions.session_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM pull_requests
      WHERE pull_requests.session_id = sessions.session_id AND pull_requests.state = 'open'
    )
  `,
    )
    .run();
  return result.changes;
}

export function getSessionsByStatus(statuses: string[]): Session[] {
  const placeholders = statuses.map(() => '?').join(', ');
  return db
    .prepare(
      `
    SELECT * FROM sessions WHERE status IN (${placeholders}) ORDER BY started_at DESC
  `,
    )
    .all(...statuses) as Session[];
}

/**
 * Returns true when a standard (non-review) session is currently active for the
 * given task id. "Active" means not in a terminal status (done, error, killed).
 * Used by AutoLauncher to avoid re-launching a task whose status hasn't yet
 * propagated back from the task backend.
 * Strips hyphens from both sides to normalize UUID format differences.
 */
/**
 * Returns terminal (done/error/killed/superseded) standard sessions for a task,
 * most recent first. Used to identify stale predecessor sessions on fresh launch.
 */
export function getTerminalSessionsForTask(taskId: string): Session[] {
  const norm = taskId.replace(/-/g, '');
  return db
    .prepare<{ task_id: string }>(
      `SELECT * FROM sessions
       WHERE REPLACE(COALESCE(task_id, ''), '-', '') = @task_id
         AND status IN ('done', 'error', 'killed', 'superseded')
         AND (session_type = 'standard' OR session_type IS NULL)
       ORDER BY started_at DESC`,
    )
    .all({ task_id: norm }) as Session[];
}

const GATE_ITEM_TASK_PREFIX = 'gate-item:';

export interface GateItemVerifySession {
  itemId: string;
  sessionId: string;
  sessionStatus: string;
  startedAt: number;
  endedAt: number | null;
}

/**
 * Resolves the gate-item ↔ verify-session linkage: sessions whose task_id
 * is 'gate-item:<id>' (set by GateItemVerifier on dispatch), for the given
 * gate item ids. Most recent first, so callers can take the live/latest one.
 */
export function getVerifySessionsForGateItems(
  itemIds: string[],
): GateItemVerifySession[] {
  if (itemIds.length === 0) return [];
  const taskIds = itemIds.map((id) => `${GATE_ITEM_TASK_PREFIX}${id}`);
  const placeholders = taskIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT session_id, task_id, status, started_at, ended_at
       FROM sessions
       WHERE task_id IN (${placeholders})
       ORDER BY started_at DESC`,
    )
    .all(...taskIds) as {
    session_id: string;
    task_id: string | null;
    status: string;
    started_at: number;
    ended_at: number | null;
  }[];
  return rows
    .filter((r): r is typeof r & { task_id: string } => r.task_id !== null)
    .map((r) => ({
      itemId: r.task_id.slice(GATE_ITEM_TASK_PREFIX.length),
      sessionId: r.session_id,
      sessionStatus: r.status,
      startedAt: r.started_at,
      endedAt: r.ended_at,
    }));
}

/**
 * True if this gate item has a live (non-terminal) verify session — the
 * gate reconciler's per-item dispatch guard, keyed on the same
 * `gate-item:<id>` task_id convention as getVerifySessionsForGateItems.
 * Unlike the reconciler's in-memory inFlightVerifications set, this is
 * DB-backed and so survives a process restart — the gap that let a gate
 * item with a still-running verify session get re-dispatched a second time.
 */
export function hasLiveVerifySessionForGateItem(itemId: string): boolean {
  const taskId = `${GATE_ITEM_TASK_PREFIX}${itemId}`;
  const row = db
    .prepare<{ taskId: string }, { c: number }>(
      `SELECT COUNT(*) as c FROM sessions
       WHERE task_id = @taskId
         AND status NOT IN (${TERMINAL_STATUS_SQL_LIST})`,
    )
    .get({ taskId });
  return (row?.c ?? 0) > 0;
}

/**
 * Batched liveness over getVerifySessionsForGateItems: for each gate item,
 * whether its most recent verify session is still in flight. Reuses the
 * same terminal-status set as hasLiveVerifySessionForGateItem instead of
 * re-inlining it, and additionally honours endedAt so a session whose
 * status hasn't yet caught up to its end doesn't read as live. One query
 * for the whole id list — no per-item round trip.
 */
export function getLiveVerifySessionItemIds(itemIds: string[]): Set<string> {
  const live = new Set<string>();
  const seen = new Set<string>();
  for (const session of getVerifySessionsForGateItems(itemIds)) {
    if (seen.has(session.itemId)) continue;
    seen.add(session.itemId);
    if (
      session.endedAt === null &&
      !TERMINAL_SESSION_STATUSES_WITH_SUPERSEDED.has(session.sessionStatus)
    ) {
      live.add(session.itemId);
    }
  }
  return live;
}

/**
 * The single live-gate-verify-session predicate — task_id `gate-item:<id>`,
 * status not terminal. Backs countLiveVerifySessions and
 * getLiveGateVerifySessions, so both (and any future consumer, e.g. the
 * cross-project fleet route) read the exact same row set rather than each
 * reimplementing the filter and risking drift.
 */
function selectLiveGateVerifySessionRows(): Session[] {
  return db
    .prepare(
      `SELECT * FROM sessions
       WHERE task_id LIKE '${GATE_ITEM_TASK_PREFIX}%'
         AND status NOT IN (${TERMINAL_STATUS_SQL_LIST})
       ORDER BY started_at DESC`,
    )
    .all() as Session[];
}

/**
 * Count of live (non-terminal) gate-verify sessions — task_id
 * `gate-item:<id>`, the same convention hasLiveVerifySessionForGateItem
 * keys on. Discriminates on task_id rather than session_type='ops' so an
 * ordinary ops session (also session_type='ops') is never counted against
 * the verify-specific cap (see isGateVerifySession).
 */
export function countLiveVerifySessions(): number {
  return selectLiveGateVerifySessionRows().length;
}

export interface LiveGateVerifySession {
  itemId: string;
  sessionId: string;
  projectId: string | null;
  status: string;
  startedAt: number;
}

/**
 * The full row set behind countLiveVerifySessions, for consumers (the
 * cross-project gate-verify fleet route) that need more than the count —
 * one session per row, most recent first. Same WHERE clause as the count,
 * via selectLiveGateVerifySessionRows, so the count and the listed rows can
 * never drift apart.
 */
export function getLiveGateVerifySessions(): LiveGateVerifySession[] {
  return selectLiveGateVerifySessionRows().map((row) => ({
    itemId: (row.task_id ?? '').slice(GATE_ITEM_TASK_PREFIX.length),
    sessionId: row.session_id,
    projectId: row.project_id,
    status: row.status,
    startedAt: row.started_at,
  }));
}

/**
 * Count of live (non-terminal, unarchived) sessions in the shared planning
 * pool (groom/design/ops/split/docs — see isPlanningSession), DB-backed so
 * the gate reconciler can budget against it without a SessionManager
 * instance.
 *
 * Rule: an unarchived `idle` session still counts. idle is deliberately not
 * a terminal status — a planning session parks idle between turns and is
 * routinely resumed from it, so it is holding a slot the same as a running
 * one. `archived` is the actual discriminator for "no longer live": it is
 * the operator's explicit signal that a session will never be resumed, and
 * archiving always accompanies ending the session's process (see
 * SessionManager.archiveAndEndSession) — so it is excluded here too. Without
 * this filter, a session archived days ago (and thus no longer holding any
 * real capacity) still counted, which pinned this budget at zero once
 * enough archived rows accumulated.
 *
 * This intentionally does not count the same population as
 * SessionManager.getLivePlanningSessionCount(), which tracks only sessions
 * with an in-memory map entry (an idle planning session keeps its entry
 * until its row reaches a terminal status) — a narrower, in-process
 * concurrency guard used by DispatchTriggerEvaluator to decide whether to
 * spawn another session right now. This DB-backed count instead answers
 * "how much of the planning pool's capacity is currently spoken for",
 * including sessions parked idle and awaiting resume, which is what the
 * gate reconciler needs to budget its own dispatches against.
 */
export function countLivePlanningSessions(): number {
  const rows = db
    .prepare(
      `SELECT session_type FROM sessions
       WHERE status NOT IN ('done', 'error', 'killed', 'superseded')
         AND archived = 0
         AND parked_at IS NULL`,
    )
    .all() as { session_type: string | null }[];
  return rows.filter((r) => isPlanningSession(r.session_type ?? '')).length;
}

/**
 * Full rows behind countLivePlanningSessions' count — the candidate
 * population for the OS-process liveness reconciler
 * (session/sessionLivenessReconciler.ts), which cross-references each row
 * against real process liveness rather than the in-memory session map or
 * status/elapsed-time alone.
 */
export function listLivePlanningSessionRows(): Session[] {
  const rows = db
    .prepare(
      `SELECT * FROM sessions
       WHERE status NOT IN ('done', 'error', 'killed', 'superseded')
         AND archived = 0
         AND parked_at IS NULL`,
    )
    .all() as Session[];
  return rows.filter((r) => isPlanningSession(r.session_type ?? ''));
}

/**
 * All non-terminal session rows regardless of session_type — the candidate
 * population for the non-planning half of the OS-process liveness
 * reconciler (session/sessionLivenessReconciler.ts). Unlike
 * listLivePlanningSessionRows above, this is not filtered to
 * isPlanningSession: it exists to catch standard/review/depth_review
 * sessions (code sessions and PR-review sessions), which have no other
 * periodic OS-process-liveness sweep — StuckSessionMonitor only matches
 * rows whose last event is 'result', so a session killed before it ever
 * emits a session_events row is invisible to it, and resumeOrphanSessions
 * only runs on backend boot.
 */
export function listLiveSessionRows(): Session[] {
  return db
    .prepare(
      `SELECT * FROM sessions
       WHERE status NOT IN ('done', 'error', 'killed', 'superseded')
         AND archived = 0
         AND parked_at IS NULL`,
    )
    .all() as Session[];
}

/**
 * Idle planning-type sessions (groom/design/ops/split/docs — see
 * isPlanningSession) with ended_at set, unarchived, and older than the
 * given cutoff — the candidate population for
 * PlanningOrchestrator.sweepIdleTerminalSessions. Deliberately a separate
 * query from archiveConcludedSessionsOlderThan, which excludes idle on
 * purpose (its docstring: "the CLI subprocess is still alive and
 * resumable") — that guard stays correct and untouched. This query exists
 * because an idle session's subprocess has, in fact, already exited
 * (status='idle' with ended_at set is a parked-but-exited session — see
 * countLivePlanningSessions' docstring for why idle still holds a slot
 * either way), so it is eligible for a *different* sweep that first checks
 * whether the session is actually finished before ever archiving it.
 */
export function listIdlePlanningSessionsEligibleForTerminalSweep(
  cutoffMs: number,
): Session[] {
  const rows = db
    .prepare(
      `SELECT * FROM sessions
       WHERE status = 'idle'
         AND ended_at IS NOT NULL
         AND ended_at < @cutoff
         AND archived = 0`,
    )
    .all({ cutoff: cutoffMs }) as Session[];
  return rows.filter((r) => isPlanningSession(r.session_type ?? ''));
}

export interface GateItemPendingCapabilitySession {
  itemId: string;
  sessionId: string;
}

/**
 * Non-terminal gate-item verify sessions (task_id `gate-item:<id>`) that
 * currently have an outstanding `session.requestCapability` intent —
 * exactly the sessions a boot restart would otherwise silently abandon,
 * since the in-memory `awaitDisposition` listener that would have resumed
 * them died with the old process. Boot reconciliation uses this to
 * re-attach a fresh listener per item (see gateReconciler's
 * reattachOutstandingGateVerifications).
 */
export function getGateItemsWithPendingCapabilityRequest(): GateItemPendingCapabilitySession[] {
  const rows = db
    .prepare(
      `SELECT s.session_id AS session_id, s.task_id AS task_id
       FROM sessions s
       WHERE s.task_id LIKE '${GATE_ITEM_TASK_PREFIX}%'
         AND s.status NOT IN ('done', 'error', 'killed', 'superseded')
         AND EXISTS (
           SELECT 1 FROM staged_intent si
           WHERE si.session_id = s.session_id
             AND si.kind = 'session.requestCapability'
             AND si.state IN ('staged', 'approved')
         )`,
    )
    .all() as { session_id: string; task_id: string }[];
  return rows.map((r) => ({
    itemId: r.task_id.slice(GATE_ITEM_TASK_PREFIX.length),
    sessionId: r.session_id,
  }));
}

/**
 * True if this task has a non-terminal planning (groom/design/ops) session —
 * including one parked idle awaiting operator disposition. Per the no-timeout
 * decision for planning sessions, an idle groom/design/ops session is never
 * an orphan: OrphanedTaskSweeper must skip revert/nudge for such a task.
 * Excludes archived sessions: archiving is only reachable via
 * archiveAndEndSession, which reaps any live subprocess first, so an
 * archived row is never a running one — it's the operator's explicit
 * "this session is done" signal, and must not keep suppressing dispatch.
 */
export function hasNonTerminalPlanningSessionForTask(taskId: string): boolean {
  const norm = normalizeBoardId(taskId);
  const rows = db
    .prepare<[], { task_id: string | null }>(
      `
    SELECT task_id FROM sessions
    WHERE status NOT IN (${TERMINAL_STATUS_SQL_LIST})
      AND session_type IN (${PLANNING_SESSION_TYPE_SQL_LIST})
      AND archived = 0
  `,
    )
    .all();
  return rows.some((row) => normalizeBoardId(row.task_id ?? '') === norm);
}

/** A planning flow whose dispatch-eligibility predicate needs its own re-dispatch dedup — see planningCandidates.ts. */
export type DedupedPlanningFlow = 'groom' | 'design' | 'ops' | 'docs';

/**
 * True if this task has a non-terminal (running OR parked idle) session of
 * the given planning flow. The flow-parameterised counterpart to
 * hasActiveSessionForTask, which is standard-session-only and left
 * unchanged — this is additive so the three planning candidate predicates
 * (isGroomCandidate/isOpsCandidate/isDesignCandidate) can each dedup against
 * their own flow's sessions instead of being blind to all of them.
 */
export function hasActivePlanningSessionForTask(
  taskId: string,
  flow: DedupedPlanningFlow,
): boolean {
  return getActivePlanningSessionForTask(taskId, flow) !== undefined;
}

/**
 * The row-returning counterpart to hasActivePlanningSessionForTask — used by
 * the abort route (routes/taskAbort.ts) to resolve the specific session id
 * to kill, rather than just a boolean. Same non-terminal (running OR parked
 * idle), flow-scoped filter — a parked idle row (parked_at set by a machine
 * path that reclaimed or lost its process — see schema.ts's parked_at
 * migration comment) stays archived = 0, so it is still matched by the plain
 * `archived = 0` filter below and keeps blocking re-dispatch as the task's
 * still-standing owner, exactly like a live/unparked row. An operator-archived
 * row stays excluded — that is the deliberate "this session is done" signal.
 *
 * Matches against sessions.task_id_norm — the same STORED generated column
 * hasActiveSessionForTask (above) matches against — instead of a JS
 * `.find()` over an unfiltered-by-task `SELECT *`. That previously forced a
 * full scan of the sessions table on every groom/ops/design/docs candidate
 * evaluated by DispatchTriggerEvaluator; the indexed column turns it into a
 * single index seek.
 */
export function getActivePlanningSessionForTask(
  taskId: string,
  flow: DedupedPlanningFlow,
): Session | undefined {
  const norm = taskId.replace(/-/g, '');
  return db
    .prepare<{ task_id_norm: string; flow: string }, Session>(
      `
    SELECT * FROM sessions INDEXED BY idx_sessions_task_id_norm
    WHERE task_id_norm = @task_id_norm
      AND status NOT IN (${TERMINAL_STATUS_SQL_LIST})
      AND session_type = @flow
      AND archived = 0
    LIMIT 1
  `,
    )
    .get({ task_id_norm: norm, flow }) as Session | undefined;
}

export function hasActiveSessionForTask(taskId: string): boolean {
  const norm = taskId.replace(/-/g, '');
  // Matches sessions.task_id_norm — a VIRTUAL generated column mirroring this
  // same REPLACE(...,'-','') expression (see schema.ts) — instead of
  // applying REPLACE() to every row inside WHERE. That defeated
  // idx_sessions_notion_task_id_session_type (indexed on raw task_id) and
  // forced a full scan of the sessions table on every call; comparing
  // against the indexed generated column turns it into a single index seek.
  //
  // Deliberately its own `SELECT 1` query rather than delegating to
  // getActiveStandardSessionForTask below: that row-returning counterpart's
  // `SELECT *` hydrates every column of the matched row on every call, which
  // measurably erodes this function's index-seek speed margin over the
  // full-scan baseline it's benchmarked against (hasActiveSessionForTaskIndex
  // test.ts) — this function is the hot path called from every dispatch
  // dedup check, so it stays on the cheapest possible query.
  const row = db
    .prepare<{ task_id_norm: string }>(
      `
    SELECT 1 FROM sessions INDEXED BY idx_sessions_task_id_norm
    WHERE task_id_norm = @task_id_norm
      AND status NOT IN (${TERMINAL_STATUS_SQL_LIST})
      AND (session_type = 'standard' OR session_type IS NULL)
      AND archived = 0
    LIMIT 1
  `,
    )
    .get({ task_id_norm: norm });
  return !!row;
}

/**
 * Row-returning counterpart to hasActiveSessionForTask — used by callers
 * that, once they know a non-terminal standard session already exists for a
 * task, need its id to route work (e.g. queued feedback) to it instead of
 * spawning a second fresh session for the same task. Not the same query as
 * hasActiveSessionForTask (see that function's doc comment for why): this
 * one hydrates the full row via `SELECT *`, which that hot-path boolean
 * check deliberately avoids paying for.
 */
export function getActiveStandardSessionForTask(
  taskId: string,
): Session | undefined {
  const norm = taskId.replace(/-/g, '');
  return db
    .prepare<{ task_id_norm: string }, Session>(
      `
    SELECT * FROM sessions INDEXED BY idx_sessions_task_id_norm
    WHERE task_id_norm = @task_id_norm
      AND status NOT IN (${TERMINAL_STATUS_SQL_LIST})
      AND (session_type = 'standard' OR session_type IS NULL)
      AND archived = 0
    LIMIT 1
  `,
    )
    .get({ task_id_norm: norm }) as Session | undefined;
}

export function getActiveSessions(): Session[] {
  // LEFT JOIN pull_requests so that prUrl is populated even when sessions.pr_url
  // is NULL (e.g. sessions started before their PR was linked back to the row).
  return db
    .prepare(
      `
    SELECT
      s.session_id, s.task_id, s.task_url, s.project_context_url,
      s.project_id, s.status, s.started_at, s.ended_at, s.worktree_path,
      s.archived, s.favorited, s.session_type, s.note, s.tags,
      s.total_input_tokens, s.total_output_tokens, s.model, s.effort, s.task_name,
      s.granted_capabilities,
      COALESCE(s.pr_url, (
        SELECT p.pr_url FROM pull_requests p WHERE p.session_id = s.session_id LIMIT 1
      )) AS pr_url
    FROM sessions s
    WHERE s.archived = 0
    ORDER BY s.started_at DESC
  `,
    )
    .all() as Session[];
}

/**
 * Default/maximum page size for getArchivedSessionsPage — bounds the
 * /api/sessions/archived response so it no longer returns every archived
 * row's full record on every dashboard load (measured at 8.7 MB / 6,571 rows
 * live). Also trims the column set to what the history list actually
 * renders, dropping heavy fields (metadata, note, tags) a list view never
 * needs.
 */
export const ARCHIVED_SESSIONS_MAX_PAGE_SIZE = 200;

export interface ArchivedSessionsPage {
  sessions: Session[];
  total: number;
  limit: number;
  offset: number;
}

/** Bounded, projected page of archived sessions for the /archived list route. */
export function getArchivedSessionsPage(
  limit: number,
  offset: number,
): ArchivedSessionsPage {
  const boundedLimit = Math.min(
    Math.max(1, Math.trunc(limit)),
    ARCHIVED_SESSIONS_MAX_PAGE_SIZE,
  );
  const boundedOffset = Math.max(0, Math.trunc(offset));

  const sessions = db
    .prepare(
      `
    SELECT
      session_id, task_id, task_url, project_context_url,
      project_id, status, started_at, ended_at, worktree_path,
      archived, favorited, session_type, note, tags,
      total_input_tokens, total_output_tokens, model, effort, task_name,
      pr_url
    FROM sessions
    WHERE archived = 1
    ORDER BY started_at DESC
    LIMIT @limit OFFSET @offset
  `,
    )
    .all({ limit: boundedLimit, offset: boundedOffset }) as Session[];

  const { count } = db
    .prepare('SELECT COUNT(*) AS count FROM sessions WHERE archived = 1')
    .get() as { count: number };

  return { sessions, total: count, limit: boundedLimit, offset: boundedOffset };
}

export function archiveSession(
  sessionId: string,
  kind: 'machine_park' | 'operator',
): boolean {
  const current = getStmtGetSession().get({ session_id: sessionId }) as
    | { task_id: string | null; session_type: SessionType; archived: number }
    | undefined;
  const result = db
    .prepare(
      'UPDATE sessions SET archived = 1, archive_kind = ? WHERE session_id = ?',
    )
    .run(kind, sessionId);
  if (result.changes > 0 && current && current.archived !== 1) {
    recordLegacyStatusSignal(
      sessionId,
      current.task_id ?? null,
      current.session_type,
      'archived',
      Date.now(),
    );
  }
  return result.changes > 0;
}

/**
 * Marks a session parked: idle and resumable, but with no live OS process —
 * the occupancy marker a machine path sets in place of
 * archiveSession(id, 'machine_park') when a session's process is reclaimed
 * or dies without a result (see the operator ruling this replaces the
 * archive call for: process/kill absence is never grounds to archive or
 * terminalize a session). The row stays archived = 0 so operator-facing
 * session lists and dedup/ownership checks keep treating it as a live,
 * active session; only the occupancy counts (countLivePlanningSessions,
 * listLive*SessionRows) exclude it, via `AND parked_at IS NULL`.
 *
 * `kind` discriminates the caller's shape — 'reclaimed' for
 * AgentSession.reclaimProcess (a healthy session, only "no live process");
 * 'surfaced' for the four operator-facing hard-stop paths
 * (AgentSession.surfaceUnresolvedToOperator, StuckSessionMonitor.
 * escalateHardStop, SessionManager.terminateSessionForRevokedCredential,
 * bootIdleReconciliation's Pass 0). See sessionPredicates.
 * isSurfacedParkedIdle, the sole consumer.
 */
export function setSessionParkedAt(
  sessionId: string,
  parkedAt: number,
  kind: 'reclaimed' | 'surfaced',
): void {
  db.prepare(
    'UPDATE sessions SET parked_at = ?, park_kind = ? WHERE session_id = ?',
  ).run(parkedAt, kind, sessionId);
}

/**
 * Clears a session's parked marker — called by SessionManager.sendOrResume
 * once a parked session has been successfully resumed (or directly poked
 * while still live), so it counts against occupancy again.
 */
export function clearSessionParkedAt(sessionId: string): void {
  db.prepare(
    'UPDATE sessions SET parked_at = NULL, park_kind = NULL WHERE session_id = ?',
  ).run(sessionId);
}

export function unarchiveSession(sessionId: string): boolean {
  const current = getStmtGetSession().get({ session_id: sessionId }) as
    | { task_id: string | null; session_type: SessionType; archived: number }
    | undefined;
  const result = db
    .prepare('UPDATE sessions SET archived = 0 WHERE session_id = ?')
    .run(sessionId);
  if (result.changes > 0 && current && current.archived !== 0) {
    recordLegacyStatusSignal(
      sessionId,
      current.task_id ?? null,
      current.session_type,
      'unarchived',
      Date.now(),
    );
  }
  return result.changes > 0;
}

export function favoriteSession(sessionId: string): boolean {
  const result = db
    .prepare('UPDATE sessions SET favorited = 1 WHERE session_id = ?')
    .run(sessionId);
  return result.changes > 0;
}

export function unfavoriteSession(sessionId: string): boolean {
  const result = db
    .prepare('UPDATE sessions SET favorited = 0 WHERE session_id = ?')
    .run(sessionId);
  return result.changes > 0;
}

/**
 * Archives concluded sessions only (status derived from TERMINAL_SESSION_STATUSES).
 * A session parked idle is still alive and resumable — never terminal — and
 * must never be swept up by this basis alone.
 */
export function archiveFinishedSessions(): number {
  const rows = db
    .prepare(
      `SELECT session_id, task_id, session_type FROM sessions
       WHERE status IN (${BASE_TERMINAL_STATUS_SQL_LIST}) AND archived = 0`,
    )
    .all() as {
    session_id: string;
    task_id: string | null;
    session_type: SessionType;
  }[];

  const result = db
    .prepare(
      `UPDATE sessions SET archived = 1 WHERE status IN (${BASE_TERMINAL_STATUS_SQL_LIST})`,
    )
    .run();

  const recordedAt = Date.now();
  for (const row of rows) {
    recordLegacyStatusSignal(
      row.session_id,
      row.task_id ?? null,
      row.session_type,
      'archived',
      recordedAt,
    );
  }

  return result.changes;
}

/**
 * Archive concluded sessions (status derived from
 * TERMINAL_SESSION_STATUSES_WITH_SUPERSEDED, archived=0) whose ended_at is
 * older than the given cutoff timestamp (ms). Includes 'superseded' —
 * otherwise a session terminalized by supersedeReviewSession would never be
 * picked up here, since markSessionSuperseded is intentionally excluded from
 * BASE_TERMINAL_STATUS_SQL_LIST (see that const's doc comment).
 * Idle sessions are excluded — the CLI subprocess is still alive and resumable.
 * Returns the session_ids of archived sessions.
 */
export function archiveConcludedSessionsOlderThan(cutoffMs: number): string[] {
  const rows = db
    .prepare(
      `SELECT session_id, task_id, session_type FROM sessions
       WHERE status IN (${TERMINAL_STATUS_SQL_LIST})
         AND archived = 0
         AND ended_at IS NOT NULL
         AND ended_at < @cutoff`,
    )
    .all({ cutoff: cutoffMs }) as {
    session_id: string;
    task_id: string | null;
    session_type: SessionType;
  }[];

  if (rows.length === 0) return [];

  const ids = rows.map((r) => r.session_id);
  const placeholders = ids.map(() => '?').join(', ');
  db.prepare(
    `UPDATE sessions SET archived = 1 WHERE session_id IN (${placeholders})`,
  ).run(...ids);

  const recordedAt = Date.now();
  for (const row of rows) {
    recordLegacyStatusSignal(
      row.session_id,
      row.task_id ?? null,
      row.session_type,
      'archived',
      recordedAt,
    );
  }

  return ids;
}

export function getSessionsByProject(projectId: string): Session[] {
  return db
    .prepare(
      'SELECT * FROM sessions WHERE project_id = ? ORDER BY started_at DESC',
    )
    .all(projectId) as Session[];
}

export function setSessionNote(sessionId: string, note: string | null): void {
  db.prepare('UPDATE sessions SET note = ? WHERE session_id = ?').run(
    note,
    sessionId,
  );
}

export function setSessionModel(sessionId: string, model: string): void {
  db.prepare('UPDATE sessions SET model = ? WHERE session_id = ?').run(
    model,
    sessionId,
  );
}

export function setSessionEffort(sessionId: string, effort: string): void {
  db.prepare('UPDATE sessions SET effort = ? WHERE session_id = ?').run(
    effort,
    sessionId,
  );
}

export function setSessionModelSettingKey(
  sessionId: string,
  key: string,
): void {
  db.prepare(
    'UPDATE sessions SET model_setting_key = ? WHERE session_id = ?',
  ).run(key, sessionId);
}

export function setSessionEffortSettingKey(
  sessionId: string,
  key: string,
): void {
  db.prepare(
    'UPDATE sessions SET effort_setting_key = ? WHERE session_id = ?',
  ).run(key, sessionId);
}

export function setSessionTags(sessionId: string, tags: string[]): void {
  db.prepare('UPDATE sessions SET tags = ? WHERE session_id = ?').run(
    JSON.stringify(tags),
    sessionId,
  );
}

export function getSessionTags(sessionId: string): string[] {
  const row = db
    .prepare('SELECT tags FROM sessions WHERE session_id = ?')
    .get(sessionId) as { tags: string | null } | undefined;
  if (!row?.tags) return [];
  try {
    return JSON.parse(row.tags) as string[];
  } catch {
    return [];
  }
}

/**
 * Read the durable per-session granted-capabilities set — operator-approved
 * grants (a Bash command prefix or named MCP write verb) sticky for the
 * session's life. Rehydrated on boot so a restart mid-session doesn't lose
 * them.
 */
export function getGrantedCapabilities(sessionId: string): string[] {
  const row = db
    .prepare('SELECT granted_capabilities FROM sessions WHERE session_id = ?')
    .get(sessionId) as { granted_capabilities: string | null } | undefined;
  if (!row?.granted_capabilities) return [];
  try {
    const parsed = JSON.parse(row.granted_capabilities);
    return Array.isArray(parsed) ? (parsed as string[]) : [];
  } catch {
    return [];
  }
}

/**
 * Add a capability to the session's durable granted set (idempotent — a
 * capability already granted is not duplicated). Scoped to this one session;
 * discarded at session end (the row persists but is no longer read).
 */
export function addGrantedCapability(
  sessionId: string,
  capability: string,
): string[] {
  const existing = getGrantedCapabilities(sessionId);
  const next = existing.includes(capability)
    ? existing
    : [...existing, capability];
  db.prepare(
    'UPDATE sessions SET granted_capabilities = ? WHERE session_id = ?',
  ).run(JSON.stringify(next), sessionId);
  return next;
}

/**
 * Remove a capability from the session's durable granted set (idempotent —
 * a no-op if the capability isn't present). Mirrors addGrantedCapability.
 */
export function removeGrantedCapability(
  sessionId: string,
  capability: string,
): string[] {
  const existing = getGrantedCapabilities(sessionId);
  const next = existing.filter((c) => c !== capability);
  db.prepare(
    'UPDATE sessions SET granted_capabilities = ? WHERE session_id = ?',
  ).run(JSON.stringify(next), sessionId);
  return next;
}

/**
 * Seed the session's durable granted-capabilities set at spawn time — the
 * write path for the per-project/per-session-kind capability pre-grants (see
 * orchestrator-config.ts#resolvePreGrantCapabilities). Called once, from
 * SessionManager.start(), immediately after insertSession and before the
 * session's first turn. A union merge with whatever's already present
 * (empty for a brand-new session) rather than an overwrite, so it composes
 * safely with any other pre-first-turn grant write. A no-op for an empty
 * list.
 */
export function seedGrantedCapabilities(
  sessionId: string,
  capabilities: string[],
): string[] {
  if (capabilities.length === 0) return getGrantedCapabilities(sessionId);
  const existing = getGrantedCapabilities(sessionId);
  const next = [...new Set([...existing, ...capabilities])];
  db.prepare(
    'UPDATE sessions SET granted_capabilities = ? WHERE session_id = ?',
  ).run(JSON.stringify(next), sessionId);
  return next;
}

export function setDerivedTitle(sessionId: string, title: string): void {
  setSessionMetadata(sessionId, { derivedTitle: title });
}

/**
 * Durable per-session capture of a task's declared-writes set (see
 * readinessGate.ts's DeclaredWriteEntry), written exactly once at
 * SessionManager.start() spawn time and read at capability-request time
 * (routes/stagedIntents.ts's maybeAutoApproveCapabilityRequest, via
 * getSessionDeclaredWrites below) — never re-derived from a live task-body
 * fetch, so a mid-session task-body edit cannot retroactively widen an
 * already-dispatched session's auto-approve eligibility. Backed by the
 * existing `sessions.metadata` JSON column (mirrors setDerivedTitle above)
 * rather than a dedicated column.
 */
export function setSessionDeclaredWrites(
  sessionId: string,
  declaredWrites: { capability: string; prodMutating: boolean }[],
): void {
  setSessionMetadata(sessionId, { declaredWrites });
}

/** Reads back the declared-writes set captured by setSessionDeclaredWrites. Empty when never captured (session dispatched before this feature, or a non-ops session). */
export function getSessionDeclaredWrites(
  sessionId: string,
): { capability: string; prodMutating: boolean }[] {
  const row = db
    .prepare('SELECT metadata FROM sessions WHERE session_id = ?')
    .get(sessionId) as { metadata: string | null } | undefined;
  if (!row?.metadata) return [];
  try {
    const parsed = JSON.parse(row.metadata) as {
      declaredWrites?: unknown;
    };
    return Array.isArray(parsed.declaredWrites)
      ? (parsed.declaredWrites as {
          capability: string;
          prodMutating: boolean;
        }[])
      : [];
  } catch {
    return [];
  }
}

/**
 * Durable per-session capture of a Docs task's declared Target surface
 * (see docs/targetSurface.ts), written once at SessionManager.start()
 * spawn time for 'docs' sessions and read back wherever usesWorktree's
 * worktree-ownership decision must be reconstructed after spawn — e.g.
 * classifyWorktreeTeardownRefusal in SessionManager.ts, which needs to know
 * whether a given 'docs' session was worktree-eligible without re-deriving
 * it from a live task-body fetch. Backed by the `sessions.metadata` JSON
 * column, same as setSessionDeclaredWrites above.
 */
export function setSessionDocsTargetSurface(
  sessionId: string,
  docsTargetSurface: string,
): void {
  setSessionMetadata(sessionId, { docsTargetSurface });
}

/** Reads back the Target surface captured by setSessionDocsTargetSurface. Undefined when never captured (non-docs session, or dispatched before this feature). */
export function getSessionDocsTargetSurface(
  sessionId: string,
): string | undefined {
  const row = db
    .prepare('SELECT metadata FROM sessions WHERE session_id = ?')
    .get(sessionId) as { metadata: string | null } | undefined;
  if (!row?.metadata) return undefined;
  try {
    const parsed = JSON.parse(row.metadata) as {
      docsTargetSurface?: unknown;
    };
    return typeof parsed.docsTargetSurface === 'string'
      ? parsed.docsTargetSurface
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Durable per-session capture of the milestone row id a two_tier-mode
 * session's starting point was resolved against (see
 * branchModel.ts#resolveStartingPoint), written once at
 * SessionManager.start() spawn time and read back at resume time
 * (SessionManager.ts's sendOrResume) so a resumed session re-resolves the
 * same `feature/<milestone-slug>` starting point a fresh launch of the same
 * task would, instead of falling back to flat-mode base-branch resolution.
 * Backed by the `sessions.metadata` JSON column, same as
 * setSessionDeclaredWrites above — never re-derived from
 * milestoneResolver.ts's best-effort task->milestone attribution, which is
 * not authoritative enough for branch-critical resolution.
 */
export function setSessionMilestoneId(
  sessionId: string,
  milestoneId: string,
): void {
  setSessionMetadata(sessionId, { milestoneId });
}

/** Reads back the milestone id captured by setSessionMilestoneId. Undefined when never captured (session dispatched before this feature, flat-mode project, or a non-milestone task). */
export function getSessionMilestoneId(sessionId: string): string | undefined {
  const row = db
    .prepare('SELECT metadata FROM sessions WHERE session_id = ?')
    .get(sessionId) as { metadata: string | null } | undefined;
  if (!row?.metadata) return undefined;
  try {
    const parsed = JSON.parse(row.metadata) as { milestoneId?: unknown };
    return typeof parsed.milestoneId === 'string'
      ? parsed.milestoneId
      : undefined;
  } catch {
    return undefined;
  }
}

export function setSessionMetadata(
  sessionId: string,
  fields: Record<string, unknown>,
): void {
  const row = db
    .prepare('SELECT metadata FROM sessions WHERE session_id = ?')
    .get(sessionId) as { metadata: string | null } | undefined;
  let existing: Record<string, unknown> = {};
  if (row?.metadata) {
    try {
      existing = JSON.parse(row.metadata) as Record<string, unknown>;
    } catch {
      /* ignore malformed */
    }
  }
  db.prepare('UPDATE sessions SET metadata = ? WHERE session_id = ?').run(
    JSON.stringify({ ...existing, ...fields }),
    sessionId,
  );
}

// ─── session_events ────────────────────────────────────────────────────────

export const MAX_EVENT_PAYLOAD_BYTES = 262144;
const HEAD_BYTES = 8192;

function capEventPayload(payload: string): string {
  if (Buffer.byteLength(payload, 'utf8') <= MAX_EVENT_PAYLOAD_BYTES)
    return payload;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    parsed = null;
  }
  const rec =
    parsed != null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : {};
  const truncated: Record<string, unknown> = { truncated: true };
  if ('type' in rec) truncated.type = rec.type;
  if ('usage' in rec) truncated.usage = rec.usage;
  truncated.head = payload.slice(0, HEAD_BYTES);
  return JSON.stringify(truncated);
}

let _stmtInsertEvent: Database.Statement | null = null;
let _stmtInsertEventOrIgnore: Database.Statement | null = null;
let _stmtUpdateEventPayload: Database.Statement | null = null;
let _stmtGetEventsBySession: Database.Statement | null = null;

/** Lazily-prepared session_events insert — shared by insertEvent and upsertSessionEvent. */
function getStmtInsertEvent(): Database.Statement {
  _stmtInsertEvent ??= db.prepare<
    NewSessionEvent & { message_id: string | null }
  >(`
    INSERT INTO session_events (session_id, event_type, payload, timestamp, message_id)
    VALUES (@session_id, @event_type, @payload, @timestamp, @message_id)
  `);
  return _stmtInsertEvent;
}

let _stmtBumpSessionLastEventAt: Database.Statement | null = null;

/**
 * Lazily-prepared bump of sessions.last_event_at/first_event_at/event_count,
 * run alongside every session_events insert so the archived-sessions route
 * and querySessionEventsByProjectAggregate's unfiltered path can read them
 * directly instead of aggregating session_events per request. The CASEs
 * guard against moving last_event_at backwards or first_event_at forwards
 * for an out-of-order (late-arriving) event.
 */
function getStmtBumpSessionLastEventAt(): Database.Statement {
  _stmtBumpSessionLastEventAt ??= db.prepare<{
    session_id: string;
    timestamp: number;
  }>(`
    UPDATE sessions
    SET last_event_at = CASE
      WHEN last_event_at IS NULL OR last_event_at < @timestamp THEN @timestamp
      ELSE last_event_at
    END,
    first_event_at = CASE
      WHEN first_event_at IS NULL OR first_event_at > @timestamp THEN @timestamp
      ELSE first_event_at
    END,
    event_count = event_count + 1
    WHERE session_id = @session_id
  `);
  return _stmtBumpSessionLastEventAt;
}

type InsertEventTxn = Database.Transaction<
  (
    params: NewSessionEvent & { message_id: string | null },
  ) => Database.RunResult
>;

let _txnInsertEventAndBumpLastEventAt: InsertEventTxn | null = null;

/** Shared transaction for insertEvent/upsertSessionEvent's insert path — inserts the event row and bumps the owning session's last_event_at atomically. */
function getTxnInsertEventAndBumpLastEventAt(): InsertEventTxn {
  _txnInsertEventAndBumpLastEventAt ??= db.transaction(
    (params: NewSessionEvent & { message_id: string | null }) => {
      const result = getStmtInsertEvent().run(params);
      getStmtBumpSessionLastEventAt().run({
        session_id: params.session_id,
        timestamp: params.timestamp,
      });
      return result;
    },
  );
  return _txnInsertEventAndBumpLastEventAt;
}

/**
 * Epoch ms of the most recent session_events row for the session, or null
 * when it has none (pruned or never emitted — callers must treat null as
 * "unknown", never as "inert").
 */
export function getSessionLastActivityMs(sessionId: string): number | null {
  const row = db
    .prepare<
      [string],
      { ts: number | null }
    >(`SELECT MAX(timestamp) AS ts FROM session_events WHERE session_id = ?`)
    .get(sessionId);
  return row?.ts ?? null;
}

let _stmtGetLastActivityMsForArchivedSessions: Database.Statement | null = null;

/**
 * Bulk counterpart to getSessionLastActivityMs for the archived-sessions
 * route: reads the denormalised sessions.last_event_at column directly
 * (maintained at the event-insert sites) instead of aggregating
 * session_events per request — that aggregate used to touch essentially the
 * entire event history (archived sessions' events are retained, never
 * pruned) and scaled worse the longer the deployment ran.
 */
export function getLastActivityMsForArchivedSessions(): Map<string, number> {
  _stmtGetLastActivityMsForArchivedSessions ??= db.prepare(`
    SELECT session_id, last_event_at AS ts FROM sessions WHERE archived = 1
  `);
  const rows = _stmtGetLastActivityMsForArchivedSessions.all() as {
    session_id: string;
    ts: number | null;
  }[];
  const result = new Map<string, number>();
  for (const row of rows) {
    if (row.ts !== null) {
      result.set(row.session_id, row.ts);
    }
  }
  return result;
}

/**
 * Count of tool_use session_events with no matching tool_result yet,
 * derived from event ordering rather than an in-memory counter — every
 * tool_use row whose id is past the most recent tool_result row's id is
 * still "in flight". Used by callers (e.g. StalledPRReconciler) that only
 * see a session through periodic DB polls rather than the live message
 * stream StuckSessionMonitor's own pendingToolUseCount tracks.
 */
export function getPendingToolUseCount(sessionId: string): number {
  const row = db
    .prepare<[string, string], { count: number }>(
      `SELECT COUNT(*) AS count FROM session_events
       WHERE session_id = ? AND event_type = 'tool_use'
         AND id > COALESCE(
           (SELECT MAX(id) FROM session_events WHERE session_id = ? AND event_type = 'tool_result'),
           0
         )`,
    )
    .get(sessionId, sessionId);
  return row?.count ?? 0;
}

export function insertEvent(e: NewSessionEvent): void {
  getTxnInsertEventAndBumpLastEventAt()({
    message_id: null,
    ...e,
    payload: capEventPayload(e.payload),
  });
}

let _txnInsertEventOrIgnoreAndBumpLastEventAt: InsertEventTxn | null = null;

/** Transaction for insertEventOrIgnore's dedicated statement (distinct from getStmtInsertEvent) — inserts the event row and bumps the owning session's last_event_at atomically. */
function getTxnInsertEventOrIgnoreAndBumpLastEventAt(): InsertEventTxn {
  _txnInsertEventOrIgnoreAndBumpLastEventAt ??= db.transaction(
    (params: NewSessionEvent & { message_id: string | null }) => {
      _stmtInsertEventOrIgnore ??= db.prepare<
        NewSessionEvent & { message_id: string | null }
      >(`
        INSERT OR IGNORE INTO session_events (session_id, event_type, payload, timestamp, message_id)
        VALUES (@session_id, @event_type, @payload, @timestamp, @message_id)
      `);
      const result = _stmtInsertEventOrIgnore.run(params);
      getStmtBumpSessionLastEventAt().run({
        session_id: params.session_id,
        timestamp: params.timestamp,
      });
      return result;
    },
  );
  return _txnInsertEventOrIgnoreAndBumpLastEventAt;
}

export function insertEventOrIgnore(e: NewSessionEvent): void {
  getTxnInsertEventOrIgnoreAndBumpLastEventAt()({
    message_id: null,
    ...e,
    payload: capEventPayload(e.payload),
  });
}

/**
 * Upsert a session event keyed on session_id + message_id.
 * If `existingId` is provided, updates the existing row's payload in-place.
 * Otherwise inserts a new row. Returns the row ID in both cases.
 *
 * Defensive guard: if no sessions row exists for e.session_id the INSERT
 * would fail the FK constraint and crash the readline listener (which has no
 * reliable recovery path). Warn-and-return -1 instead so callers stay alive.
 */
export function upsertSessionEvent(
  e: NewSessionEvent & { message_id?: string | null },
  existingId?: number,
): number {
  const cappedPayload = capEventPayload(e.payload);
  if (existingId != null) {
    _stmtUpdateEventPayload ??= db.prepare<{
      id: number;
      payload: string;
      timestamp: number;
    }>(`
      UPDATE session_events SET payload = @payload, timestamp = @timestamp WHERE id = @id
    `);
    _stmtUpdateEventPayload.run({
      id: existingId,
      payload: cappedPayload,
      timestamp: e.timestamp,
    });
    return existingId;
  }
  const sessionRow = getStmtGetSession().get({ session_id: e.session_id });
  if (!sessionRow) {
    logger.error(
      `[upsertSessionEvent] no sessions row for ${e.session_id} — dropping event (type=${e.event_type})`,
    );
    return -1;
  }
  const result = getTxnInsertEventAndBumpLastEventAt()({
    message_id: null,
    ...e,
    payload: cappedPayload,
  });
  return result.lastInsertRowid as number;
}

export function getEventsBySession(sessionId: string): SessionEvent[] {
  _stmtGetEventsBySession ??= db.prepare<{ session_id: string }>(`
    SELECT * FROM session_events WHERE session_id = @session_id ORDER BY id ASC
  `);
  return _stmtGetEventsBySession.all({
    session_id: sessionId,
  }) as SessionEvent[];
}

// ─── session_events (project-scoped aggregate read) ────────────────────────

/**
 * Filters accepted by the project-scoped session_events read
 * (`sessionEvents.query` MCP tool, see mcp/tools/sessionEventsReadTools.ts).
 * Mirrors AuditLogQueryFilters' `since`/`until` shape, but there is no
 * `eventType` filter — session_events only has four values (system, text,
 * user_message, rate_limit), which makes it a near-useless discriminator —
 * and `pattern` replaces it as the filter that actually matters: a
 * substring match against the (large, assistant-turn-JSON) `payload` column.
 */
export interface SessionEventsProjectQueryFilters {
  /** Substring match against `payload` (SQL LIKE, case-sensitive per SQLite's default). */
  pattern?: string;
  /** Inclusive lower bound on `timestamp` (epoch ms — session_events stores this as an integer, never ISO text). */
  since?: number;
  /** Inclusive upper bound on `timestamp` (epoch ms). */
  until?: number;
}

/** One session's aggregate slice of a project-scoped session_events query — the default, payload-free return shape. */
export interface SessionEventsAggregateRow {
  session_id: string;
  count: number;
  first_timestamp: number;
  last_timestamp: number;
}

/** Hard cap on rows returned when a caller opts into payload bodies — see querySessionEventsByProjectRows. */
export const SESSION_EVENTS_ROW_CAP = 200;

/**
 * Error thrown when `pattern` is supplied without a `since`/`until` bound.
 * `payload LIKE '%...%'` can never be served from an index (leading
 * wildcard), so an unbounded pattern filter forces evaluating every
 * session_events row for the project — exactly the full unindexed scan
 * this module exists to prevent. Bounding by since/until instead lets the
 * (session_id, timestamp) composite index restrict the LIKE evaluation to
 * a caller-controlled window instead of the whole table's history.
 */
export class UnboundedPatternQueryError extends Error {
  constructor() {
    super(
      'sessionEvents.query: `pattern` requires a `since` or `until` bound — ' +
        'an unbounded substring scan over every session_events row for the ' +
        'project is not supported',
    );
    this.name = 'UnboundedPatternQueryError';
  }
}

function buildSessionEventsFilterClauses(
  filters: SessionEventsProjectQueryFilters,
): { clauses: string[]; params: (string | number)[] } {
  if (
    filters.pattern !== undefined &&
    filters.since === undefined &&
    filters.until === undefined
  ) {
    throw new UnboundedPatternQueryError();
  }
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filters.pattern !== undefined) {
    clauses.push('session_events.payload LIKE ?');
    params.push(`%${filters.pattern}%`);
  }
  if (filters.since !== undefined) {
    clauses.push('session_events.timestamp >= ?');
    params.push(filters.since);
  }
  if (filters.until !== undefined) {
    clauses.push('session_events.timestamp <= ?');
    params.push(filters.until);
  }
  return { clauses, params };
}

/**
 * Aggregate-first project-scoped read over session_events — grouped by
 * session_id, with counts and a first/last timestamp per session rather
 * than payload bodies (see SESSION_EVENTS_ROW_CAP's sibling,
 * querySessionEventsByProjectRows, for the explicit-opt-in raw read). This
 * is the default shape `sessionEvents.query` returns: it answers "did X
 * happen, across any session in this project" without ever risking the
 * tool-result size limit a naive `SELECT *` over every session's raw
 * assistant-turn JSON would blow.
 *
 * Unfiltered calls (the overwhelming majority — the whole point of this
 * tool's default shape) are served from sessions.event_count/first_event_at/
 * last_event_at, denormalised at the session_events insert sites, instead of
 * aggregating across the full session_events table. A filter (pattern/
 * since/until) restricts the aggregate to a subset of events that the
 * per-session totals can't answer, so any filtered call falls back to the
 * original session_events aggregation.
 */
export function querySessionEventsByProjectAggregate(
  projectId: string,
  filters: SessionEventsProjectQueryFilters = {},
): SessionEventsAggregateRow[] {
  const { clauses, params } = buildSessionEventsFilterClauses(filters);
  if (clauses.length === 0) {
    return db
      .prepare<[string], SessionEventsAggregateRow>(
        `
        SELECT session_id AS session_id,
               event_count AS count,
               first_event_at AS first_timestamp,
               last_event_at AS last_timestamp
        FROM sessions
        WHERE project_id = ? AND event_count > 0
        ORDER BY last_event_at DESC
      `,
      )
      .all(projectId);
  }
  const whereExtra = clauses.map((c) => `AND ${c}`).join(' ');
  // CROSS JOIN (not JOIN) pins SQLite's join order to the FROM clause's
  // left-to-right order instead of letting the query planner reorder it:
  // drive from sessions.project_id (backed by idx_sessions_project_id)
  // first, then seek into session_events per session via the
  // (session_id, timestamp) composite index — never a full session_events
  // table scan. See buildSessionEventsFilterClauses' unbounded-pattern
  // guard above for why LIKE alone can't be bounded this way.
  return db
    .prepare<(string | number)[], SessionEventsAggregateRow>(
      `
      SELECT session_events.session_id AS session_id,
             COUNT(*) AS count,
             MIN(session_events.timestamp) AS first_timestamp,
             MAX(session_events.timestamp) AS last_timestamp
      FROM sessions
      CROSS JOIN session_events ON session_events.session_id = sessions.session_id
      WHERE sessions.project_id = ? ${whereExtra}
      GROUP BY session_events.session_id
      ORDER BY last_timestamp DESC
    `,
    )
    .all(projectId, ...params);
}

/**
 * Explicit-opt-in raw read over session_events, project-scoped and capped
 * at `limit` (never more than SESSION_EVENTS_ROW_CAP) rows — the only path
 * back to actual payload bodies, since those are large assistant-turn JSON
 * blobs and an unbounded project-wide read of them is exactly what blew the
 * tool-result size limit on the audit_log equivalent (see the task context:
 * a single unscoped auditLog.query returned 1.4M characters).
 */
export function querySessionEventsByProjectRows(
  projectId: string,
  filters: SessionEventsProjectQueryFilters = {},
  limit: number = SESSION_EVENTS_ROW_CAP,
): SessionEvent[] {
  const cappedLimit = Math.min(limit, SESSION_EVENTS_ROW_CAP);
  const { clauses, params } = buildSessionEventsFilterClauses(filters);
  const whereExtra = clauses.map((c) => `AND ${c}`).join(' ');
  // See querySessionEventsByProjectAggregate above for why this is a
  // CROSS JOIN driven from sessions rather than a plain JOIN.
  return db
    .prepare<(string | number)[], SessionEvent>(
      `
      SELECT session_events.*
      FROM sessions
      CROSS JOIN session_events ON session_events.session_id = sessions.session_id
      WHERE sessions.project_id = ? ${whereExtra}
      ORDER BY session_events.timestamp DESC
      LIMIT ?
    `,
    )
    .all(projectId, ...params, cappedLimit);
}

/**
 * Off-main-thread siblings of querySessionEventsByProject{Aggregate,Rows},
 * dispatching to sessionEventsQueryWorker.ts on a worker thread instead of
 * running the (possibly pattern-filtered, always-unindexable-on-LIKE) scan
 * synchronously on the shared main-thread `db` connection. better-sqlite3 is
 * fully synchronous with no worker-thread or libuv-pool offload of its own,
 * so a large `pattern` scan issued on `db` directly blocks every Express
 * route, WebSocket handler, and other MCP tool call (including a concurrent
 * `health` handshake) for the scan's full duration — the failure mode this
 * pair exists to avoid. See runWalTruncateCheckpointOffMainThread in db.ts
 * for the identical pattern applied to the hourly WAL TRUNCATE checkpoint.
 *
 * Falls back to the in-process sync path for `:memory:` (no second
 * connection can open against an in-memory database) and for any other
 * falsy path, as a defensive default rather than handing an unusable value
 * to `new Database()` as a real worker target.
 */
function dispatchSessionEventsQueryWorker(
  targetPath: string,
  projectId: string,
  filters: SessionEventsProjectQueryFilters,
  mode: 'aggregate' | 'rows',
  limit?: number,
): Promise<
  | { mode: 'aggregate'; sessions: SessionEventsAggregateRow[] }
  | { mode: 'rows'; rows: SessionEvent[] }
> {
  return new Promise((resolve, reject) => {
    const isTsNode = __filename.endsWith('.ts');
    const workerPath = path.join(
      __dirname,
      isTsNode ? 'sessionEventsQueryWorker.ts' : 'sessionEventsQueryWorker.js',
    );
    const worker = new Worker(workerPath, {
      workerData: { dbPath: targetPath, projectId, filters, mode, limit },
      execArgv: isTsNode ? ['-r', 'ts-node/register/transpile-only'] : [],
    });
    let settled = false;
    worker.once(
      'message',
      (
        msg:
          | {
              ok: true;
              result:
                | { mode: 'aggregate'; sessions: SessionEventsAggregateRow[] }
                | { mode: 'rows'; rows: SessionEvent[] };
            }
          | { ok: false; error: string },
      ) => {
        settled = true;
        if (msg.ok) {
          resolve(msg.result);
        } else {
          reject(
            new Error(`[session_events_query] worker failed: ${msg.error}`),
          );
        }
        void worker.terminate();
      },
    );
    worker.once('error', (err) => {
      settled = true;
      reject(err);
    });
    worker.once('exit', (code) => {
      if (!settled) {
        reject(
          new Error(
            `[session_events_query] worker exited with code ${code} before reporting a result`,
          ),
        );
      }
    });
  });
}

export function querySessionEventsByProjectAggregateOffMainThread(
  targetPath: string | undefined,
  projectId: string,
  filters: SessionEventsProjectQueryFilters = {},
): Promise<SessionEventsAggregateRow[]> {
  if (
    filters.pattern !== undefined &&
    filters.since === undefined &&
    filters.until === undefined
  ) {
    throw new UnboundedPatternQueryError();
  }
  if (!targetPath || targetPath === ':memory:') {
    return Promise.resolve(
      querySessionEventsByProjectAggregate(projectId, filters),
    );
  }
  return dispatchSessionEventsQueryWorker(
    targetPath,
    projectId,
    filters,
    'aggregate',
  ).then((result) => {
    if (result.mode !== 'aggregate') {
      throw new Error('[session_events_query] worker returned wrong mode');
    }
    return result.sessions;
  });
}

export function querySessionEventsByProjectRowsOffMainThread(
  targetPath: string | undefined,
  projectId: string,
  filters: SessionEventsProjectQueryFilters = {},
  limit: number = SESSION_EVENTS_ROW_CAP,
): Promise<SessionEvent[]> {
  if (
    filters.pattern !== undefined &&
    filters.since === undefined &&
    filters.until === undefined
  ) {
    throw new UnboundedPatternQueryError();
  }
  const cappedLimit = Math.min(limit, SESSION_EVENTS_ROW_CAP);
  if (!targetPath || targetPath === ':memory:') {
    return Promise.resolve(
      querySessionEventsByProjectRows(projectId, filters, cappedLimit),
    );
  }
  return dispatchSessionEventsQueryWorker(
    targetPath,
    projectId,
    filters,
    'rows',
    cappedLimit,
  ).then((result) => {
    if (result.mode !== 'rows') {
      throw new Error('[session_events_query] worker returned wrong mode');
    }
    return result.rows;
  });
}

let _stmtClearPermissionDenials: Database.Statement | null = null;

export function clearPermissionDenials(): void {
  _stmtClearPermissionDenials ??= db.prepare(`DELETE FROM permission_denials`);
  _stmtClearPermissionDenials.run();
}

// ─── permission_denials ─────────────────────────────────────────────────────

let _stmtInsertPermissionDenial: Database.Statement | null = null;
let _stmtGetDenialsBySession: Database.Statement | null = null;

export function insertPermissionDenial(d: NewPermissionDenialRow): void {
  _stmtInsertPermissionDenial ??= db.prepare<NewPermissionDenialRow>(`
    INSERT INTO permission_denials (session_id, tool_name, tool_use_id, tool_input, timestamp)
    VALUES (@session_id, @tool_name, @tool_use_id, @tool_input, @timestamp)
  `);
  _stmtInsertPermissionDenial.run(d);
}

export function getDenialsBySession(sessionId: string): PermissionDenialRow[] {
  _stmtGetDenialsBySession ??= db.prepare<{ session_id: string }>(`
    SELECT * FROM permission_denials WHERE session_id = @session_id ORDER BY id ASC
  `);
  return _stmtGetDenialsBySession.all({
    session_id: sessionId,
  }) as PermissionDenialRow[];
}

export function deleteDenialsBySession(sessionId: string): void {
  db.prepare<{ session_id: string }>(
    `
    DELETE FROM permission_denials WHERE session_id = @session_id
  `,
  ).run({ session_id: sessionId });
}

export function getRecentPermissionDenials(
  limit: number,
): Array<PermissionDenialRow & { task_url: string | null }> {
  return db
    .prepare(
      `SELECT d.*, s.task_url FROM permission_denials d
       LEFT JOIN sessions s ON d.session_id = s.session_id
       ORDER BY d.id DESC LIMIT ?`,
    )
    .all(limit) as Array<PermissionDenialRow & { task_url: string | null }>;
}

// ─── task_cache ────────────────────────────────────────────────────────────

let _stmtUpsertTaskCache: Database.Statement | null = null;
let _stmtGetTaskCache: Database.Statement | null = null;

/** Lazily-prepared task_cache upsert — shared by updateTaskCacheStatus, upsertTaskCache, and updateTaskStatusInBoardCaches. */
function getStmtUpsertTaskCache(): Database.Statement {
  _stmtUpsertTaskCache ??= db.prepare<{
    task_id: string;
    fetched_at: number;
    raw_json: string;
  }>(`
    INSERT INTO task_cache (task_id, fetched_at, raw_json)
    VALUES (@task_id, @fetched_at, @raw_json)
    ON CONFLICT(task_id) DO UPDATE SET
      fetched_at = excluded.fetched_at,
      raw_json   = excluded.raw_json
  `);
  return _stmtUpsertTaskCache;
}

export function updateTaskCacheStatus(taskId: string, status: string): void {
  const row = getTaskCache(taskId);
  if (!row) return;
  try {
    const parsed = JSON.parse(row.raw_json);
    // NotionTask stores status at top-level; raw Notion API uses properties.Status.select.name
    if ('status' in parsed) {
      parsed.status = status;
    } else if (parsed?.properties?.Status?.select) {
      parsed.properties.Status.select.name = status;
    }
    getStmtUpsertTaskCache().run({
      task_id: row.task_id,
      fetched_at: row.fetched_at,
      raw_json: JSON.stringify(parsed),
    });
  } catch {
    // If parsing fails, leave cache as-is rather than deleting it
  }
}

export function upsertTaskCache(taskId: string, rawJson: string): void {
  getStmtUpsertTaskCache().run({
    task_id: taskId,
    fetched_at: Date.now(),
    raw_json: rawJson,
  });
}

export function getTaskCache(taskId: string): TaskCache | undefined {
  _stmtGetTaskCache ??= db.prepare<{ task_id: string }>(`
    SELECT * FROM task_cache WHERE task_id = @task_id
  `);
  return _stmtGetTaskCache.get({ task_id: taskId }) as TaskCache | undefined;
}

export function getCacheAge(taskId: string): number {
  const row = getTaskCache(taskId);
  if (!row) return Infinity;
  return Date.now() - row.fetched_at;
}

export function deleteTaskCacheRow(taskId: string): void {
  db.prepare(`DELETE FROM task_cache WHERE task_id = ?`).run(taskId);
}

/**
 * Deletes task_cache rows for the given ids in one transaction. Used by
 * TaskCacheRefresher to evict rows for tasks that left a project's fetched
 * set (archived/trashed/moved-off-board pages) so they stop being served as
 * frozen-at-last-seen-status forever. Returns the number of rows actually
 * removed.
 */
export function evictTaskCacheRows(taskIds: string[]): number {
  if (taskIds.length === 0) return 0;
  const stmt = db.prepare(`DELETE FROM task_cache WHERE task_id = ?`);
  const tx = db.transaction((ids: string[]) => {
    let count = 0;
    for (const id of ids) count += stmt.run(id).changes;
    return count;
  });
  return tx(taskIds);
}

/** Persisted task_cache ids in the `notion:` key space (excludes board:* and every other prefix). */
export function listNotionTaskCacheIds(): string[] {
  const rows = db
    .prepare(
      `SELECT task_id FROM task_cache WHERE substr(task_id, 1, 7) = 'notion:'`,
    )
    .all() as { task_id: string }[];
  return rows.map((r) => r.task_id);
}

let _stmtGetBoardCacheRows: Database.Statement | null = null;

/** Lazily-prepared board:* cache read — shared by updateTaskStatusInBoardCaches and getAllBoardCacheTasks. */
function getStmtGetBoardCacheRows(): Database.Statement {
  _stmtGetBoardCacheRows ??= db.prepare(
    `SELECT task_id, fetched_at, raw_json FROM task_cache WHERE task_id LIKE 'board:%'`,
  );
  return _stmtGetBoardCacheRows;
}

/**
 * Write-through for a status change: patches the `status` field of the
 * given task in place inside every cached `board:*` blob that contains it
 * (a task can appear in several board rows at once — per-milestone,
 * hyphenless-id, and project-prefixed keys all coexist). Does not delete
 * rows or trigger a project re-warm, so it stays off the Notion API; the
 * periodic TaskCacheRefresher remains the source of truth and will later
 * overwrite these rows with authoritative data.
 *
 * Ids are matched via normalizeTaskId, which canonicalizes both the
 * `notion:` source prefix and hyphenation — board blobs carry bare ids
 * while callers may pass any prefixed/hyphenless variant. Best-effort and
 * non-fatal throughout: a missing, empty, or unparseable board row is
 * skipped rather than allowed to fail the status write.
 */
export function updateTaskStatusInBoardCaches(
  taskId: string,
  status: string,
): void {
  const normalized = normalizeTaskId(taskId);
  let rows: Array<{ task_id: string; fetched_at: number; raw_json: string }>;
  try {
    rows = getStmtGetBoardCacheRows().all() as Array<{
      task_id: string;
      fetched_at: number;
      raw_json: string;
    }>;
  } catch {
    return;
  }
  for (const row of rows) {
    let tasks: unknown;
    try {
      tasks = JSON.parse(row.raw_json);
    } catch {
      continue;
    }
    if (!Array.isArray(tasks)) continue;
    let changed = false;
    for (const entry of tasks) {
      if (
        entry &&
        typeof entry === 'object' &&
        typeof (entry as { id?: unknown }).id === 'string' &&
        normalizeTaskId((entry as { id: string }).id) === normalized
      ) {
        (entry as { status: string }).status = status;
        changed = true;
      }
    }
    if (!changed) continue;
    try {
      getStmtUpsertTaskCache().run({
        task_id: row.task_id,
        fetched_at: row.fetched_at,
        raw_json: JSON.stringify(tasks),
      });
    } catch {
      // Non-fatal: leave the row as-is rather than failing the status write.
    }
  }
}

/**
 * Write-through for a dependsOn change: patches `dependsOn` of the given task
 * inside every cached `board:*` blob containing it, so a graph walk over board
 * rows (resolveProjectDepStatus) sees an edge committed moments ago without
 * waiting for a board refresh. Same best-effort, zero-Notion-call contract as
 * updateTaskStatusInBoardCaches.
 */
export function updateTaskDependsOnInBoardCaches(
  taskId: string,
  dependsOn: string[],
): void {
  const normalized = normalizeTaskId(taskId);
  let rows: Array<{ task_id: string; fetched_at: number; raw_json: string }>;
  try {
    rows = getStmtGetBoardCacheRows().all() as Array<{
      task_id: string;
      fetched_at: number;
      raw_json: string;
    }>;
  } catch {
    return;
  }
  for (const row of rows) {
    let tasks: unknown;
    try {
      tasks = JSON.parse(row.raw_json);
    } catch {
      continue;
    }
    if (!Array.isArray(tasks)) continue;
    let changed = false;
    for (const entry of tasks) {
      if (
        entry &&
        typeof entry === 'object' &&
        typeof (entry as { id?: unknown }).id === 'string' &&
        normalizeTaskId((entry as { id: string }).id) === normalized
      ) {
        (entry as { dependsOn: string[] }).dependsOn = [...dependsOn];
        changed = true;
      }
    }
    if (!changed) continue;
    try {
      getStmtUpsertTaskCache().run({
        task_id: row.task_id,
        fetched_at: row.fetched_at,
        raw_json: JSON.stringify(tasks),
      });
    } catch {
      // Non-fatal: leave the row as-is rather than failing the write.
    }
  }
}

let _stmtRecordTaskStatusWrite: Database.Statement | null = null;
let _stmtGetTaskStatusWrite: Database.Statement | null = null;

/**
 * Window a recorded status write stays authoritative over a bulk board
 * fetch. Bounded to comfortably exceed NotionClient's 60s board-cache TTL
 * (see CACHE_TTL_MS in notion/NotionClient.ts) — the race this guards
 * against is a bulk fetch started before the write and resolved after it, or
 * a cache-hit still inside that TTL window. Past this window, trust fetched
 * data fully rather than pinning a write indefinitely (e.g. a later
 * out-of-band Notion edit should eventually take effect).
 */
const STATUS_WRITE_RECONCILE_WINDOW_MS = 120_000;

/**
 * Record that a status write for `taskId` landed. Called from the write path
 * (AuditingTaskBackend.updateStatus) alongside updateTaskStatusInBoardCaches
 * so bulk board-fetch reconciliation has a ground-truth timestamp to compare
 * against.
 */
export function recordTaskStatusWrite(taskId: string, status: string): void {
  const normalized = normalizeTaskId(taskId);
  _stmtRecordTaskStatusWrite ??= db.prepare<{
    task_id: string;
    status: string;
    written_at: number;
  }>(`
    INSERT INTO task_status_writes (task_id, status, written_at)
    VALUES (@task_id, @status, @written_at)
    ON CONFLICT(task_id) DO UPDATE SET
      status     = excluded.status,
      written_at = excluded.written_at
  `);
  _stmtRecordTaskStatusWrite.run({
    task_id: normalized,
    status,
    written_at: Date.now(),
  });
}

/**
 * Returns the most recently written status for `taskId` if it was recorded
 * within STATUS_WRITE_RECONCILE_WINDOW_MS, else null. Used to reconcile a
 * bulk board fetch that may have raced a status write — see
 * recordTaskStatusWrite.
 */
export function getRecentTaskStatusWrite(taskId: string): string | null {
  const normalized = normalizeTaskId(taskId);
  _stmtGetTaskStatusWrite ??= db.prepare<{ task_id: string }>(`
    SELECT status, written_at FROM task_status_writes WHERE task_id = @task_id
  `);
  const row = _stmtGetTaskStatusWrite.get({ task_id: normalized }) as
    | { status: string; written_at: number }
    | undefined;
  if (!row) return null;
  if (Date.now() - row.written_at > STATUS_WRITE_RECONCILE_WINDOW_MS) {
    return null;
  }
  return row.status;
}

/** Minimal shape read out of cached board blobs — just enough for reverse-dependency lookup. */
export interface CachedBoardTaskEntry {
  id: string;
  status: string;
  dependsOn: string[];
}

/**
 * Every task entry across all cached `board:*` blobs, deduped by normalized
 * id (last write wins). This is the same cache `updateTaskStatusInBoardCaches`
 * patches in place, so it reflects the latest known status/dependsOn without
 * a live Notion round-trip. Best-effort: an unparseable row is skipped rather
 * than failing the caller.
 */
export function getAllBoardCacheTasks(): CachedBoardTaskEntry[] {
  let rows: Array<{ task_id: string; fetched_at: number; raw_json: string }>;
  try {
    rows = getStmtGetBoardCacheRows().all() as Array<{
      task_id: string;
      fetched_at: number;
      raw_json: string;
    }>;
  } catch {
    return [];
  }
  const byId = new Map<string, CachedBoardTaskEntry>();
  for (const row of rows) {
    let tasks: unknown;
    try {
      tasks = JSON.parse(row.raw_json);
    } catch {
      continue;
    }
    if (!Array.isArray(tasks)) continue;
    for (const entry of tasks) {
      if (
        entry &&
        typeof entry === 'object' &&
        typeof (entry as { id?: unknown }).id === 'string' &&
        typeof (entry as { status?: unknown }).status === 'string'
      ) {
        const e = entry as {
          id: string;
          status: string;
          dependsOn?: unknown;
        };
        byId.set(normalizeTaskId(e.id), {
          id: e.id,
          status: e.status,
          dependsOn: Array.isArray(e.dependsOn)
            ? e.dependsOn.filter((d): d is string => typeof d === 'string')
            : [],
        });
      }
    }
  }
  return [...byId.values()];
}

export function incrementTokens(
  sessionId: string,
  inputTokens: number,
  outputTokens: number,
): void {
  db.prepare(
    `
    UPDATE sessions
    SET total_input_tokens  = total_input_tokens  + ?,
        total_output_tokens = total_output_tokens + ?
    WHERE session_id = ?
  `,
  ).run(inputTokens, outputTokens, sessionId);
}

export function incrementCompactionCount(sessionId: string): void {
  db.prepare(
    `UPDATE sessions SET compaction_count = compaction_count + 1 WHERE session_id = ?`,
  ).run(sessionId);
}

/**
 * Returns all cached tasks (from task_cache) whose status matches the given display
 * status string. Only returns individual task entries (skips board/page/non-milestone
 * sentinel keys). Prefix filters to a specific task source (e.g. 'notion:').
 */
export function getTasksByStatusFromCache(
  status: string,
  prefix: string,
): { task_id: string; raw_json: string }[] {
  return db
    .prepare(
      `SELECT task_id, raw_json FROM task_cache
       WHERE cached_status = ?
         AND task_id LIKE ?`,
    )
    .all(status, `${prefix}%`) as { task_id: string; raw_json: string }[];
}

export function setContextOccupancy(sessionId: string, tokens: number): void {
  db.prepare(
    `UPDATE sessions SET context_occupancy_tokens = ? WHERE session_id = ?`,
  ).run(tokens, sessionId);
}

/**
 * Additively accumulate the session's cache-token spend. Each result event's
 * usage.cache_read_input_tokens/cache_creation_input_tokens is already the
 * cumulative total across every API call *in that turn*, so summing it across
 * turns (result events) gives the session-wide cumulative total — the same
 * additive rule incrementTokens applies for input/output tokens.
 */
export function incrementCacheTokens(
  sessionId: string,
  cacheReadTokens: number,
  cacheCreationTokens: number,
): void {
  db.prepare(
    `UPDATE sessions
     SET cache_read_tokens = cache_read_tokens + ?,
         cache_creation_tokens = cache_creation_tokens + ?
     WHERE session_id = ?`,
  ).run(cacheReadTokens, cacheCreationTokens, sessionId);
}

export function getZeroTokenSessions(limit: number): Session[] {
  return db
    .prepare(
      `
    SELECT * FROM sessions
    WHERE total_input_tokens = 0 AND total_output_tokens = 0
    ORDER BY started_at DESC
    LIMIT ?
  `,
    )
    .all(limit) as Session[];
}

export function getTaskTitleFromCache(taskId: string): string | null {
  const row = getTaskCache(taskId);
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.raw_json) as { title?: unknown };
    return typeof parsed.title === 'string' ? parsed.title : null;
  } catch {
    return null;
  }
}

/** Returns a cached task's Notion Type (e.g. "💻 Code"), or null if unknown. */
export function getTaskTypeFromCache(taskId: string): string | null {
  const row = getTaskCache(taskId);
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.raw_json) as { type?: unknown };
    return typeof parsed.type === 'string' ? parsed.type : null;
  } catch {
    return null;
  }
}

/**
 * Returns a cached task's display-format status string, or null if unknown.
 * Mirrors updateTaskCacheStatus's read shape: NotionTask stores status at
 * top-level; raw Notion API uses properties.Status.select.name.
 */
export function getTaskStatusFromCache(taskId: string): string | null {
  const row = getTaskCache(taskId);
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.raw_json) as {
      status?: unknown;
      properties?: { Status?: { select?: { name?: unknown } } };
    };
    if (typeof parsed.status === 'string') return parsed.status;
    const selectName = parsed.properties?.Status?.select?.name;
    return typeof selectName === 'string' ? selectName : null;
  } catch {
    return null;
  }
}

// ─── pull_requests ──────────────────────────────────────────────────────────

/**
 * True when `repo` (owner/repo) matches a configured project's github_repo
 * (single string or JSON array of strings). Used to reject PR URLs — whether
 * from a live GitHub event or a scraped fallback scan — that point at repos
 * this orchestrator instance doesn't own, e.g. fixture URLs from test source.
 */
export function isRepoConfigured(repo: string): boolean {
  return listProjectRows().some((row) => {
    const raw = row.github_repo;
    if (!raw) return false;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return (parsed as string[]).includes(repo);
    } catch {
      // bare string
    }
    return raw === repo;
  });
}

export function upsertPullRequest(
  pr: Omit<
    PullRequestRow,
    | 'id'
    | 'review_session_id'
    | 'review_iteration'
    | 'last_reviewed_sha'
    | 'last_signalled_head_sha'
    | 'node_id'
    | 'mergeable'
    | 'merge_state'
    | 'merge_state_checked_at'
    | 'failing_checks'
    | 'pending_push'
    | 'pause_reason'
    | 'pause_reason_set_at'
    | 'ci_remediation_attempted_sha'
    | 'pre_review_stage'
    | 'stalled_pr_retry_count'
    | 'stalled_retry_base_exhausted'
    | 'session_initiated_close_at'
    | 'reviewer_requested_at'
    | 'flake_recovery_attempts'
    | 'flake_recovery_base_exhausted'
    | 'human_merge_only'
    | 'pr_intent_id'
    | 'reconcile_exhausted'
    | 'reconcile_exhausted_set_at'
  > & {
    review_session_id?: string | null;
    review_iteration?: number;
    last_reviewed_sha?: string | null;
    last_signalled_head_sha?: string | null;
    node_id?: string | null;
    mergeable?: number | null;
    merge_state?: string | null;
    merge_state_checked_at?: string | null;
    failing_checks?: string | null;
    pause_reason?: PullRequestRow['pause_reason'];
  },
): PullRequestRow | null {
  if (!isRepoConfigured(pr.repo)) {
    logger.warn(
      `[upsertPullRequest] rejected: repo "${pr.repo}" not configured in any project — skipping upsert to prevent phantom row (pr_url=${pr.pr_url})`,
    );
    return null;
  }
  const existing = getPRByUrl(pr.pr_url);
  const headMoved =
    !!existing && !!pr.head_sha && existing.head_sha !== pr.head_sha;
  db.prepare(
    `
    INSERT INTO pull_requests
      (pr_number, pr_url, task_id, session_id, repo, title, body,
       head_branch, base_branch, state, draft, review_result, review_at,
       created_at, updated_at, synced_at, node_id, head_sha,
       mergeable, merge_state, merge_state_checked_at)
    VALUES
      (@pr_number, @pr_url, @task_id, @session_id, @repo, @title, @body,
       @head_branch, @base_branch, @state, @draft, @review_result, @review_at,
       @created_at, @updated_at, @synced_at, @node_id, @head_sha,
       @mergeable, @merge_state, @merge_state_checked_at)
    ON CONFLICT(pr_url) DO UPDATE SET
      synced_at              = excluded.synced_at,
      state                  = CASE WHEN state IN ('merged', 'closed') THEN state ELSE excluded.state END,
      draft                  = excluded.draft,
      title                  = COALESCE(excluded.title, title),
      body                   = COALESCE(excluded.body, body),
      head_branch            = COALESCE(excluded.head_branch, head_branch),
      base_branch            = COALESCE(excluded.base_branch, base_branch),
      task_id                = COALESCE(excluded.task_id, task_id),
      session_id             = COALESCE(excluded.session_id, session_id),
      updated_at             = excluded.updated_at,
      node_id                = COALESCE(excluded.node_id, node_id),
      head_sha               = COALESCE(excluded.head_sha, head_sha),
      mergeable              = CASE WHEN @head_moved = 1 THEN excluded.mergeable ELSE COALESCE(excluded.mergeable, mergeable) END,
      merge_state            = CASE WHEN @head_moved = 1 THEN excluded.merge_state ELSE COALESCE(excluded.merge_state, merge_state) END,
      merge_state_checked_at = CASE WHEN @head_moved = 1 THEN excluded.merge_state_checked_at ELSE COALESCE(excluded.merge_state_checked_at, merge_state_checked_at) END,
      failing_checks         = CASE WHEN @head_moved = 1 THEN NULL ELSE failing_checks END
  `,
  ).run({
    mergeable: null,
    merge_state: null,
    merge_state_checked_at: null,
    ...pr,
    head_moved: headMoved ? 1 : 0,
  });
  if (headMoved && existing) recordMergeStateResetAudit(existing);
  return db
    .prepare<{ pr_url: string }>(
      `
    SELECT * FROM pull_requests WHERE pr_url = @pr_url
  `,
    )
    .get({ pr_url: pr.pr_url }) as PullRequestRow;
}

export function setReviewSessionId(
  prNumber: number,
  repo: string,
  reviewSessionId: string,
): void {
  db.prepare<{ pr_number: number; repo: string; review_session_id: string }>(
    `
    UPDATE pull_requests
    SET review_session_id = @review_session_id
    WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({ pr_number: prNumber, repo, review_session_id: reviewSessionId });
}

export function incrementReviewIteration(
  prNumber: number,
  repo: string,
): number {
  db.prepare<{ pr_number: number; repo: string }>(
    `
    UPDATE pull_requests
    SET review_iteration = review_iteration + 1
    WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({ pr_number: prNumber, repo });
  const row = db
    .prepare<{ pr_number: number; repo: string }>(
      `
    SELECT review_iteration FROM pull_requests WHERE pr_number = @pr_number AND repo = @repo
  `,
    )
    .get({ pr_number: prNumber, repo }) as
    | { review_iteration: number }
    | undefined;
  return row?.review_iteration ?? 1;
}

export function setLastReviewedSha(
  prNumber: number,
  repo: string,
  sha: string | null,
): void {
  db.prepare<{
    pr_number: number;
    repo: string;
    last_reviewed_sha: string | null;
  }>(
    `
    UPDATE pull_requests
    SET last_reviewed_sha = @last_reviewed_sha
    WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({ pr_number: prNumber, repo, last_reviewed_sha: sha });
}

export function setLastSignalledHeadSha(
  prNumber: number,
  repo: string,
  sha: string | null,
): void {
  db.prepare<{
    pr_number: number;
    repo: string;
    last_signalled_head_sha: string | null;
  }>(
    `
    UPDATE pull_requests
    SET last_signalled_head_sha = @last_signalled_head_sha
    WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({ pr_number: prNumber, repo, last_signalled_head_sha: sha });
}

export function setHeadSha(
  prNumber: number,
  repo: string,
  sha: string | null,
): void {
  const now = new Date().toISOString();
  const before = getPRByNumber(prNumber, repo);
  const headMoved = !!sha && !!before && before.head_sha !== sha;
  db.prepare<{
    pr_number: number;
    repo: string;
    head_sha: string | null;
    updated_at: string;
    reset: number;
  }>(
    `
    UPDATE pull_requests
    SET head_sha = @head_sha, stalled_pr_retry_count = 0,
        mergeable = CASE WHEN @reset = 1 THEN NULL ELSE mergeable END,
        merge_state = CASE WHEN @reset = 1 THEN NULL ELSE merge_state END,
        merge_state_checked_at = CASE WHEN @reset = 1 THEN NULL ELSE merge_state_checked_at END,
        failing_checks = CASE WHEN @reset = 1 THEN NULL ELSE failing_checks END,
        updated_at = @updated_at, synced_at = @updated_at
    WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({
    pr_number: prNumber,
    repo,
    head_sha: sha,
    updated_at: now,
    reset: headMoved ? 1 : 0,
  });
  if (headMoved && before) recordMergeStateResetAudit(before);
}

function recordMergeStateResetAudit(before: PullRequestRow): void {
  if (before.merge_state === null && before.mergeable === null) return;
  recordEvent({
    event_type: 'pr_merge_state_changed',
    actor_type: 'system',
    task_id: before.task_id ?? null,
    payload: {
      pr_number: before.pr_number,
      repo: before.repo,
      from_mergeable: before.mergeable,
      to_mergeable: null,
      from_merge_state: before.merge_state,
      to_merge_state: null,
    },
  });
}

export function incrementStalledPRRetryCount(
  prNumber: number,
  repo: string,
): number {
  db.prepare<{ pr_number: number; repo: string }>(
    `UPDATE pull_requests SET stalled_pr_retry_count = stalled_pr_retry_count + 1 WHERE pr_number = @pr_number AND repo = @repo`,
  ).run({ pr_number: prNumber, repo });
  return getPRByNumber(prNumber, repo)?.stalled_pr_retry_count ?? 0;
}

/**
 * Marks (or clears) whether the current stalled_pr_retry_count's most recent
 * escalation (of a kind that may plausibly trace back to a broken base
 * branch — see BASE_ATTRIBUTABLE_ESCALATION_KINDS in StalledPRReconciler)
 * is a base-recovery-escape candidate — the sole scoping signal the
 * base-recovery reset in StalledPRReconciler consults (alongside its own
 * recovery-time base-health history check) before restoring this PR's
 * budget, so recovery never resets an unrelated PR's counter.
 */
export function setStalledRetryBaseExhausted(
  prNumber: number,
  repo: string,
  value: boolean,
): void {
  db.prepare<{ pr_number: number; repo: string; value: number }>(
    `UPDATE pull_requests SET stalled_retry_base_exhausted = @value WHERE pr_number = @pr_number AND repo = @repo`,
  ).run({ pr_number: prNumber, repo, value: value ? 1 : 0 });
}

/**
 * Resets stalled_pr_retry_count to 0 once a PR's latest test-request run is
 * confirmed breadth-attributable (see isRunFailureBreadthAttributable),
 * for a PR whose most recent exhaustion was itself confirmed
 * base-attributable — the head_sha-change reset (setHeadSha) is this
 * counter's other, pre-existing reset trigger. Always clears
 * stalled_retry_base_exhausted alongside the count.
 */
export function resetStalledPRRetryCountForBaseRecovery(
  prNumber: number,
  repo: string,
): void {
  resetStalledPRRetryBudget(prNumber, repo);
}

/**
 * Shared reset for stalled_pr_retry_count + stalled_retry_base_exhausted —
 * used both by the base-recovery escape (resetStalledPRRetryCountForBaseRecovery)
 * and by clearTerminalPRFlags's human_unpark branch below, so an operator's
 * own recovery action restores the same budget it (or the reconciler) spent.
 */
function resetStalledPRRetryBudget(prNumber: number, repo: string): void {
  db.prepare<{ pr_number: number; repo: string }>(
    `UPDATE pull_requests SET stalled_pr_retry_count = 0, stalled_retry_base_exhausted = 0 WHERE pr_number = @pr_number AND repo = @repo`,
  ).run({ pr_number: prNumber, repo });
}

/**
 * Sets (or clears) the orthogonal reconcile_exhausted automation-exhaustion
 * flag — see PullRequestRow.reconcile_exhausted. Decoupled from
 * pause_reason: never touches the concurrent pause-reason set, so setting it
 * alongside an existing live cause never clobbers that cause, and clearing
 * it never discharges an unrelated live cause either. Stamps
 * reconcile_exhausted_set_at when setting true (nulled when clearing) —
 * StalledPRReconciler's base-recovery escape uses this as this PR's own
 * escalation timestamp.
 */
export function setReconcileExhausted(
  prNumber: number,
  repo: string,
  value: boolean,
): void {
  db.prepare<{
    pr_number: number;
    repo: string;
    value: number;
    set_at: number | null;
  }>(
    `UPDATE pull_requests SET reconcile_exhausted = @value, reconcile_exhausted_set_at = @set_at WHERE pr_number = @pr_number AND repo = @repo`,
  ).run({
    pr_number: prNumber,
    repo,
    value: value ? 1 : 0,
    set_at: value ? Date.now() : null,
  });
}

export function clearReviewSessionId(prNumber: number, repo: string): void {
  db.prepare<{ pr_number: number; repo: string }>(
    `UPDATE pull_requests SET review_session_id = NULL WHERE pr_number = @pr_number AND repo = @repo`,
  ).run({ pr_number: prNumber, repo });
}

export function setHeadBranch(
  prNumber: number,
  repo: string,
  branch: string | null,
): void {
  db.prepare<{ pr_number: number; repo: string; head_branch: string | null }>(
    `
    UPDATE pull_requests
    SET head_branch = @head_branch
    WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({ pr_number: prNumber, repo, head_branch: branch });
}

/**
 * Marks a PR as having a pending session-initiated close/reopen cycle,
 * live-detected from a `gh pr close`/`gh pr reopen` Bash command run by the
 * session itself. PRMergeWatcher uses this to defer terminalization of a
 * closed PR while the coding session is still non-terminal.
 */
export function markSessionInitiatedPRClose(
  prNumber: number,
  repo: string,
): void {
  db.prepare<{
    pr_number: number;
    repo: string;
    session_initiated_close_at: number;
  }>(
    `
    UPDATE pull_requests
    SET session_initiated_close_at = @session_initiated_close_at
    WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({
    pr_number: prNumber,
    repo,
    session_initiated_close_at: Date.now(),
  });
}

/** Clears the session-initiated close/reopen marker — called on reconcile and on terminalize. */
export function clearSessionInitiatedPRClose(
  prNumber: number,
  repo: string,
): void {
  db.prepare<{ pr_number: number; repo: string }>(
    `UPDATE pull_requests SET session_initiated_close_at = NULL WHERE pr_number = @pr_number AND repo = @repo`,
  ).run({ pr_number: prNumber, repo });
}

export function setPendingPush(
  prNumber: number,
  repo: string,
  value: 0 | 1,
): void {
  db.prepare<{ pr_number: number; repo: string; pending_push: number }>(
    `
    UPDATE pull_requests SET pending_push = @pending_push WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({ pr_number: prNumber, repo, pending_push: value });
}

/**
 * Canonical-PR resolution order, shared by getPRByTaskId and
 * getPRBySessionId: the oldest open row wins (lowest id among state='open'
 * rows); only when no row is open does the highest-id (most recent
 * terminal) row win. Never "newest wins" outright — a closed/merged PR
 * opened later must never displace a still-open earlier one.
 */
const PR_CANONICAL_ORDER_BY = `
  ORDER BY
    CASE WHEN state = 'open' THEN 0 ELSE 1 END ASC,
    CASE WHEN state = 'open' THEN id END ASC,
    CASE WHEN state != 'open' THEN id END DESC
`;

export function getPRBySessionId(sessionId: string): PullRequestRow | null {
  return db
    .prepare<{ session_id: string }>(
      `
    SELECT * FROM pull_requests WHERE session_id = @session_id
    ${PR_CANONICAL_ORDER_BY}
    LIMIT 1
  `,
    )
    .get({ session_id: sessionId }) as PullRequestRow | null;
}

/** Direct pr_url lookup — used by the canonical-PR write guard (resolveGuardedSessionPrUrl). */
function getPRByUrl(prUrl: string): PullRequestRow | null {
  return db
    .prepare<{ pr_url: string }>(
      `
    SELECT * FROM pull_requests WHERE pr_url = @pr_url
  `,
    )
    .get({ pr_url: prUrl }) as PullRequestRow | null;
}

/**
 * Resolves a PR by its review session's own id — review_session_id, set when
 * a review session is launched (see setReviewSessionId) — distinct from
 * getPRBySessionId, which matches session_id (the implementation session).
 * A review session's own AgentSession only ever holds the former, so callers
 * invoked exclusively by a review session (e.g. recordReviewVerdict) must use
 * this lookup, not getPRBySessionId.
 */
export function getPRByReviewSessionId(
  sessionId: string,
): PullRequestRow | null {
  return db
    .prepare<{ review_session_id: string }>(
      `
    SELECT * FROM pull_requests WHERE review_session_id = @review_session_id LIMIT 1
  `,
    )
    .get({ review_session_id: sessionId }) as PullRequestRow | null;
}

function getPRByTaskId(taskId: string): PullRequestRow | null {
  return db
    .prepare<{ task_id: string }>(
      `
    SELECT * FROM pull_requests WHERE task_id = @task_id
    ${PR_CANONICAL_ORDER_BY}
    LIMIT 1
  `,
    )
    .get({ task_id: taskId }) as PullRequestRow | null;
}

export const getPRByNotionTaskId = getPRByTaskId;

// A PR row's identity/provenance fields are set once at creation and never
// mutate afterward; everything else (state, review/merge/CI status, pause
// reason, etc.) has no per-field historical record until the sibling
// point-in-time instrumentation task lands — see module header.
const PR_STATIC_FIELDS = new Set<keyof PullRequestRow>([
  'id',
  'pr_number',
  'pr_url',
  'task_id',
  'session_id',
  'repo',
  'head_branch',
  'base_branch',
  'created_at',
  'node_id',
]);

const PR_UNRECONSTRUCTABLE_REASON =
  'pull_requests.* mutable fields (state, review/merge/CI status, pause reason, etc.) have no historical record until the point-in-time instrumentation task lands — cannot answer "what was this PR\'s state at T", only "what is it now"';

export type PRAsOf = {
  [K in keyof PullRequestRow]: PullRequestRow[K] | Unreconstructable;
};

/**
 * Point-in-time read of the most recent PR for a task, as of `asOf`. Only
 * the static identity fields (see PR_STATIC_FIELDS) come back with real
 * values; every mutable field is an Unreconstructable marker — see module
 * header. Returns undefined both when no PR exists for the task and when the
 * PR wasn't created yet as of `asOf`.
 */
export function getPRAsOf(taskId: string, asOf: string): PRAsOf | undefined {
  const current = getPRByNotionTaskId(taskId);
  if (!current) return undefined;
  const asOfMs = Date.parse(asOf);
  if (current.created_at && Date.parse(current.created_at) > asOfMs) {
    return undefined;
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(current) as (keyof PullRequestRow)[]) {
    result[key] = PR_STATIC_FIELDS.has(key)
      ? current[key]
      : unreconstructable(PR_UNRECONSTRUCTABLE_REASON);
  }
  return result as PRAsOf;
}

/**
 * Returns the most recent merged PR for a task, or null if none exists.
 * Used by AutoLauncher to skip tasks whose PR was already merged but whose
 * Notion status wasn't updated (e.g. the merge-handler fired silently).
 */
export function getMergedPRForTask(taskId: string): PullRequestRow | null {
  return db
    .prepare<{
      task_id: string;
    }>(
      `SELECT * FROM pull_requests WHERE task_id = @task_id AND state = 'merged' ORDER BY pr_number DESC LIMIT 1`,
    )
    .get({ task_id: taskId }) as PullRequestRow | null;
}

/**
 * Default cap on terminal (merged/closed) rows returned by getPRs. Open rows
 * are never subject to this cap — the request-scoped stale-open reconciliation
 * in routes/prs.ts is the only repair path for escalated state='open' rows,
 * so every open row must always be visible to it.
 */
const PR_LIST_TERMINAL_LIMIT = 50;

/**
 * Returns all open PRs for a repo plus the most recently updated terminal
 * (merged/closed) PRs, capped at `terminalLimit`. Unlike a flat "most recent
 * N overall" query, this guarantees every open row is present regardless of
 * how many terminal rows the project has accumulated.
 */
export function getPRs(
  repo: string,
  terminalLimit: number = PR_LIST_TERMINAL_LIMIT,
): PullRequestRow[] {
  const openRows = db
    .prepare<{ repo: string }>(
      `
    SELECT * FROM pull_requests WHERE repo = @repo AND state = 'open' ORDER BY pr_number DESC
  `,
    )
    .all({ repo }) as PullRequestRow[];
  const terminalRows = db
    .prepare<{ repo: string; limit: number }>(
      `
    SELECT * FROM pull_requests WHERE repo = @repo AND state != 'open'
    ORDER BY updated_at DESC LIMIT @limit
  `,
    )
    .all({ repo, limit: terminalLimit }) as PullRequestRow[];
  return [...openRows, ...terminalRows].sort(
    (a, b) => b.pr_number - a.pr_number,
  );
}

export function getPRByNumber(
  prNumber: number,
  repo: string,
): PullRequestRow | null {
  return db
    .prepare<{ pr_number: number; repo: string }>(
      `
    SELECT * FROM pull_requests WHERE pr_number = @pr_number AND repo = @repo
  `,
    )
    .get({ pr_number: prNumber, repo }) as PullRequestRow | null;
}

/**
 * Persist a JSON-encoded review result for a PR. Valid verdict values are:
 * 'approved' | 'needs_changes' | 'incomplete' | 'error' | 'verify_failed' | 'autofix_failed'
 * Gate failure verdicts (verify_failed, autofix_failed) are set by ReviewOrchestrator
 * before any review session is spawned and do not consume a review iteration.
 */
export function setPRReviewResult(
  prNumber: number,
  repo: string,
  result: string,
): void {
  const before = getPRByNumber(prNumber, repo);
  db.prepare<{
    pr_number: number;
    repo: string;
    review_result: string;
    review_at: string;
  }>(
    `
    UPDATE pull_requests
    SET review_result = @review_result, review_at = @review_at
    WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({
    pr_number: prNumber,
    repo,
    review_result: result,
    review_at: new Date().toISOString(),
  });
  if (before && before.review_result !== result) {
    recordEvent({
      event_type: 'pr_review_result_changed',
      actor_type: 'system',
      task_id: before.task_id ?? null,
      payload: {
        pr_number: prNumber,
        repo,
        from: before.review_result,
        to: result,
      },
    });
  }
}

/**
 * Persist a PR's latest depth-review verdict — the second, post-conformance
 * review pass (see ReviewOrchestrator.dispatchDepthReview). Distinct from
 * setPRReviewResult, which writes pull_requests.review_result (the
 * conformance verdict only); this table is never read or written by that
 * path. Upserted on (pr_number, repo) — a re-run overwrites the prior row.
 */
export function upsertDepthReviewVerdict(row: NewDepthReviewVerdictRow): void {
  db.prepare<
    NewDepthReviewVerdictRow & { recorded_at: string; route_count: number }
  >(
    `
    INSERT INTO depth_review_verdicts
      (pr_number, repo, head_sha, verdict, dimensions, summary, depth_session_id, recorded_at, route_count)
    VALUES
      (@pr_number, @repo, @head_sha, @verdict, @dimensions, @summary, @depth_session_id, @recorded_at, @route_count)
    ON CONFLICT(pr_number, repo) DO UPDATE SET
      head_sha = excluded.head_sha,
      verdict = excluded.verdict,
      dimensions = excluded.dimensions,
      summary = excluded.summary,
      depth_session_id = excluded.depth_session_id,
      recorded_at = excluded.recorded_at,
      route_count = excluded.route_count
  `,
  ).run({
    ...row,
    recorded_at: new Date().toISOString(),
    route_count: row.route_count ?? 0,
  });
}

/** Read the latest depth-review verdict for a PR, if any depth pass has completed. */
export function getDepthReviewVerdict(
  prNumber: number,
  repo: string,
): DepthReviewVerdictRow | null {
  return db
    .prepare<{ pr_number: number; repo: string }>(
      `
    SELECT * FROM depth_review_verdicts WHERE pr_number = @pr_number AND repo = @repo
  `,
    )
    .get({ pr_number: prNumber, repo }) as DepthReviewVerdictRow | null;
}

/**
 * Thrown by linkPRToPRIntent when the approved ops.prIntent named by
 * `intentId` already authorized a different PR — one approved PR-intent
 * authorizes exactly one PR (fire-once); re-use against a second PR is
 * rejected rather than silently re-pointed.
 */
export class PRIntentAlreadyConsumedError extends Error {
  constructor(intentId: string, prNumber: number, repo: string) {
    super(
      `PR-intent "${intentId}" already authorized PR #${prNumber} in ${repo} — ` +
        'an approved ops.prIntent authorizes exactly one PR.',
    );
    this.name = 'PRIntentAlreadyConsumedError';
  }
}

/**
 * Links a PR to the approved ops.prIntent it was opened for — the Ops
 * fire-once consumption point PRReviewService's getPRIntentForPR reads at
 * review time. Idempotent for the same (prNumber, repo): re-linking the same
 * PR to the same intent is a no-op write. Rejects with
 * PRIntentAlreadyConsumedError when `intentId` is already linked to a
 * *different* PR row.
 */
export function linkPRToPRIntent(
  prNumber: number,
  repo: string,
  intentId: string,
): void {
  const existing = db
    .prepare<{
      intent_id: string;
    }>(
      `SELECT pr_number, repo FROM pull_requests WHERE pr_intent_id = @intent_id`,
    )
    .get({ intent_id: intentId }) as
    | { pr_number: number; repo: string }
    | undefined;
  if (existing && (existing.pr_number !== prNumber || existing.repo !== repo)) {
    throw new PRIntentAlreadyConsumedError(
      intentId,
      existing.pr_number,
      existing.repo,
    );
  }
  db.prepare<{ pr_number: number; repo: string; intent_id: string }>(
    `UPDATE pull_requests SET pr_intent_id = @intent_id WHERE pr_number = @pr_number AND repo = @repo`,
  ).run({ pr_number: prNumber, repo, intent_id: intentId });
}

export function isPRIntentConsumed(intentId: string): boolean {
  return (
    db
      .prepare<{
        intent_id: string;
      }>(`SELECT 1 FROM pull_requests WHERE pr_intent_id = @intent_id LIMIT 1`)
      .get({ intent_id: intentId }) !== undefined
  );
}

/**
 * Resolves the approved ops.prIntent a PR was linked to at open time (see
 * linkPRToPRIntent), or null for a PR with no linked PR-intent — every
 * non-Ops PR, or an Ops PR reviewed before the linking sibling mechanism
 * runs. PRReviewService uses this to build the Ops rubric's "changed files"
 * dimension against the approved declaration instead of a task-body section.
 */
export function getPRIntentForPR(
  prNumber: number,
  repo: string,
): StagedIntentRow | null {
  const pr = getPRByNumber(prNumber, repo);
  if (!pr?.pr_intent_id) return null;
  return getStagedIntent(pr.pr_intent_id) ?? null;
}

export function updatePRDraftStatus(
  prNumber: number,
  repo: string,
  draft: number,
): void {
  db.prepare<{ pr_number: number; repo: string; draft: number }>(
    `
    UPDATE pull_requests SET draft = @draft WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({ pr_number: prNumber, repo, draft });
}

export function updatePRState(
  prNumber: number,
  repo: string,
  state: string,
): void {
  const before = getPRByNumber(prNumber, repo);
  db.prepare<{ pr_number: number; repo: string; state: string }>(
    `
    UPDATE pull_requests SET state = @state WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({ pr_number: prNumber, repo, state });
  if (before && before.state !== state) {
    recordEvent({
      event_type: 'pr_state_changed',
      actor_type: 'system',
      task_id: before.task_id ?? null,
      payload: { pr_number: prNumber, repo, from: before.state, to: state },
    });
  }
}

export function setPreReviewStage(
  prNumber: number,
  repo: string,
  stage: string | null,
): void {
  db.prepare<{ pr_number: number; repo: string; stage: string | null }>(
    `UPDATE pull_requests SET pre_review_stage = @stage WHERE pr_number = @pr_number AND repo = @repo`,
  ).run({ pr_number: prNumber, repo, stage });
}

export function deletePR(prNumber: number, repo: string): boolean {
  const result = db
    .prepare<{ pr_number: number; repo: string }>(
      `
    DELETE FROM pull_requests WHERE pr_number = @pr_number AND repo = @repo
  `,
    )
    .run({ pr_number: prNumber, repo });
  return result.changes > 0;
}

// ─── branch → session linkage ───────────────────────────────────────────────

export interface SessionBranchMatch {
  session_id: string;
  task_id: string | null;
}

/**
 * Attempt to derive a session from a PR's head_branch by re-deriving the
 * branch name each candidate session would have produced (via
 * deriveBranchSlug, the same function SessionManager.start/respawnSession use
 * to actually create the branch) and matching it against headBranch.
 *
 * sessions.worktree_path cannot be used for this — it is always
 * `<projectDir>/.claude/worktrees/<sessionId>`, keyed purely by the session's
 * UUID with no branch-name component, so a LIKE match against it can never
 * succeed for a real branch name. task_name (the task title captured at
 * session start) plus task_id is the only durable record of what branch a
 * session's worktree was created on — so recompute it rather than storing it
 * redundantly.
 *
 * Both the current (task-id-suffixed) and legacy (title-only) derivations are
 * checked per candidate, matching resolveResumeBranchSlug's fallback for
 * branches created before the task-id suffix landed. Returns the match when
 * exactly one session matches. Logs a warning and returns null for zero or
 * multiple matches.
 */
export function lookupSessionByBranch(
  headBranch: string,
): SessionBranchMatch | null {
  const rows: SessionBranchMatch[] = [];

  const primaryMatches = db
    .prepare(
      `SELECT session_id, task_id FROM sessions WHERE feature_branch = ?`,
    )
    .all(headBranch) as Array<{ session_id: string; task_id: string | null }>;
  for (const m of primaryMatches) {
    rows.push({ session_id: m.session_id, task_id: m.task_id });
  }

  if (rows.length === 0) {
    // Legacy rows predating the feature_branch column — fall back to
    // re-deriving both the current and pre-task-id-suffix names, over the
    // much smaller set of rows that never got a feature_branch recorded.
    const legacyCandidates = db
      .prepare(
        `SELECT session_id, task_id, task_name FROM sessions
         WHERE feature_branch IS NULL AND task_name IS NOT NULL`,
      )
      .all() as Array<{
      session_id: string;
      task_id: string | null;
      task_name: string;
    }>;
    for (const c of legacyCandidates) {
      const current = deriveBranchSlug(c.task_name, c.task_id);
      const legacy = deriveBranchSlug(c.task_name, null);
      if (headBranch === current || headBranch === legacy) {
        rows.push({ session_id: c.session_id, task_id: c.task_id });
      }
    }
  }

  if (rows.length === 1) {
    return rows[0];
  }
  if (rows.length === 0) {
    logger.warn(
      `[lookupSessionByBranch] no session found for branch "${headBranch}"`,
    );
  } else {
    const ids = rows.map((r) => r.session_id.slice(0, 8)).join(', ');
    logger.warn(
      `[lookupSessionByBranch] ambiguous: ${rows.length} sessions match branch "${headBranch}" (${ids}) — leaving session_id null`,
    );
  }
  return null;
}

/**
 * Link a previously-orphaned PR row (task_id/session_id null) to a task and
 * session re-derived from its head_branch. Used by StalledPRReconciler to
 * recover PRs that PRBootSweep inserted with no session match.
 */
export function linkPRTaskAndSession(
  prNumber: number,
  repo: string,
  taskId: string,
  sessionId: string | null,
): void {
  db.prepare<{
    task_id: string;
    session_id: string | null;
    pr_number: number;
    repo: string;
  }>(
    `UPDATE pull_requests SET task_id = @task_id, session_id = COALESCE(@session_id, session_id)
     WHERE pr_number = @pr_number AND repo = @repo`,
  ).run({ task_id: taskId, session_id: sessionId, pr_number: prNumber, repo });
}

/**
 * Unconditionally re-point a PR row at a freshly-spawned session — unlike
 * linkPRTaskAndSession's COALESCE, this overwrites an existing session_id.
 * Used when a PR's prior implementing session concluded (done/error/killed)
 * and a fresh session was spawned to continue the work on the PR's existing
 * branch — see the "never reopen a terminal session" ruling.
 */
export function setPRSessionId(
  prNumber: number,
  repo: string,
  sessionId: string,
): void {
  db.prepare<{ session_id: string; pr_number: number; repo: string }>(
    `UPDATE pull_requests SET session_id = @session_id
     WHERE pr_number = @pr_number AND repo = @repo`,
  ).run({ session_id: sessionId, pr_number: prNumber, repo });
}

// ─── settings ────────────────────────────────────────────────────────────────

export function getSetting(key: string): string | undefined {
  const row = db
    .prepare<{ key: string }>(`SELECT value FROM settings WHERE key = @key`)
    .get({ key }) as { value: string } | undefined;
  return row?.value;
}

export function setSetting(key: string, value: string): void {
  db.prepare<{ key: string; value: string }>(
    `
    INSERT INTO settings (key, value) VALUES (@key, @value)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `,
  ).run({ key, value });
}

export function getAllSettings(): Record<string, string> {
  const rows = db.prepare(`SELECT key, value FROM settings`).all() as {
    key: string;
    value: string;
  }[];
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

// ─── session_audits ──────────────────────────────────────────────────────────

export interface SessionAuditRow {
  id: number;
  session_id: string;
  pr_opened: number;
  pr_targets: string | null;
  task_status: string | null;
  violations: string;
  spec_mismatch: string | null;
  audited_at: string;
}

export function insertSessionAudit(row: Omit<SessionAuditRow, 'id'>): void {
  db.prepare<Omit<SessionAuditRow, 'id'>>(
    `
    INSERT INTO session_audits
      (session_id, pr_opened, pr_targets, task_status, violations, spec_mismatch, audited_at)
    VALUES
      (@session_id, @pr_opened, @pr_targets, @task_status, @violations, @spec_mismatch, @audited_at)
  `,
  ).run(row);
}

export function updateMergeState(
  prNumber: number,
  repo: string,
  mergeable: number | null,
  mergeState: string | null,
  failingChecks: string[] | null = null,
): void {
  const failingChecksJson =
    failingChecks && failingChecks.length > 0
      ? JSON.stringify(failingChecks)
      : null;
  const now = new Date().toISOString();
  const before = getPRByNumber(prNumber, repo);
  db.prepare<{
    pr_number: number;
    repo: string;
    mergeable: number | null;
    merge_state: string | null;
    checked_at: string;
    failing_checks: string | null;
  }>(
    `
    UPDATE pull_requests
    SET mergeable = @mergeable,
        merge_state = @merge_state,
        merge_state_checked_at = @checked_at,
        failing_checks = @failing_checks,
        updated_at = @checked_at,
        synced_at = @checked_at
    WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({
    pr_number: prNumber,
    repo,
    mergeable,
    merge_state: mergeState,
    checked_at: now,
    failing_checks: failingChecksJson,
  });
  if (
    before &&
    (before.mergeable !== mergeable || before.merge_state !== mergeState)
  ) {
    recordEvent({
      event_type: 'pr_merge_state_changed',
      actor_type: 'system',
      task_id: before.task_id ?? null,
      payload: {
        pr_number: prNumber,
        repo,
        from_mergeable: before.mergeable,
        to_mergeable: mergeable,
        from_merge_state: before.merge_state,
        to_merge_state: mergeState,
      },
    });
  }
}

/**
 * Reset the review counter and clear any pause_reason on a PR row. Called from
 * the re-review pathway in routes/prs.ts; clearing pause_reason here is what
 * lets the stuck-session resume mechanism unblock auto-launch and auto-merge
 * via the same call that resets the iteration counter.
 *
 * Routes the pause_reason clear through setPauseReason rather than a raw
 * UPDATE so the clear is audited (pr_pause_reason_changed) at this write
 * path instead of needing a bespoke recordEvent call at every caller.
 */
export function resetReviewIteration(prNumber: number, repo: string): void {
  db.prepare<{ pr_number: number; repo: string }>(
    `
    UPDATE pull_requests
    SET review_iteration = 0
    WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({ pr_number: prNumber, repo });
  setPauseReason(prNumber, repo, null);
}

export function setCiRemediationAttemptedSha(
  prNumber: number,
  repo: string,
  sha: string | null,
): void {
  db.prepare(
    `UPDATE pull_requests SET ci_remediation_attempted_sha = ? WHERE pr_number = ? AND repo = ?`,
  ).run(sha, prNumber, repo);
}

export function incrementFlakeRecoveryAttempts(
  prNumber: number,
  repo: string,
): void {
  db.prepare(
    `UPDATE pull_requests SET flake_recovery_attempts = flake_recovery_attempts + 1 WHERE pr_number = ? AND repo = ?`,
  ).run(prNumber, repo);
}

/**
 * Resets flake_recovery_attempts to 0 — called both on a passing verified-
 * flaky re-run (the original trigger) and, per the base-attributable-
 * failures exemption, once the project's base branch recovers for a PR
 * whose most recent exhaustion was itself base-attributable. Always clears
 * flake_recovery_base_exhausted alongside the count — a reset counter can
 * never legitimately be marked "exhausted for a base reason" a moment later.
 */
export function resetFlakeRecoveryAttempts(
  prNumber: number,
  repo: string,
): void {
  db.prepare(
    `UPDATE pull_requests SET flake_recovery_attempts = 0, flake_recovery_base_exhausted = 0 WHERE pr_number = ? AND repo = ?`,
  ).run(prNumber, repo);
}

export function setConflictNudgeSha(
  prNumber: number,
  repo: string,
  sha: string,
): void {
  db.prepare(
    `UPDATE pull_requests SET conflict_nudge_sha = ? WHERE pr_number = ? AND repo = ?`,
  ).run(sha, prNumber, repo);
}

/**
 * Set-once marker for corporate-mode reviewer auto-assignment: stamped after
 * requestReviewers fires (success or failure) so the ~5s merge poll never
 * re-requests reviewers for the same PR. COALESCE preserves the first-set
 * timestamp on repeat calls.
 */
export function markReviewerRequested(prNumber: number, repo: string): void {
  db.prepare<{ pr_number: number; repo: string; now: number }>(
    `UPDATE pull_requests SET reviewer_requested_at = COALESCE(reviewer_requested_at, @now) WHERE pr_number = @pr_number AND repo = @repo`,
  ).run({ pr_number: prNumber, repo, now: Date.now() });
}

/**
 * Source-scoped replace-or-add: a write from a source with no live entry
 * adds a new concurrent entry alongside any other sources' live entries; a
 * second write from the same source replaces only that source's own entry.
 * Passing reason=null clears the entire concurrent set (used by terminal PR
 * transitions), not just one source's entry.
 */
export function setPauseReason(
  prNumber: number,
  repo: string,
  reason: PauseReason | null,
  detail?: string,
): void {
  const before = getPRByNumber(prNumber, repo);
  let serialized: string | null;
  if (reason === null) {
    serialized = null;
  } else {
    const newEntry: PauseReasonStruct = {
      ...pauseReasonFromCanonical(reason, detail),
      set_at: Date.now(),
    };
    const nextSet = parsePauseReasonSet(before?.pause_reason ?? null).filter(
      (entry) => entry.source !== newEntry.source,
    );
    nextSet.push(newEntry);
    serialized = serializePauseReasonSet(nextSet);
  }
  db.prepare<{
    pr_number: number;
    repo: string;
    pause_reason: string | null;
    pause_reason_set_at: number | null;
  }>(
    `
    UPDATE pull_requests
    SET pause_reason = @pause_reason,
        pause_reason_set_at = @pause_reason_set_at
    WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({
    pr_number: prNumber,
    repo,
    pause_reason: serialized,
    pause_reason_set_at: reason !== null ? Date.now() : null,
  });
  if (before && before.pause_reason !== serialized) {
    recordEvent({
      event_type: 'pr_pause_reason_changed',
      actor_type: 'system',
      task_id: before.task_id ?? null,
      payload: {
        pr_number: prNumber,
        repo,
        from: before.pause_reason,
        to: serialized,
      },
    });
  }
}

/**
 * Removes a single entry from the concurrent pause-reason set by reason,
 * leaving every other live entry — including its set_at — byte-identical.
 * Unlike setPauseReason, this matches on reason rather than source, and
 * never re-stamps set_at on a surviving entry (which would silently
 * re-order severity ties elsewhere). See clearDepthReviewHoldAndRemerge in
 * ReviewOrchestrator.ts, the motivating caller: a passing depth review must
 * clear only depth_review_pending, not whichever entry parsePauseReason's
 * severity-ranked resolver happens to surface.
 */
export function clearPauseReasonEntry(
  prNumber: number,
  repo: string,
  reason: PauseReason,
): void {
  const before = getPRByNumber(prNumber, repo);
  const nextSet = parsePauseReasonSet(before?.pause_reason ?? null).filter(
    (entry) => entry.reason !== reason,
  );
  const serialized =
    nextSet.length > 0 ? serializePauseReasonSet(nextSet) : null;
  db.prepare<{
    pr_number: number;
    repo: string;
    pause_reason: string | null;
    pause_reason_set_at: number | null;
  }>(
    `
    UPDATE pull_requests
    SET pause_reason = @pause_reason,
        pause_reason_set_at = @pause_reason_set_at
    WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({
    pr_number: prNumber,
    repo,
    pause_reason: serialized,
    pause_reason_set_at:
      serialized !== null ? (before?.pause_reason_set_at ?? null) : null,
  });
  if (before && before.pause_reason !== serialized) {
    recordEvent({
      event_type: 'pr_pause_reason_changed',
      actor_type: 'system',
      task_id: before.task_id ?? null,
      payload: {
        pr_number: prNumber,
        repo,
        from: before.pause_reason,
        to: serialized,
      },
    });
  }
}

/**
 * Signals that may trigger clearTerminalPRFlags. Only a subset of these are
 * trusted to clear a live reconcile_exhausted escalation — see
 * RECONCILE_EXHAUSTED_CLEAR_ALLOWED_TRIGGERS below.
 */
export type ClearTerminalPRFlagsTrigger =
  | 'merged'
  | 'closed'
  | 'head_sha_advance'
  | 'human_unpark'
  | 'review_verdict'
  | 'session_reconciled'
  | 'base_recovery';

/**
 * Triggers that are allowed to clear a live reconcile_exhausted escalation:
 * a genuine terminal transition (merged/closed), a head_sha advance (a fix
 * was actually pushed — the load-bearing signal), an explicit human
 * unpark/recovery action, a session-initiated-close reconcile (the PR was
 * never really abandoned — the close was the session's own churn), or a
 * confirmed base-branch recovery (StalledPRReconciler's own trusted signal —
 * see resetStalledPRRetryCountForBaseRecovery — first-
 * class here rather than an inline setPauseReason(null) special case in the
 * reconciler). A bare automated 'review_verdict' is deliberately excluded:
 * an approved verdict does not guarantee the PR is mergeable, and clearing
 * reconcile_exhausted on verdict alone re-creates the open+no-pause+no-session
 * limbo the escalation exists to prevent.
 */
const RECONCILE_EXHAUSTED_CLEAR_ALLOWED_TRIGGERS: ReadonlySet<ClearTerminalPRFlagsTrigger> =
  new Set([
    'merged',
    'closed',
    'head_sha_advance',
    'human_unpark',
    'session_reconciled',
    'base_recovery',
  ]);

/**
 * Canonical reasons that only ReviewOrchestrator's own depth-review dispatch
 * is entitled to discharge (see ReviewOrchestrator.clearDepthReviewHoldAndRemerge,
 * which only clears once a fresh depth pass has actually produced that
 * outcome). A bare conformance-approved verdict must never silently drop
 * these — see clearTerminalPRFlags's 'review_verdict' trigger below.
 */
const DEPTH_REVIEW_HOLD_REASONS: ReadonlySet<CanonicalPauseReason> = new Set([
  'depth_review_pending',
  'depth_review_escalation',
]);

/**
 * Scoped clear used by clearTerminalPRFlags's 'review_verdict' trigger: drops
 * every 'review'-source entry EXCEPT a live depth-review hold, and leaves
 * every other source's entry untouched entirely. Mirrors the source-scoped
 * replace-or-add path setPauseReason already uses for non-null writes — a
 * bare conformance re-approval clears its own prior review-cycle flags
 * (review_failed, max_reviews, ...) without ever wiping an unrelated
 * source's hold, or a depth-review hold that hasn't yet been re-verified by
 * a fresh depth pass (see PRMergeWatcher.handlePushDetected /
 * ReviewOrchestrator.dispatchDepthReview).
 */
function clearPauseReasonsExceptDepthHold(
  prNumber: number,
  repo: string,
  clearsEntry: (entry: PauseReasonStruct) => boolean,
): void {
  const before = getPRByNumber(prNumber, repo);
  const preserved = parsePauseReasonSet(before?.pause_reason ?? null).filter(
    (entry) =>
      !clearsEntry(entry) || DEPTH_REVIEW_HOLD_REASONS.has(entry.reason),
  );
  const serialized = preserved.length
    ? serializePauseReasonSet(preserved)
    : null;
  db.prepare<{
    pr_number: number;
    repo: string;
    pause_reason: string | null;
    pause_reason_set_at: number | null;
  }>(
    `
    UPDATE pull_requests
    SET pause_reason = @pause_reason,
        pause_reason_set_at = @pause_reason_set_at
    WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({
    pr_number: prNumber,
    repo,
    pause_reason: serialized,
    pause_reason_set_at: serialized ? Date.now() : null,
  });
  if (before && before.pause_reason !== serialized) {
    recordEvent({
      event_type: 'pr_pause_reason_changed',
      actor_type: 'system',
      task_id: before.task_id ?? null,
      payload: {
        pr_number: prNumber,
        repo,
        from: before.pause_reason,
        to: serialized,
      },
    });
  }
}

/**
 * Clears pause_reason (the full concurrent set) and pre_review_stage on
 * terminal PR transitions (merged, closed, or approved verdict). Composes
 * the existing setters so that pause_reason_set_at is also nulled correctly.
 * Re-nulling already-null fields is a no-op in SQLite and is safe.
 *
 * Independently, when the PR has a live reconcile_exhausted escalation,
 * clearing that flag is gated on `trigger` — see
 * RECONCILE_EXHAUSTED_CLEAR_ALLOWED_TRIGGERS. That gating never blocks the
 * pause_reason/pre_review_stage clear above: reconcile_exhausted is
 * orthogonal, and an untrusted trigger must still be able to discharge (or
 * record, via setPauseReason elsewhere) a live cause for the same PR.
 */
export function clearTerminalPRFlags(
  prNumber: number,
  repo: string,
  trigger: ClearTerminalPRFlagsTrigger,
): void {
  const pr = getPRByNumber(prNumber, repo);
  if (trigger === 'review_verdict') {
    clearPauseReasonsExceptDepthHold(
      prNumber,
      repo,
      (entry) => entry.source === 'review',
    );
  } else if (trigger === 'head_sha_advance') {
    // A push must not drop a depth-review hold: only the fresh depth pass on
    // the new head may discharge it, else AutoMerger merges before re-review.
    clearPauseReasonsExceptDepthHold(prNumber, repo, () => true);
  } else {
    setPauseReason(prNumber, repo, null);
  }
  setPreReviewStage(prNumber, repo, null);
  if (pr?.reconcile_exhausted) {
    if (RECONCILE_EXHAUSTED_CLEAR_ALLOWED_TRIGGERS.has(trigger)) {
      setReconcileExhausted(prNumber, repo, false);
    } else {
      logger.info(
        `[clearTerminalPRFlags] PR #${prNumber} (${repo}): leaving reconcile_exhausted set — trigger '${trigger}' is not a trusted escalation-clearing signal`,
      );
    }
  }
  // An operator's own human_unpark action must restore the retry budget that
  // caps dispatch (stalled_pr_retry_count) whenever it's actually charged —
  // independent of reconcile_exhausted, which is a separate flag that can be
  // 0 while stalled_pr_retry_count is already at the reconciler's cap (see
  // StalledPRReconciler's retryCap check). Otherwise the very next reconciler
  // tick (or the rerun this trigger accompanies) can fail and re-hit an
  // already-exhausted counter with zero new attempts, producing a
  // re-escalation loop the operator has no way out of.
  if (trigger === 'human_unpark' && (pr?.stalled_pr_retry_count ?? 0) > 0) {
    resetStalledPRRetryBudget(prNumber, repo);
  }
  recordEvent({
    event_type: 'pr_terminal_flags_cleared',
    actor_type: 'system',
    actor_id: null,
    task_id: null,
    payload: { pr_number: prNumber, repo, trigger },
  });
}

/**
 * PRs that are open, approved, mergeable=1, merge_state='clean', and have no
 * pause_reason — i.e. orphaned merge-ready rows that AutoMerger missed because
 * they were already in this state before the backend started.
 */
export function getOrphanMergeablePRs(): Array<{
  pr_number: number;
  repo: string;
}> {
  return db
    .prepare(
      `
    SELECT pr_number, repo FROM pull_requests
    WHERE state = 'open'
      AND mergeable = 1
      AND merge_state = 'clean'
      AND pause_reason IS NULL
      AND review_result IS NOT NULL
      AND json_extract(review_result, '$.verdict') = 'approved'
  `,
    )
    .all() as Array<{ pr_number: number; repo: string }>;
}

/**
 * SQL fragment matching a pause_reason column that has a live
 * 'auto_merge_failed' entry, across every storage shape the column has ever
 * held: a bare legacy string, a legacy single-struct JSON object (via the
 * top-level $.reason extract), or the current concurrent-set JSON array
 * (via json_each, restricted to array-shaped values). A sibling
 * `json_valid(x) AND <json call>` does not reliably short-circuit the json_*
 * call in SQLite, so each json_* call is individually guarded by its own
 * CASE — json_valid does NOT guard json_each from throwing on a legacy
 * object shape, whose json_each yields bare scalar members rather than
 * {reason: ...} entries.
 */
const PAUSE_REASON_HAS_AUTO_MERGE_FAILED_SQL = `
        pause_reason = 'auto_merge_failed'
        OR (CASE WHEN json_valid(pause_reason)
                 THEN json_extract(pause_reason, '$.reason') = 'auto_merge_failed'
                 ELSE 0 END)
        OR (CASE WHEN json_valid(pause_reason) AND json_type(pause_reason) = 'array'
                 THEN EXISTS (
                   SELECT 1 FROM json_each(pause_reason) je
                   WHERE json_extract(je.value, '$.reason') = 'auto_merge_failed'
                 )
                 ELSE 0 END)
`;

/**
 * PRs with a live 'auto_merge_failed' entry whose own set_at is older than
 * thresholdMs milliseconds ago. These are stale transient failures eligible
 * for automatic retry.
 *
 * Filters in JS rather than purely in SQL: pause_reason_set_at is a single
 * column shared across the whole concurrent set, so it gets refreshed by
 * *any* source's write to the PR — including one from a source other than
 * 'merge'. Comparing that shared column against the threshold would let an
 * unrelated source's activity mask a genuinely stale auto_merge_failed entry
 * indefinitely. The per-entry set_at stamped by setPauseReason is the
 * authoritative signal; the column is only a fallback for legacy rows
 * written before per-entry timestamps existed.
 */
export function getStaleAutoMergeFailedPRs(thresholdMs: number): Array<{
  pr_number: number;
  repo: string;
}> {
  const cutoff = Date.now() - thresholdMs;
  const candidates = db
    .prepare(
      `
    SELECT pr_number, repo, pause_reason, pause_reason_set_at FROM pull_requests
    WHERE state = 'open'
      AND (${PAUSE_REASON_HAS_AUTO_MERGE_FAILED_SQL})
      AND pause_reason_set_at IS NOT NULL
  `,
    )
    .all() as Array<{
    pr_number: number;
    repo: string;
    pause_reason: string | null;
    pause_reason_set_at: number | null;
  }>;

  return candidates
    .filter((row) => {
      const entry = parsePauseReasonSet(row.pause_reason).find(
        (e) => e.reason === 'auto_merge_failed',
      );
      const setAt = entry?.set_at ?? row.pause_reason_set_at;
      return setAt != null && setAt < cutoff;
    })
    .map(({ pr_number, repo }) => ({ pr_number, repo }));
}

/**
 * Open PRs that may need a catch-up conflict/rebase nudge:
 * - pause_reason='auto_merge_failed': stalled by a blocked/behind merge that
 *   may not have been notified (e.g. pre-fix pauses or failed deliveries).
 * - pause_reason IS NULL, merge_state IN ('dirty','blocked'): PRMergeWatcher
 *   recorded the conflict but the transition-gated nudge was never sent.
 * Both cases require session_id, head_sha, and that the current head_sha has
 * not already been nudged (dedup via conflict_nudge_sha).
 */
export function getConflictNudgeCandidates(): Array<{
  pr_number: number;
  repo: string;
}> {
  return db
    .prepare(
      `
    SELECT pr_number, repo FROM pull_requests
    WHERE state = 'open'
      AND session_id IS NOT NULL
      AND head_sha IS NOT NULL
      AND (conflict_nudge_sha IS NULL OR head_sha != conflict_nudge_sha)
      AND (
        ${PAUSE_REASON_HAS_AUTO_MERGE_FAILED_SQL}
        OR (pause_reason IS NULL AND merge_state IN ('dirty', 'blocked'))
      )
  `,
    )
    .all() as Array<{ pr_number: number; repo: string }>;
}

/**
 * Returns the pause_reason of the most recent PR for the given task id,
 * or null if no PR exists or the PR is not paused. Used by auto-runner
 * components to skip tasks paused by stuck_timeout (or any other reason).
 */
export function getPausedPrReasonForTask(
  taskId: string,
): PauseReasonStruct | null {
  const row = db
    .prepare<{ task_id: string }>(
      `
    SELECT pause_reason FROM pull_requests
    WHERE task_id = @task_id
      AND pause_reason IS NOT NULL
    ORDER BY pr_number DESC
    LIMIT 1
  `,
    )
    .get({ task_id: taskId }) as { pause_reason: string | null } | undefined;
  return parsePauseReason(row?.pause_reason ?? null);
}

// ─── task_pause_reasons ────────────────────────────────────────────────────────

/**
 * Persist a task-level pause reason for tasks that have no PR yet (e.g. launch_failed).
 * Replaces any existing entry for the same task_id.
 */
export function setTaskPauseReason(
  taskId: string,
  reason: PauseReason,
  detail: string,
): void {
  const serialized = serializePauseReason(
    pauseReasonFromCanonical(reason, detail || undefined),
  );
  db.prepare<{
    task_id: string;
    pause_reason: string;
    detail: string;
    set_at: number;
  }>(
    `INSERT OR REPLACE INTO task_pause_reasons (task_id, pause_reason, detail, set_at)
     VALUES (@task_id, @pause_reason, @detail, @set_at)`,
  ).run({
    task_id: taskId,
    pause_reason: serialized,
    detail,
    set_at: Date.now(),
  });
}

/** Returns the task-level pause reason struct, or null if none is set. */
export function getTaskPauseReason(taskId: string): PauseReasonStruct | null {
  const row = db
    .prepare<{
      task_id: string;
    }>(`SELECT pause_reason FROM task_pause_reasons WHERE task_id = @task_id`)
    .get({ task_id: taskId }) as { pause_reason: string } | undefined;
  return parsePauseReason(row?.pause_reason ?? null);
}

/** Clear a task-level pause reason (e.g. on successful launch). */
export function clearTaskPauseReason(taskId: string): void {
  db.prepare<{ task_id: string }>(
    `DELETE FROM task_pause_reasons WHERE task_id = @task_id`,
  ).run({ task_id: taskId });
}

/**
 * Every task-level pause reason currently on record — the milestone-attention
 * blocked/stalled detector's raw input. Task ids aren't pre-joined to a
 * milestone here (the table has no milestone column), so callers resolve
 * that via resolveMilestoneForTaskId per row, same as the staged_intent
 * milestone backfill does.
 */
export function listTaskPauseReasons(): {
  task_id: string;
  pause_reason: string;
}[] {
  return db
    .prepare(`SELECT task_id, pause_reason FROM task_pause_reasons`)
    .all() as { task_id: string; pause_reason: string }[];
}

/**
 * Bulk-deletes task_pause_reasons rows by exact task_id — the cleanup
 * sweep's write side (see milestoneResolver.ts's sweepStaleTaskPauseReasons).
 * Returns the number of rows actually removed.
 */
export function deleteTaskPauseReasonsForTaskIds(taskIds: string[]): number {
  if (taskIds.length === 0) return 0;
  const stmt = db.prepare(`DELETE FROM task_pause_reasons WHERE task_id = ?`);
  const txn = db.transaction((ids: string[]) => {
    let count = 0;
    for (const id of ids) {
      count += stmt.run(id).changes;
    }
    return count;
  });
  return txn(taskIds);
}

/**
 * Bulk-clears every task_pause_reasons row whose parsed reason matches
 * `reason` — used at boot to retire a pause reason whose producer was
 * removed (e.g. base_branch_broken, once AutoLauncher's whole-tree dispatch
 * gate was deleted) so a task doesn't stay stuck on a reason nothing can
 * ever clear again. Returns the number of rows removed.
 */
export function clearTaskPauseReasonsByReason(reason: string): number {
  const rows = db
    .prepare(`SELECT task_id, pause_reason FROM task_pause_reasons`)
    .all() as { task_id: string; pause_reason: string }[];
  const taskIds = rows
    .filter((r) => parsePauseReason(r.pause_reason)?.reason === reason)
    .map((r) => r.task_id);
  return deleteTaskPauseReasonsForTaskIds(taskIds);
}

const GROOM_ATTRIBUTABLE_PAUSE_REASONS = new Set<string>([
  'planning_terminal_blocked_members',
  'planning_terminal_no_decision',
  'planning_crashed',
]);

const SESSION_ID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * Deletes task_pause_reasons rows left by groom sessions before groom
 * writes were removed: planning_* rows whose detail names a groom session,
 * or — for crash rows that name none — whose task's most recent session is
 * a groom session. Idempotent; leaves design/ops/standard rows alone.
 */
export function clearGroomAttributedTaskPauseReasons(): number {
  const rows = db
    .prepare(`SELECT task_id, pause_reason, detail FROM task_pause_reasons`)
    .all() as {
    task_id: string;
    pause_reason: string;
    detail: string | null;
  }[];
  const typeOf = db.prepare(
    `SELECT session_type FROM sessions WHERE session_id = ?`,
  );
  const latestTypeForTask = db.prepare(
    `SELECT session_type FROM sessions WHERE task_id = ? ORDER BY started_at DESC LIMIT 1`,
  );
  const taskIds: string[] = [];
  for (const r of rows) {
    const reason = parsePauseReason(r.pause_reason)?.reason;
    if (!reason || !GROOM_ATTRIBUTABLE_PAUSE_REASONS.has(reason)) continue;
    const named = (r.detail ?? '').match(SESSION_ID_RE) ?? [];
    const namedTypes = named
      .map(
        (id) =>
          (typeOf.get(id) as { session_type: string } | undefined)
            ?.session_type,
      )
      .filter((t): t is string => !!t);
    const isGroom =
      namedTypes.length > 0
        ? namedTypes.includes('groom')
        : (
            latestTypeForTask.get(r.task_id) as
              | { session_type: string }
              | undefined
          )?.session_type === 'groom';
    if (isGroom) taskIds.push(r.task_id);
  }
  return deleteTaskPauseReasonsForTaskIds(taskIds);
}

/**
 * Clear the pause_reason on all PRs associated with a task (used when the task
 * transitions back to Ready so the next launch attempt is not blocked by a
 * stale PR-level pause such as stuck_timeout).
 *
 * Routes each row's clear through setPauseReason rather than a bulk raw
 * UPDATE so every clear is audited (pr_pause_reason_changed) at this write
 * path instead of needing a bespoke recordEvent call at the caller.
 */
export function clearPausedPrReasonForTask(taskId: string): void {
  const rows = db
    .prepare<{
      task_id: string;
    }>(
      `SELECT pr_number, repo FROM pull_requests WHERE task_id = @task_id AND pause_reason IS NOT NULL`,
    )
    .all({ task_id: taskId }) as Array<{ pr_number: number; repo: string }>;
  for (const row of rows) {
    setPauseReason(row.pr_number, row.repo, null);
  }
}

/**
 * Approved + open PRs that are eligible to be auto-merged. Excludes PRs paused
 * via any pause_reason (e.g. stuck_timeout) so the Auto-merger skips tasks that
 * a human needs to look at first — see AC under "Stuck session timer".
 */
/**
 * PRs whose latest review verdict is approved but that are still marked
 * draft in our DB — the recovery set for a markPRReady call that failed
 * (e.g. a rate-limit 403) and never got retried inline. Independent of
 * pause_reason: a draft PR can't merge regardless, so this doesn't need to
 * exclude paused rows the way getApprovedOpenPRs does.
 */
export function getApprovedDraftPRs(): PullRequestRow[] {
  return db
    .prepare(
      `
    SELECT * FROM pull_requests
    WHERE state = 'open'
      AND draft = 1
      AND json_extract(review_result, '$.verdict') = 'approved'
  `,
    )
    .all() as PullRequestRow[];
}

export function getApprovedOpenPRs(): PullRequestRow[] {
  return db
    .prepare(
      `
    SELECT * FROM pull_requests
    WHERE state = 'open'
      AND json_extract(review_result, '$.verdict') = 'approved'
      AND pause_reason IS NULL
      AND (human_merge_only IS NULL OR human_merge_only = 0)
  `,
    )
    .all() as PullRequestRow[];
}

/**
 * Merge-queue source set: approved open PRs whose pause (if any) is
 * non-blocking. Unlike getApprovedOpenPRs, an advisory-only pause
 * (blocks_merge:false) does not drop the PR out of the queue.
 */
export function getMergeQueueCandidatePRs(): PullRequestRow[] {
  const rows = db
    .prepare(
      `
    SELECT * FROM pull_requests
    WHERE state = 'open'
      AND json_extract(review_result, '$.verdict') = 'approved'
      AND (human_merge_only IS NULL OR human_merge_only = 0)
  `,
    )
    .all() as PullRequestRow[];
  return rows.filter((pr) => !isMergeBlockingPause(pr.pause_reason));
}

/**
 * Stamps the persisted merge-queue enqueue time on first sight of a merge-ready
 * PR; idempotent so the original position survives repeated polls and restarts.
 */
export function ensurePrEnqueued(
  prNumber: number,
  repo: string,
  now: number,
): number {
  db.prepare(
    `UPDATE pull_requests SET merge_queue_enqueued_at = ?
     WHERE pr_number = ? AND repo = ? AND merge_queue_enqueued_at IS NULL`,
  ).run(now, prNumber, repo);
  const row = db
    .prepare(
      `SELECT merge_queue_enqueued_at AS t FROM pull_requests WHERE pr_number = ? AND repo = ?`,
    )
    .get(prNumber, repo) as { t: number | null } | undefined;
  return row?.t ?? now;
}

export function ensureLocalBranchEnqueued(id: number, now: number): number {
  db.prepare(
    `UPDATE local_branches SET merge_queue_enqueued_at = ?
     WHERE id = ? AND merge_queue_enqueued_at IS NULL`,
  ).run(now, id);
  const row = db
    .prepare(
      `SELECT merge_queue_enqueued_at AS t FROM local_branches WHERE id = ?`,
    )
    .get(id) as { t: number | null } | undefined;
  return row?.t ?? now;
}

/** Clears the enqueue stamp so an ejected PR re-enters at the back, not the front. */
export function clearPrEnqueued(prNumber: number, repo: string): void {
  db.prepare(
    `UPDATE pull_requests SET merge_queue_enqueued_at = NULL WHERE pr_number = ? AND repo = ?`,
  ).run(prNumber, repo);
}

export function recordPrQueueWait(
  prNumber: number,
  repo: string,
  waitMs: number,
): void {
  db.prepare(
    `UPDATE pull_requests SET merge_queue_wait_ms = ? WHERE pr_number = ? AND repo = ?`,
  ).run(waitMs, prNumber, repo);
}

export function recordLocalBranchQueueWait(id: number, waitMs: number): void {
  db.prepare(
    `UPDATE local_branches SET merge_queue_wait_ms = ? WHERE id = ?`,
  ).run(waitMs, id);
}

/**
 * Sets the docs execution flow's never-auto-merged output gate at PR-open
 * time. Idempotent — a repeat call with the same value is a no-op.
 */
export function setHumanMergeOnly(
  prNumber: number,
  repo: string,
  value: boolean,
): void {
  db.prepare<{ pr_number: number; repo: string; human_merge_only: number }>(
    `
    UPDATE pull_requests
    SET human_merge_only = @human_merge_only
    WHERE pr_number = @pr_number AND repo = @repo
  `,
  ).run({ pr_number: prNumber, repo, human_merge_only: value ? 1 : 0 });
}

export function getAllOpenPRs(): PullRequestRow[] {
  return db
    .prepare(
      `
    SELECT * FROM pull_requests WHERE state = 'open'
  `,
    )
    .all() as PullRequestRow[];
}

export interface DeadSessionAtBoot {
  session_id: string;
  status: string;
}

/**
 * Returns all sessions at a non-terminal, non-idle status (starting or running)
 * that exist at boot time. After a server restart the entire process tree is gone,
 * so these sessions are dead by definition and must be driven to a terminal state.
 */
export function getDeadSessionsAtBoot(): DeadSessionAtBoot[] {
  return db
    .prepare(
      `
    SELECT session_id, status FROM sessions
    WHERE status IN ('starting', 'running')
  `,
    )
    .all() as DeadSessionAtBoot[];
}

export interface IdleSessionWithResolvedPR {
  session_id: string;
  task_id: string | null;
  project_id: string | null;
  pr_state: string;
  pr_number: number;
  repo: string;
  pr_url: string | null;
  review_session_id: string | null;
}

/**
 * Returns idle sessions that have a linked PR already in a terminal state
 * (merged or closed). Used by the boot-time reconciliation pass to apply
 * session terminal transitions for PRs that resolved while the server was down.
 */
export function getIdleSessionsWithResolvedPRs(): IdleSessionWithResolvedPR[] {
  return db
    .prepare(
      `
    SELECT s.session_id, s.task_id, s.project_id,
           pr.state AS pr_state, pr.pr_number, pr.repo, pr.pr_url,
           pr.review_session_id
    FROM sessions s
    JOIN pull_requests pr ON pr.session_id = s.session_id
    WHERE s.status = 'idle'
      AND pr.state IN ('merged', 'closed')
  `,
    )
    .all() as IdleSessionWithResolvedPR[];
}

export interface IdleReviewSessionWithTerminalCodingOrPR {
  session_id: string;
  task_id: string | null;
  project_id: string | null;
  pr_url: string | null;
  pr_state: string;
  coding_session_status: string | null;
}

/**
 * Returns idle review sessions whose linked PR is already terminal (merged/closed)
 * or whose paired coding session is already terminal (done/error/killed).
 * Used by the boot-time reconciliation pass to conclude review sessions that were
 * orphaned while the server was offline or that the closed-PR path left non-terminal.
 */
export function getIdleReviewSessionsWithTerminalCodingOrPR(): IdleReviewSessionWithTerminalCodingOrPR[] {
  return db
    .prepare(
      `
    SELECT s.session_id, s.task_id, s.project_id,
           pr.pr_url, pr.state AS pr_state,
           cs.status AS coding_session_status
    FROM sessions s
    JOIN pull_requests pr ON pr.review_session_id = s.session_id
    LEFT JOIN sessions cs ON cs.session_id = pr.session_id
    WHERE s.session_type = 'review'
      AND s.status = 'idle'
      AND (
        cs.status IN ('done', 'error', 'killed')
        OR pr.state IN ('merged', 'closed')
      )
  `,
    )
    .all() as IdleReviewSessionWithTerminalCodingOrPR[];
}

/**
 * Returns eligible PRs for the bulk-merge button: open, approved verdict,
 * not paused, and mergeable=1, scoped to the given project's milestone.
 */
export function getMergeReadyPRs(
  projectId: string,
  milestoneId: string,
): PullRequestRow[] {
  const milestone = db
    .prepare<{
      id: string;
      project_id: string;
    }>(`SELECT id FROM milestones WHERE id = @id AND project_id = @project_id`)
    .get({ id: milestoneId, project_id: projectId }) as
    | { id: string }
    | undefined;

  if (!milestone) return [];

  // Board cache is keyed on the DB milestone UUID, matching every backend's write side.
  const cacheKey = `board:${milestoneId}`;

  const boardCache = db
    .prepare<{
      task_id: string;
    }>(`SELECT raw_json FROM task_cache WHERE task_id = @task_id`)
    .get({ task_id: cacheKey }) as { raw_json: string } | undefined;

  if (!boardCache) return [];

  let taskIds: string[];
  try {
    const tasks = JSON.parse(boardCache.raw_json) as { id: string }[];
    taskIds = tasks.map((t) => `notion:${t.id}`);
  } catch {
    return [];
  }

  if (taskIds.length === 0) return [];

  const placeholders = taskIds.map(() => '?').join(', ');
  return db
    .prepare(
      `
    SELECT * FROM pull_requests
    WHERE state = 'open'
      AND pause_reason IS NULL
      AND mergeable = 1
      AND JSON_EXTRACT(review_result, '$.verdict') = 'approved'
      AND task_id IN (${placeholders})
  `,
    )
    .all(...taskIds) as PullRequestRow[];
}

// ─── task aggregation ─────────────────────────────────────────────────────────

export interface TaskAggregateRow {
  task_id: string;
  raw_json: string;
  // code session (session_type = 'standard')
  code_session_id: string | null;
  code_session_status: string | null;
  code_session_started_at: number | null;
  code_session_ended_at: number | null;
  code_session_input_tokens: number | null;
  code_session_output_tokens: number | null;
  code_session_last_event_payload: string | null;
  code_session_context_occupancy_tokens: number | null;
  code_session_compaction_count: number | null;
  code_session_model: string | null;
  code_session_type: string | null;
  // planning session (session_type IN PLANNING_SESSION_TYPES — see session/sessionPredicates.ts)
  planning_session_id: string | null;
  planning_session_status: string | null;
  planning_session_started_at: number | null;
  planning_session_ended_at: number | null;
  planning_session_input_tokens: number | null;
  planning_session_output_tokens: number | null;
  planning_session_type: string | null;
  // review session (session_type = 'review')
  review_session_id: string | null;
  review_session_status: string | null;
  review_session_input_tokens: number | null;
  review_session_output_tokens: number | null;
  review_session_result: string | null; // sessions.review_result (local-only fallback)
  // pull request
  pr_number: number | null;
  pr_url: string | null;
  pr_title: string | null;
  pr_head_branch: string | null;
  pr_base_branch: string | null;
  pr_state: string | null;
  pr_draft: number | null;
  pr_review_result: string | null;
  pr_review_iteration: number | null;
  pr_merge_state: string | null;
  pr_pause_reason: string | null;
  pr_pre_review_stage: string | null;
  pr_flake_recovery_attempts: number | null;
  session_pr_creation_failed_pause_reason: string | null;
  // depth-review session, resolved via this task's PR (pr_number + repo) —
  // see getDepthReviewVerdict; depth_review has no task_id of its own.
  depth_review_session_id: string | null;
  depth_review_session_status: string | null;
  depth_review_verdict: string | null;
}

/** Returns the given ids present in task_cache, ordered as getActiveTaskAggregates orders its rows (fetched_at DESC). */
export function getTaskIdsOrderedByFetchedAt(taskIds: string[]): string[] {
  if (taskIds.length === 0) return [];
  const placeholders = taskIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT task_id FROM task_cache WHERE task_id IN (${placeholders}) ORDER BY fetched_at DESC`,
    )
    .all(...taskIds) as Array<{ task_id: string }>;
  return rows.map((r) => r.task_id);
}

export function getActiveTaskAggregates(taskIds: string[]): TaskAggregateRow[] {
  if (taskIds.length === 0) return [];
  const placeholders = taskIds.map(() => '?').join(', ');
  // Single query using window functions (ROW_NUMBER) to pick the latest code session,
  // review session, and PR per task — avoids N×3 correlated subqueries.
  // The inline event-payload subquery runs once per matched code session and is
  // O(1) with idx_session_events_session_id_id covering (session_id, id DESC).
  // Direct task_id comparison allows idx_sessions_notion_task_id_session_type and
  // idx_pull_requests_task_id_pr_number to be used by the query planner.
  return db
    .prepare(
      `
    WITH
      ranked_code AS (
        SELECT *,
          ROW_NUMBER() OVER (
            PARTITION BY task_id
            ORDER BY started_at DESC
          ) AS rn
        FROM sessions
        WHERE (session_type = 'standard' OR session_type IS NULL)
          AND task_id IN (${placeholders})
      ),
      ranked_pr AS (
        SELECT *,
          ROW_NUMBER() OVER (
            PARTITION BY task_id
            ORDER BY pr_number DESC
          ) AS rn
        FROM pull_requests
        WHERE task_id IN (${placeholders})
      )
    SELECT
      tc.task_id,
      tc.raw_json,
      cs.session_id          AS code_session_id,
      cs.status              AS code_session_status,
      cs.started_at          AS code_session_started_at,
      cs.ended_at            AS code_session_ended_at,
      cs.total_input_tokens        AS code_session_input_tokens,
      cs.total_output_tokens       AS code_session_output_tokens,
      (
        SELECT payload FROM session_events
        WHERE session_id = cs.session_id
          AND event_type IN ('text', 'tool_use', 'tool_result', 'error')
        ORDER BY id DESC LIMIT 1
      )                            AS code_session_last_event_payload,
      cs.context_occupancy_tokens  AS code_session_context_occupancy_tokens,
      cs.compaction_count          AS code_session_compaction_count,
      cs.model                     AS code_session_model,
      cs.session_type              AS code_session_type,
      ps.session_id           AS planning_session_id,
      ps.status               AS planning_session_status,
      ps.started_at           AS planning_session_started_at,
      ps.ended_at             AS planning_session_ended_at,
      ps.total_input_tokens   AS planning_session_input_tokens,
      ps.total_output_tokens  AS planning_session_output_tokens,
      ps.session_type         AS planning_session_type,
      rs.session_id          AS review_session_id,
      rs.status              AS review_session_status,
      rs.total_input_tokens  AS review_session_input_tokens,
      rs.total_output_tokens AS review_session_output_tokens,
      rs.review_result       AS review_session_result,
      pr.pr_number,
      pr.pr_url,
      pr.title               AS pr_title,
      pr.head_branch         AS pr_head_branch,
      pr.base_branch         AS pr_base_branch,
      pr.state               AS pr_state,
      pr.draft               AS pr_draft,
      pr.review_result       AS pr_review_result,
      pr.review_iteration    AS pr_review_iteration,
      pr.merge_state         AS pr_merge_state,
      pr.pause_reason        AS pr_pause_reason,
      pr.pre_review_stage    AS pr_pre_review_stage,
      pr.flake_recovery_attempts AS pr_flake_recovery_attempts,
      CASE
        WHEN pr.pr_number IS NULL
          AND cs.pause_reason IN ('pr_creation_failed', 'stalled_idle')
        THEN cs.pause_reason
        ELSE NULL
      END                    AS session_pr_creation_failed_pause_reason,
      drv.depth_session_id   AS depth_review_session_id,
      dvs.status              AS depth_review_session_status,
      drv.verdict             AS depth_review_verdict
    FROM task_cache tc
    LEFT JOIN ranked_code cs ON cs.task_id = tc.task_id AND cs.rn = 1
    LEFT JOIN sessions ps ON ps.session_id = (
      SELECT s.session_id FROM sessions s
      WHERE s.task_id = tc.task_id
        AND s.session_type IN (${PLANNING_SESSION_TYPE_SQL_LIST})
      ORDER BY s.started_at DESC LIMIT 1)
    LEFT JOIN sessions rs ON rs.session_id = (
      SELECT s.session_id FROM sessions s
      WHERE s.task_id = tc.task_id AND s.session_type = 'review'
      ORDER BY s.started_at DESC LIMIT 1)
    LEFT JOIN ranked_pr pr ON pr.task_id = tc.task_id AND pr.rn = 1
    LEFT JOIN depth_review_verdicts drv
      ON drv.pr_number = pr.pr_number AND drv.repo = pr.repo
    LEFT JOIN sessions dvs ON dvs.session_id = drv.depth_session_id
    WHERE tc.task_id IN (${placeholders})
    ORDER BY tc.fetched_at DESC
  `,
    )
    .all(...taskIds, ...taskIds, ...taskIds) as TaskAggregateRow[];
}

/** Returns the most recent standard (non-review) session for a given task ID. */
export function getLatestCodeSessionByNotionTaskId(
  taskId: string,
): Session | undefined {
  return db
    .prepare<{ task_id: string }>(
      `
    SELECT * FROM sessions
    WHERE task_id = @task_id AND (session_type = 'standard' OR session_type IS NULL)
    ORDER BY started_at DESC
    LIMIT 1
  `,
    )
    .get({ task_id: taskId }) as Session | undefined;
}

/**
 * Returns the most recent ops session for a given task ID. Read by the
 * ops-journal route's deferred close (see setEntryState -> 'resolved'
 * handler) to look up the terminal_completion_reason of the session whose
 * journal entry just settled, since the operator-confirmed
 * applied-pending-confirm -> resolved transition typically happens well
 * after that session has gone terminal.
 */
/**
 * Matched via normalizeBoardId rather than an exact task_id column match:
 * ops_journal entries key on the bare board id (see ops/opsLoad.ts), while
 * sessions.task_id is stored normalizeTaskId'd (source-prefixed) at dispatch
 * time (see OpsSessionLauncher.ts) — an exact match would silently never
 * find the session that closeDeferredOpsTask needs. SQL only pre-filters on
 * session_type (backed by idx_sessions_session_type_started_at, see
 * schema.ts) since the id match itself can't be expressed in SQL — bounded
 * to ops-typed rows rather than the whole sessions table.
 */
export function getLatestOpsSessionByTaskId(
  taskId: string,
): Session | undefined {
  const norm = normalizeBoardId(taskId);
  const rows = db
    .prepare(
      `
    SELECT * FROM sessions
    WHERE session_type = 'ops'
    ORDER BY started_at DESC
  `,
    )
    .all() as Session[];
  return rows.find((row) => normalizeBoardId(row.task_id ?? '') === norm);
}

/** Returns the most recent docs session for a given task ID — the docs-flow counterpart to getLatestOpsSessionByTaskId. */
export function getLatestDocsSessionByTaskId(
  taskId: string,
): Session | undefined {
  return db
    .prepare<{ task_id: string }>(
      `
    SELECT * FROM sessions
    WHERE task_id = @task_id AND session_type = 'docs'
    ORDER BY started_at DESC
    LIMIT 1
  `,
    )
    .get({ task_id: taskId }) as Session | undefined;
}

// ─── projects ──────────────────────────────────────────────────────────────

export function insertProject(p: NewProjectRow): ProjectRow {
  const now = Date.now();
  db.prepare<NewProjectRow>(
    `
    INSERT INTO projects
      (id, name, project_dir, context_url, github_repo, task_source, git_mode,
       auto_launch_enabled, auto_launch_milestone_id, auto_merge_enabled,
       task_source_config, base_branch,
       created_at, updated_at)
    VALUES
      (@id, @name, @project_dir, @context_url, @github_repo, @task_source, @git_mode,
       @auto_launch_enabled, @auto_launch_milestone_id, @auto_merge_enabled,
       @task_source_config, @base_branch,
       @created_at, @updated_at)
  `,
  ).run({
    ...p,
    git_mode: p.git_mode ?? 'github',
    auto_launch_enabled: p.auto_launch_enabled ?? 0,
    auto_launch_milestone_id: p.auto_launch_milestone_id ?? null,
    auto_merge_enabled: p.auto_merge_enabled ?? 0,
    task_source_config: p.task_source_config ?? null,
    base_branch: p.base_branch ?? 'dev',
    created_at: p.created_at ?? now,
    updated_at: p.updated_at ?? now,
  });
  return getProjectRowById(p.id)!;
}

export function getProjectRowById(id: string): ProjectRow | undefined {
  return db
    .prepare<{ id: string }>(`SELECT * FROM projects WHERE id = @id`)
    .get({ id }) as ProjectRow | undefined;
}

export function listProjectRows(): ProjectRow[] {
  return db
    .prepare(`SELECT * FROM projects ORDER BY created_at ASC`)
    .all() as ProjectRow[];
}

export function countProjects(): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM projects`).get() as {
    n: number;
  };
  return row.n;
}

export interface ProjectPatch {
  name?: string;
  project_dir?: string;
  context_url?: string | null;
  github_repo?: string | null;
  task_source?: 'notion' | 'yaml' | 'jira' | 'github';
  git_mode?: 'github' | 'local-only';
  auto_launch_enabled?: number;
  auto_launch_milestone_id?: string | null;
  auto_merge_enabled?: number;
  code_auto_approve_enabled?: number;
  milestone_branching?: 'two_tier' | 'flat' | null;
  non_milestone_source_config?: string | null;
  task_source_config?: string | null;
  data_residency_confirmed?: number;
  base_branch?: string;
  arch_store_adopted?: number;
  test_request_max_concurrent?: number | null;
}

export function updateProject(
  id: string,
  patch: ProjectPatch,
): ProjectRow | undefined {
  const existing = getProjectRowById(id);
  if (!existing) return undefined;
  const now = Date.now();
  db.prepare<{
    id: string;
    name: string;
    project_dir: string;
    context_url: string | null;
    github_repo: string | null;
    task_source: string;
    git_mode: string;
    auto_launch_enabled: number;
    auto_launch_milestone_id: string | null;
    auto_merge_enabled: number;
    code_auto_approve_enabled: number;
    milestone_branching: string | null;
    non_milestone_source_config: string | null;
    task_source_config: string | null;
    data_residency_confirmed: number;
    base_branch: string;
    arch_store_adopted: number;
    test_request_max_concurrent: number | null;
    updated_at: number;
  }>(
    `
    UPDATE projects
    SET name = @name,
        project_dir = @project_dir,
        context_url = @context_url,
        github_repo = @github_repo,
        task_source = @task_source,
        git_mode = @git_mode,
        auto_launch_enabled = @auto_launch_enabled,
        auto_launch_milestone_id = @auto_launch_milestone_id,
        auto_merge_enabled = @auto_merge_enabled,
        code_auto_approve_enabled = @code_auto_approve_enabled,
        milestone_branching = @milestone_branching,
        non_milestone_source_config = @non_milestone_source_config,
        task_source_config = @task_source_config,
        data_residency_confirmed = @data_residency_confirmed,
        base_branch = @base_branch,
        arch_store_adopted = @arch_store_adopted,
        test_request_max_concurrent = @test_request_max_concurrent,
        updated_at = @updated_at
    WHERE id = @id
  `,
  ).run({
    id,
    name: patch.name ?? existing.name,
    project_dir: patch.project_dir ?? existing.project_dir,
    context_url:
      patch.context_url !== undefined
        ? patch.context_url
        : existing.context_url,
    github_repo:
      patch.github_repo !== undefined
        ? patch.github_repo
        : existing.github_repo,
    task_source: patch.task_source ?? existing.task_source,
    git_mode: patch.git_mode ?? existing.git_mode ?? 'github',
    auto_launch_enabled:
      patch.auto_launch_enabled !== undefined
        ? patch.auto_launch_enabled
        : existing.auto_launch_enabled,
    auto_launch_milestone_id:
      patch.auto_launch_milestone_id !== undefined
        ? patch.auto_launch_milestone_id
        : existing.auto_launch_milestone_id,
    auto_merge_enabled:
      patch.auto_merge_enabled !== undefined
        ? patch.auto_merge_enabled
        : existing.auto_merge_enabled,
    code_auto_approve_enabled:
      patch.code_auto_approve_enabled !== undefined
        ? patch.code_auto_approve_enabled
        : (existing.code_auto_approve_enabled ?? 0),
    milestone_branching:
      'milestone_branching' in patch
        ? (patch.milestone_branching ?? null)
        : (existing.milestone_branching ?? null),
    non_milestone_source_config:
      'non_milestone_source_config' in patch
        ? (patch.non_milestone_source_config ?? null)
        : (existing.non_milestone_source_config ?? null),
    task_source_config:
      'task_source_config' in patch
        ? (patch.task_source_config ?? null)
        : (existing.task_source_config ?? null),
    data_residency_confirmed:
      patch.data_residency_confirmed !== undefined
        ? patch.data_residency_confirmed
        : (existing.data_residency_confirmed ?? 0),
    base_branch: patch.base_branch ?? existing.base_branch ?? 'dev',
    arch_store_adopted:
      patch.arch_store_adopted !== undefined
        ? patch.arch_store_adopted
        : (existing.arch_store_adopted ?? 0),
    test_request_max_concurrent:
      'test_request_max_concurrent' in patch
        ? (patch.test_request_max_concurrent ?? null)
        : (existing.test_request_max_concurrent ?? null),
    updated_at: now,
  });
  return getProjectRowById(id);
}

export function deleteProject(id: string): boolean {
  const result = db
    .prepare<{ id: string }>(`DELETE FROM projects WHERE id = @id`)
    .run({ id });
  return result.changes > 0;
}

// ─── milestones ────────────────────────────────────────────────────────────

/**
 * Thrown when an insert/update would give a project two milestones with the
 * same canonical_short_id — surfaced from the idx_milestones_project_canonical_short_id
 * partial unique index (case-insensitive), since resolveMilestoneForProject's
 * first-match lookup would otherwise silently pick one of the collision.
 */
export class MilestoneCanonicalShortIdCollisionError extends Error {
  constructor(canonicalShortId: string) {
    super(
      `canonical_short_id "${canonicalShortId}" is already used by another milestone in this project`,
    );
    this.name = 'MilestoneCanonicalShortIdCollisionError';
  }
}

function isCanonicalShortIdCollision(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.includes('idx_milestones_project_canonical_short_id')
  );
}

export function insertMilestone(m: NewMilestoneRow): MilestoneRow {
  const now = Date.now();
  try {
    db.prepare<NewMilestoneRow>(
      `
    INSERT INTO milestones
      (id, project_id, name, source_id, canonical_short_id, display_order, wrapped_at, milestone_branching, created_at, updated_at)
    VALUES
      (@id, @project_id, @name, @source_id, @canonical_short_id, @display_order, @wrapped_at, @milestone_branching, @created_at, @updated_at)
  `,
    ).run({
      ...m,
      display_order: m.display_order ?? 0,
      wrapped_at: m.wrapped_at ?? null,
      milestone_branching: m.milestone_branching ?? null,
      created_at: m.created_at ?? now,
      updated_at: m.updated_at ?? now,
    });
  } catch (err) {
    if (isCanonicalShortIdCollision(err)) {
      throw new MilestoneCanonicalShortIdCollisionError(
        m.canonical_short_id ?? '',
      );
    }
    throw err;
  }
  return getMilestoneById(m.id)!;
}

export function getMilestoneById(id: string): MilestoneRow | undefined {
  return db
    .prepare<{ id: string }>(`SELECT * FROM milestones WHERE id = @id`)
    .get({ id }) as MilestoneRow | undefined;
}

export function listMilestonesByProject(projectId: string): MilestoneRow[] {
  return db
    .prepare<{ project_id: string }>(
      `
    SELECT * FROM milestones
    WHERE project_id = @project_id
    ORDER BY display_order ASC, created_at ASC
  `,
    )
    .all({ project_id: projectId }) as MilestoneRow[];
}

export interface MilestonePatch {
  name?: string;
  source_id?: string | null;
  canonical_short_id?: string | null;
  display_order?: number;
  wrapped_at?: number | null;
  milestone_branching?: 'two_tier' | 'flat' | null;
}

export function updateMilestone(
  id: string,
  patch: MilestonePatch,
): MilestoneRow | undefined {
  const existing = getMilestoneById(id);
  if (!existing) return undefined;
  const now = Date.now();
  const nextCanonicalShortId =
    patch.canonical_short_id !== undefined
      ? patch.canonical_short_id
      : existing.canonical_short_id;
  try {
    db.prepare<{
      id: string;
      name: string;
      source_id: string | null;
      canonical_short_id: string | null;
      display_order: number;
      wrapped_at: number | null;
      milestone_branching: 'two_tier' | 'flat' | null;
      updated_at: number;
    }>(
      `
    UPDATE milestones
    SET name = @name,
        source_id = @source_id,
        canonical_short_id = @canonical_short_id,
        display_order = @display_order,
        wrapped_at = @wrapped_at,
        milestone_branching = @milestone_branching,
        updated_at = @updated_at
    WHERE id = @id
  `,
    ).run({
      id,
      name: patch.name ?? existing.name,
      source_id:
        patch.source_id !== undefined ? patch.source_id : existing.source_id,
      canonical_short_id: nextCanonicalShortId,
      display_order: patch.display_order ?? existing.display_order,
      wrapped_at:
        patch.wrapped_at !== undefined ? patch.wrapped_at : existing.wrapped_at,
      milestone_branching:
        patch.milestone_branching !== undefined
          ? patch.milestone_branching
          : existing.milestone_branching,
      updated_at: now,
    });
  } catch (err) {
    if (isCanonicalShortIdCollision(err)) {
      throw new MilestoneCanonicalShortIdCollisionError(
        nextCanonicalShortId ?? '',
      );
    }
    throw err;
  }
  return getMilestoneById(id);
}

export function deleteMilestone(id: string): boolean {
  const result = db
    .prepare<{ id: string }>(`DELETE FROM milestones WHERE id = @id`)
    .run({ id });
  return result.changes > 0;
}

// ─── local_branches ────────────────────────────────────────────────────────

export function insertLocalBranch(row: NewLocalBranchRow): LocalBranchRow {
  const result = db
    .prepare(
      `INSERT INTO local_branches
        (project_id, session_id, branch_name, base_branch, status, review_result, created_at, updated_at)
       VALUES
        (@project_id, @session_id, @branch_name, @base_branch, @status, @review_result, @created_at, @updated_at)`,
    )
    .run(row);
  return getLocalBranchById(result.lastInsertRowid as number)!;
}

export function getLocalBranchById(id: number): LocalBranchRow | undefined {
  return db.prepare(`SELECT * FROM local_branches WHERE id = ?`).get(id) as
    | LocalBranchRow
    | undefined;
}

export function getLocalBranchBySession(
  sessionId: string,
): LocalBranchRow | undefined {
  return db
    .prepare(`SELECT * FROM local_branches WHERE session_id = ? LIMIT 1`)
    .get(sessionId) as LocalBranchRow | undefined;
}

export function setLocalBranchReviewResult(
  id: number,
  reviewResult: string,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE local_branches SET review_result = ?, updated_at = ? WHERE id = ?`,
  ).run(reviewResult, now, id);
}

export function setLocalBranchPauseReason(
  id: number,
  reason: PauseReason | null,
  detail?: string,
): void {
  const serialized =
    reason !== null
      ? serializePauseReason(pauseReasonFromCanonical(reason, detail))
      : null;
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE local_branches SET pause_reason = ?, updated_at = ? WHERE id = ?`,
  ).run(serialized, now, id);
}

/**
 * Approved open local branches eligible for auto-merge. Only returns rows where
 * the associated project has auto_merge_enabled = 1, review verdict is 'approved',
 * and no pause_reason is set.
 */
export function getApprovedLocalBranches(): LocalBranchRow[] {
  return db
    .prepare(
      `
    SELECT lb.* FROM local_branches lb
    JOIN projects p ON lb.project_id = p.id
    WHERE lb.status = 'open'
      AND json_extract(lb.review_result, '$.verdict') = 'approved'
      AND lb.pause_reason IS NULL
      AND p.auto_merge_enabled = 1
  `,
    )
    .all() as LocalBranchRow[];
}

/**
 * Most recently merged local branch for a source task, joined via the
 * session that carried it. Undefined when the task has no merged session
 * (backfill callers treat that as "unmerged" -> null min_deployed_commit).
 */
export function getMergedLocalBranchForTaskId(
  taskId: string,
): LocalBranchRow | undefined {
  return db
    .prepare<{ task_id: string }>(
      `
    SELECT lb.* FROM local_branches lb
    JOIN sessions s ON s.session_id = lb.session_id
    WHERE s.task_id = @task_id AND lb.status = 'merged'
    ORDER BY lb.updated_at DESC
    LIMIT 1
  `,
    )
    .get({ task_id: taskId }) as LocalBranchRow | undefined;
}

export function markLocalBranchMerged(
  id: number,
  commitSha: string | null,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE local_branches SET status = 'merged', merge_commit_sha = ?, updated_at = ? WHERE id = ?`,
  ).run(commitSha ?? null, now, id);
}

/**
 * Persist a resolved merge commit uniformly for a session, regardless of
 * whether that session already has a local_branches row. GitHub PR sessions
 * never get one from sessionRecovery (only git_mode='local-only' sessions
 * do), so PRMergeWatcher.handleMerged creates it here on first merge —
 * making local_branches.merge_commit_sha the single merge-commit source
 * across both the local-only and GitHub-PR flows.
 */
export function recordMergeCommitForSession(params: {
  sessionId: string;
  projectId: string;
  branchName: string;
  baseBranch: string;
  commitSha: string | null;
}): void {
  const existing = getLocalBranchBySession(params.sessionId);
  if (existing) {
    markLocalBranchMerged(existing.id, params.commitSha);
    return;
  }
  const now = new Date().toISOString();
  const inserted = insertLocalBranch({
    project_id: params.projectId,
    session_id: params.sessionId,
    branch_name: params.branchName,
    base_branch: params.baseBranch,
    status: 'open',
    review_result: null,
    created_at: now,
    updated_at: now,
  });
  markLocalBranchMerged(inserted.id, params.commitSha);
}

/**
 * Latest merge_commit_sha for a task's merged local branch (joined via
 * sessions.task_id, since local_branches has no task_id column of its own).
 * Null when the task has no merged branch.
 */
export function getMergeCommitFromLocalBranches(taskId: string): string | null {
  const row = db
    .prepare<{ task_id: string }>(
      `
    SELECT lb.merge_commit_sha AS merge_commit_sha
    FROM local_branches lb
    JOIN sessions s ON s.session_id = lb.session_id
    WHERE s.task_id = @task_id
      AND lb.status = 'merged'
      AND lb.merge_commit_sha IS NOT NULL
    ORDER BY lb.updated_at DESC
    LIMIT 1
  `,
    )
    .get({ task_id: normalizeTaskId(taskId) }) as
    | { merge_commit_sha: string }
    | undefined;
  return row?.merge_commit_sha ?? null;
}

/**
 * The gate/seed backfill tools' min_deployed_commit source: local_branches
 * first, falling back to the task's merged GitHub PR when local_branches has
 * no covering row (e.g. sessions that predate local_branches tracking). That
 * fallback needs a live lookup: pull_requests only ever persists head_sha,
 * the pre-merge feature-branch tip, never the actual commit landed on the
 * base branch (GitHub's squash/merge/rebase all produce a distinct commit) —
 * substituting head_sha would silently break the deploy-ancestry check. The
 * PR's true merge commit is fetched from GitHub, which retains it
 * indefinitely regardless of how long ago the PR merged.
 */
export async function getMergeCommitForTask(
  taskId: string,
): Promise<string | null> {
  const normalized = normalizeTaskId(taskId);
  const fromLocalBranches = getMergeCommitFromLocalBranches(normalized);
  if (fromLocalBranches) return fromLocalBranches;

  const pr = db
    .prepare<{ task_id: string }>(
      `
    SELECT pr_number, repo
    FROM pull_requests
    WHERE task_id = @task_id
      AND state = 'merged'
    ORDER BY pr_number DESC
    LIMIT 1
  `,
    )
    .get({ task_id: normalized }) as
    | { pr_number: number; repo: string }
    | undefined;
  if (!pr) return null;

  const { GitHubClient } = await import('../github/GitHubClient');
  try {
    return await new GitHubClient().getMergeCommitSha(pr.pr_number, pr.repo);
  } catch (err) {
    logger.warn(
      `[getMergeCommitForTask] GitHub merge-commit lookup failed for PR #${pr.pr_number} in ${pr.repo}:`,
      (err as Error).message,
    );
    return null;
  }
}

/**
 * Non-💻-Code task types that never produce a branch/PR of their own —
 * mirrors gateService.ts's isSourceCovered, whose own comment lists these
 * explicitly as no-PR types. 🔧 Operational is deliberately excluded here:
 * it's usually PR-less but can carry one (config/backfill work sometimes
 * goes through a tracked PR), so it gets its own conditional check below
 * instead of a blanket true.
 */
const NO_PR_SOURCE_TYPES: ReadonlySet<string> = new Set([
  '📐 Design',
  '🧪 Testing',
  '📋 Planning',
  '📝 Docs',
  '🎨 Assets',
  '🔎 Investigation',
]);

let _stmtHasClosedWithoutMergeSource: Database.Statement | null = null;

/**
 * True when an unfilled gate_item_source row for `taskId` carries the
 * closed-without-merge marker — written once at operator approval of the
 * task's planning.noOp (applyOperatorApprovedNoOp) and cleared if a real
 * merge later fills merge_commit.
 */
function hasClosedWithoutMergeSource(taskId: string): boolean {
  _stmtHasClosedWithoutMergeSource ??= db.prepare<[string]>(`
    SELECT 1 FROM gate_item_source
    WHERE source_task_id = ? AND merge_commit IS NULL
      AND closed_without_merge_at IS NOT NULL
    LIMIT 1
  `);
  return (
    _stmtHasClosedWithoutMergeSource.get(normalizeTaskId(taskId)) !== undefined
  );
}

/**
 * True when a gate_item_source's task can never produce a resolvable merge
 * commit: any non-💻-Code type that never produces a branch/PR (see
 * NO_PR_SOURCE_TYPES), a 🔧 Operational task with no pull_requests row at
 * all, or a task whose source rows carry the closed-without-merge marker
 * recorded when the operator approved its "already satisfied" planning.noOp.
 * A terminal 💻 Code task without that marker still escalates — it is
 * indistinguishable from a genuine dropped-webhook merge, with or without a
 * closed PR row. A type that can't be resolved from cache falls back to the
 * strict (PR-producing) assumption, matching gateService.ts's isSourceCovered.
 */
export function isStructurallyUnresolvableSource(
  sourceTaskId: string,
): boolean {
  if (hasClosedWithoutMergeSource(sourceTaskId)) return true;
  const type = getTaskTypeFromCache(sourceTaskId);
  if (type && NO_PR_SOURCE_TYPES.has(type)) return true;
  if (type === '🔧 Operational') {
    return !getPRByNotionTaskId(normalizeTaskId(sourceTaskId));
  }
  return false;
}

/**
 * True once a gate_item_source's task has reached ✅ Done — the point at
 * which a still-null merge_commit is genuinely suspicious. While the task
 * sits in Backlog/Ready/In Progress/In Review/Blocked/Deferred, a null
 * merge_commit is the expected, temporary state of a task that simply
 * hasn't merged yet, and must not count toward the escalation ceiling. A
 * status that can't be resolved from cache falls back to "not done" — the
 * conservative direction that withholds escalation rather than risks one
 * for a task that hasn't actually finished.
 */
export function isSourceTaskDone(sourceTaskId: string): boolean {
  return getTaskStatusFromCache(sourceTaskId) === '✅ Done';
}

/** True when a gate_item_source's task has no task_cache row — archived, re-filed, or never a task id. */
export function isSourceTaskUntracked(sourceTaskId: string): boolean {
  return getTaskCache(sourceTaskId) === undefined;
}

/** True when a gate_item_source's task is ⏭️ Deferred — retracted/superseded, so it will never merge. */
export function isSourceTaskDeferred(sourceTaskId: string): boolean {
  return getTaskStatusFromCache(sourceTaskId) === '⏭️ Deferred';
}

// ─── pr_review_comments_routed ────────────────────────────────────────────────

/**
 * Returns comment IDs that should not be re-delivered: those fully
 * acknowledged (routed_state='acked'), plus 'pending' comments whose owning
 * session is still alive (not done/error/killed). A pending comment is
 * excluded from redelivery while the session might still ack it — otherwise
 * it gets re-buffered and re-flushed every quiescence window, triggering a
 * fresh (duplicate) disposition from an alive-but-idle session. Pending
 * comments owned by a crashed/terminal session (or with no resolvable
 * session) are NOT included, preserving at-least-once delivery for a session
 * that died before acking.
 */
export function getRoutedCommentIds(
  prNumber: number,
  repo: string,
): Set<string> {
  const rows = db
    .prepare<{
      pr_number: number;
      repo: string;
    }>(
      `
    SELECT r.comment_id
    FROM pr_review_comments_routed r
    WHERE r.pr_number = @pr_number AND r.repo = @repo
      AND (
        r.routed_state = 'acked'
        OR (
          r.routed_state = 'pending'
          AND EXISTS (
            SELECT 1 FROM pull_requests pr
            JOIN sessions s ON s.session_id = pr.session_id
            WHERE pr.pr_number = r.pr_number AND pr.repo = r.repo
              AND s.status NOT IN ('done', 'error', 'killed')
          )
        )
      )
  `,
    )
    .all({ pr_number: prNumber, repo }) as { comment_id: string }[];
  return new Set(rows.map((r) => r.comment_id));
}

/**
 * Insert comment IDs as pending (at-least-once delivery record). Must be
 * called BEFORE sendOrResume so the record survives a crash between marking
 * and delivery. INSERT OR IGNORE preserves any existing pending row and never
 * flips an already-acked row back to pending.
 */
export function markCommentsPending(
  prNumber: number,
  repo: string,
  commentIds: string[],
): void {
  if (commentIds.length === 0) return;
  const now = Date.now();
  const stmt = db.prepare<{
    pr_number: number;
    repo: string;
    comment_id: string;
    routed_at: number;
  }>(
    `INSERT OR IGNORE INTO pr_review_comments_routed (pr_number, repo, comment_id, routed_at, routed_state)
     VALUES (@pr_number, @repo, @comment_id, @routed_at, 'pending')`,
  );
  for (const comment_id of commentIds) {
    stmt.run({ pr_number: prNumber, repo, comment_id, routed_at: now });
  }
}

// ─── pr_review_comment_disposition_replies ─────────────────────────────────

/**
 * Returns true if a GitHub reply has already been posted for this exact
 * (comment_id, disposition) pair. Used by ReviewOrchestrator.handleDispositions
 * to guard against re-posting a duplicate reply when a 'pending' comment is
 * redelivered and re-dispositioned by the session.
 */
export function hasDispositionReplyBeenPosted(
  prNumber: number,
  repo: string,
  commentId: string,
  disposition: string,
): boolean {
  const row = db
    .prepare<{
      pr_number: number;
      repo: string;
      comment_id: string;
      disposition: string;
    }>(
      `SELECT 1 FROM pr_review_comment_disposition_replies
       WHERE pr_number = @pr_number AND repo = @repo AND comment_id = @comment_id AND disposition = @disposition`,
    )
    .get({ pr_number: prNumber, repo, comment_id: commentId, disposition });
  return row !== undefined;
}

/** Records that a GitHub reply has been posted for this (comment_id, disposition) pair. */
export function recordDispositionReply(
  prNumber: number,
  repo: string,
  commentId: string,
  disposition: string,
): void {
  db.prepare<{
    pr_number: number;
    repo: string;
    comment_id: string;
    disposition: string;
    replied_at: number;
  }>(
    `INSERT OR IGNORE INTO pr_review_comment_disposition_replies
       (pr_number, repo, comment_id, disposition, replied_at)
     VALUES (@pr_number, @repo, @comment_id, @disposition, @replied_at)`,
  ).run({
    pr_number: prNumber,
    repo,
    comment_id: commentId,
    disposition,
    replied_at: Date.now(),
  });
}

/**
 * Flip all pending comment rows for a PR to acked. Called on successful
 * turn completion in AgentSession to signal that the consuming session has
 * processed the feedback.
 */
export function ackPendingComments(prNumber: number, repo: string): void {
  db.prepare<{ pr_number: number; repo: string }>(
    `UPDATE pr_review_comments_routed SET routed_state = 'acked' WHERE pr_number = @pr_number AND repo = @repo AND routed_state = 'pending'`,
  ).run({ pr_number: prNumber, repo });
}

/**
 * Count routed comments still awaiting acknowledgement for a PR. Used as a
 * quiescence check by AutoMerger's reviewer auto-assignment: reviewers are
 * only requested once all routed feedback has been acked, so the human
 * reviewer isn't pinged while the AI is still mid-conversation on a thread.
 */
export function getPendingRoutedCommentCount(
  prNumber: number,
  repo: string,
): number {
  const row = db
    .prepare<{
      pr_number: number;
      repo: string;
    }>(
      `SELECT COUNT(*) AS count FROM pr_review_comments_routed WHERE pr_number = @pr_number AND repo = @repo AND routed_state = 'pending'`,
    )
    .get({ pr_number: prNumber, repo }) as { count: number };
  return row.count;
}

// ─── devices ────────────────────────────────────────────────────────────────

export function insertDevice(device: NewDeviceRow): void {
  db.prepare<NewDeviceRow>(
    `
    INSERT INTO devices (id, name, user_agent, last_ip, last_seen, enrolled_at, token, revoked, role)
    VALUES (@id, @name, @user_agent, @last_ip, @last_seen, @enrolled_at, @token, @revoked, @role)
  `,
  ).run({
    last_seen: null,
    revoked: 0,
    role: 'operator',
    ...device,
  });
}

export function getDeviceByToken(token: string): DeviceRow | null {
  return (
    (db
      .prepare<{
        token: string;
      }>(`SELECT * FROM devices WHERE token = @token AND revoked = 0`)
      .get({ token }) as DeviceRow | undefined) ?? null
  );
}

export function getDeviceById(id: string): DeviceRow | null {
  return (
    (db
      .prepare<{ id: string }>(`SELECT * FROM devices WHERE id = @id`)
      .get({ id }) as DeviceRow | undefined) ?? null
  );
}

export function listDevices(): DeviceRow[] {
  return db
    .prepare(`SELECT * FROM devices ORDER BY enrolled_at DESC`)
    .all() as DeviceRow[];
}

export function updateDeviceName(id: string, name: string): void {
  db.prepare<{ id: string; name: string }>(
    `UPDATE devices SET name = @name WHERE id = @id`,
  ).run({ id, name });
}

export function revokeDevice(id: string): void {
  db.prepare<{ id: string }>(
    `UPDATE devices SET revoked = 1 WHERE id = @id`,
  ).run({ id });
}

export function updateDeviceLastSeen(
  id: string,
  lastIp: string | null,
  lastSeen: number,
): void {
  db.prepare<{
    id: string;
    last_ip: string | null;
    last_seen: number;
  }>(
    `UPDATE devices SET last_ip = @last_ip, last_seen = @last_seen WHERE id = @id`,
  ).run({
    id,
    last_ip: lastIp,
    last_seen: lastSeen,
  });
}

export function getActiveDeviceCount(): number {
  const row = db
    .prepare(`SELECT COUNT(*) as count FROM devices WHERE revoked = 0`)
    .get() as { count: number };
  return row.count;
}

// ─── project_deployed_sha ──────────────────────────────────────────────────────

/**
 * Records the SHA a project reported as deployed — reported in by the deploy
 * flow (skill→orchestrator direction), one row per project, latest write wins.
 */
export function recordProjectDeployedSha(projectId: string, sha: string): void {
  db.prepare(
    `INSERT INTO project_deployed_sha (project_id, sha, recorded_at)
     VALUES (?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET sha = excluded.sha, recorded_at = excluded.recorded_at`,
  ).run(projectId, sha, new Date().toISOString());
}

export function getProjectDeployedShaRow(
  projectId: string,
): { sha: string; recordedAt: string } | null {
  const row = db
    .prepare(
      `SELECT sha, recorded_at as recordedAt FROM project_deployed_sha WHERE project_id = ?`,
    )
    .get(projectId) as { sha: string; recordedAt: string } | undefined;
  return row ?? null;
}

// ─── behind-deploy preview ──────────────────────────────────────────────────

export interface BehindItem {
  kind: 'pr' | 'local-branch';
  taskId: string | null;
  title: string | null;
  mergedAt: string; // the row's updated_at
  prUrl?: string;
  prNumber?: number;
  branchName?: string;
}

/** Same repo-resolution as upsertPullRequest's repoConfigured check — github_repo may be a bare string or a JSON array of repos. */
function resolveProjectRepos(projectId: string): string[] {
  const project = listProjectRows().find((row) => row.id === projectId);
  const raw = project?.github_repo;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as string[];
  } catch {
    // bare string
  }
  return [raw];
}

/**
 * Merged pull_requests + merged local_branches rows since `sinceIso` (the
 * project's last recorded deployed-SHA timestamp) — the DB-derived "behind"
 * preview. `sinceIso` null means the project has no project_deployed_sha row
 * (never deployed through this system): returns everything merged rather
 * than erroring.
 */
export function listMergedSince(
  projectId: string,
  sinceIso: string | null,
): BehindItem[] {
  const items: BehindItem[] = [];
  const repos = resolveProjectRepos(projectId);
  const prSessionIds = new Set<string>();

  if (repos.length > 0) {
    const placeholders = repos.map(() => '?').join(', ');
    const prRows = (
      sinceIso
        ? db
            .prepare(
              `SELECT pr_number, pr_url, task_id, title, updated_at, session_id
               FROM pull_requests
               WHERE repo IN (${placeholders}) AND state = 'merged' AND updated_at > ?
               ORDER BY updated_at ASC`,
            )
            .all(...repos, sinceIso)
        : db
            .prepare(
              `SELECT pr_number, pr_url, task_id, title, updated_at, session_id
               FROM pull_requests
               WHERE repo IN (${placeholders}) AND state = 'merged'
               ORDER BY updated_at ASC`,
            )
            .all(...repos)
    ) as Array<{
      pr_number: number;
      pr_url: string;
      task_id: string | null;
      title: string | null;
      updated_at: string | null;
      session_id: string | null;
    }>;
    for (const row of prRows) {
      if (row.session_id) {
        prSessionIds.add(row.session_id);
      }
      items.push({
        kind: 'pr',
        taskId: row.task_id,
        title: row.title,
        mergedAt: row.updated_at ?? '',
        prUrl: row.pr_url,
        prNumber: row.pr_number,
      });
    }
  }

  const branchRows = (
    sinceIso
      ? db
          .prepare(
            `SELECT lb.branch_name, lb.updated_at, lb.session_id, s.task_id, s.task_name
             FROM local_branches lb
             LEFT JOIN sessions s ON s.session_id = lb.session_id
             WHERE lb.project_id = ? AND lb.status = 'merged' AND lb.updated_at > ?
             ORDER BY lb.updated_at ASC`,
          )
          .all(projectId, sinceIso)
      : db
          .prepare(
            `SELECT lb.branch_name, lb.updated_at, lb.session_id, s.task_id, s.task_name
             FROM local_branches lb
             LEFT JOIN sessions s ON s.session_id = lb.session_id
             WHERE lb.project_id = ? AND lb.status = 'merged'
             ORDER BY lb.updated_at ASC`,
          )
          .all(projectId)
  ) as Array<{
    branch_name: string;
    updated_at: string;
    session_id: string | null;
    task_id: string | null;
    task_name: string | null;
  }>;
  for (const row of branchRows) {
    if (row.session_id && prSessionIds.has(row.session_id)) {
      continue;
    }
    items.push({
      kind: 'local-branch',
      taskId: row.task_id,
      title: row.task_name,
      mergedAt: row.updated_at,
      branchName: row.branch_name,
    });
  }

  items.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
  return items;
}

// ─── deploy_run ───────────────────────────────────────────────────────────
// Statements are cached lazily (prepared on first use, not at module load) so
// importing this module doesn't fail on a not-yet-migrated db handle.

let _stmtGetDeployRun: Database.Statement | null = null;
let _stmtGetActiveDeployRunForProject: Database.Statement | null = null;
let _stmtGetLatestDeployRunForProject: Database.Statement | null = null;
let _stmtInsertDeployRun: Database.Statement | null = null;
let _stmtUpdateDeployRunStep: Database.Statement | null = null;
let _stmtUpdateDeployRunStatus: Database.Statement | null = null;
let _stmtListDeployRunEvents: Database.Statement | null = null;
let _stmtInsertDeployRunEvent: Database.Statement | null = null;

export function getDeployRun(runId: string): DeployRunRow | undefined {
  _stmtGetDeployRun ??= db.prepare<{ run_id: string }>(
    `SELECT * FROM deploy_run WHERE run_id = @run_id`,
  );
  return _stmtGetDeployRun.get({ run_id: runId }) as DeployRunRow | undefined;
}

// run_id/project/target_sha/started_at are set once at creation; status,
// current_step and completed_at have no per-field historical record until
// the sibling point-in-time instrumentation task lands — see module header.
const DEPLOY_RUN_STATIC_FIELDS = new Set<keyof DeployRunRow>([
  'run_id',
  'project',
  'target_sha',
  'started_at',
]);

const DEPLOY_RUN_UNRECONSTRUCTABLE_REASON =
  'deploy_run.status/current_step/completed_at have no historical record until the point-in-time instrumentation task lands — cannot answer "what was this run\'s status at T", only "what is it now"';

export type DeployRunAsOf = {
  [K in keyof DeployRunRow]: DeployRunRow[K] | Unreconstructable;
};

/**
 * Point-in-time read of a deploy_run row as of `asOf`. Only the static
 * identity fields (see DEPLOY_RUN_STATIC_FIELDS) come back with real values;
 * status/current_step/completed_at are Unreconstructable markers — see
 * module header. Returns undefined both when the run doesn't exist and when
 * it wasn't started yet as of `asOf`.
 */
export function getDeployRunAsOf(
  runId: string,
  asOf: string,
): DeployRunAsOf | undefined {
  const current = getDeployRun(runId);
  if (!current) return undefined;
  const asOfMs = Date.parse(asOf);
  if (Date.parse(current.started_at) > asOfMs) return undefined;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(current) as (keyof DeployRunRow)[]) {
    result[key] = DEPLOY_RUN_STATIC_FIELDS.has(key)
      ? current[key]
      : unreconstructable(DEPLOY_RUN_UNRECONSTRUCTABLE_REASON);
  }
  return result as DeployRunAsOf;
}

/**
 * The project's in-flight run of the given kind, if any — relies on the
 * at-most-one-active-run-per-(project,kind) index. `kind` defaults to
 * 'deploy' so existing callers (a plain project deploy) are unaffected; a
 * wrap run is looked up by passing kind: 'wrap' explicitly.
 */
export function getActiveDeployRunForProject(
  project: string,
  kind: DeployRunKind = 'deploy',
): DeployRunRow | undefined {
  _stmtGetActiveDeployRunForProject ??= db.prepare<{
    project: string;
    kind: string;
  }>(
    `SELECT * FROM deploy_run WHERE project = @project AND kind = @kind AND status = 'running'`,
  );
  return _stmtGetActiveDeployRunForProject.get({ project, kind }) as
    | DeployRunRow
    | undefined;
}

/** The project's most recently started run (running or terminal) of the given kind, if any. */
export function getLatestDeployRunForProject(
  project: string,
  kind: DeployRunKind = 'deploy',
): DeployRunRow | undefined {
  _stmtGetLatestDeployRunForProject ??= db.prepare<{
    project: string;
    kind: string;
  }>(
    `SELECT * FROM deploy_run WHERE project = @project AND kind = @kind ORDER BY started_at DESC LIMIT 1`,
  );
  return _stmtGetLatestDeployRunForProject.get({ project, kind }) as
    | DeployRunRow
    | undefined;
}

/**
 * Inserts a new deploy_run row. Throws (SQLITE_CONSTRAINT_UNIQUE) if the
 * project already has a run of the same kind with status = 'running' —
 * enforced by idx_deploy_run_active_per_project_kind rather than a
 * read-then-write check. A deploy and a wrap run for the same project don't
 * conflict with each other.
 */
export function insertDeployRun(row: DeployRunRow): void {
  _stmtInsertDeployRun ??= db.prepare<DeployRunRow>(`
    INSERT INTO deploy_run
      (run_id, project, kind, target_sha, current_step, status, started_at, completed_at, launched_by)
    VALUES
      (@run_id, @project, @kind, @target_sha, @current_step, @status, @started_at, @completed_at, @launched_by)
  `);
  _stmtInsertDeployRun.run({ ...row, launched_by: row.launched_by ?? null });
}

export function updateDeployRunStep(runId: string, step: string): void {
  _stmtUpdateDeployRunStep ??= db.prepare<{ run_id: string; step: string }>(
    `UPDATE deploy_run SET current_step = @step WHERE run_id = @run_id`,
  );
  _stmtUpdateDeployRunStep.run({ run_id: runId, step });
}

export function updateDeployRunStatus(
  runId: string,
  status: string,
  completedAt: string | null,
): void {
  const before = getDeployRun(runId);
  _stmtUpdateDeployRunStatus ??= db.prepare<{
    run_id: string;
    status: string;
    completed_at: string | null;
  }>(
    `UPDATE deploy_run SET status = @status, completed_at = @completed_at WHERE run_id = @run_id`,
  );
  _stmtUpdateDeployRunStatus.run({
    run_id: runId,
    status,
    completed_at: completedAt,
  });
  if (before && before.status !== status) {
    recordEvent({
      event_type: 'deploy_run_status_changed',
      actor_type: 'system',
      project_id: before.project,
      payload: { run_id: runId, from: before.status, to: status },
    });
  }
}

export function listDeployRunEvents(runId: string): DeployRunEventRow[] {
  _stmtListDeployRunEvents ??= db.prepare<{ run_id: string }>(
    `SELECT * FROM deploy_run_event WHERE run_id = @run_id ORDER BY id ASC`,
  );
  return _stmtListDeployRunEvents.all({ run_id: runId }) as DeployRunEventRow[];
}

export function insertDeployRunEvent(row: NewDeployRunEventRow): void {
  _stmtInsertDeployRunEvent ??= db.prepare<NewDeployRunEventRow>(`
    INSERT INTO deploy_run_event
      (run_id, step, event_type, disposition, detail, at)
    VALUES
      (@run_id, @step, @event_type, @disposition, @detail, @at)
  `);
  _stmtInsertDeployRunEvent.run(row);
}

// ─── orchestrator_autofix_shas ────────────────────────────────────────────────

export function addAutofixSha(
  prNumber: number,
  repo: string,
  sha: string,
): void {
  db.prepare(
    `INSERT OR IGNORE INTO orchestrator_autofix_shas (pr_number, repo, sha, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(prNumber, repo, sha, new Date().toISOString());
}

export function consumeAutofixSha(
  prNumber: number,
  repo: string,
  sha: string,
): boolean {
  const result = db
    .prepare(
      `DELETE FROM orchestrator_autofix_shas WHERE pr_number = ? AND repo = ? AND sha = ?`,
    )
    .run(prNumber, repo, sha);
  return result.changes > 0;
}

export function deleteAllAutofixShasForPR(
  prNumber: number,
  repo: string,
): void {
  db.prepare(
    `DELETE FROM orchestrator_autofix_shas WHERE pr_number = ? AND repo = ?`,
  ).run(prNumber, repo);
}

// ─── pending_review_sync ───────────────────────────────────────────────────────

export interface PendingReviewSyncRow {
  pr_number: number;
  repo: string;
  sync_state: string;
}

export function insertPendingReviewSync(prNumber: number, repo: string): void {
  db.prepare(
    `INSERT OR REPLACE INTO pending_review_sync (pr_number, repo, sync_state) VALUES (?, ?, 'pending')`,
  ).run(prNumber, repo);
}

export function deletePendingReviewSync(prNumber: number, repo: string): void {
  db.prepare(
    `DELETE FROM pending_review_sync WHERE pr_number = ? AND repo = ?`,
  ).run(prNumber, repo);
}

export function getAllPendingReviewSyncs(): PendingReviewSyncRow[] {
  return db
    .prepare(`SELECT * FROM pending_review_sync`)
    .all() as PendingReviewSyncRow[];
}

// ─── task_no_op_attempts ──────────────────────────────────────────────────────

export interface TaskNoOpAttemptRow {
  task_id: string;
  retry_count: number;
  last_attempt_at: string;
}

export function getTaskNoOpAttempts(
  taskId: string,
): TaskNoOpAttemptRow | undefined {
  return db
    .prepare<{
      task_id: string;
    }>(
      `SELECT task_id, retry_count, last_attempt_at FROM task_no_op_attempts WHERE task_id = @task_id`,
    )
    .get({ task_id: taskId }) as TaskNoOpAttemptRow | undefined;
}

export function bumpTaskNoOpAttempts(taskId: string): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO task_no_op_attempts (task_id, retry_count, last_attempt_at)
     VALUES (?, 1, ?)
     ON CONFLICT(task_id) DO UPDATE SET
       retry_count = retry_count + 1,
       last_attempt_at = excluded.last_attempt_at`,
  ).run(taskId, now);
}

// ─── task_crash_counts ────────────────────────────────────────────────────────

function getTaskCrashCount(taskId: string): number {
  const row = db
    .prepare<{
      task_id: string;
    }>(
      `SELECT consecutive_crashes FROM task_crash_counts WHERE task_id = @task_id`,
    )
    .get({ task_id: taskId }) as { consecutive_crashes: number } | undefined;
  return row?.consecutive_crashes ?? 0;
}

/** Increment consecutive_crashes and return the new count. */
export function incrementTaskCrashCount(taskId: string): number {
  const now = Date.now();
  db.prepare(
    `INSERT INTO task_crash_counts (task_id, consecutive_crashes, last_crash_at)
     VALUES (?, 1, ?)
     ON CONFLICT(task_id) DO UPDATE SET
       consecutive_crashes = consecutive_crashes + 1,
       last_crash_at = excluded.last_crash_at`,
  ).run(taskId, now);
  return getTaskCrashCount(taskId);
}

export function resetTaskCrashCount(taskId: string): void {
  db.prepare(`DELETE FROM task_crash_counts WHERE task_id = ?`).run(taskId);
}

// ─── task_display_status_log ───────────────────────────────────────────────

/** Last displayStatus recorded for a task, or null if none has been recorded yet. */
export function getLastRecordedDisplayStatus(taskId: string): string | null {
  const row = db
    .prepare<{
      task_id: string;
    }>(
      `SELECT display_status FROM task_display_status_log WHERE task_id = @task_id`,
    )
    .get({ task_id: taskId }) as { display_status: string } | undefined;
  return row?.display_status ?? null;
}

export function setLastRecordedDisplayStatus(
  taskId: string,
  displayStatus: string,
): void {
  db.prepare(
    `INSERT INTO task_display_status_log (task_id, display_status, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(task_id) DO UPDATE SET
       display_status = excluded.display_status,
       updated_at = excluded.updated_at`,
  ).run(taskId, displayStatus, Date.now());
}

// ─── session_poke_retry_counts ─────────────────────────────────────────────

function getSessionPokeRetryCount(sessionId: string): number {
  const row = db
    .prepare<{
      session_id: string;
    }>(
      `SELECT consecutive_failures FROM session_poke_retry_counts WHERE session_id = @session_id`,
    )
    .get({ session_id: sessionId }) as
    | { consecutive_failures: number }
    | undefined;
  return row?.consecutive_failures ?? 0;
}

/** Increment consecutive_failures for a session's poke/resume retry budget and return the new count. */
export function incrementSessionPokeRetryCount(sessionId: string): number {
  const now = Date.now();
  db.prepare(
    `INSERT INTO session_poke_retry_counts (session_id, consecutive_failures, last_failure_at)
     VALUES (?, 1, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       consecutive_failures = consecutive_failures + 1,
       last_failure_at = excluded.last_failure_at`,
  ).run(sessionId, now);
  return getSessionPokeRetryCount(sessionId);
}

export function resetSessionPokeRetryCount(sessionId: string): void {
  db.prepare(`DELETE FROM session_poke_retry_counts WHERE session_id = ?`).run(
    sessionId,
  );
}

// ─── readiness_retry_counts ─────────────────────────────────────────────────

/**
 * Records one rejected task.setStatus -> Ready readiness-gate stage attempt
 * for (sessionId, taskId) and returns the resulting consecutive-identical-
 * violations count: a matching `violationsHash` (as last recorded)
 * increments the counter, any other hash resets it to 1 — see
 * readiness_retry_counts's schema comment for why a hash change resets
 * rather than accumulates (it means the session made progress).
 */
export function recordReadinessRetryAttempt(
  sessionId: string,
  taskId: string,
  violationsHash: string,
  now: number,
): number {
  const existing = db
    .prepare<{ session_id: string; task_id: string }>(
      `SELECT violations_hash, attempts FROM readiness_retry_counts
       WHERE session_id = @session_id AND task_id = @task_id`,
    )
    .get({ session_id: sessionId, task_id: taskId }) as
    | { violations_hash: string; attempts: number }
    | undefined;
  const attempts =
    existing && existing.violations_hash === violationsHash
      ? existing.attempts + 1
      : 1;
  db.prepare(
    `INSERT INTO readiness_retry_counts (session_id, task_id, violations_hash, attempts, updated_at)
     VALUES (@session_id, @task_id, @violations_hash, @attempts, @updated_at)
     ON CONFLICT(session_id, task_id) DO UPDATE SET
       violations_hash = excluded.violations_hash,
       attempts = excluded.attempts,
       updated_at = excluded.updated_at`,
  ).run({
    session_id: sessionId,
    task_id: taskId,
    violations_hash: violationsHash,
    attempts,
    updated_at: now,
  });
  return attempts;
}

/**
 * Clears a task's readiness-retry counters for every session — called when a
 * body edit for the task commits (see readiness_retry_counts's schema
 * comment): that's real progress on the task regardless of which session's
 * retry count it should relieve, so every session tracking this task starts
 * fresh rather than only the one that happened to commit the edit.
 */
export function resetReadinessRetryCount(taskId: string): void {
  db.prepare(`DELETE FROM readiness_retry_counts WHERE task_id = ?`).run(
    taskId,
  );
}

// ─── session_pause_intervals ────────────────────────────────────────────────

export function insertPauseInterval(
  sessionId: string,
  pauseReason: CanonicalPauseReason,
): void {
  if (!getStmtGetSession().get({ session_id: sessionId })) {
    // Parent row is gone — inserting would violate the FK on session_pause_intervals.
    logger.warn(
      `[insertPauseInterval] skipped — session ${sessionId} no longer exists`,
    );
    return;
  }
  const serialized = serializePauseReason(
    pauseReasonFromCanonical(pauseReason),
  );
  db.prepare(
    `INSERT INTO session_pause_intervals (session_id, pause_reason, paused_at)
     VALUES (?, ?, ?)`,
  ).run(sessionId, serialized, Date.now());
}

export function closePauseInterval(sessionId: string): void {
  db.prepare(
    `UPDATE session_pause_intervals
     SET resumed_at = ?
     WHERE id = (
       SELECT id FROM session_pause_intervals
       WHERE session_id = ? AND resumed_at IS NULL
       ORDER BY paused_at DESC, id DESC
       LIMIT 1
     )`,
  ).run(Date.now(), sessionId);
}

/** Closes every open auth_failed pause interval of a session (resumed or ended). */
function closeOpenAuthFailedIntervals(sessionId: string): void {
  db.prepare(
    `UPDATE session_pause_intervals
     SET resumed_at = ?
     WHERE session_id = ? AND resumed_at IS NULL
       AND pause_reason LIKE '%"auth_failed"%'`,
  ).run(Date.now(), sessionId);
}

/** Session ids whose latest open pause interval is the auth_failed park. */
export function listAuthParkedSessionIds(): string[] {
  const rows = db
    .prepare(
      `SELECT session_id, pause_reason FROM session_pause_intervals
       WHERE resumed_at IS NULL ORDER BY paused_at ASC, id ASC`,
    )
    .all() as Array<{ session_id: string; pause_reason: string }>;
  const ids = new Set<string>();
  for (const row of rows) {
    if (parsePauseReason(row.pause_reason)?.reason === 'auth_failed') {
      ids.add(row.session_id);
    }
  }
  return [...ids];
}

/** Every session row of a task (dash-insensitive id match), any status. */
export function getAllSessionsForTask(taskId: string): Session[] {
  return db
    .prepare<{ task_id: string }>(
      `SELECT * FROM sessions
       WHERE REPLACE(COALESCE(task_id, ''), '-', '') = @task_id`,
    )
    .all({ task_id: taskId.replace(/-/g, '') }) as Session[];
}

export function getPauseIntervalsBySession(
  sessionId: string,
): SessionPauseInterval[] {
  const rows = db
    .prepare(
      `SELECT * FROM session_pause_intervals WHERE session_id = ? ORDER BY paused_at ASC`,
    )
    .all(sessionId) as Array<
    Omit<SessionPauseInterval, 'pause_reason'> & { pause_reason: string }
  >;
  return rows.map((row) => ({
    ...row,
    pause_reason: parsePauseReason(row.pause_reason)!,
  }));
}

export function getTotalPausedMs(
  sessionId: string,
  endedAt?: number | null,
): number {
  const implicit = endedAt ?? Date.now();
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(COALESCE(resumed_at, ?) - paused_at), 0) AS total
       FROM session_pause_intervals
       WHERE session_id = ?`,
    )
    .get(implicit, sessionId) as { total: number };
  return row.total;
}

// ─── stuck_session_timers ─────────────────────────────────────────────────────

export interface StuckSessionTimerRow {
  session_id: string;
  task_name: string;
  notify_deadline: number;
  pause_deadline: number;
  hard_stop_deadline: number;
  hard_stop_armed: number;
  notify_remaining_ms: number | null;
  pause_remaining_ms: number | null;
  hard_stop_remaining_ms: number | null;
  suspended: number;
}

export function upsertStuckSessionTimer(
  sessionId: string,
  taskName: string,
  notifyDeadline: number,
  pauseDeadline: number,
  hardStopDeadline: number,
  hardStopArmed: boolean,
  notifyRemainingMs: number | null,
  pauseRemainingMs: number | null,
  hardStopRemainingMs: number | null,
  suspended: boolean,
): void {
  db.prepare<{
    session_id: string;
    task_name: string;
    notify_deadline: number;
    pause_deadline: number;
    hard_stop_deadline: number;
    hard_stop_armed: number;
    notify_remaining_ms: number | null;
    pause_remaining_ms: number | null;
    hard_stop_remaining_ms: number | null;
    suspended: number;
  }>(
    `
    INSERT INTO stuck_session_timers
      (session_id, task_name, notify_deadline, pause_deadline, hard_stop_deadline,
       hard_stop_armed, notify_remaining_ms, pause_remaining_ms, hard_stop_remaining_ms, suspended)
    VALUES
      (@session_id, @task_name, @notify_deadline, @pause_deadline, @hard_stop_deadline,
       @hard_stop_armed, @notify_remaining_ms, @pause_remaining_ms, @hard_stop_remaining_ms, @suspended)
    ON CONFLICT(session_id) DO UPDATE SET
      task_name              = excluded.task_name,
      notify_deadline        = excluded.notify_deadline,
      pause_deadline         = excluded.pause_deadline,
      hard_stop_deadline     = excluded.hard_stop_deadline,
      hard_stop_armed        = excluded.hard_stop_armed,
      notify_remaining_ms    = excluded.notify_remaining_ms,
      pause_remaining_ms     = excluded.pause_remaining_ms,
      hard_stop_remaining_ms = excluded.hard_stop_remaining_ms,
      suspended              = excluded.suspended
  `,
  ).run({
    session_id: sessionId,
    task_name: taskName,
    notify_deadline: notifyDeadline,
    pause_deadline: pauseDeadline,
    hard_stop_deadline: hardStopDeadline,
    hard_stop_armed: hardStopArmed ? 1 : 0,
    notify_remaining_ms: notifyRemainingMs,
    pause_remaining_ms: pauseRemainingMs,
    hard_stop_remaining_ms: hardStopRemainingMs,
    suspended: suspended ? 1 : 0,
  });
}

export function deleteStuckSessionTimer(sessionId: string): void {
  db.prepare<{ session_id: string }>(
    `DELETE FROM stuck_session_timers WHERE session_id = @session_id`,
  ).run({ session_id: sessionId });
}

export function getAllStuckSessionTimers(): StuckSessionTimerRow[] {
  return db
    .prepare(`SELECT * FROM stuck_session_timers`)
    .all() as StuckSessionTimerRow[];
}

// ─── active_merges ────────────────────────────────────────────────────────────

export interface ActiveMergeRow {
  key: string;
  repo: string;
  pr_number: number;
  started_at: number;
}

export function upsertActiveMerge(
  key: string,
  repo: string,
  prNumber: number,
): void {
  db.prepare<{
    key: string;
    repo: string;
    pr_number: number;
    started_at: number;
  }>(
    `INSERT OR REPLACE INTO active_merges (key, repo, pr_number, started_at)
     VALUES (@key, @repo, @pr_number, @started_at)`,
  ).run({ key, repo, pr_number: prNumber, started_at: Date.now() });
}

export function deleteActiveMerge(key: string): void {
  db.prepare<{ key: string }>(`DELETE FROM active_merges WHERE key = @key`).run(
    { key },
  );
}

export function getAllActiveMerges(): ActiveMergeRow[] {
  return db.prepare(`SELECT * FROM active_merges`).all() as ActiveMergeRow[];
}

// ─── orchestrator_test_results (legacy) ─────────────────────────────────────
//
// orchestrator_test_results (the legacy (pr_number, repo, sha)-keyed table)
// has no remaining production readers/writers — F2 (the orchestrator-run
// test gate) is fully migrated onto the shared test_request_runs
// content-hash cache (see the test_request_runs section below, and
// getLatestTestRequestRun / deleteTestRequestRunsForContentHash). The table
// itself is left in schema.ts as historical data; only its query functions
// were removed.

// ─── orchestrator_analyze_results ───────────────────────────────────────────

export interface AnalyzeResultRow {
  pr_number: number;
  repo: string;
  sha: string;
  passed: number;
  output: string;
  ran_at: string;
  is_transient: number;
}

export function hasAnalyzeResultForSha(
  prNumber: number,
  repo: string,
  sha: string,
): boolean {
  const row = db
    .prepare<{
      pr_number: number;
      repo: string;
      sha: string;
    }>(
      `SELECT 1 FROM orchestrator_analyze_results WHERE pr_number = @pr_number AND repo = @repo AND sha = @sha`,
    )
    .get({ pr_number: prNumber, repo, sha });
  return row != null;
}

export function upsertAnalyzeResult(
  prNumber: number,
  repo: string,
  sha: string,
  passed: boolean,
  output: string,
  isTransient = false,
): void {
  db.prepare<{
    pr_number: number;
    repo: string;
    sha: string;
    passed: number;
    output: string;
    ran_at: string;
    is_transient: number;
  }>(
    `INSERT OR REPLACE INTO orchestrator_analyze_results (pr_number, repo, sha, passed, output, ran_at, is_transient)
     VALUES (@pr_number, @repo, @sha, @passed, @output, @ran_at, @is_transient)`,
  ).run({
    pr_number: prNumber,
    repo,
    sha,
    passed: passed ? 1 : 0,
    output,
    ran_at: new Date().toISOString(),
    is_transient: isTransient ? 1 : 0,
  });
}

export function deleteAnalyzeResult(
  prNumber: number,
  repo: string,
  sha: string,
): void {
  db.prepare<{ pr_number: number; repo: string; sha: string }>(
    `DELETE FROM orchestrator_analyze_results WHERE pr_number = @pr_number AND repo = @repo AND sha = @sha`,
  ).run({ pr_number: prNumber, repo, sha });
}

export function getAnalyzeResult(
  prNumber: number,
  repo: string,
  sha: string,
): AnalyzeResultRow | undefined {
  return db
    .prepare<{
      pr_number: number;
      repo: string;
      sha: string;
    }>(
      `SELECT * FROM orchestrator_analyze_results WHERE pr_number = @pr_number AND repo = @repo AND sha = @sha`,
    )
    .get({ pr_number: prNumber, repo, sha }) as AnalyzeResultRow | undefined;
}

// ─── orchestrator_analyze_content_cache ─────────────────────────────────────

export interface AnalyzeContentCacheRow {
  command: string;
  content_hash: string;
  passed: number;
  output: string;
  ran_at: string;
}

/**
 * Narrower cache layer under orchestrator_analyze_results, keyed by command +
 * content-hash of that command's trigger-path files rather than by
 * (pr_number, repo, sha) — lets a byte-identical dependency state (e.g. the
 * same package.json/lockfile bump) reuse one audit result across different
 * PRs/SHAs.
 */
export function getAnalyzeContentCacheResult(
  command: string,
  contentHash: string,
): AnalyzeContentCacheRow | undefined {
  return db
    .prepare<{
      command: string;
      content_hash: string;
    }>(
      `SELECT * FROM orchestrator_analyze_content_cache WHERE command = @command AND content_hash = @content_hash`,
    )
    .get({ command, content_hash: contentHash }) as
    | AnalyzeContentCacheRow
    | undefined;
}

/**
 * INSERT OR IGNORE against the (command, content_hash) primary key — two
 * concurrently-admitted PRs racing to populate the same cache entry is
 * benign (one redundant audit run, not corruption), so this relies on the
 * unique constraint instead of adding new locking.
 */
export function insertAnalyzeContentCacheResult(
  command: string,
  contentHash: string,
  passed: boolean,
  output: string,
): void {
  db.prepare<{
    command: string;
    content_hash: string;
    passed: number;
    output: string;
    ran_at: string;
  }>(
    `INSERT OR IGNORE INTO orchestrator_analyze_content_cache (command, content_hash, passed, output, ran_at)
     VALUES (@command, @content_hash, @passed, @output, @ran_at)`,
  ).run({
    command,
    content_hash: contentHash,
    passed: passed ? 1 : 0,
    output,
    ran_at: new Date().toISOString(),
  });
}

// ─── session_events pruner ──────────────────────────────────────────────────

export interface PruneEligibleSession {
  session_id: string;
  total_input_tokens: number;
  total_output_tokens: number;
}

/**
 * Returns sessions eligible for payload pruning: archived, ended before the
 * retention cutoff, and not yet pruned.
 */
export function getPruneEligibleSessions(
  endedAtCutoff: number,
  limit: number,
): PruneEligibleSession[] {
  return db
    .prepare<{ cutoff: number; limit: number }>(
      `SELECT session_id, total_input_tokens, total_output_tokens
       FROM sessions
       WHERE archived = 1
         AND ended_at IS NOT NULL
         AND ended_at < @cutoff
         AND events_pruned_at IS NULL
       ORDER BY ended_at ASC
       LIMIT @limit`,
    )
    .all({ cutoff: endedAtCutoff, limit }) as PruneEligibleSession[];
}

/**
 * Returns system event IDs and payloads for a session in a paginated batch,
 * for use in the pruner's batched update loop.
 */
export function getSystemEventBatch(
  sessionId: string,
  afterId: number,
  limit: number,
): { id: number; payload: string }[] {
  return db
    .prepare<{ session_id: string; after_id: number; limit: number }>(
      `SELECT id, payload FROM session_events
       WHERE session_id = @session_id
         AND event_type = 'system'
         AND id > @after_id
       ORDER BY id ASC
       LIMIT @limit`,
    )
    .all({ session_id: sessionId, after_id: afterId, limit }) as {
    id: number;
    payload: string;
  }[];
}

/**
 * Bulk-updates a batch of system event rows to their pruned stub payloads.
 * Runs in a single transaction to keep write locks short.
 */
export function pruneSystemEventBatch(
  updates: { id: number; payload: string }[],
): void {
  const stmt = db.prepare<{ id: number; payload: string }>(
    `UPDATE session_events SET payload = @payload WHERE id = @id`,
  );
  const tx = db.transaction((rows: { id: number; payload: string }[]) => {
    for (const row of rows) {
      stmt.run(row);
    }
  });
  tx(updates);
}

/** Marks a session's events as pruned. */
export function markSessionEventsPruned(
  sessionId: string,
  prunedAt: number,
): void {
  db.prepare<{ session_id: string; pruned_at: number }>(
    `UPDATE sessions SET events_pruned_at = @pruned_at WHERE session_id = @session_id`,
  ).run({ session_id: sessionId, pruned_at: prunedAt });
}

// ─── scheduler_audit ──────────────────────────────────────────────────────

export interface NewSchedulerAuditRow {
  job: string;
  status: 'ok' | 'failed' | 'skipped' | 'degraded';
  started_at: string;
  completed_at: string;
  duration_ms: number;
  // event-loop-busy time attributable to the job's own synchronous work,
  // sampled as an eventLoopUtilization() delta across the job — distinct
  // from duration_ms, which is wall-clock across the job's await. Null for
  // skipped runs, which never actually execute the job.
  event_loop_blocked_ms?: number | null;
  items_processed?: number | null;
  error?: string | null;
}

export function insertSchedulerAudit(row: NewSchedulerAuditRow): void {
  db.prepare<NewSchedulerAuditRow>(
    `INSERT INTO scheduler_audit (job, status, started_at, completed_at, duration_ms, event_loop_blocked_ms, items_processed, error)
     VALUES (@job, @status, @started_at, @completed_at, @duration_ms, @event_loop_blocked_ms, @items_processed, @error)`,
  ).run({
    event_loop_blocked_ms: null,
    items_processed: null,
    error: null,
    ...row,
  });
}

export interface SkippedForBudgetAuditRow {
  startedAt: string;
  skippedCount: number;
}

/**
 * Recent skippedForBudget history for `job`, read from scheduler_audit's
 * existing negative-items_processed convention (see GateReconciler.register:
 * a tick that found runnable gate-verify work but dispatched none of it for
 * want of dispatch budget records items_processed as -skippedForBudget,
 * distinct from a genuinely idle tick's 0). Most recent first.
 */
export function getSkippedForBudgetHistory(
  job: string,
  limit = 20,
): SkippedForBudgetAuditRow[] {
  const rows = db
    .prepare<{ job: string; limit: number }>(
      `SELECT started_at, items_processed FROM scheduler_audit
       WHERE job = @job AND items_processed < 0
       ORDER BY started_at DESC LIMIT @limit`,
    )
    .all({ job, limit }) as { started_at: string; items_processed: number }[];
  return rows.map((r) => ({
    startedAt: r.started_at,
    skippedCount: -r.items_processed,
  }));
}

/** Rows retained per job by pruneSchedulerAudit's daily sweep — see server.ts's scheduler_audit_pruner registration. */
export const SCHEDULER_AUDIT_KEEP_PER_JOB = 1000;

export function pruneSchedulerAudit(
  keepPerJob = SCHEDULER_AUDIT_KEEP_PER_JOB,
): void {
  const jobs = db.prepare(`SELECT DISTINCT job FROM scheduler_audit`).all() as {
    job: string;
  }[];
  for (const { job } of jobs) {
    db.prepare<{ job: string; keep: number }>(
      `DELETE FROM scheduler_audit
       WHERE job = @job AND id NOT IN (
         SELECT id FROM scheduler_audit WHERE job = @job ORDER BY started_at DESC LIMIT @keep
       )`,
    ).run({ job, keep: keepPerJob });
  }
}

/**
 * Whether `job`'s last successful (status = 'ok') scheduler_audit run is
 * older than `intervalMs`, or it has never run — used at registration time
 * so a daily sweep's firing is derived from the durable audit record rather
 * than from in-process timer state that a restart discards (a box that
 * restarts more often than the interval would otherwise never reach a
 * runOnBoot: false job's first fire).
 */
export function isJobOverdue(
  job: string,
  intervalMs: number,
  now: number = Date.now(),
): boolean {
  return getJobBootSchedule(job, intervalMs, now).runOnBoot;
}

export interface JobBootSchedule {
  /** Whether the job is already overdue and should fire immediately. */
  runOnBoot: boolean;
  /**
   * Delay, in ms, before the job's first fire — seeded from the durable
   * last-run time (last_ok_started_at + intervalMs, clamped at zero) rather
   * than from process-registration time, so a restart landing mid-interval
   * resumes the original schedule instead of pushing the next fire out by
   * a fresh intervalMs. Meaningless (and ignored) when runOnBoot is true.
   */
  initialDelayMs: number;
}

/**
 * Resolves the schedule a job should be registered with at boot, derived
 * from `job`'s last successful (status = 'ok') scheduler_audit run rather
 * than from in-process timer state a restart discards. A job that has
 * never run, or whose last run is already `intervalMs` or older, fires
 * immediately (runOnBoot: true). Otherwise its first fire is seeded at
 * last_ok_started_at + intervalMs, so repeated restarts inside one
 * interval never postpone the fire beyond that point.
 */
export function getJobBootSchedule(
  job: string,
  intervalMs: number,
  now: number = Date.now(),
): JobBootSchedule {
  const row = db
    .prepare<{ job: string }>(
      `SELECT started_at FROM scheduler_audit
       WHERE job = @job AND status = 'ok'
       ORDER BY started_at DESC LIMIT 1`,
    )
    .get({ job }) as { started_at: string } | undefined;
  if (!row) return { runOnBoot: true, initialDelayMs: 0 };
  const initialDelayMs = Math.max(
    0,
    Date.parse(row.started_at) + intervalMs - now,
  );
  return { runOnBoot: initialDelayMs === 0, initialDelayMs };
}

// ─── audit_finding_dedup ────────────────────────────────────────────────────

export interface AuditFindingDedupRow {
  id: number;
  project_id: string;
  finding_identity: string;
  task_id: string;
  filed_at: string;
}

/** The dedup record for a (project, finding-identity) pair, or null if never filed. */
export function getAuditFindingDedup(
  projectId: string,
  findingIdentity: string,
): AuditFindingDedupRow | null {
  const row = db
    .prepare<{
      project_id: string;
      finding_identity: string;
    }>(
      `SELECT * FROM audit_finding_dedup WHERE project_id = @project_id AND finding_identity = @finding_identity`,
    )
    .get({ project_id: projectId, finding_identity: findingIdentity }) as
    | AuditFindingDedupRow
    | undefined;
  return row ?? null;
}

/** Records (or replaces) the task a finding was just filed as — one row per (project, finding-identity). */
export function upsertAuditFindingDedup(
  projectId: string,
  findingIdentity: string,
  taskId: string,
  filedAt: string,
): void {
  db.prepare<{
    project_id: string;
    finding_identity: string;
    task_id: string;
    filed_at: string;
  }>(
    `INSERT INTO audit_finding_dedup (project_id, finding_identity, task_id, filed_at)
     VALUES (@project_id, @finding_identity, @task_id, @filed_at)
     ON CONFLICT(project_id, finding_identity) DO UPDATE SET
       task_id = excluded.task_id,
       filed_at = excluded.filed_at`,
  ).run({
    project_id: projectId,
    finding_identity: findingIdentity,
    task_id: taskId,
    filed_at: filedAt,
  });
}

// ─── convergence_snapshot ───────────────────────────────────────────────────

let _stmtInsertConvergenceSnapshot: Database.Statement | null = null;
let _stmtGetLatestConvergenceSnapshot: Database.Statement | null = null;
let _stmtListConvergenceSnapshotHistory: Database.Statement | null = null;

export function insertConvergenceSnapshot(
  row: NewConvergenceSnapshotRow,
): void {
  _stmtInsertConvergenceSnapshot ??= db.prepare<ConvergenceSnapshotRow>(`
    INSERT INTO convergence_snapshot
      (id, project, milestone, ts, tasks_open, tasks_closed, gate_open, gate_closed, gate_parked,
       seed_open, seed_closed, ops_open, ops_closed, total_scope, distance_to_green, status)
    VALUES
      (@id, @project, @milestone, @ts, @tasks_open, @tasks_closed, @gate_open, @gate_closed, @gate_parked,
       @seed_open, @seed_closed, @ops_open, @ops_closed, @total_scope, @distance_to_green, @status)
  `);
  _stmtInsertConvergenceSnapshot.run({
    id: randomUUID(),
    ...row,
    gate_parked: row.gate_parked ?? 0,
  });
}

/** Latest stored snapshot for a milestone — the dedup baseline for ConvergenceSnapshotJob. */
export function getLatestConvergenceSnapshot(
  project: string,
  milestone: string,
): ConvergenceSnapshotRow | undefined {
  _stmtGetLatestConvergenceSnapshot ??= db.prepare<{
    project: string;
    milestone: string;
  }>(
    `SELECT * FROM convergence_snapshot
     WHERE project = @project AND milestone = @milestone
     ORDER BY ts DESC LIMIT 1`,
  );
  return _stmtGetLatestConvergenceSnapshot.get({ project, milestone }) as
    | ConvergenceSnapshotRow
    | undefined;
}

export interface ConvergenceSnapshotHistoryWindow {
  /** Cap on rows returned — the most recent N, still ordered oldest first. */
  limit?: number;
  /** Only rows with ts >= this ISO-8601 timestamp. */
  sinceTs?: string;
  /** Only rows with ts <= this ISO-8601 timestamp. */
  untilTs?: string;
}

/**
 * Series for a milestone, oldest first — feeds the burndown viz's history
 * route. With no window, returns the full retained (never-pruned) series, so
 * existing callers keep their current unbounded meaning. A window bounds the
 * query itself rather than relying on the caller to slice a full fetch.
 */
export function listConvergenceSnapshotHistory(
  project: string,
  milestone: string,
  window?: ConvergenceSnapshotHistoryWindow,
): ConvergenceSnapshotRow[] {
  if (!window?.limit && !window?.sinceTs && !window?.untilTs) {
    _stmtListConvergenceSnapshotHistory ??= db.prepare<{
      project: string;
      milestone: string;
    }>(
      `SELECT * FROM convergence_snapshot
       WHERE project = @project AND milestone = @milestone
       ORDER BY ts ASC`,
    );
    return _stmtListConvergenceSnapshotHistory.all({
      project,
      milestone,
    }) as ConvergenceSnapshotRow[];
  }

  const conditions = ['project = @project', 'milestone = @milestone'];
  const params: Record<string, string | number> = { project, milestone };
  if (window.sinceTs) {
    conditions.push('ts >= @sinceTs');
    params.sinceTs = window.sinceTs;
  }
  if (window.untilTs) {
    conditions.push('ts <= @untilTs');
    params.untilTs = window.untilTs;
  }

  const whereClause = conditions.join(' AND ');
  if (!window.limit) {
    return db
      .prepare(
        `SELECT * FROM convergence_snapshot WHERE ${whereClause} ORDER BY ts ASC`,
      )
      .all(params) as ConvergenceSnapshotRow[];
  }

  params.limit = window.limit;
  return db
    .prepare(
      `SELECT * FROM (
         SELECT * FROM convergence_snapshot WHERE ${whereClause}
         ORDER BY ts DESC LIMIT @limit
       ) recent
       ORDER BY recent.ts ASC`,
    )
    .all(params) as ConvergenceSnapshotRow[];
}

// ─── flow_health_regression_snapshot ───────────────────────────────────────

let _stmtInsertFlowHealthRegressionSnapshot: Database.Statement | null = null;
let _stmtGetLatestFlowHealthRegressionSnapshot: Database.Statement | null =
  null;
let _stmtGetStandardSessionWallClockRows: Database.Statement | null = null;

export function insertFlowHealthRegressionSnapshot(
  row: NewFlowHealthRegressionSnapshotRow,
): void {
  _stmtInsertFlowHealthRegressionSnapshot ??=
    db.prepare<FlowHealthRegressionSnapshotRow>(`
    INSERT INTO flow_health_regression_snapshot
      (id, ts, window_start, window_end, sample_count, p50_wall_clock_ms, status, excluded_artifact_count)
    VALUES
      (@id, @ts, @window_start, @window_end, @sample_count, @p50_wall_clock_ms, @status, @excluded_artifact_count)
  `);
  _stmtInsertFlowHealthRegressionSnapshot.run({
    id: randomUUID(),
    ...row,
  });
}

/** Latest stored snapshot — the dedup baseline for FlowHealthRegressionSnapshotJob. */
export function getLatestFlowHealthRegressionSnapshot():
  | FlowHealthRegressionSnapshotRow
  | undefined {
  _stmtGetLatestFlowHealthRegressionSnapshot ??= db.prepare(
    `SELECT * FROM flow_health_regression_snapshot ORDER BY ts DESC LIMIT 1`,
  );
  return _stmtGetLatestFlowHealthRegressionSnapshot.get() as
    | FlowHealthRegressionSnapshotRow
    | undefined;
}

let _stmtListFlowHealthRegressionSnapshotHistory: Database.Statement | null =
  null;

/** Trailing snapshot history in chronological order (oldest first) — feeds the flow-health trend panel and the edge-triggered regression signal. */
export function listFlowHealthRegressionSnapshotHistory(
  limit = 90,
): FlowHealthRegressionSnapshotRow[] {
  _stmtListFlowHealthRegressionSnapshotHistory ??= db.prepare(
    `SELECT * FROM (
       SELECT * FROM flow_health_regression_snapshot ORDER BY ts DESC LIMIT @limit
     ) recent
     ORDER BY recent.ts ASC`,
  );
  return _stmtListFlowHealthRegressionSnapshotHistory.all({
    limit,
  }) as FlowHealthRegressionSnapshotRow[];
}

export interface StandardSessionWallClockSample {
  durationsMs: number[];
  excludedArtifactCount: number;
}

/**
 * Trailing-window wall-clock durations for ended 'standard' sessions, split
 * from the archived+killed+no-reason "bookkeeping artifact" kills started
 * before `artifactCutoff` (see FlowHealthRegressionSnapshotJob's doc
 * comment for why the cutoff is fixed rather than open-ended). In-flight
 * sessions (ended_at IS NULL) are excluded from both by technical
 * necessity — they have no wall-clock duration yet. Served by
 * idx_sessions_session_type_started_at(session_type, started_at DESC).
 */
export function getStandardSessionWallClockSample(
  windowStart: number,
  windowEnd: number,
  artifactCutoff: number,
): StandardSessionWallClockSample {
  _stmtGetStandardSessionWallClockRows ??= db.prepare<{
    window_start: number;
    window_end: number;
  }>(`
    SELECT started_at, ended_at, archived, status, terminal_completion_reason
    FROM sessions
    WHERE session_type = 'standard'
      AND started_at >= @window_start
      AND started_at <= @window_end
      AND ended_at IS NOT NULL
  `);
  const rows = _stmtGetStandardSessionWallClockRows.all({
    window_start: windowStart,
    window_end: windowEnd,
  }) as Array<{
    started_at: number;
    ended_at: number;
    archived: number;
    status: string;
    terminal_completion_reason: string | null;
  }>;

  const durationsMs: number[] = [];
  let excludedArtifactCount = 0;
  for (const row of rows) {
    const isBookkeepingArtifact =
      row.archived === 1 &&
      row.status === 'killed' &&
      !row.terminal_completion_reason &&
      row.started_at < artifactCutoff;
    if (isBookkeepingArtifact) {
      excludedArtifactCount++;
      continue;
    }
    durationsMs.push(row.ended_at - row.started_at);
  }

  return { durationsMs, excludedArtifactCount };
}

export interface SchedulerAuditStats {
  job: string;
  lastDurationMs: number | null;
  runCount24h: number;
  errorCount24h: number;
  // Worst/mean event-loop-blocked time over the same 24h window, over runs
  // that recorded a value (skipped runs and pre-migration rows are NULL and
  // excluded). Null when no run in the window recorded one.
  maxEventLoopBlockedMs24h: number | null;
  meanEventLoopBlockedMs24h: number | null;
}

let _stmtSchedulerAuditStats: Database.Statement | null = null;

/**
 * Per-job stats resolved via correlated lookups against idx_scheduler_audit_job
 * (job, started_at DESC) — one indexed probe per distinct job for the latest
 * row, plus an indexed range scan per job for the 24h aggregates — rather than
 * ranking every row in the table with a window function. started_at is
 * ISO-8601 TEXT (unlike session_events.timestamp, which is epoch-ms), so the
 * 24h cutoff is passed in as an ISO string; a numeric/epoch bound would
 * silently match nothing.
 */
export function getSchedulerAuditStats(
  now: number = Date.now(),
): SchedulerAuditStats[] {
  _stmtSchedulerAuditStats ??= db.prepare(`
    SELECT
      j.job AS job,
      (
        SELECT duration_ms FROM scheduler_audit sa
        WHERE sa.job = j.job ORDER BY sa.started_at DESC LIMIT 1
      ) AS last_duration_ms,
      (
        SELECT COUNT(*) FROM scheduler_audit sa
        WHERE sa.job = j.job AND sa.status IN ('ok', 'failed') AND sa.started_at >= @cutoff
      ) AS run_count_24h,
      (
        SELECT COUNT(*) FROM scheduler_audit sa
        WHERE sa.job = j.job AND sa.status = 'failed' AND sa.started_at >= @cutoff
      ) AS error_count_24h,
      (
        SELECT MAX(event_loop_blocked_ms) FROM scheduler_audit sa
        WHERE sa.job = j.job AND sa.started_at >= @cutoff
      ) AS max_event_loop_blocked_ms_24h,
      (
        SELECT AVG(event_loop_blocked_ms) FROM scheduler_audit sa
        WHERE sa.job = j.job AND sa.started_at >= @cutoff
      ) AS mean_event_loop_blocked_ms_24h
    FROM (SELECT DISTINCT job FROM scheduler_audit) j
  `);
  const cutoff = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const rows = _stmtSchedulerAuditStats.all({ cutoff }) as Array<{
    job: string;
    last_duration_ms: number | null;
    run_count_24h: number;
    error_count_24h: number;
    max_event_loop_blocked_ms_24h: number | null;
    mean_event_loop_blocked_ms_24h: number | null;
  }>;
  return rows.map((r) => ({
    job: r.job,
    lastDurationMs: r.last_duration_ms,
    runCount24h: r.run_count_24h,
    errorCount24h: r.error_count_24h,
    maxEventLoopBlockedMs24h: r.max_event_loop_blocked_ms_24h,
    meanEventLoopBlockedMs24h:
      r.mean_event_loop_blocked_ms_24h !== null
        ? Math.round(r.mean_event_loop_blocked_ms_24h)
        : null,
  }));
}

// ─── task_repo_assignments ─────────────────────────────────────────────────────

/**
 * Write a repo assignment for a task. The `allowedRepos` list is the project's
 * getProjectRepos() result — callers are responsible for passing the correct set.
 * Throws if `repo` is not in `allowedRepos`.
 */
export function setTaskRepoAssignment(
  taskId: string,
  projectId: string,
  repo: string,
  assignedBy: string,
  allowedRepos: string[],
): void {
  if (!allowedRepos.includes(repo)) {
    throw new Error(
      `Repo "${repo}" is not in the project's repo set: [${allowedRepos.join(', ')}]`,
    );
  }
  db.prepare(
    `INSERT OR REPLACE INTO task_repo_assignments (task_id, project_id, repo, assigned_by, assigned_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(taskId, projectId, repo, assignedBy, Date.now());
}

export function getTaskRepoAssignment(
  taskId: string,
): TaskRepoAssignmentRow | undefined {
  return db
    .prepare<{ task_id: string }>(
      `SELECT task_id, project_id, repo, assigned_by, assigned_at
       FROM task_repo_assignments WHERE task_id = @task_id`,
    )
    .get({ task_id: taskId }) as TaskRepoAssignmentRow | undefined;
}

export function deleteTaskRepoAssignment(taskId: string): void {
  db.prepare(`DELETE FROM task_repo_assignments WHERE task_id = ?`).run(taskId);
}

// ─── task_execution_flags ──────────────────────────────────────────────────────

const EXECUTION_FLAGS_COLUMNS = `task_id, project_id, urgent, urgent_set_by, urgent_set_at,
  execute_now_reason, execute_now_set_at`;

export function setTaskUrgent(
  taskId: string,
  projectId: string,
  urgent: boolean,
  actor: string,
): void {
  db.prepare(
    `INSERT INTO task_execution_flags (task_id, project_id, urgent, urgent_set_by, urgent_set_at)
     VALUES (@task_id, @project_id, @urgent, @actor, @now)
     ON CONFLICT(task_id) DO UPDATE SET
       project_id = excluded.project_id,
       urgent = excluded.urgent,
       urgent_set_by = excluded.urgent_set_by,
       urgent_set_at = excluded.urgent_set_at`,
  ).run({
    task_id: normalizeTaskId(taskId),
    project_id: projectId,
    urgent: urgent ? 1 : 0,
    actor,
    now: Date.now(),
  });
}

export function getTaskExecutionFlags(
  taskId: string,
): TaskExecutionFlagsRow | undefined {
  return db
    .prepare(
      `SELECT ${EXECUTION_FLAGS_COLUMNS} FROM task_execution_flags WHERE task_id = ?`,
    )
    .get(normalizeTaskId(taskId)) as TaskExecutionFlagsRow | undefined;
}

export function listTaskExecutionFlagsForProject(
  projectId: string,
): TaskExecutionFlagsRow[] {
  return db
    .prepare(
      `SELECT ${EXECUTION_FLAGS_COLUMNS} FROM task_execution_flags WHERE project_id = ?`,
    )
    .all(projectId) as TaskExecutionFlagsRow[];
}

/** Closed set of reasons the system sets Execute Now for; a stored value outside it still ranks as Execute Now. */
export type ExecuteNowReason = 'merge_conflict';

export type ExecuteNowClearCause =
  | 'consumed'
  | 'pr_merged'
  | 'pr_closed'
  | 'expired';

export const EXECUTE_NOW_TTL_MS = 6 * 60 * 60 * 1000;

export function isExecuteNowExpired(
  setAt: number | null,
  now: number = Date.now(),
): boolean {
  return setAt !== null && now - setAt >= EXECUTE_NOW_TTL_MS;
}

export function setTaskExecuteNow(
  taskId: string,
  projectId: string,
  reason: ExecuteNowReason,
): void {
  recordEvent({
    event_type: 'task_execute_now_set',
    actor_type: 'system',
    project_id: projectId,
    task_id: taskId,
    payload: { reason },
  });
  db.prepare(
    `INSERT INTO task_execution_flags (task_id, project_id, execute_now_reason, execute_now_set_at)
     VALUES (@task_id, @project_id, @reason, @now)
     ON CONFLICT(task_id) DO UPDATE SET
       project_id = excluded.project_id,
       execute_now_reason = excluded.execute_now_reason,
       execute_now_set_at = excluded.execute_now_set_at`,
  ).run({
    task_id: normalizeTaskId(taskId),
    project_id: projectId,
    reason,
    now: Date.now(),
  });
}

/**
 * Clears a task's Execute Now flag and writes a `task_execute_now_cleared`
 * audit row with the cause. No-op (no audit row) when the flag isn't set, or
 * — for `onlySetAtOrBefore` — when it was (re)set after that instant.
 */
export function clearTaskExecuteNow(
  taskId: string,
  cause: ExecuteNowClearCause,
  onlySetAtOrBefore?: number,
): boolean {
  const id = normalizeTaskId(taskId);
  const flags = getTaskExecutionFlags(id);
  if (!flags || flags.execute_now_set_at === null) return false;
  if (
    onlySetAtOrBefore !== undefined &&
    flags.execute_now_set_at > onlySetAtOrBefore
  ) {
    return false;
  }
  db.prepare(
    `UPDATE task_execution_flags
     SET execute_now_reason = NULL, execute_now_set_at = NULL
     WHERE task_id = ?`,
  ).run(id);
  recordEvent({
    event_type: 'task_execute_now_cleared',
    actor_type: 'system',
    project_id: flags.project_id,
    task_id: taskId,
    payload: {
      cause,
      reason: flags.execute_now_reason,
      set_at: flags.execute_now_set_at,
    },
  });
  return true;
}

/** Clears every Execute Now flag older than the TTL with cause `expired`; returns how many were cleared. */
export function sweepExpiredExecuteNow(now: number = Date.now()): number {
  const rows = db
    .prepare(
      `SELECT task_id FROM task_execution_flags
       WHERE execute_now_set_at IS NOT NULL AND execute_now_set_at <= ?`,
    )
    .all(now - EXECUTE_NOW_TTL_MS) as { task_id: string }[];
  let cleared = 0;
  for (const r of rows) {
    if (clearTaskExecuteNow(r.task_id, 'expired')) cleared++;
  }
  return cleared;
}

// ─── ops_journal ─────────────────────────────────────────────────────────────
// Statements are cached lazily (prepared on first use, not at module load) so
// importing this module doesn't fail on a not-yet-migrated db handle.

let _stmtGetOpsJournalEntry: Database.Statement | null = null;
let _stmtListOpsJournalEntries: Database.Statement | null = null;
let _stmtUpsertOpsJournalEntry: Database.Statement | null = null;
let _stmtDeleteOpsJournalEntry: Database.Statement | null = null;

/**
 * ops_journal.task_id is stored bare (no `source:` prefix — see reconcileJournal),
 * but callers may hold either form (e.g. OrphanedTaskSweeper holds the
 * `notion:`-prefixed dispatch id). Strip the prefix via toExternalId so both
 * forms resolve to the same row; a bare id (no colon) passes through
 * unchanged since toExternalId/parseTaskId only understands prefixed ids.
 */
function toBareOpsJournalTaskId(taskId: string): string {
  try {
    return toExternalId(taskId);
  } catch {
    return taskId;
  }
}

export function getOpsJournalEntry(taskId: string): OpsJournalRow | undefined {
  _stmtGetOpsJournalEntry ??= db.prepare<{ task_id: string }>(
    `SELECT * FROM ops_journal WHERE task_id = @task_id`,
  );
  return _stmtGetOpsJournalEntry.get({
    task_id: toBareOpsJournalTaskId(taskId),
  }) as OpsJournalRow | undefined;
}

/**
 * ops_journal_state_changed/entry_seeded/entry_dropped are recorded with
 * whatever task_id string the caller of setEntryState/reconcileJournal
 * happened to hold (see opsJournal.ts) — not necessarily the bare form
 * ops_journal.task_id normalizes to. Match against both so a caller who
 * only has the bare or the notion:-prefixed form still finds its history.
 */
function opsJournalAuditTaskIdCandidates(taskId: string): string[] {
  const bare = toBareOpsJournalTaskId(taskId);
  return bare === taskId ? [taskId] : [taskId, bare];
}

function queryOpsJournalAuditEvents(
  eventType: string,
  taskId: string,
): { ts: number; payload: Record<string, unknown> }[] {
  const candidates = opsJournalAuditTaskIdCandidates(taskId);
  const placeholders = candidates.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT ts, payload FROM audit_log WHERE event_type = ? AND task_id IN (${placeholders}) ORDER BY id ASC`,
    )
    .all(eventType, ...candidates) as { ts: number; payload: string }[];
  return rows.map((r) => ({ ts: r.ts, payload: JSON.parse(r.payload) }));
}

const OPS_JOURNAL_UNRECONSTRUCTABLE_REASON =
  'ops_journal fields other than state (disposition/evidence/finding_or_proposal/falsification/filed_followons/needs_from_operator/resolution/worked_in) have no per-field historical record — only state transitions are audited';

export interface OpsJournalAsOf {
  task_id: string;
  project: string;
  milestone: string;
  state: OpsJournalState;
  disposition: Unreconstructable;
  worked_in: Unreconstructable;
  evidence: Unreconstructable;
  finding_or_proposal: Unreconstructable;
  falsification: Unreconstructable;
  filed_followons: Unreconstructable;
  needs_from_operator: Unreconstructable;
  resolution: Unreconstructable;
  updated_at: string;
}

/**
 * Point-in-time read of an ops_journal entry's `state`, reconstructed by
 * replaying `ops_journal_state_changed`/`ops_journal_entry_seeded`/
 * `ops_journal_entry_dropped` audit_log rows up to `asOf`. Every other
 * column has no per-field history and comes back as an Unreconstructable
 * marker — see module header. Returns undefined when the entry doesn't
 * exist now, wasn't seeded yet as of `asOf`, or was dropped and not
 * re-seeded by `asOf`.
 */
export function getOpsJournalEntryAsOf(
  taskId: string,
  asOf: string,
): OpsJournalAsOf | undefined {
  const current = getOpsJournalEntry(taskId);
  if (!current) return undefined;
  const asOfMs = Date.parse(asOf);

  const seedEvents = queryOpsJournalAuditEvents(
    'ops_journal_entry_seeded',
    taskId,
  );
  const dropEvents = queryOpsJournalAuditEvents(
    'ops_journal_entry_dropped',
    taskId,
  );
  const stateEvents = queryOpsJournalAuditEvents(
    'ops_journal_state_changed',
    taskId,
  ) as {
    ts: number;
    payload: { from: OpsJournalState; to: OpsJournalState };
  }[];

  const seedTs = [...seedEvents].reverse().find((e) => e.ts <= asOfMs)?.ts;
  if (seedTs === undefined) return undefined;
  const droppedAfterSeed = dropEvents.some(
    (e) => e.ts > seedTs && e.ts <= asOfMs,
  );
  if (droppedAfterSeed) return undefined;

  let state = current.state;
  for (let i = stateEvents.length - 1; i >= 0; i--) {
    if (stateEvents[i].ts > asOfMs) {
      state = stateEvents[i].payload.from;
    } else {
      break;
    }
  }

  return {
    task_id: current.task_id,
    project: current.project,
    milestone: current.milestone,
    state,
    disposition: unreconstructable(OPS_JOURNAL_UNRECONSTRUCTABLE_REASON),
    worked_in: unreconstructable(OPS_JOURNAL_UNRECONSTRUCTABLE_REASON),
    evidence: unreconstructable(OPS_JOURNAL_UNRECONSTRUCTABLE_REASON),
    finding_or_proposal: unreconstructable(
      OPS_JOURNAL_UNRECONSTRUCTABLE_REASON,
    ),
    falsification: unreconstructable(OPS_JOURNAL_UNRECONSTRUCTABLE_REASON),
    filed_followons: unreconstructable(OPS_JOURNAL_UNRECONSTRUCTABLE_REASON),
    needs_from_operator: unreconstructable(
      OPS_JOURNAL_UNRECONSTRUCTABLE_REASON,
    ),
    resolution: unreconstructable(OPS_JOURNAL_UNRECONSTRUCTABLE_REASON),
    updated_at: current.updated_at,
  };
}

export function listOpsJournalEntries(): OpsJournalRow[] {
  _stmtListOpsJournalEntries ??= db.prepare(`SELECT * FROM ops_journal`);
  return _stmtListOpsJournalEntries.all() as OpsJournalRow[];
}

export function upsertOpsJournalEntry(row: OpsJournalRow): void {
  _stmtUpsertOpsJournalEntry ??= db.prepare<OpsJournalRow>(`
    INSERT INTO ops_journal
      (task_id, project, milestone, state, disposition, worked_in, evidence,
       finding_or_proposal, falsification, filed_followons, needs_from_operator,
       resolution, updated_at)
    VALUES
      (@task_id, @project, @milestone, @state, @disposition, @worked_in, @evidence,
       @finding_or_proposal, @falsification, @filed_followons, @needs_from_operator,
       @resolution, @updated_at)
    ON CONFLICT(task_id) DO UPDATE SET
      project = @project,
      milestone = @milestone,
      state = @state,
      disposition = @disposition,
      worked_in = @worked_in,
      evidence = @evidence,
      finding_or_proposal = @finding_or_proposal,
      falsification = @falsification,
      filed_followons = @filed_followons,
      needs_from_operator = @needs_from_operator,
      resolution = @resolution,
      updated_at = @updated_at
  `);
  _stmtUpsertOpsJournalEntry.run({
    ...row,
    task_id: toBareOpsJournalTaskId(row.task_id),
  });
}

export function deleteOpsJournalEntry(taskId: string): void {
  _stmtDeleteOpsJournalEntry ??= db.prepare<{ task_id: string }>(
    `DELETE FROM ops_journal WHERE task_id = @task_id`,
  );
  _stmtDeleteOpsJournalEntry.run({ task_id: toBareOpsJournalTaskId(taskId) });
}

// ─── capability_disqualification ────────────────────────────────────────────
// Statements are cached lazily (prepared on first use, not at module load) so
// importing this module doesn't fail on a not-yet-migrated db handle.

let _stmtGetCapabilityDisqualification: Database.Statement | null = null;
let _stmtGetCapabilityDisqualificationByInvestigationTask: Database.Statement | null =
  null;
let _stmtUpsertCapabilityDisqualification: Database.Statement | null = null;

function capabilityDisqualificationId(
  projectId: string,
  capability: string,
): string {
  return `${projectId}::${capability}`;
}

/** The current disqualification row for one (project, capability) key, or undefined if the key was never disqualified. */
export function getCapabilityDisqualification(
  projectId: string,
  capability: string,
): CapabilityDisqualificationRow | undefined {
  _stmtGetCapabilityDisqualification ??= db.prepare<{ id: string }>(
    `SELECT * FROM capability_disqualification WHERE id = @id`,
  );
  return _stmtGetCapabilityDisqualification.get({
    id: capabilityDisqualificationId(projectId, capability),
  }) as CapabilityDisqualificationRow | undefined;
}

/** The disqualification row a resolving Investigation task's id is attached to, or undefined. */
export function getCapabilityDisqualificationByInvestigationTask(
  investigationTaskId: string,
): CapabilityDisqualificationRow | undefined {
  _stmtGetCapabilityDisqualificationByInvestigationTask ??= db.prepare<{
    investigation_task_id: string;
  }>(
    `SELECT * FROM capability_disqualification WHERE investigation_task_id = @investigation_task_id`,
  );
  return _stmtGetCapabilityDisqualificationByInvestigationTask.get({
    investigation_task_id: investigationTaskId,
  }) as CapabilityDisqualificationRow | undefined;
}

/** Insert-or-replace of one (project, capability) key's disqualification row, keyed on its deterministic id. */
export function upsertCapabilityDisqualification(
  row: NewCapabilityDisqualificationRow,
): void {
  _stmtUpsertCapabilityDisqualification ??= db.prepare(`
    INSERT INTO capability_disqualification
      (id, project_id, capability, investigation_task_id, state, created_at, resolved_at, lifted_at, updated_at)
    VALUES
      (@id, @project_id, @capability, @investigation_task_id, @state, @created_at, @resolved_at, @lifted_at, @updated_at)
    ON CONFLICT(id) DO UPDATE SET
      investigation_task_id = @investigation_task_id,
      state = @state,
      resolved_at = @resolved_at,
      lifted_at = @lifted_at,
      updated_at = @updated_at
  `);
  _stmtUpsertCapabilityDisqualification.run({
    id: capabilityDisqualificationId(row.project_id, row.capability),
    project_id: row.project_id,
    capability: row.capability,
    investigation_task_id: row.investigation_task_id,
    state: row.state,
    created_at: row.created_at,
    resolved_at: row.resolved_at ?? null,
    lifted_at: row.lifted_at ?? null,
    updated_at: row.updated_at,
  });
}

// ─── flaky_remediation_tracking ────────────────────────────────────────────
// Statements are cached lazily (prepared on first use, not at module load) so
// importing this module doesn't fail on a not-yet-migrated db handle.

let _stmtGetFlakyRemediationTracking: Database.Statement | null = null;
let _stmtSetFlakyRemediationLinkedTask: Database.Statement | null = null;

/** The current tracking row for one test_id, or undefined if it was never tracked. */
export function getFlakyRemediationTracking(
  testId: string,
): FlakyRemediationTrackingRow | undefined {
  _stmtGetFlakyRemediationTracking ??= db.prepare<{ test_id: string }>(
    `SELECT * FROM flaky_remediation_tracking WHERE test_id = @test_id`,
  );
  return _stmtGetFlakyRemediationTracking.get({ test_id: testId }) as
    | FlakyRemediationTrackingRow
    | undefined;
}

/**
 * Links (or unlinks) `testId`'s tracking row to a remediation task, and
 * records whether that task is currently open (non-terminal) or closed
 * (terminal). Called once at filing time (open = true) and again once the
 * linked task reaches a terminal status (open = false) — the sole signal
 * that clears the way for a fresh filing on this test_id.
 */
export function setFlakyRemediationLinkedTask(
  testId: string,
  remediationTaskId: string | null,
  open: boolean,
  nowIso: string,
): void {
  _stmtSetFlakyRemediationLinkedTask ??= db.prepare<{
    test_id: string;
    remediation_task_id: string | null;
    remediation_task_open: number;
    updated_at: string;
  }>(`
    INSERT INTO flaky_remediation_tracking
      (test_id, remediation_task_id, remediation_task_open, auto_disposition_count, created_at, updated_at)
    VALUES
      (@test_id, @remediation_task_id, @remediation_task_open, 0, @updated_at, @updated_at)
    ON CONFLICT(test_id) DO UPDATE SET
      remediation_task_id = @remediation_task_id,
      remediation_task_open = @remediation_task_open,
      updated_at = @updated_at
  `);
  _stmtSetFlakyRemediationLinkedTask.run({
    test_id: testId,
    remediation_task_id: remediationTaskId,
    remediation_task_open: open ? 1 : 0,
    updated_at: nowIso,
  });
}

let _stmtEnsureFlakyRemediationTrackingRow: Database.Statement | null = null;
let _stmtClaimFlakyRemediationFilingRow: Database.Statement | null = null;
type ClaimFlakyRemediationFilingBatchTxn = Database.Transaction<
  (ids: string[], updatedAt: string) => void
>;
let _txnClaimFlakyRemediationFilingBatch: ClaimFlakyRemediationFilingBatchTxn | null =
  null;

/**
 * Atomically claims the right to file one grouped Investigation task
 * covering every test_id in `testIds`: for each, ensures a tracking row
 * exists (a test_id may never have been tracked before — the operator-driven
 * route has no prior auto-disposition step that would have created one),
 * then flips remediation_task_open 0 -> 1 guarded by `WHERE
 * remediation_task_open = 0`. All-or-nothing — wrapped in a single
 * better-sqlite3 transaction, so if any test_id in the set is already
 * claimed (another in-flight filing, or a still-open previously filed task)
 * the whole batch rolls back and no test_id is claimed. The caller must
 * release every claimed test_id (setFlakyRemediationLinkedTask with
 * open=false) if it fails to actually finish filing — see
 * flakyRemediationFiling.ts. Returns false if the batch could not be claimed
 * in full.
 */
export function tryClaimFlakyRemediationFilingBatch(
  testIds: string[],
  nowIso: string,
): boolean {
  _stmtEnsureFlakyRemediationTrackingRow ??= db.prepare<{
    test_id: string;
    now: string;
  }>(`
    INSERT INTO flaky_remediation_tracking
      (test_id, remediation_task_id, remediation_task_open, auto_disposition_count, created_at, updated_at)
    VALUES
      (@test_id, NULL, 0, 0, @now, @now)
    ON CONFLICT(test_id) DO NOTHING
  `);
  _stmtClaimFlakyRemediationFilingRow ??= db.prepare<{
    test_id: string;
    updated_at: string;
  }>(`
    UPDATE flaky_remediation_tracking
    SET remediation_task_open = 1, remediation_task_id = NULL, updated_at = @updated_at
    WHERE test_id = @test_id AND remediation_task_open = 0
  `);
  _txnClaimFlakyRemediationFilingBatch ??= db.transaction(
    (ids: string[], updatedAt: string) => {
      for (const testId of ids) {
        _stmtEnsureFlakyRemediationTrackingRow!.run({
          test_id: testId,
          now: updatedAt,
        });
        const info = _stmtClaimFlakyRemediationFilingRow!.run({
          test_id: testId,
          updated_at: updatedAt,
        });
        if (info.changes === 0) {
          throw new Error(`flaky remediation claim conflict on ${testId}`);
        }
      }
    },
  );
  try {
    _txnClaimFlakyRemediationFilingBatch(testIds, nowIso);
    return true;
  } catch {
    return false;
  }
}

/** Every tracking row currently linked to `taskId` as its open remediation task — a task can cover N tests. */
export function getFlakyRemediationTrackingRowsByOpenTaskId(
  taskId: string,
): FlakyRemediationTrackingRow[] {
  return db
    .prepare<{
      remediation_task_id: string;
    }>(
      `SELECT * FROM flaky_remediation_tracking WHERE remediation_task_id = @remediation_task_id AND remediation_task_open = 1`,
    )
    .all({ remediation_task_id: taskId }) as FlakyRemediationTrackingRow[];
}

// ─── gate_item ────────────────────────────────────────────────────────────
// Statements are cached lazily (prepared on first use, not at module load) so
// importing this module doesn't fail on a not-yet-migrated db handle.

let _stmtGetGateItem: Database.Statement | null = null;
let _stmtListGateItemsByMilestone: Database.Statement | null = null;
let _stmtInsertGateItem: Database.Statement | null = null;
let _stmtUpdateGateItem: Database.Statement | null = null;
let _stmtListGateItemSources: Database.Statement | null = null;
let _stmtInsertGateItemSource: Database.Statement | null = null;
let _stmtListGateItemEvents: Database.Statement | null = null;
let _stmtInsertGateItemEvent: Database.Statement | null = null;

export function getGateItem(id: string): GateItemRow | undefined {
  _stmtGetGateItem ??= db.prepare<{ id: string }>(
    `SELECT * FROM gate_item WHERE id = @id`,
  );
  return _stmtGetGateItem.get({ id }) as GateItemRow | undefined;
}

function queryGateItemAuditTransitions(
  eventType: 'gate_item_state_changed' | 'gate_item_reclassified',
  gateItemId: string,
): { ts: number; from: string; to: string }[] {
  const rows = db
    .prepare<
      { event_type: string; like: string },
      { ts: number; payload: string }
    >(`SELECT ts, payload FROM audit_log WHERE event_type = @event_type AND payload LIKE @like ORDER BY id ASC`)
    .all({ event_type: eventType, like: `%"gateItemId":"${gateItemId}"%` });
  return rows
    .map((r) => {
      const payload = JSON.parse(r.payload) as {
        gateItemId: string;
        from: string;
        to: string;
      };
      return {
        ts: r.ts,
        from: payload.from,
        to: payload.to,
        gateItemId: payload.gateItemId,
      };
    })
    .filter((r) => r.gateItemId === gateItemId);
}

const GATE_ITEM_UNRECONSTRUCTABLE_REASON =
  'gate_item.min_deployed_commit/next_attempt_at/pending_attempt_count have no historical record until the point-in-time instrumentation task lands — cannot answer "what was this field at T", only "what is it now"';

export interface GateItemAsOf {
  id: string;
  project: string;
  milestone: string;
  text: string;
  classification: GateItemClassification;
  state: string;
  current_disposition: string | null;
  min_deployed_commit: Unreconstructable;
  next_attempt_at: Unreconstructable;
  pending_attempt_count: Unreconstructable;
  updated_at: string;
}

/**
 * Point-in-time read of a gate_item's `state`, `classification`, and
 * `current_disposition`, reconstructed by replaying `gate_item_created`/
 * `gate_item_state_changed`/`gate_item_reclassified` audit_log rows (and
 * gate_item_event's disposition history for current_disposition) up to
 * `asOf`. min_deployed_commit/next_attempt_at/pending_attempt_count have no
 * per-field history yet and come back as Unreconstructable markers — see
 * module header. Returns undefined both when the item doesn't exist and
 * when it wasn't created yet as of `asOf`.
 */
export function getGateItemAsOf(
  id: string,
  asOf: string,
): GateItemAsOf | undefined {
  const current = getGateItem(id);
  if (!current) return undefined;
  const asOfMs = Date.parse(asOf);

  const createdRow = db
    .prepare<
      { like: string },
      { ts: number }
    >(`SELECT ts FROM audit_log WHERE event_type = 'gate_item_created' AND payload LIKE @like ORDER BY id ASC LIMIT 1`)
    .get({ like: `%"gateItemId":"${id}"%` });
  if (createdRow && createdRow.ts > asOfMs) return undefined;

  const stateEvents = queryGateItemAuditTransitions(
    'gate_item_state_changed',
    id,
  );
  const reclassifyEvents = queryGateItemAuditTransitions(
    'gate_item_reclassified',
    id,
  );

  let state = current.state;
  for (let i = stateEvents.length - 1; i >= 0; i--) {
    if (stateEvents[i].ts > asOfMs) {
      state = stateEvents[i].from;
    } else {
      break;
    }
  }

  let classification = current.classification;
  for (let i = reclassifyEvents.length - 1; i >= 0; i--) {
    if (reclassifyEvents[i].ts > asOfMs) {
      classification = reclassifyEvents[i].from as GateItemClassification;
    } else {
      break;
    }
  }

  // current_disposition changes exactly when a state transition is recorded
  // (gateStore.advanceState writes both together) — find the latest such
  // transition at/before asOf, then the gate_item_event whose `at` produced
  // it (the last event inserted at/before that transition's audit ts; the
  // insert always precedes the audit write within the same synchronous call).
  let lastStateChangeTs: number | undefined;
  for (const se of stateEvents) {
    if (se.ts > asOfMs) break;
    lastStateChangeTs = se.ts;
  }
  let currentDisposition: string | null = null;
  if (lastStateChangeTs !== undefined) {
    for (const ev of listGateItemEvents(id)) {
      if (Date.parse(ev.at) <= lastStateChangeTs) {
        currentDisposition = ev.disposition;
      } else {
        break;
      }
    }
  }

  return {
    id: current.id,
    project: current.project,
    milestone: current.milestone,
    text: current.text,
    classification,
    state,
    current_disposition: currentDisposition,
    min_deployed_commit: unreconstructable(GATE_ITEM_UNRECONSTRUCTABLE_REASON),
    next_attempt_at: unreconstructable(GATE_ITEM_UNRECONSTRUCTABLE_REASON),
    pending_attempt_count: unreconstructable(
      GATE_ITEM_UNRECONSTRUCTABLE_REASON,
    ),
    updated_at: current.updated_at,
  };
}

export function listGateItemsByMilestone(
  project: string,
  milestone: string,
): GateItemRow[] {
  _stmtListGateItemsByMilestone ??= db.prepare<{
    project: string;
    milestone: string;
  }>(
    `SELECT * FROM gate_item WHERE project = @project AND milestone = @milestone`,
  );
  return _stmtListGateItemsByMilestone.all({
    project,
    milestone,
  }) as GateItemRow[];
}

export function insertGateItem(row: GateItemRow): void {
  _stmtInsertGateItem ??= db.prepare<GateItemRow>(`
    INSERT INTO gate_item
      (id, project, milestone, text, classification, min_deployed_commit,
       state, current_disposition, latest_disposition, next_attempt_at,
       pending_attempt_count, updated_at)
    VALUES
      (@id, @project, @milestone, @text, @classification, @min_deployed_commit,
       @state, @current_disposition, @latest_disposition, @next_attempt_at,
       @pending_attempt_count, @updated_at)
  `);
  _stmtInsertGateItem.run(row);
}

export function updateGateItem(row: GateItemRow): void {
  _stmtUpdateGateItem ??= db.prepare<GateItemRow>(`
    UPDATE gate_item SET
      project = @project,
      milestone = @milestone,
      text = @text,
      classification = @classification,
      min_deployed_commit = @min_deployed_commit,
      state = @state,
      current_disposition = @current_disposition,
      latest_disposition = @latest_disposition,
      next_attempt_at = @next_attempt_at,
      pending_attempt_count = @pending_attempt_count,
      updated_at = @updated_at
    WHERE id = @id
  `);
  _stmtUpdateGateItem.run(row);
}

export function listGateItemSources(gateItemId: string): GateItemSourceRow[] {
  _stmtListGateItemSources ??= db.prepare<{ gate_item_id: string }>(
    `SELECT * FROM gate_item_source WHERE gate_item_id = @gate_item_id ORDER BY id ASC`,
  );
  return _stmtListGateItemSources.all({
    gate_item_id: gateItemId,
  }) as GateItemSourceRow[];
}

export function insertGateItemSource(row: NewGateItemSourceRow): void {
  _stmtInsertGateItemSource ??= db.prepare<NewGateItemSourceRow>(`
    INSERT INTO gate_item_source
      (gate_item_id, source_task_id, source_task_title, merge_commit, added_at)
    VALUES
      (@gate_item_id, @source_task_id, @source_task_title, @merge_commit, @added_at)
  `);
  _stmtInsertGateItemSource.run({
    ...row,
    source_task_id: normalizeTaskId(row.source_task_id),
  });
}

let _stmtUpdateGateItemSourceMergeCommit: Database.Statement | null = null;

export function updateGateItemSourceMergeCommit(
  gateItemId: string,
  sourceTaskId: string,
  mergeCommit: string,
): void {
  _stmtUpdateGateItemSourceMergeCommit ??= db.prepare<{
    gate_item_id: string;
    source_task_id: string;
    merge_commit: string;
  }>(`
    UPDATE gate_item_source SET merge_commit = @merge_commit, closed_without_merge_at = NULL
    WHERE gate_item_id = @gate_item_id AND source_task_id = @source_task_id
  `);
  _stmtUpdateGateItemSourceMergeCommit.run({
    gate_item_id: gateItemId,
    source_task_id: normalizeTaskId(sourceTaskId),
    merge_commit: mergeCommit,
  });
}

/** Marks an unfilled source row closed-without-merge; a row that already has a merge_commit is left alone. */
export function markGateItemSourceClosedWithoutMerge(
  gateItemId: string,
  sourceTaskId: string,
  at: string,
): void {
  db.prepare(
    `UPDATE gate_item_source SET closed_without_merge_at = @at
     WHERE gate_item_id = @gate_item_id AND source_task_id = @source_task_id
       AND merge_commit IS NULL`,
  ).run({
    at,
    gate_item_id: gateItemId,
    source_task_id: normalizeTaskId(sourceTaskId),
  });
}

/**
 * Every gate_item id sourced (via gate_item_source) from a task, across every
 * project — the merge-completion consumer's fan-out from `notion_task_id` to
 * the gate_item rows it needs to fill/recompute.
 */
export function listGateItemIdsBySourceTask(sourceTaskId: string): string[] {
  return (
    db
      .prepare<{
        source_task_id: string;
      }>(
        `SELECT DISTINCT gate_item_id AS id FROM gate_item_source WHERE source_task_id = @source_task_id`,
      )
      .all({ source_task_id: normalizeTaskId(sourceTaskId) }) as {
      id: string;
    }[]
  ).map((row) => row.id);
}

/**
 * Every distinct source_task_id still missing gate_item_source.merge_commit —
 * the reconciler catch-up net's candidate set. Callers cross-check each
 * against local_branches (getMergeCommitForTask) to find the ones that are
 * actually merged already; a merge_completed event dropped mid-emit (e.g. a
 * restart) otherwise leaves the fill permanently missing.
 */
export function listUnfilledGateItemSourceTaskIds(): string[] {
  return (
    db
      .prepare(
        `SELECT DISTINCT source_task_id AS id FROM gate_item_source WHERE merge_commit IS NULL AND closed_without_merge_at IS NULL`,
      )
      .all() as { id: string }[]
  ).map((row) => row.id);
}

export function listGateItemEvents(gateItemId: string): GateItemEventRow[] {
  _stmtListGateItemEvents ??= db.prepare<{ gate_item_id: string }>(
    `SELECT * FROM gate_item_event WHERE gate_item_id = @gate_item_id ORDER BY id ASC`,
  );
  return _stmtListGateItemEvents.all({
    gate_item_id: gateItemId,
  }) as GateItemEventRow[];
}

export function insertGateItemEvent(row: NewGateItemEventRow): void {
  _stmtInsertGateItemEvent ??= db.prepare<NewGateItemEventRow>(`
    INSERT INTO gate_item_event
      (gate_item_id, disposition, evidence, filed_followon, deploy_sha, operator, unattended, min_deployed_commit_at_fail, at)
    VALUES
      (@gate_item_id, @disposition, @evidence, @filed_followon, @deploy_sha, @operator, @unattended, @min_deployed_commit_at_fail, @at)
  `);
  _stmtInsertGateItemEvent.run(row);
}

let _stmtListAllGateItems: Database.Statement | null = null;
let _stmtUpdateGateItemMinDeployedCommit: Database.Statement | null = null;

/** Every gate item across all projects/milestones — the reconciler's working set. */
export function listAllGateItems(): GateItemRow[] {
  _stmtListAllGateItems ??= db.prepare(`SELECT * FROM gate_item`);
  return _stmtListAllGateItems.all() as GateItemRow[];
}

export function updateGateItemMinDeployedCommit(
  id: string,
  minDeployedCommit: string,
  updatedAt: string,
): void {
  const before = getGateItem(id);
  _stmtUpdateGateItemMinDeployedCommit ??= db.prepare<{
    id: string;
    min_deployed_commit: string;
    updated_at: string;
  }>(
    `UPDATE gate_item SET min_deployed_commit = @min_deployed_commit, updated_at = @updated_at WHERE id = @id`,
  );
  _stmtUpdateGateItemMinDeployedCommit.run({
    id,
    min_deployed_commit: minDeployedCommit,
    updated_at: updatedAt,
  });
  if (before && before.min_deployed_commit !== minDeployedCommit) {
    recordEvent({
      event_type: 'gate_item_min_deployed_commit_changed',
      actor_type: 'system',
      payload: {
        gate_item_id: id,
        from: before.min_deployed_commit,
        to: minDeployedCommit,
      },
    });
  }
}

let _stmtUpdateGateItemPendingSchedule: Database.Statement | null = null;

/**
 * Writes the `pending` backoff schedule columns directly — used by
 * gateStore.schedulePendingAttempt after a not-yet-triggerable disposition,
 * separately from the (state, current_disposition) write in advanceState.
 */
export function updateGateItemPendingSchedule(
  id: string,
  nextAttemptAt: string,
  pendingAttemptCount: number,
  updatedAt: string,
): void {
  const before = getGateItem(id);
  _stmtUpdateGateItemPendingSchedule ??= db.prepare<{
    id: string;
    next_attempt_at: string;
    pending_attempt_count: number;
    updated_at: string;
  }>(
    `UPDATE gate_item SET next_attempt_at = @next_attempt_at, pending_attempt_count = @pending_attempt_count, updated_at = @updated_at WHERE id = @id`,
  );
  _stmtUpdateGateItemPendingSchedule.run({
    id,
    next_attempt_at: nextAttemptAt,
    pending_attempt_count: pendingAttemptCount,
    updated_at: updatedAt,
  });
  if (
    before &&
    (before.next_attempt_at !== nextAttemptAt ||
      before.pending_attempt_count !== pendingAttemptCount)
  ) {
    recordEvent({
      event_type: 'gate_item_schedule_changed',
      actor_type: 'system',
      payload: {
        gate_item_id: id,
        from_next_attempt_at: before.next_attempt_at,
        to_next_attempt_at: nextAttemptAt,
        from_pending_attempt_count: before.pending_attempt_count,
        to_pending_attempt_count: pendingAttemptCount,
      },
    });
  }
}

let _stmtTouchGateItemUpdatedAt: Database.Statement | null = null;
let _stmtTouchGateItemUpdatedAtWithDisposition: Database.Statement | null =
  null;

/**
 * Stamps updated_at, and — when `latestDisposition` is supplied — also
 * writes it to the latest_disposition column, without ever touching
 * state/current_disposition. Used both for a dispositionless log entry
 * (updated_at only) and a non-resolving event like needs-setup/noted, which
 * must surface on the item's latest-disposition column despite not
 * advancing state.
 */
export function touchGateItemUpdatedAt(
  id: string,
  updatedAt: string,
  latestDisposition?: string,
): void {
  if (latestDisposition !== undefined) {
    _stmtTouchGateItemUpdatedAtWithDisposition ??= db.prepare<{
      id: string;
      updated_at: string;
      latest_disposition: string;
    }>(
      `UPDATE gate_item SET updated_at = @updated_at, latest_disposition = @latest_disposition WHERE id = @id`,
    );
    _stmtTouchGateItemUpdatedAtWithDisposition.run({
      id,
      updated_at: updatedAt,
      latest_disposition: latestDisposition,
    });
    return;
  }
  _stmtTouchGateItemUpdatedAt ??= db.prepare<{
    id: string;
    updated_at: string;
  }>(`UPDATE gate_item SET updated_at = @updated_at WHERE id = @id`);
  _stmtTouchGateItemUpdatedAt.run({
    id,
    updated_at: updatedAt,
  });
}

let _stmtRehomeGateItemsBySourceTask: Database.Statement | null = null;

/**
 * Re-homes every gate_item sourced (via gate_item_source) from a moved task
 * by UPDATE-ing its milestone — the gate accretion carry for a cross-milestone
 * move. min_deployed_commit is untouched: it's commit-based and project-scoped,
 * not milestone-scoped, so a move never invalidates it. Returns the ids
 * touched, for the audit payload.
 */
export function rehomeGateItemsBySourceTask(
  project: string,
  sourceTaskId: string,
  milestone: string,
  updatedAt: string,
): string[] {
  const ids = (
    db
      .prepare<{ project: string; source_task_id: string }>(
        `SELECT DISTINCT gi.id AS id
         FROM gate_item gi
         JOIN gate_item_source gis ON gis.gate_item_id = gi.id
         WHERE gi.project = @project AND gis.source_task_id = @source_task_id`,
      )
      .all({
        project,
        source_task_id: normalizeTaskId(sourceTaskId),
      }) as { id: string }[]
  ).map((row) => row.id);
  if (ids.length === 0) return ids;

  _stmtRehomeGateItemsBySourceTask ??= db.prepare<{
    id: string;
    milestone: string;
    updated_at: string;
  }>(
    `UPDATE gate_item SET milestone = @milestone, updated_at = @updated_at WHERE id = @id`,
  );
  for (const id of ids) {
    _stmtRehomeGateItemsBySourceTask.run({
      id,
      milestone,
      updated_at: updatedAt,
    });
  }
  return ids;
}

/** All gate items for a project, regardless of milestone — the readiness rollup's per-project lookup. */
export function listGateItemsByProject(project: string): GateItemRow[] {
  const stmt = db.prepare<{ project: string }>(
    `SELECT * FROM gate_item WHERE project = @project`,
  );
  return stmt.all({ project }) as GateItemRow[];
}

export interface GateItemFilter {
  project?: string;
  milestone?: string;
  state?: string;
  classification?: GateItemClassification;
  runnable?: boolean;
  /** True: only items whose latest event is a needs-setup abstain — "attempted, inconclusive". */
  awaitingSetup?: boolean;
}

function buildGateItemWhereClause(filter: GateItemFilter): {
  clause: string;
  params: Record<string, string>;
} {
  const conditions: string[] = [];
  const params: Record<string, string> = {};
  if (filter.project) {
    conditions.push('project = @project');
    params.project = filter.project;
  }
  if (filter.milestone) {
    conditions.push('milestone = @milestone');
    params.milestone = filter.milestone;
  }
  if (filter.classification) {
    conditions.push('classification = @classification');
    params.classification = filter.classification;
  }
  if (filter.state) {
    conditions.push('state = @state');
    params.state = filter.state;
  }
  if (filter.runnable !== undefined) {
    conditions.push(
      filter.runnable ? "state = 'runnable'" : "state != 'runnable'",
    );
  }
  if (filter.awaitingSetup !== undefined) {
    conditions.push(
      filter.awaitingSetup
        ? "latest_disposition = 'needs-setup'"
        : "(latest_disposition IS NULL OR latest_disposition != 'needs-setup')",
    );
  }
  return {
    clause: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
  };
}

/** List-ordering options for listGateItemsFiltered: 'default' is recency; 'not-done-first' surfaces unresolved items first. */
export type GateItemListOrder = 'default' | 'not-done-first';

/** Paginated, filtered read of gate_item — never an unbounded load; caller supplies limit/offset. */
export function listGateItemsFiltered(
  filter: GateItemFilter,
  limit: number,
  offset: number,
  order: GateItemListOrder = 'default',
): GateItemRow[] {
  const { clause, params } = buildGateItemWhereClause(filter);
  const orderClause =
    order === 'not-done-first'
      ? `CASE WHEN state IN ('pass', 'deferred', 'discarded') THEN 1 ELSE 0 END ASC, updated_at DESC, id ASC`
      : `updated_at DESC, id ASC`;
  const stmt = db.prepare(
    `SELECT * FROM gate_item ${clause} ORDER BY ${orderClause} LIMIT @limit OFFSET @offset`,
  );
  return stmt.all({ ...params, limit, offset }) as GateItemRow[];
}

/** Total count matching the same filter as listGateItemsFiltered — powers the `total` in a paginated response. */
export function countGateItemsFiltered(filter: GateItemFilter): number {
  const { clause, params } = buildGateItemWhereClause(filter);
  const stmt = db.prepare(`SELECT COUNT(*) AS count FROM gate_item ${clause}`);
  const row = stmt.get(params) as { count: number };
  return row.count;
}

// ─── gate_accretion ───────────────────────────────────────────────────────

let _stmtGetGateAccretion: Database.Statement | null = null;
let _stmtUpsertGateAccretion: Database.Statement | null = null;

export function getGateAccretion(
  sourceTaskId: string,
): GateAccretionRow | undefined {
  _stmtGetGateAccretion ??= db.prepare<{ source_task_id: string }>(
    `SELECT * FROM gate_accretion WHERE source_task_id = @source_task_id`,
  );
  return _stmtGetGateAccretion.get({
    source_task_id: normalizeTaskId(sourceTaskId),
  }) as GateAccretionRow | undefined;
}

export function upsertGateAccretion(row: GateAccretionRow): void {
  _stmtUpsertGateAccretion ??= db.prepare<GateAccretionRow>(`
    INSERT INTO gate_accretion (source_task_id, project, milestone, decision, reason, accreted_at)
    VALUES (@source_task_id, @project, @milestone, @decision, @reason, @accreted_at)
    ON CONFLICT(source_task_id) DO UPDATE SET
      project = excluded.project,
      milestone = excluded.milestone,
      decision = excluded.decision,
      reason = excluded.reason,
      accreted_at = excluded.accreted_at
  `);
  _stmtUpsertGateAccretion.run({
    ...row,
    source_task_id: normalizeTaskId(row.source_task_id),
  });
}

let _stmtDeleteGateItem: Database.Statement | null = null;
let _stmtDeleteGateAccretion: Database.Statement | null = null;

/**
 * Rolls back a gate accretion: deletes the given gate_item rows (cascades to
 * their gate_item_source/gate_item_event rows) and the source task's
 * gate_accretion marker. Used by the atomic Ready-flip transaction
 * (TaskWriteCommands.flipToReady) to undo a completed accretion when a later
 * step in the flip fails, so no orphan gate_item survives a failed flip.
 */
export function deleteGateContribution(
  itemIds: string[],
  sourceTaskId: string,
): void {
  _stmtDeleteGateItem ??= db.prepare<{ id: string }>(
    `DELETE FROM gate_item WHERE id = @id`,
  );
  _stmtDeleteGateAccretion ??= db.prepare<{ source_task_id: string }>(
    `DELETE FROM gate_accretion WHERE source_task_id = @source_task_id`,
  );
  const tx = db.transaction((ids: string[], normalizedSourceTaskId: string) => {
    for (const id of ids) _stmtDeleteGateItem!.run({ id });
    _stmtDeleteGateAccretion!.run({
      source_task_id: normalizedSourceTaskId,
    });
  });
  tx(itemIds, normalizeTaskId(sourceTaskId));
}

// ─── seed_item ────────────────────────────────────────────────────────────

let _stmtGetSeedItem: Database.Statement | null = null;
let _stmtListSeedItemsByMilestone: Database.Statement | null = null;
let _stmtListAllSeedItems: Database.Statement | null = null;
let _stmtListSeedItemsByProject: Database.Statement | null = null;
let _stmtInsertSeedItem: Database.Statement | null = null;
let _stmtUpdateSeedItem: Database.Statement | null = null;
let _stmtUpdateSeedItemMinDeployedCommit: Database.Statement | null = null;
let _stmtListSeedItemSources: Database.Statement | null = null;
let _stmtInsertSeedItemSource: Database.Statement | null = null;
let _stmtUpdateSeedItemSourceMergeCommit: Database.Statement | null = null;
let _stmtListSeedItemEvents: Database.Statement | null = null;
let _stmtInsertSeedItemEvent: Database.Statement | null = null;

export function getSeedItem(id: string): SeedItemRow | undefined {
  _stmtGetSeedItem ??= db.prepare<{ id: string }>(
    `SELECT * FROM seed_item WHERE id = @id`,
  );
  return _stmtGetSeedItem.get({ id }) as SeedItemRow | undefined;
}

export function listSeedItemsByMilestone(
  project: string,
  milestone: string,
): SeedItemRow[] {
  _stmtListSeedItemsByMilestone ??= db.prepare<{
    project: string;
    milestone: string;
  }>(
    `SELECT * FROM seed_item WHERE project = @project AND milestone = @milestone`,
  );
  return _stmtListSeedItemsByMilestone.all({
    project,
    milestone,
  }) as SeedItemRow[];
}

/** Every seed item across all projects/milestones — the readiness rollup's working set. */
export function listAllSeedItems(): SeedItemRow[] {
  _stmtListAllSeedItems ??= db.prepare(`SELECT * FROM seed_item`);
  return _stmtListAllSeedItems.all() as SeedItemRow[];
}

/** All seed items for a project, regardless of milestone — the readiness rollup's per-project lookup. */
export function listSeedItemsByProject(project: string): SeedItemRow[] {
  _stmtListSeedItemsByProject ??= db.prepare<{ project: string }>(
    `SELECT * FROM seed_item WHERE project = @project`,
  );
  return _stmtListSeedItemsByProject.all({ project }) as SeedItemRow[];
}

export interface SeedItemFilter {
  project?: string;
  milestone?: string;
  state?: string;
  classification?: string;
}

function buildSeedItemWhereClause(filter: SeedItemFilter): {
  clause: string;
  params: Record<string, string>;
} {
  const conditions: string[] = [];
  const params: Record<string, string> = {};
  if (filter.project) {
    conditions.push('project = @project');
    params.project = filter.project;
  }
  if (filter.milestone) {
    conditions.push('milestone = @milestone');
    params.milestone = filter.milestone;
  }
  if (filter.state) {
    conditions.push('state = @state');
    params.state = filter.state;
  }
  if (filter.classification) {
    conditions.push('classification = @classification');
    params.classification = filter.classification;
  }
  return {
    clause: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
  };
}

/** List-ordering options for listSeedItemsFiltered: 'default' is recency; 'not-done-first' surfaces unconfirmed items first. */
export type SeedItemListOrder = 'default' | 'not-done-first';

/** Paginated, filtered read of seed_item — never an unbounded load; caller supplies limit/offset. */
export function listSeedItemsFiltered(
  filter: SeedItemFilter,
  limit: number,
  offset: number,
  order: SeedItemListOrder = 'default',
): SeedItemRow[] {
  const { clause, params } = buildSeedItemWhereClause(filter);
  const orderClause =
    order === 'not-done-first'
      ? `CASE WHEN state IN ('confirmed', 'discarded') THEN 1 ELSE 0 END ASC, updated_at DESC, id ASC`
      : `updated_at DESC, id ASC`;
  const stmt = db.prepare(
    `SELECT * FROM seed_item ${clause} ORDER BY ${orderClause} LIMIT @limit OFFSET @offset`,
  );
  return stmt.all({ ...params, limit, offset }) as SeedItemRow[];
}

/** Total count matching the same filter as listSeedItemsFiltered — powers the `total` in a paginated response. */
export function countSeedItemsFiltered(filter: SeedItemFilter): number {
  const { clause, params } = buildSeedItemWhereClause(filter);
  const stmt = db.prepare(`SELECT COUNT(*) AS count FROM seed_item ${clause}`);
  const row = stmt.get(params) as { count: number };
  return row.count;
}

export function insertSeedItem(row: SeedItemRow): void {
  _stmtInsertSeedItem ??= db.prepare<SeedItemRow>(`
    INSERT INTO seed_item
      (id, project, milestone, spec, classification, min_deployed_commit, state, updated_at)
    VALUES
      (@id, @project, @milestone, @spec, @classification, @min_deployed_commit, @state, @updated_at)
  `);
  _stmtInsertSeedItem.run(row);
}

export function updateSeedItem(row: SeedItemRow): void {
  _stmtUpdateSeedItem ??= db.prepare<SeedItemRow>(`
    UPDATE seed_item SET
      project = @project,
      milestone = @milestone,
      spec = @spec,
      classification = @classification,
      min_deployed_commit = @min_deployed_commit,
      state = @state,
      updated_at = @updated_at
    WHERE id = @id
  `);
  _stmtUpdateSeedItem.run(row);
}

export function updateSeedItemMinDeployedCommit(
  id: string,
  minDeployedCommit: string,
  updatedAt: string,
): void {
  _stmtUpdateSeedItemMinDeployedCommit ??= db.prepare<{
    id: string;
    min_deployed_commit: string;
    updated_at: string;
  }>(
    `UPDATE seed_item SET min_deployed_commit = @min_deployed_commit, updated_at = @updated_at WHERE id = @id`,
  );
  _stmtUpdateSeedItemMinDeployedCommit.run({
    id,
    min_deployed_commit: minDeployedCommit,
    updated_at: updatedAt,
  });
}

let _stmtRehomeSeedItemsBySourceTask: Database.Statement | null = null;

/**
 * Re-homes every seed_item sourced (via seed_item_source) from a moved task
 * by UPDATE-ing its milestone — the seed accretion carry for a cross-milestone
 * move. min_deployed_commit is untouched: it's commit-based and project-scoped,
 * not milestone-scoped, so a move never invalidates it. Returns the ids
 * touched, for the audit payload.
 */
export function rehomeSeedItemsBySourceTask(
  project: string,
  sourceTaskId: string,
  milestone: string,
  updatedAt: string,
): string[] {
  const ids = (
    db
      .prepare<{ project: string; source_task_id: string }>(
        `SELECT DISTINCT si.id AS id
         FROM seed_item si
         JOIN seed_item_source sis ON sis.seed_item_id = si.id
         WHERE si.project = @project AND sis.source_task_id = @source_task_id`,
      )
      .all({ project, source_task_id: normalizeTaskId(sourceTaskId) }) as {
      id: string;
    }[]
  ).map((row) => row.id);
  if (ids.length === 0) return ids;

  _stmtRehomeSeedItemsBySourceTask ??= db.prepare<{
    id: string;
    milestone: string;
    updated_at: string;
  }>(
    `UPDATE seed_item SET milestone = @milestone, updated_at = @updated_at WHERE id = @id`,
  );
  for (const id of ids) {
    _stmtRehomeSeedItemsBySourceTask.run({
      id,
      milestone,
      updated_at: updatedAt,
    });
  }
  return ids;
}

let _stmtRehomeSeedItemById: Database.Statement | null = null;

/**
 * Re-homes a single seed_item by id onto a target milestone, independent of
 * its source task — for moving an item whose source task must stay put (e.g.
 * a ✅ Done task on a closing milestone). min_deployed_commit is untouched:
 * it's commit-based and project-scoped, not milestone-scoped.
 */
export function rehomeSeedItemById(
  id: string,
  milestone: string,
  updatedAt: string,
): void {
  _stmtRehomeSeedItemById ??= db.prepare<{
    id: string;
    milestone: string;
    updated_at: string;
  }>(
    `UPDATE seed_item SET milestone = @milestone, updated_at = @updated_at WHERE id = @id`,
  );
  _stmtRehomeSeedItemById.run({ id, milestone, updated_at: updatedAt });
}

export function listSeedItemSources(seedItemId: string): SeedItemSourceRow[] {
  _stmtListSeedItemSources ??= db.prepare<{ seed_item_id: string }>(
    `SELECT * FROM seed_item_source WHERE seed_item_id = @seed_item_id ORDER BY id ASC`,
  );
  return _stmtListSeedItemSources.all({
    seed_item_id: seedItemId,
  }) as SeedItemSourceRow[];
}

export function insertSeedItemSource(row: NewSeedItemSourceRow): void {
  _stmtInsertSeedItemSource ??= db.prepare<NewSeedItemSourceRow>(`
    INSERT INTO seed_item_source
      (seed_item_id, source_task_id, source_task_title, merge_commit, added_at)
    VALUES
      (@seed_item_id, @source_task_id, @source_task_title, @merge_commit, @added_at)
  `);
  _stmtInsertSeedItemSource.run({
    ...row,
    source_task_id: normalizeTaskId(row.source_task_id),
  });
}

export function updateSeedItemSourceMergeCommit(
  seedItemId: string,
  sourceTaskId: string,
  mergeCommit: string,
): void {
  _stmtUpdateSeedItemSourceMergeCommit ??= db.prepare<{
    seed_item_id: string;
    source_task_id: string;
    merge_commit: string;
  }>(`
    UPDATE seed_item_source SET merge_commit = @merge_commit
    WHERE seed_item_id = @seed_item_id AND source_task_id = @source_task_id
  `);
  _stmtUpdateSeedItemSourceMergeCommit.run({
    seed_item_id: seedItemId,
    source_task_id: sourceTaskId,
    merge_commit: mergeCommit,
  });
}

/**
 * Every seed_item id sourced from a task, across every project — the
 * merge-completion consumer's fan-out from a merged `notion_task_id` to the
 * seed_item rows that need their source filled and commit recomputed.
 */
export function listSeedItemIdsBySourceTask(sourceTaskId: string): string[] {
  return (
    db
      .prepare<{
        source_task_id: string;
      }>(
        `SELECT DISTINCT seed_item_id AS id FROM seed_item_source WHERE source_task_id = @source_task_id`,
      )
      .all({ source_task_id: normalizeTaskId(sourceTaskId) }) as {
      id: string;
    }[]
  ).map((row) => row.id);
}

/**
 * Every distinct source_task_id still missing seed_item_source.merge_commit —
 * the seed reconciler catch-up net's candidate set. Callers cross-check each
 * against local_branches (getMergeCommitForTask) to find the ones that are
 * actually merged already.
 */
export function listUnfilledSeedItemSourceTaskIds(): string[] {
  return (
    db
      .prepare(
        `SELECT DISTINCT source_task_id AS id FROM seed_item_source WHERE merge_commit IS NULL`,
      )
      .all() as { id: string }[]
  ).map((row) => row.id);
}

export function listSeedItemEvents(seedItemId: string): SeedItemEventRow[] {
  _stmtListSeedItemEvents ??= db.prepare<{ seed_item_id: string }>(
    `SELECT * FROM seed_item_event WHERE seed_item_id = @seed_item_id ORDER BY id ASC`,
  );
  return _stmtListSeedItemEvents.all({
    seed_item_id: seedItemId,
  }) as SeedItemEventRow[];
}

export function insertSeedItemEvent(row: NewSeedItemEventRow): void {
  _stmtInsertSeedItemEvent ??= db.prepare<NewSeedItemEventRow>(`
    INSERT INTO seed_item_event
      (seed_item_id, outcome, evidence, filed_followon, operator, at)
    VALUES
      (@seed_item_id, @outcome, @evidence, @filed_followon, @operator, @at)
  `);
  _stmtInsertSeedItemEvent.run(row);
}

// ─── seed_accretion ─────────────────────────────────────────────────────────

let _stmtGetSeedAccretion: Database.Statement | null = null;
let _stmtUpsertSeedAccretion: Database.Statement | null = null;

export function getSeedAccretion(
  sourceTaskId: string,
): SeedAccretionRow | undefined {
  _stmtGetSeedAccretion ??= db.prepare<{ source_task_id: string }>(
    `SELECT * FROM seed_accretion WHERE source_task_id = @source_task_id`,
  );
  return _stmtGetSeedAccretion.get({
    source_task_id: normalizeTaskId(sourceTaskId),
  }) as SeedAccretionRow | undefined;
}

export function upsertSeedAccretion(row: SeedAccretionRow): void {
  _stmtUpsertSeedAccretion ??= db.prepare<SeedAccretionRow>(`
    INSERT INTO seed_accretion (source_task_id, project, milestone, decision, accreted_at)
    VALUES (@source_task_id, @project, @milestone, @decision, @accreted_at)
    ON CONFLICT(source_task_id) DO UPDATE SET
      project = excluded.project,
      milestone = excluded.milestone,
      decision = excluded.decision,
      accreted_at = excluded.accreted_at
  `);
  _stmtUpsertSeedAccretion.run({
    ...row,
    source_task_id: normalizeTaskId(row.source_task_id),
  });
}

let _stmtDeleteSeedItem: Database.Statement | null = null;
let _stmtDeleteSeedAccretion: Database.Statement | null = null;

/**
 * Rolls back a seed accretion: deletes the given seed_item rows (cascades to
 * their seed_item_source/seed_item_event rows) and the source task's
 * seed_accretion marker. Used by the atomic Ready-flip transaction
 * (TaskWriteCommands.flipToReady) to undo a completed accretion when a later
 * step in the flip fails, so no orphan seed_item survives a failed flip.
 */
export function deleteSeedContribution(
  itemIds: string[],
  sourceTaskId: string,
): void {
  _stmtDeleteSeedItem ??= db.prepare<{ id: string }>(
    `DELETE FROM seed_item WHERE id = @id`,
  );
  _stmtDeleteSeedAccretion ??= db.prepare<{ source_task_id: string }>(
    `DELETE FROM seed_accretion WHERE source_task_id = @source_task_id`,
  );
  const tx = db.transaction((ids: string[], normalizedSourceTaskId: string) => {
    for (const id of ids) _stmtDeleteSeedItem!.run({ id });
    _stmtDeleteSeedAccretion!.run({
      source_task_id: normalizedSourceTaskId,
    });
  });
  tx(itemIds, normalizeTaskId(sourceTaskId));
}

// ─── session_feedback_inbox ─────────────────────────────────────────────────

export function enqueueFeedbackItem(
  sessionId: string,
  source: string,
  payload: string,
  dedupeKey?: string | null,
): void {
  db.prepare(
    `INSERT INTO session_feedback_inbox (session_id, source, payload, enqueued_at, dedupe_key)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(sessionId, source, payload, Date.now(), dedupeKey ?? null);
}

/**
 * Inserts an ai-reviewer item that is already known to duplicate the last
 * one delivered to this session (see enqueueFeedback's dedupe check) with
 * dropped_at set at insertion time — the record is kept for audit/history
 * purposes, but it is never surfaced as undelivered and never triggers a
 * resume.
 */
export function enqueueFeedbackItemDropped(
  sessionId: string,
  source: string,
  payload: string,
  dedupeKey: string,
): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO session_feedback_inbox (session_id, source, payload, enqueued_at, dedupe_key, dropped_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(sessionId, source, payload, now, dedupeKey, now);
}

/**
 * The most recent ai-reviewer item enqueued for a session, delivered or not
 * — used by enqueueFeedback to detect a verdict that duplicates the last one
 * this session was told about (same dedupe_key: verdict line + head_sha).
 * Dropped-as-duplicate rows are included so a run of identical verdicts
 * dedupes against the last *distinct* one, not just the last delivered one.
 */
export function getLastAiReviewerInboxItem(
  sessionId: string,
): FeedbackInboxRow | undefined {
  return db
    .prepare(
      `SELECT id, session_id, source, payload, enqueued_at, delivered_at, dropped_at, dedupe_key
       FROM session_feedback_inbox
       WHERE session_id = ? AND source = 'ai-reviewer'
       ORDER BY enqueued_at DESC, id DESC LIMIT 1`,
    )
    .get(sessionId) as FeedbackInboxRow | undefined;
}

export function listUndeliveredInboxItems(
  sessionId: string,
): FeedbackInboxRow[] {
  return db
    .prepare(
      `SELECT id, session_id, source, payload, enqueued_at, delivered_at, dropped_at, dedupe_key
       FROM session_feedback_inbox
       WHERE session_id = ? AND delivered_at IS NULL AND dropped_at IS NULL
       ORDER BY enqueued_at ASC`,
    )
    .all(sessionId) as FeedbackInboxRow[];
}

export function markInboxItemsDelivered(ids: number[]): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(', ');
  db.prepare(
    `UPDATE session_feedback_inbox SET delivered_at = ? WHERE id IN (${placeholders})`,
  ).run(Date.now(), ...ids);
}

/**
 * Terminal counterpart to markInboxItemsDelivered for the discard path in
 * deliverUndeliveredInboxItems — an archived (or otherwise
 * attemptTerminalResume-ineligible) session's queued item is never going to
 * reach the agent, so it is stamped dropped_at instead of delivered_at. This
 * keeps the two outcomes distinguishable by which timestamp column is set,
 * rather than collapsing "discarded" into "delivered".
 */
export function markInboxItemsDropped(ids: number[]): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(', ');
  db.prepare(
    `UPDATE session_feedback_inbox SET dropped_at = ? WHERE id IN (${placeholders})`,
  ).run(Date.now(), ...ids);
}

export function listSessionsWithUndeliveredInboxItems(): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT session_id FROM session_feedback_inbox WHERE delivered_at IS NULL AND dropped_at IS NULL`,
    )
    .all() as { session_id: string }[];
  return rows.map((r) => r.session_id);
}

/**
 * Same as listSessionsWithUndeliveredInboxItems, scoped to non-terminal,
 * non-archived sessions — used by the scheduled retry sweep (see
 * SessionManager.sweepUndeliveredInbox) so it never re-drives a terminal
 * session's resume path on its own initiative; that path stays reserved for
 * reconcileInboxAtBoot/enqueueFeedback's attemptTerminalResume opt-in.
 */
export function listNonTerminalSessionsWithUndeliveredInboxItems(): string[] {
  const terminalStatuses = Array.from(TERMINAL_SESSION_STATUSES);
  const placeholders = terminalStatuses.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT DISTINCT sfi.session_id AS session_id
       FROM session_feedback_inbox sfi
       JOIN sessions s ON s.session_id = sfi.session_id
       WHERE sfi.delivered_at IS NULL
         AND sfi.dropped_at IS NULL
         AND s.archived != 1
         AND s.status NOT IN (${placeholders})`,
    )
    .all(...terminalStatuses) as { session_id: string }[];
  return rows.map((r) => r.session_id);
}

export function countUndeliveredInboxItems(sessionId: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM session_feedback_inbox WHERE session_id = ? AND delivered_at IS NULL AND dropped_at IS NULL`,
    )
    .get(sessionId) as { count: number };
  return row.count;
}

// ─── test_request_runs ──────────────────────────────────────────────────────

export function insertTestRequestRun(
  id: string,
  projectId: string,
  contentHash: string,
  sessionId: string | null,
  requestedAt: number,
  concurrentRunCount?: number | null,
  runOrigin?: RunOrigin,
  producer?: TestRunProducer | null,
  state: TestRequestRunState = 'running',
  runKind: TestRunKind = 'full',
  baseSha?: string | null,
  worktreePath?: string | null,
  /**
   * The exact command list this run is about to execute — persisted so a
   * later request's coverage-reuse check (findCoveringSettledRun in
   * testRequestLane.ts) can compare command sets across run_kind without
   * re-deriving them from project config, which may have changed since this
   * row was written. Omitted for every call site that predates coverage
   * reuse and for the historical crash-recovery/base-probe test helpers —
   * such a row simply carries no comparable command list and is never a
   * coverage source (see listSettledPassedTestRequestRunsForCoverage).
   */
  commands?: string[] | null,
  runnerExecuted = false,
  taskId: string | null = null,
  priorityGroup: string | null = null,
): void {
  const insertRun = db.prepare(
    `INSERT INTO test_request_runs (id, project_id, content_hash, session_id, state, requested_at, started_at, finished_at, failure_reason, concurrent_run_count, run_origin, producer, run_kind, base_sha, worktree_path, commands, breadth_origin, runner_executed, task_id, priority_group)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertOutput = db.prepare(
    `INSERT OR REPLACE INTO test_request_run_output (run_id, output) VALUES (?, '')`,
  );
  db.transaction(() => {
    insertOutput.run(id);
    insertRun.run(
      id,
      projectId,
      contentHash,
      sessionId,
      state,
      requestedAt,
      // A queued row has no real start yet — requestedAt is its placeholder
      // until markTestRequestRunRunning overwrites it with the real value once
      // the semaphore permit is actually acquired.
      state === 'queued' ? requestedAt : Date.now(),
      concurrentRunCount ?? null,
      runOrigin ?? null,
      producer ?? null,
      runKind,
      baseSha ?? null,
      worktreePath ?? null,
      commands ? JSON.stringify(commands) : null,
      resolveRunBreadthOrigin(projectId, contentHash, sessionId, worktreePath),
      runnerExecuted ? 1 : 0,
      taskId,
      priorityGroup,
    );
  })();
}

/**
 * The origin a test_request_runs row is stamped with: its session when it
 * has one; else the single session owning its worktree_path (PR-gate rows
 * carry only the worktree); else one origin per content_hash. A worktree
 * path shared by several sessions is ambiguous and falls back to the
 * per-tree origin rather than guessing.
 */
function resolveRunBreadthOrigin(
  projectId: string,
  contentHash: string,
  sessionId: string | null | undefined,
  worktreePath: string | null | undefined,
): string {
  if (sessionId) return `session:${sessionId}`;
  if (worktreePath) {
    const ownerPath =
      sessionWorktreeFromGateScratch(worktreePath) ?? worktreePath;
    const owners = db
      .prepare(
        `SELECT session_id FROM sessions WHERE project_id = ? AND worktree_path = ? LIMIT 2`,
      )
      .all(projectId, ownerPath) as { session_id: string }[];
    if (owners.length === 1) return `session:${owners[0].session_id}`;
  }
  return `tree:${contentHash}`;
}

/**
 * Writes a coverage-reuse row: a request satisfied by a same-hash,
 * different-run_kind run that already covers its commands, without an
 * execution of its own. Attributed to the requesting session under the
 * request's own run_kind, copying only the covering run's verdict fields
 * (state/output/failure_reason/structured_result/oom_killed/
 * test_report_acquisition_attempted/failed_command) — never its
 * started_at/finished_at/concurrent_run_count, which would misrepresent
 * this row as an execution. `coverage_source_run_id` is set to `source.id`
 * — the field
 * execution-shaped reads (test-duration baselines, flip-rate/breadth
 * corpus, concurrency stats) filter out to exclude this row.
 */
export function insertCoverageTestRequestRun(
  newId: string,
  projectId: string,
  contentHash: string,
  sessionId: string | null,
  runKind: TestRunKind,
  baseSha: string | null,
  worktreePath: string | null,
  runOrigin: RunOrigin,
  producer: TestRunProducer | null,
  requestedCommands: string[],
  requestedAt: number,
  source: TestRequestRunRow,
): void {
  const sourceOutput = getTestRequestRunOutput(source.id);
  const insertRun = db.prepare(
    `INSERT OR IGNORE INTO test_request_runs (
       id, project_id, content_hash, session_id, state, requested_at, started_at, finished_at,
       failure_reason, structured_result, oom_killed, test_report_acquisition_attempted,
       run_origin, producer, run_kind, base_sha, worktree_path, failed_command, commands, coverage_source_run_id, breadth_origin
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    insertRun.run(
      newId,
      projectId,
      contentHash,
      sessionId,
      source.state,
      requestedAt,
      requestedAt,
      requestedAt,
      source.failure_reason,
      source.structured_result,
      source.oom_killed,
      source.test_report_acquisition_attempted,
      runOrigin,
      producer,
      runKind,
      baseSha,
      worktreePath,
      source.failed_command,
      JSON.stringify(requestedCommands),
      source.id,
      resolveRunBreadthOrigin(projectId, contentHash, sessionId, worktreePath),
    );
    upsertRunOutput(newId, sourceOutput);
  }).immediate();
}

/**
 * Withdraws a still-queued run: state -> 'failed', failure_reason ->
 * 'superseded', finished_at set, superseded_by recording either the newer
 * run's id or a PR-driven marker ('pr_merged' / 'pr_closed' / 'head_moved').
 * Never touches a row that isn't 'queued' — the caller (testRequestLane.ts's
 * withdrawal scan) only calls this after Semaphore.withdraw itself confirmed
 * the run was still queued, so this is never raced against
 * markTestRequestRunRunning.
 */
export function withdrawTestRequestRun(id: string, supersededBy: string): void {
  db.prepare(
    `UPDATE test_request_runs
     SET state = 'failed', failure_reason = 'superseded', finished_at = ?, superseded_by = ?
     WHERE id = ? AND state = 'queued'`,
  ).run(Date.now(), supersededBy, id);
}

/** Settles a still-queued run as an operator cancel: failed / 'cancelled', no verdict. */
export function cancelQueuedTestRequestRun(id: string, output: string): void {
  const update = db.prepare(
    `UPDATE test_request_runs
     SET state = 'failed', failure_reason = 'cancelled', finished_at = ?
     WHERE id = ? AND state = 'queued'`,
  );
  db.transaction(() => {
    if (update.run(Date.now(), id).changes > 0) upsertRunOutput(id, output);
  })();
}

/** Records the pre-test merge's result onto a run row. */
export function recordTestRequestRunMerge(
  id: string,
  mergedDevSha: string | null,
  conflictOutcome: string,
): void {
  db.prepare(
    `UPDATE test_request_runs SET merged_dev_sha = ?, conflict_outcome = ? WHERE id = ?`,
  ).run(mergedDevSha, conflictOutcome, id);
}

/**
 * Rebinds every queued/running run for (project, worktree) from oldHash to
 * newHash — the durable half of the lane's post-merge hash rebind.
 */
export function rebindTestRequestRunContentHash(
  projectId: string,
  worktreePath: string,
  oldHash: string,
  newHash: string,
): number {
  return db
    .prepare(
      `UPDATE test_request_runs SET content_hash = ?
       WHERE project_id = ? AND worktree_path = ? AND content_hash = ?
         AND state IN ('queued', 'running')`,
    )
    .run(newHash, projectId, worktreePath, oldHash).changes;
}

/**
 * Every run still `queued` for a (project_id, worktree_path) pair — the
 * same-worktree supersession scan's read (see admitTestRequest's stale-run
 * withdrawal and the PR-driven withdrawal on pr_merged/pr_closed/push_detected
 * in PRMergeWatcher.ts). worktree_path is the only link a pr_gate run (whose
 * session_id is always null) has back to its originating worktree.
 */
export function listQueuedTestRequestRunsForWorktree(
  projectId: string,
  worktreePath: string,
): TestRequestRunRow[] {
  return db
    .prepare(
      `SELECT ${TEST_REQUEST_RUN_COLUMNS}
       FROM test_request_runs
       WHERE project_id = ? AND worktree_path = ? AND state = 'queued'`,
    )
    .all(projectId, worktreePath) as TestRequestRunRow[];
}

/**
 * Queued runs on a session worktree itself plus queued pr_gate runs on gate
 * scratches derived from it (see combinedTree.newGateScratchPath). The scratch
 * match requires exactly one uuid after the prefix, so a sibling session whose
 * basename extends this one's (`<base>-<more>`) is never matched.
 */
export function listQueuedTestRequestRunsForSessionWorktree(
  projectId: string,
  sessionWorktreePath: string,
): TestRequestRunRow[] {
  const prefix = gateScratchPrefix(sessionWorktreePath);
  return db
    .prepare(
      `SELECT ${TEST_REQUEST_RUN_COLUMNS}
       FROM test_request_runs
       WHERE project_id = ? AND state = 'queued'
         AND (worktree_path = ?
              OR (substr(worktree_path, 1, length(?)) = ?
                  AND length(worktree_path) = length(?) + ?))`,
    )
    .all(
      projectId,
      sessionWorktreePath,
      prefix,
      prefix,
      prefix,
      GATE_SCRATCH_SUFFIX_LENGTH,
    ) as TestRequestRunRow[];
}

/**
 * Transitions a 'queued' row (inserted at admission, before the per-project
 * semaphore permit was granted — see admitTestRequest in testRequestLane.ts)
 * to 'running' once that permit is acquired, overwriting the placeholder
 * started_at/concurrent_run_count set at insert time with their real values.
 */
export function markTestRequestRunRunning(
  id: string,
  startedAt: number,
  concurrentRunCount: number | null,
  foreignConcurrentRunCount: number | null,
): void {
  db.prepare(
    `UPDATE test_request_runs SET state = 'running', started_at = ?, concurrent_run_count = ?, foreign_concurrent_run_count = ? WHERE id = ?`,
  ).run(startedAt, concurrentRunCount, foreignConcurrentRunCount, id);
}

export function setTestRequestRunConcurrentCount(
  id: string,
  concurrentRunCount: number,
): void {
  db.prepare(
    `UPDATE test_request_runs SET concurrent_run_count = ? WHERE id = ?`,
  ).run(concurrentRunCount, id);
}

export function completeTestRequestRun(
  id: string,
  state: TestRequestRunState,
  output: string,
  failureReason: TestRequestFailureReason | null = null,
  structuredResult?: string | null,
  oomKilled?: boolean,
  acquisitionAttempted?: boolean,
  failedCommand?: string | null,
  commandStats?: string | null,
  nothingExercised?: boolean,
  unclaimedPaths?: string | null,
): void {
  const update = db.prepare(
    `UPDATE test_request_runs SET state = ?, finished_at = ?, failure_reason = ?, structured_result = ?, oom_killed = ?, test_report_acquisition_attempted = ?, failed_command = ?, command_stats = ?, nothing_exercised = ?, unclaimed_paths = ? WHERE id = ?`,
  );
  db.transaction(() => {
    update.run(
      state,
      Date.now(),
      failureReason,
      structuredResult ?? null,
      oomKilled ? 1 : 0,
      acquisitionAttempted === undefined ? null : acquisitionAttempted ? 1 : 0,
      failedCommand ?? null,
      commandStats ?? null,
      nothingExercised ? 1 : 0,
      unclaimedPaths ?? null,
      id,
    );
    upsertRunOutput(id, output);
  })();
}

function upsertRunOutput(runId: string, output: string): void {
  db.prepare(
    `INSERT INTO test_request_run_output (run_id, output) VALUES (?, ?)
     ON CONFLICT(run_id) DO UPDATE SET output = excluded.output`,
  ).run(runId, output);
}

/**
 * The run's captured output, fetched by primary key from the side table.
 */
export function getTestRequestRunOutput(runId: string): string {
  const side = db
    .prepare(`SELECT output FROM test_request_run_output WHERE run_id = ?`)
    .get(runId) as { output: string } | undefined;
  return side?.output ?? '';
}

const RUN_OUTPUT_COPY_BATCH = 200;

/**
 * Copies one keyset batch of inline output into side rows for runs lacking
 * or whose side row is still empty (idempotent). Resumable: pass back
 * `nextAfterId`. `done` is true when no runs remain past the cursor, or the
 * inline column is already dropped.
 */
function copyTestRequestRunOutputBatch(
  afterId: string | null,
  batchSize = RUN_OUTPUT_COPY_BATCH,
): { copied: number; nextAfterId: string | null; done: boolean } {
  if (!hasInlineRunOutputColumn(db))
    return { copied: 0, nextAfterId: afterId, done: true };
  return db.transaction(() => {
    const ids = db
      .prepare(
        `SELECT id FROM test_request_runs WHERE id > ? ORDER BY id LIMIT ?`,
      )
      .all(afterId ?? '', batchSize) as { id: string }[];
    if (ids.length === 0)
      return { copied: 0, nextAfterId: afterId, done: true };
    const info = db
      .prepare(
        `INSERT INTO test_request_run_output (run_id, output)
         SELECT id, output FROM test_request_runs WHERE id > ? AND id <= ?
         ON CONFLICT(run_id) DO UPDATE SET output = excluded.output
         WHERE test_request_run_output.output = ''`,
      )
      .run(afterId ?? '', ids[ids.length - 1].id);
    return {
      copied: info.changes,
      nextAfterId: ids[ids.length - 1].id,
      done: ids.length < batchSize,
    };
  })();
}

let runOutputCopyTimer: ReturnType<typeof setTimeout> | null = null;

/** Starts the paced background copy (never blocks boot); stops itself when done. */
export function startTestRequestRunOutputCopy(
  intervalMs = 1000,
  initialDelayMs = 60_000,
): void {
  if (runOutputCopyTimer) return;
  let cursor: string | null = null;
  const tick = (): void => {
    runOutputCopyTimer = null;
    try {
      const r = copyTestRequestRunOutputBatch(cursor);
      cursor = r.nextAfterId;
      if (r.done) return;
    } catch (err) {
      logger.warn(`[queries] test_request_run_output copy failed: ${err}`);
      return;
    }
    runOutputCopyTimer = setTimeout(tick, intervalMs);
    runOutputCopyTimer.unref?.();
  };
  runOutputCopyTimer = setTimeout(tick, initialDelayMs);
  runOutputCopyTimer.unref?.();
}

/**
 * Overwrites just `state` on an already-completed run — used when the
 * base/flaky-attribution filter (baseAttributableFilter.ts) fully excuses a
 * raw failure (`filtered_pass`) after completeTestRequestRun already stored
 * the raw 'failed' state. Leaves output/failure_reason/structured_result
 * alone since those still describe what actually happened; only the state
 * the test_request_gate PR check reads needs to reflect the filtered
 * verdict.
 */
export function updateTestRequestRunState(
  id: string,
  state: TestRequestRunState,
): void {
  db.prepare(`UPDATE test_request_runs SET state = ? WHERE id = ?`).run(
    state,
    id,
  );
}

/**
 * Compare-and-set flip of a run from 'failed' to 'passed' plus the wake's
 * inbox row, in one transaction. Returns false (and writes nothing) when the
 * row was no longer 'failed' — i.e. another observer already won the
 * transition — so the wake is inserted at most once per run by construction.
 * The inbox row is durable the moment this commits, so a crash before
 * delivery is covered by the undelivered-inbox retry sweep / boot reconcile.
 */
export function flipRunToPassedAndEnqueueWake(
  runId: string,
  sessionId: string,
  source: string,
  payload: string,
  dedupeKey: string,
): boolean {
  const tx = db.transaction((): boolean => {
    const res = db
      .prepare(
        `UPDATE test_request_runs SET state = 'passed'
         WHERE id = ? AND state = 'failed'`,
      )
      .run(runId);
    if (res.changes === 0) return false;
    enqueueFeedbackItem(sessionId, source, payload, dedupeKey);
    return true;
  });
  return tx();
}

/**
 * The confirmed-waiting subject set: failed runs carrying the
 * awaiting-disposition marker. When `failingTestIds` is given, narrowed to
 * runs whose own recorded failures include at least one of those test ids.
 */
export function listAwaitingDispositionRuns(
  opts: { failingTestIds?: string[]; limit?: number } = {},
): TestRequestRunRow[] {
  const limit = opts.limit ?? 500;
  const ids = opts.failingTestIds;
  if (ids && ids.length === 0) return [];
  const idClause = ids
    ? `AND EXISTS (SELECT 1 FROM test_run_results r
         WHERE r.test_request_run_id = test_request_runs.id
           AND r.outcome IN ('failed', 'error')
           AND r.test_id IN (${ids.map(() => '?').join(', ')}))`
    : '';
  return db
    .prepare(
      `SELECT ${AWAITING_DISPOSITION_COLUMNS}
       FROM test_request_runs
       JOIN sessions s ON s.session_id = test_request_runs.session_id
       WHERE test_request_runs.state = 'failed'
         AND test_request_runs.awaiting_disposition_at IS NOT NULL
         AND s.status NOT IN (${BASE_TERMINAL_STATUS_SQL_LIST}) ${idClause}
       ORDER BY test_request_runs.awaiting_disposition_at ASC LIMIT ?`,
    )
    .all(...(ids ?? []), limit) as TestRequestRunRow[];
}

/**
 * One-shot wake of a waiting run that gets no excuse: clears the
 * awaiting-disposition marker (compare-and-set on the still-failed, still
 * waiting row) and enqueues the wake's inbox row in the same transaction.
 * The run stays failed. Returns false when another observer already woke it.
 */
export function wakeRunWithoutExcuseAndEnqueue(
  runId: string,
  sessionId: string,
  source: string,
  payload: string,
  dedupeKey: string,
): boolean {
  const tx = db.transaction((): boolean => {
    const res = db
      .prepare(
        `UPDATE test_request_runs SET awaiting_disposition_at = NULL
         WHERE id = ? AND state = 'failed' AND awaiting_disposition_at IS NOT NULL`,
      )
      .run(runId);
    if (res.changes === 0) return false;
    enqueueFeedbackItem(sessionId, source, payload, dedupeKey);
    return true;
  });
  return tx();
}

export function markTestRequestRunAwaitingDisposition(id: string): void {
  db.prepare(
    `UPDATE test_request_runs SET awaiting_disposition_at = ? WHERE id = ?`,
  ).run(Date.now(), id);
}

/** Clears the marker on failed runs whose session row is missing or terminal; returns rows cleared. */
export function clearAwaitingDispositionForDeadSessions(): number {
  return db
    .prepare(
      `UPDATE test_request_runs SET awaiting_disposition_at = NULL
       WHERE state = 'failed'
         AND awaiting_disposition_at IS NOT NULL
         AND (session_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM sessions s
             WHERE s.session_id = test_request_runs.session_id
               AND s.status NOT IN (${BASE_TERMINAL_STATUS_SQL_LIST})))`,
    )
    .run().changes;
}

export function clearAwaitingDisposition(id: string): void {
  db.prepare(
    `UPDATE test_request_runs SET awaiting_disposition_at = NULL WHERE id = ?`,
  ).run(id);
}

const TEST_REQUEST_RUN_COLUMNS = `id, project_id, content_hash, session_id, state, requested_at, started_at, finished_at, failure_reason, structured_result, command_stats, concurrent_run_count, oom_killed, test_report_acquisition_attempted, run_origin, producer, run_kind, base_sha, foreign_concurrent_run_count, worktree_path, superseded_by, failed_command, commands, coverage_source_run_id, awaiting_disposition_at, runner_executed, nothing_exercised, unclaimed_paths`;

const AWAITING_DISPOSITION_COLUMNS = TEST_REQUEST_RUN_COLUMNS.split(', ')
  .map((c) => `test_request_runs.${c}`)
  .join(', ');

/**
 * Every settled `passed` run for (project_id, content_hash) that carries a
 * comparable command list of its own — the coverage-reuse candidate pool
 * (see testRequestLane.ts's findCoveringSettledRun, which further filters by
 * command-set containment and base_sha). `coverage_source_run_id IS NULL`
 * excludes a coverage row from ever becoming a source for a later coverage
 * hit — only a genuine execution's verdict is ever chained. `commands IS
 * NOT NULL` excludes rows predating that column, which carry no comparable
 * list at all. The final clause is the same vacuous-pass squat guard
 * getLatestTestRequestRun applies (see that function's own doc comment): a
 * passed row whose report acquisition was attempted but never matched
 * anything carries no real verdict and must never be handed out as a
 * covering source either.
 */
export function listSettledPassedTestRequestRunsForCoverage(
  projectId: string,
  contentHash: string,
): TestRequestRunRow[] {
  return db
    .prepare<{ project_id: string; content_hash: string }>(
      `SELECT ${TEST_REQUEST_RUN_COLUMNS}
       FROM test_request_runs
       WHERE project_id = @project_id AND content_hash = @content_hash
         AND state = 'passed' AND commands IS NOT NULL
         AND coverage_source_run_id IS NULL
         AND (
           structured_result IS NOT NULL
           OR test_report_acquisition_attempted IS NOT 1
           OR nothing_exercised = 1
           OR EXISTS (
             SELECT 1 FROM test_run_summaries
             WHERE test_run_summaries.test_request_run_id = test_request_runs.id
           )
         )
       ORDER BY finished_at DESC, rowid DESC`,
    )
    .all({
      project_id: projectId,
      content_hash: contentHash,
    }) as TestRequestRunRow[];
}

/**
 * Runner-executed rows still `queued`/`running` whose last-known start
 * (started_at — a queued row's placeholder is its requested_at) is at or
 * before `cutoff`. Locally executed rows (runner_executed = 0) are never
 * returned.
 */
export function listStaleRunnerExecutedTestRequestRuns(
  cutoff: number,
): TestRequestRunRow[] {
  return db
    .prepare(
      `SELECT ${TEST_REQUEST_RUN_COLUMNS}
       FROM test_request_runs
       WHERE runner_executed = 1 AND state IN ('queued', 'running') AND started_at <= ?`,
    )
    .all(cutoff) as TestRequestRunRow[];
}

/**
 * Atomically settles a runner-executed row as `failed`/'runner_unreachable',
 * but only while it is still `queued`/`running` and still past `cutoff` — a
 * result package that settled the row first (or a re-start that moved
 * started_at forward) makes this a no-op. Returns whether the write won.
 */
export function failStaleRunnerExecutedTestRequestRun(
  id: string,
  output: string,
  cutoff: number,
): boolean {
  const update = db.prepare(
    `UPDATE test_request_runs
     SET state = 'failed', finished_at = ?, failure_reason = 'runner_unreachable'
     WHERE id = ? AND runner_executed = 1 AND state IN ('queued', 'running') AND started_at <= ?`,
  );
  return db.transaction(() => {
    const info = update.run(Date.now(), id, cutoff);
    if (info.changes > 0) upsertRunOutput(id, output);
    return info.changes > 0;
  })();
}

/** Every run still `running` — used by the boot-time crash-recovery sweep. */
export function listRunningTestRequestRuns(): TestRequestRunRow[] {
  return db
    .prepare(
      `SELECT ${TEST_REQUEST_RUN_COLUMNS}
       FROM test_request_runs WHERE state = 'running'`,
    )
    .all() as TestRequestRunRow[];
}

/**
 * Every run still `queued` — a row inserted at admission but never reaching
 * `running` because the process died before its semaphore permit was
 * acquired. Boot-time-crash-recovery counterpart to
 * listRunningTestRequestRuns above; see recoverInterruptedTestRequestRuns in
 * testRequestLane.ts, which treats both sets identically (marked `failed`,
 * never silently re-queued — an in-memory semaphore waiter dies with the
 * process, so a queued row can never resume on its own).
 */
export function listQueuedTestRequestRuns(): TestRequestRunRow[] {
  return db
    .prepare(
      `SELECT ${TEST_REQUEST_RUN_COLUMNS}
       FROM test_request_runs WHERE state = 'queued'`,
    )
    .all() as TestRequestRunRow[];
}

/**
 * True when the given session has a test_request_runs row still `queued` or
 * `running` — used by StalledPRReconciler to tell a legitimately long-running
 * verify/tests pre-review stage apart from real session silence (a polimarket
 * full suite run can take 10-21 minutes, well past session_inert_threshold_seconds).
 */
export function hasQueuedOrRunningTestRunForSession(
  sessionId: string,
): boolean {
  const row = db
    .prepare<[string], { cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM test_request_runs
       WHERE session_id = ? AND state IN ('queued', 'running')`,
    )
    .get(sessionId);
  return (row?.cnt ?? 0) > 0;
}

/**
 * Worktree-keyed counterpart to hasQueuedOrRunningTestRunForSession — for a
 * pipeline (pr_gate) run, session_id is always NULL (see
 * PreReviewPipeline.ts's runOrigin: 'pr_pipeline' spec), so a lookup that
 * needs to find such a run in flight has nothing to key on but the worktree
 * it ran against. Reads the worktree_path column persisted at
 * insertTestRequestRun time rather than scanning `output` for the path.
 */
export function hasQueuedOrRunningTestRunForWorktree(
  worktreePath: string,
): boolean {
  const prefix = gateScratchPrefix(worktreePath);
  const row = db
    .prepare<[string, string, string, string, number], { cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM test_request_runs
       WHERE state IN ('queued', 'running')
         AND (worktree_path = ?
              OR (substr(worktree_path, 1, length(?)) = ?
                  AND length(worktree_path) = length(?) + ?))`,
    )
    .get(worktreePath, prefix, prefix, prefix, GATE_SCRATCH_SUFFIX_LENGTH);
  return (row?.cnt ?? 0) > 0;
}

/**
 * Every non-running run with a structured_result but no extracted
 * test_run_results rows yet — the boot-time re-derivation sweep's work list
 * (see ingestTestRunResults in testRequestLane.ts). Catches both a crash
 * mid-ingestion and structured_result having been populated by a process
 * that predates this extraction step.
 */
export function listTestRequestRunsNeedingExtraction(
  limit: number,
): TestRequestRunRow[] {
  return db
    .prepare(
      `SELECT ${TEST_REQUEST_RUN_COLUMNS}
       FROM test_request_runs
       WHERE structured_result IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM test_run_summaries
           WHERE test_run_summaries.test_request_run_id = test_request_runs.id
         )
       ORDER BY requested_at ASC
       LIMIT ?`,
    )
    .all(limit) as TestRequestRunRow[];
}

/**
 * Cheap count companion to listTestRequestRunsNeedingExtraction — used to
 * report the extraction sweep's residual work list size (progress
 * reporting, readiness surface) without hydrating every pending row.
 */
export function countTestRequestRunsNeedingExtraction(): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM test_request_runs
       WHERE structured_result IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM test_run_summaries
           WHERE test_run_summaries.test_request_run_id = test_request_runs.id
         )`,
    )
    .get() as { n: number };
  return row.n;
}

/**
 * F2's (the orchestrator-run test gate) shared-cache read: the most
 * recently finished (non-`running`) run for (project_id, content_hash). A
 * hit means an identical whole-tree content hash already ran under this
 * project's test commands — F2 downgrades to cache-hit-only and skips
 * re-execution; a miss falls through to a real run via runProjectTestRequest,
 * which durably records into this same table.
 *
 * A `passed` row is always a genuine verdict — the process ran to completion
 * to report it. A `failed` row is ambiguous: it's produced both by a real
 * test failure and by a whole-process crash (missing dependency, OOM before
 * any test ran, etc.), so a failed row only counts as a cache hit if it
 * actually carries evidence of having executed: structured_result IS NOT
 * NULL, or at least one test_run_results row exists for it. A failed row
 * with neither is a crash record, not a verdict — it stays in the table but
 * is invisible here, so a fresh run is triggered instead of the crash being
 * served forever.
 *
 * A `passed` row is subject to the same squat-guard when it's genuinely
 * vacuous: the process exited 0 but test_report_acquisition_attempted = 1 (a
 * `test_report_glob` was configured) and structured_result is still NULL,
 * meaning collectStructuredTestResult never matched a report file — exactly
 * the shape AgentSession's PR-open gate treats as isVacuousResult(null) and
 * refuses to open a PR against (test-runner.ts's isVacuousResult). Serving
 * that row forever as a cache hit would permanently block PR creation for
 * an unchanged tree with no escape path. A passed row where
 * test_report_acquisition_attempted is 0 or NULL (no report glob configured,
 * or the column predates this tracking) is unaffected — a null
 * structured_result there carries no vacuousness signal and is replayed as
 * today; only an explicit 1 (acquisition was attempted and still came back
 * empty) counts as evidence of vacuousness.
 *
 * structured_result is also transient independent of vacuousness: the
 * test_run_results_extraction_drain scheduler job
 * (clearExtractedStructuredResultsBatch) nulls it on every row once a
 * durable test_run_summaries row has been written for it — usually within
 * minutes of the run settling. Without an escape, that sweep made every
 * passed row with an attempted acquisition permanently invisible here
 * (structured_result NULL forever after), not just the genuinely vacuous
 * ones. The EXISTS test_run_summaries clause below is that escape — the
 * same shape as the failed-row clause's EXISTS test_run_results escape
 * above, but against summaries, since a passing run never writes
 * test_run_results rows (digest-at-ingest retains only failing detail).
 *
 * `includeUnsettledCrashRows` opts a caller back into seeing those crash
 * rows (failed-crash or passed-vacuous) — base-health classification
 * (baseHealthCheck.ts) is the only one that needs the crash itself as its
 * verdict rather than a fresh run.
 */
export function getLatestTestRequestRun(
  projectId: string,
  contentHash: string,
  /**
   * When given, restricts the lookup to rows of this exact run_kind — a
   * scoped run's settled result must never be handed back for a full-run
   * lookup or vice versa (see testRequestLane.ts's settled-run guard).
   * Omitted by every read-only caller that predates run_kind (PRMergeWatcher,
   * ReviewOrchestrator, PreReviewPipeline, AgentSession, stagedIntents' PR
   * marker read), which only ever match against a 'full' row today and so
   * keep their unfiltered pre-existing behavior.
   */
  runKind?: TestRunKind,
  /**
   * When given (including explicit null), restricts the lookup to rows
   * whose base_sha exactly matches — so a base-relative scoped run computed
   * against a since-superseded base is never handed back for the current
   * base. Omitted (the default) skips this filter entirely.
   */
  baseSha?: string | null,
  /**
   * Base-branch health classification (baseHealthCheck.ts's
   * checkBaseBranchHealth) is the one caller that must see a crashed
   * (structured_result-less, report-less) failed row rather than have it
   * hidden by the squat-guard above: classifyRun/classifyTestRunOutcome are
   * specifically built to read that shape as a genuine total_fail/timeout/
   * oom verdict. Every other caller wants the squat-guard's normal
   * behavior — a crash row must never be replayed as a cache-hit verdict —
   * so this defaults to false and only base-health classification passes
   * true.
   */
  includeUnsettledCrashRows = false,
): TestRequestRunRow | undefined {
  const baseShaProvided = baseSha !== undefined;
  return db
    .prepare<{
      project_id: string;
      content_hash: string;
      run_kind: string | null;
      base_sha_provided: number;
      base_sha: string | null;
      include_unsettled_crash_rows: number;
    }>(
      `SELECT ${TEST_REQUEST_RUN_COLUMNS}
       FROM test_request_runs
       WHERE project_id = @project_id AND content_hash = @content_hash AND state NOT IN ('running', 'queued')
         AND failure_reason IS NOT 'superseded'
         AND failure_reason IS NOT 'cancelled'
         AND (@run_kind IS NULL OR run_kind = @run_kind)
         AND (@base_sha_provided = 0 OR base_sha IS @base_sha)
         AND (
           @include_unsettled_crash_rows = 1
           OR state != 'failed'
           OR coverage_source_run_id IS NOT NULL
           OR (
             failure_reason IS NOT 'timeout'
             AND failure_reason IS NOT 'oom_killed'
             AND failure_reason IS NOT 'environment_failure'
             AND oom_killed IS NOT 1
             AND (
               structured_result IS NOT NULL
               OR EXISTS (
                 SELECT 1 FROM test_run_results
                 WHERE test_run_results.test_request_run_id = test_request_runs.id
               )
             )
           )
         )
         AND (
           @include_unsettled_crash_rows = 1
           OR state != 'passed'
           OR structured_result IS NOT NULL
           OR test_report_acquisition_attempted IS NOT 1
           OR nothing_exercised = 1
           OR EXISTS (
             SELECT 1 FROM test_run_summaries
             WHERE test_run_summaries.test_request_run_id = test_request_runs.id
           )
         )
       ORDER BY finished_at DESC, rowid DESC LIMIT 1`,
    )
    .get({
      project_id: projectId,
      content_hash: contentHash,
      run_kind: runKind ?? null,
      base_sha_provided: baseShaProvided ? 1 : 0,
      base_sha: baseSha ?? null,
      include_unsettled_crash_rows: includeUnsettledCrashRows ? 1 : 0,
    }) as TestRequestRunRow | undefined;
}

/**
 * Single run by id — used to fetch a just-completed run's structured_result
 * for delivery digest rendering (see testResultDigest.ts) once
 * runProjectTestRequest resolves with only the run's id in hand.
 */
export function getTestRequestRunById(
  id: string,
): TestRequestRunRow | undefined {
  return db
    .prepare(
      `SELECT ${TEST_REQUEST_RUN_COLUMNS} FROM test_request_runs WHERE id = ?`,
    )
    .get(id) as TestRequestRunRow | undefined;
}

/**
 * The most recent run (project_id, session_id) originated — session-keyed
 * counterpart to getLatestTestRequestRun's content-hash keying, for a
 * frontend consumer (useTestLaneRunStatus) that knows its own session id but
 * has no client-side visibility into the server-computed whole-tree content
 * hash. Prefers a currently-`running` row over the latest finished one, same
 * precedence as the GET /test-request-runs route applies for the
 * content-hash lens.
 */
let _stmtLatestRunningTestRequestRunIdForSession: Database.Statement | null =
  null;
let _stmtLatestFinishedTestRequestRunIdForSession: Database.Statement | null =
  null;

export function getLatestTestRequestRunForSession(
  projectId: string,
  sessionId: string,
): TestRequestRunRow | undefined {
  _stmtLatestRunningTestRequestRunIdForSession ??= db.prepare<{
    project_id: string;
    session_id: string;
  }>(
    `SELECT id
     FROM test_request_runs
     WHERE project_id = @project_id AND session_id = @session_id AND state IN ('running', 'queued')
     ORDER BY started_at DESC, rowid DESC LIMIT 1`,
  );
  const running = _stmtLatestRunningTestRequestRunIdForSession.get({
    project_id: projectId,
    session_id: sessionId,
  }) as { id: string } | undefined;
  if (running) return getTestRequestRunById(running.id);

  return getLatestFinishedTestRequestRunForSession(projectId, sessionId);
}

/**
 * The latest *finished* (non-running/queued) run for (project_id, session_id),
 * regardless of whether a newer running/queued row exists. Callers that need
 * real, already-executed evidence — e.g. PRReviewService's evidence-section
 * builder — must use this instead of getLatestTestRequestRunForSession, whose
 * running-row precedence is correct for status display but would otherwise
 * silently drop a finished run's evidence behind an in-flight one.
 */
export function getLatestFinishedTestRequestRunForSession(
  projectId: string,
  sessionId: string,
): TestRequestRunRow | undefined {
  _stmtLatestFinishedTestRequestRunIdForSession ??= db.prepare<{
    project_id: string;
    session_id: string;
  }>(
    `SELECT id
     FROM test_request_runs
     WHERE project_id = @project_id AND session_id = @session_id AND state NOT IN ('running', 'queued')
       AND (failure_reason IS NULL OR failure_reason NOT IN ('superseded', 'cancelled'))
     ORDER BY finished_at DESC, rowid DESC LIMIT 1`,
  );
  const finished = _stmtLatestFinishedTestRequestRunIdForSession.get({
    project_id: projectId,
    session_id: sessionId,
  }) as { id: string } | undefined;
  if (!finished) return undefined;
  return getTestRequestRunById(finished.id);
}

/**
 * The PR pipeline (PreReviewPipeline) runs the merge-time full suite in the
 * coding session's own worktree but records it with session_id NULL and
 * run_origin='pr_pipeline' (see testRequestLane.ts) — so it is invisible to
 * every session_id-keyed lookup above. This is the authoritative selection
 * for PR review evidence: a finished run_kind='full' row for the PR's
 * worktree (whether it is the session's own or the pipeline's NULL-session
 * row) always outranks the session's own scoped/partial run, per the locked
 * precedence in the "Design diff-scoped test execution" task's Open
 * Question 6. Falls back to getLatestFinishedTestRequestRunForSession's
 * result when no such full run exists — today's unchanged behavior.
 *
 * `worktreePath` must be the session's own sessions.worktree_path (resolved
 * by the caller), not any content-hash-derived value — the PR pipeline
 * executes in that same worktree, verified directly for Polimarket PR #1671.
 * A NULL worktreePath (or a run with a NULL worktree_path) never matches —
 * otherwise a worktree-less run would satisfy every session's lookup.
 */
export function getAuthoritativeTestRunForPr(
  projectId: string,
  sessionId: string,
  worktreePath: string | null,
): TestRequestRunRow | undefined {
  const fullRun = db
    .prepare<{
      project_id: string;
      session_id: string;
      worktree_path: string | null;
    }>(
      `SELECT ${TEST_REQUEST_RUN_COLUMNS}
       FROM test_request_runs
       WHERE rowid IN (
         SELECT rowid FROM test_request_runs
         WHERE project_id = @project_id AND session_id = @session_id
           AND worktree_path = @worktree_path
           AND run_kind = 'full'
           AND state NOT IN ('running', 'queued')
           AND (failure_reason IS NULL OR failure_reason NOT IN ('superseded', 'cancelled'))
         UNION ALL
         SELECT rowid FROM test_request_runs
         WHERE project_id = @project_id AND session_id IS NULL
           AND worktree_path = @worktree_path
           AND run_kind = 'full'
           AND state NOT IN ('running', 'queued')
           AND (failure_reason IS NULL OR failure_reason NOT IN ('superseded', 'cancelled'))
       )
       ORDER BY finished_at DESC, rowid DESC LIMIT 1`,
    )
    .get({
      project_id: projectId,
      session_id: sessionId,
      worktree_path: worktreePath,
    }) as TestRequestRunRow | undefined;
  if (fullRun) return fullRun;
  return getLatestFinishedTestRequestRunForSession(projectId, sessionId);
}

/**
 * listTestRequestRunsForSession's PR-review counterpart for the Tests tab:
 * also surfaces the PR pipeline's NULL-session rows for the same worktree,
 * so an operator viewing a task's Tests tab can see the full-suite gate the
 * PR pipeline ran even though it never carried that session's session_id.
 * See getAuthoritativeTestRunForPr for the join-key rationale.
 */
export function listTestRequestRunsForPrSession(
  projectId: string,
  sessionId: string,
  worktreePath: string | null,
  limit = 50,
): TestRequestRunRow[] {
  return db
    .prepare<{
      project_id: string;
      session_id: string;
      worktree_path: string | null;
      limit: number;
    }>(
      `SELECT ${TEST_REQUEST_RUN_COLUMNS}
       FROM test_request_runs
       WHERE rowid IN (
         SELECT rowid FROM test_request_runs
         WHERE project_id = @project_id AND session_id = @session_id
         UNION ALL
         SELECT rowid FROM test_request_runs
         WHERE project_id = @project_id AND session_id IS NULL
           AND worktree_path = @worktree_path
       )
       ORDER BY started_at DESC, rowid DESC LIMIT @limit`,
    )
    .all({
      project_id: projectId,
      session_id: sessionId,
      worktree_path: worktreePath,
      limit,
    }) as TestRequestRunRow[];
}

/** One test_request_runs row plus its test_run_summaries outcome breakdown, when extracted. */
export interface ProjectTestRunHistoryRow {
  run: TestRequestRunRow;
  outcomeCounts: (TestOutcomeCounts & { total: number }) | null;
}

/**
 * Project-scope run-history feed: every test_request_runs row for a
 * project — running, queued, and finished alike — newest-first by
 * started_at (served by idx_test_request_runs_project_started), LEFT JOINed
 * against test_run_summaries for the per-outcome breakdown where extraction
 * has already run. This is the read model the 'tests' TopView destination
 * (frontend follow-on task) consumes; unlike listTestRequestRunsForSession,
 * it is not scoped to one session — producer (db/types.ts's TestRunProducer)
 * is what a caller uses to attribute each row back to its originating lane
 * call site.
 */
export function listTestRequestRunsForProject(
  projectId: string,
  limit = 100,
): ProjectTestRunHistoryRow[] {
  const rows = db
    .prepare<{ project_id: string; limit: number }>(
      `SELECT r.id, r.project_id, r.content_hash, r.session_id, r.state,
              r.requested_at, r.started_at, r.finished_at, r.failure_reason,
              r.structured_result, r.command_stats, r.concurrent_run_count, r.oom_killed,
              r.test_report_acquisition_attempted, r.run_origin, r.producer,
              r.run_kind, r.base_sha, r.merged_dev_sha, r.conflict_outcome,
              r.nothing_exercised, r.unclaimed_paths,
              s.passed_count, s.failed_count, s.skipped_count, s.error_count,
              s.other_count, s.total_count
       FROM test_request_runs r
       LEFT JOIN test_run_summaries s ON s.test_request_run_id = r.id
       WHERE r.project_id = @project_id
       ORDER BY r.started_at DESC, r.rowid DESC
       LIMIT @limit`,
    )
    .all({ project_id: projectId, limit }) as Array<
    TestRequestRunRow & {
      passed_count: number | null;
      failed_count: number | null;
      skipped_count: number | null;
      error_count: number | null;
      other_count: number | null;
      total_count: number | null;
    }
  >;

  return rows.map((row) => {
    const {
      passed_count,
      failed_count,
      skipped_count,
      error_count,
      other_count,
      total_count,
      ...run
    } = row;
    return {
      run,
      outcomeCounts:
        total_count == null
          ? null
          : {
              passed: passed_count ?? 0,
              failed: failed_count ?? 0,
              skipped: skipped_count ?? 0,
              error: error_count ?? 0,
              other: other_count ?? 0,
              total: total_count,
            },
    };
  });
}

/**
 * computeTestFlipRateFlag scoped to a caller-supplied set of test ids — the
 * Tests tab's per-test flip-rate annotation, restricted to test ids seen in
 * a task's own runs rather than every test in the project (listFlaggedFlakyTests'
 * scope). Reuses the same live-recompute engine and the same default
 * window/threshold settings as the lane's own auto-disposition check; no new
 * comparison logic.
 */
/**
 * Bounds how many unique test ids getTaskTestFlipRateFlags will run
 * computeTestFlipRateFlag against for a single call — a task's own runs can
 * still surface thousands of unique test ids even after
 * TEST_RUN_RESULTS_PER_RUN_CAP bounds each individual run's row count (up to
 * 50 runs × the per-run cap), and each lookup is a synchronous prepared-
 * statement execution. The cap trades completeness of the flip-rate
 * annotation for a bounded amount of synchronous DB work per request.
 */
export const FLIP_RATE_FLAG_TEST_ID_CAP = 200;

/**
 * computeTestFlipRateFlag over a caller-supplied set of test ids — the
 * set-based path shared by getTaskTestFlipRateFlags (capped, task-scoped)
 * and the flaky-rollup incremental recompute (uncapped, restricted upstream
 * to test ids with new test_run_results rows since the rollup's watermark).
 * Still one prepared-statement round trip per test id — the flip-rate window
 * is inherently per-test (an ordered outcome sequence for that id) — but
 * callers bound the id set themselves rather than looping over every test in
 * a project.
 */
function computeTestFlipRateFlagsForTestIds(
  testIds: string[],
  windowN: number,
  thresholdK: number,
): TestFlipRateFlag[] {
  return testIds.map((testId) =>
    computeTestFlipRateFlag(testId, windowN, thresholdK),
  );
}

export function getTaskTestFlipRateFlags(
  testIds: string[],
  windowN: number,
  thresholdK: number,
): TestFlipRateFlag[] {
  const uniqueIds = [...new Set(testIds)].slice(0, FLIP_RATE_FLAG_TEST_ID_CAP);
  return computeTestFlipRateFlagsForTestIds(uniqueIds, windowN, thresholdK);
}

/**
 * Clears structured_result on every other non-running row sharing this run's
 * (project_id, content_hash) key, but ONLY once that row's test_run_results
 * extraction has already happened. Call right after a run transitions out of
 * `running` — that transition makes it the latest completed run for the key
 * (see getLatestTestRequestRun's ordering), so every other row's
 * structured_result is superseded. A superseded row can still be read later
 * (a replayed same-hash verify run, a PR review, merge-watcher checks), so
 * every reader of per-test outcomes goes through orchestration/
 * runTestOutcomes.ts, which falls back to test_run_summaries/
 * test_run_results — they already retain the per-test outcome/duration
 * data those blobs duplicate. But extraction can be deferred to the
 * boot-time sweep (listTestRequestRunsNeedingExtraction) after a crash
 * mid-run, so a row whose extraction hasn't run yet still needs its
 * structured_result as the sweep's only source; clearing it here would race
 * the sweep and permanently lose that row's per-test data. Every other
 * column, and test_run_results itself, is always untouched.
 *
 * Never clears `keepRunId`'s own row — for a (project_id, content_hash) key
 * with no other run, that leaves its blob untouched forever. See
 * clearExtractedStructuredResultsBatch below for the extraction-scoped clear
 * that also covers that own-row case, from a boot/scheduler pass rather than
 * this synchronous call site.
 */
export function clearSupersededStructuredResults(
  projectId: string,
  contentHash: string,
  keepRunId: string,
): void {
  db.prepare<{
    project_id: string;
    content_hash: string;
    keep_run_id: string;
  }>(
    `UPDATE test_request_runs
     SET structured_result = NULL
     WHERE project_id = @project_id AND content_hash = @content_hash
       AND id != @keep_run_id AND structured_result IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM test_run_summaries
         WHERE test_run_summaries.test_request_run_id = test_request_runs.id
       )`,
  ).run({
    project_id: projectId,
    content_hash: contentHash,
    keep_run_id: keepRunId,
  });
}

/**
 * Bounded per-statement cap for clearExtractedStructuredResultsBatch below —
 * keeps a single UPDATE from touching an unbounded number of rows.
 */
export const STRUCTURED_RESULT_CLEAR_BATCH_CAP = 500;

/**
 * The widened, extraction-scoped clearing predicate: nulls structured_result
 * on up to `limit` rows whose extraction has already produced a
 * test_run_summaries row, regardless of whether a newer run has superseded
 * them. clearSupersededStructuredResults above only ever clears an *other*
 * row sharing a (project_id, content_hash)
 * key — a key with exactly one run (659 of 810 distinct keys, see the "Clear
 * structured_result once extraction has happened" task) never has an "other"
 * row to clear, so its blob was retained forever. This function clears a
 * run's own row too, once extraction has made the blob redundant — the same
 * test_run_summaries EXISTS guard as above still protects a row whose
 * extraction was deferred to the boot sweep after a crash.
 *
 * Must only ever be called from a boot/scheduler pass (sweepTestRunResultsExtraction
 * in testRequestLane.ts, or the one-time backfill in schema.ts), never
 * inline in the synchronous test-request completion path — clearing a run's
 * own blob the moment its extraction finishes would race stagedIntents.ts's
 * session-feedback digest read of that same row, which happens moments after
 * ingestTestRunResults returns in that path.
 *
 * Returns the number of rows cleared, so a caller can loop until a call
 * returns fewer than `limit` (exhausted) without needing a separate count
 * query per iteration.
 */
export function clearExtractedStructuredResultsBatch(
  limit: number = STRUCTURED_RESULT_CLEAR_BATCH_CAP,
): number {
  const result = db
    .prepare(
      `UPDATE test_request_runs
       SET structured_result = NULL
       WHERE id IN (
         SELECT id FROM test_request_runs
         WHERE structured_result IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM test_run_summaries
             WHERE test_run_summaries.test_request_run_id = test_request_runs.id
           )
         LIMIT ?
       )`,
    )
    .run(limit);
  return result.changes;
}

/**
 * Invalidate every recorded run for (project_id, content_hash) — F2's
 * flaky.confirm actuation path. Callers must audit this via recordEvent —
 * deletion alone is silent. The subsequent rerun (via runProjectTestRequest)
 * repopulates the cache with a fresh row.
 */
export function deleteTestRequestRunsForContentHash(
  projectId: string,
  contentHash: string,
): void {
  const params = { project_id: projectId, content_hash: contentHash };
  const runIds = `SELECT id FROM test_request_runs WHERE project_id = @project_id AND content_hash = @content_hash`;
  db.transaction(() => {
    db.prepare(
      `DELETE FROM test_run_results WHERE test_request_run_id IN (${runIds})`,
    ).run(params);
    db.prepare(
      `DELETE FROM test_run_summaries WHERE test_request_run_id IN (${runIds})`,
    ).run(params);
    db.prepare(
      `DELETE FROM test_request_runs WHERE project_id = @project_id AND content_hash = @content_hash`,
    ).run(params);
  })();
}

// ─── dependency_cache_entries ───────────────────────────────────────────────

/** Upserts a (project_id, lock_hash) row into `building` — the leader's durable claim before it runs the project's bootstrap_script. */
export function insertBuildingDependencyCacheEntry(
  projectId: string,
  lockHash: string,
): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO dependency_cache_entries (project_id, lock_hash, status, created_at, last_used_at)
     VALUES (?, ?, 'building', ?, ?)
     ON CONFLICT(project_id, lock_hash) DO UPDATE SET status = 'building', last_used_at = excluded.last_used_at`,
  ).run(projectId, lockHash, now, now);
}

export function markDependencyCacheEntryStatus(
  projectId: string,
  lockHash: string,
  status: DependencyCacheEntryStatus,
): void {
  db.prepare(
    `UPDATE dependency_cache_entries SET status = ? WHERE project_id = ? AND lock_hash = ?`,
  ).run(status, projectId, lockHash);
}

/** Only a `ready` row is a valid cache hit — see DependencyCacheEntryRow doc comment. */
export function getReadyDependencyCacheEntry(
  projectId: string,
  lockHash: string,
): DependencyCacheEntryRow | undefined {
  return db
    .prepare(
      `SELECT * FROM dependency_cache_entries WHERE project_id = ? AND lock_hash = ? AND status = 'ready'`,
    )
    .get(projectId, lockHash) as DependencyCacheEntryRow | undefined;
}

export function touchDependencyCacheEntryLastUsed(
  projectId: string,
  lockHash: string,
): void {
  db.prepare(
    `UPDATE dependency_cache_entries SET last_used_at = ? WHERE project_id = ? AND lock_hash = ?`,
  ).run(Date.now(), projectId, lockHash);
}

/** Rows still `building` — used by the boot-time crash-recovery sweep. */
export function listBuildingDependencyCacheEntries(): DependencyCacheEntryRow[] {
  return db
    .prepare(`SELECT * FROM dependency_cache_entries WHERE status = 'building'`)
    .all() as DependencyCacheEntryRow[];
}

/** `ready` rows oldest-used first — used by DependencyCacheReconciler's eviction sweep. */
export function listReadyDependencyCacheEntries(): DependencyCacheEntryRow[] {
  return db
    .prepare(
      `SELECT * FROM dependency_cache_entries WHERE status = 'ready' ORDER BY last_used_at ASC`,
    )
    .all() as DependencyCacheEntryRow[];
}

/**
 * Atomically claims a `ready` row for eviction: deletes it only if
 * `last_used_at` still matches `expectedLastUsedAt`, i.e. nothing has
 * touched (materialized from) it since the reconciler last read it. Returns
 * false if the row was touched or already gone, meaning the caller must NOT
 * delete the on-disk entry — DependencyCacheReconciler relies on this to
 * close the race between its sweep snapshot and the actual eviction.
 */
export function claimDependencyCacheEntryForEviction(
  projectId: string,
  lockHash: string,
  expectedLastUsedAt: number,
): boolean {
  const result = db
    .prepare(
      `DELETE FROM dependency_cache_entries
       WHERE project_id = ? AND lock_hash = ? AND status = 'ready' AND last_used_at = ?`,
    )
    .run(projectId, lockHash, expectedLastUsedAt);
  return result.changes > 0;
}

// ─── test_run_results ───────────────────────────────────────────────────────

let _stmtInsertTestRunResult: Database.Statement | null = null;

/**
 * Inserts every extracted test row for a run in a single transaction, so a
 * crash mid-ingestion never leaves a partial set for `hasTestRunResults` to
 * mistake for "done". No-op on an empty `tests` list.
 */
export function insertTestRunResults(
  testRequestRunId: string,
  projectId: string,
  tests: NewTestRunResultRow[],
  concurrentRunCount: number | null,
  oomKilled: boolean,
): void {
  if (tests.length === 0) return;
  _stmtInsertTestRunResult ??= db.prepare<{
    test_request_run_id: string;
    project_id: string;
    test_id: string;
    name: string;
    outcome: string;
    duration_ms: number;
    concurrent_run_count: number | null;
    oom_killed: number;
    failure_message: string | null;
    failure_trace_excerpt: string | null;
    markers: string | null;
    created_at: number;
  }>(`
    INSERT INTO test_run_results
      (test_request_run_id, project_id, test_id, name, outcome, duration_ms, concurrent_run_count, oom_killed, failure_message, failure_trace_excerpt, markers, created_at)
    VALUES
      (@test_request_run_id, @project_id, @test_id, @name, @outcome, @duration_ms, @concurrent_run_count, @oom_killed, @failure_message, @failure_trace_excerpt, @markers, @created_at)
  `);
  const stmt = _stmtInsertTestRunResult;
  const insertAll = db.transaction((items: NewTestRunResultRow[]) => {
    const now = Date.now();
    for (const item of items) {
      stmt.run({
        test_request_run_id: testRequestRunId,
        project_id: projectId,
        test_id: item.test_id,
        name: item.name,
        outcome: item.outcome,
        duration_ms: item.duration_ms,
        concurrent_run_count: concurrentRunCount,
        oom_killed: oomKilled ? 1 : 0,
        failure_message: item.failureMessage ?? null,
        failure_trace_excerpt: item.failureTraceExcerpt ?? null,
        markers:
          item.markers && item.markers.length > 0
            ? JSON.stringify(item.markers)
            : null,
        created_at: now,
      });
    }
  });
  insertAll(tests);
}

/**
 * Deletes test_run_results rows (any outcome) with created_at < cutoffMs in
 * batches of at most batchSize, looping until a batch comes back short.
 * Returns the total number of rows deleted.
 */
export function pruneTestRunResultsOlderThan(
  cutoffMs: number,
  batchSize: number,
): number {
  const stmt = db.prepare(
    `DELETE FROM test_run_results WHERE id IN (
       SELECT id FROM test_run_results WHERE created_at < ? LIMIT ?
     )`,
  );
  let total = 0;
  while (true) {
    const { changes } = stmt.run(cutoffMs, batchSize);
    total += changes;
    if (changes < batchSize) break;
  }
  return total;
}

const INCREMENTAL_VACUUM_CHUNK_PAGES = 2000; // ~8 MB per chunk
const INCREMENTAL_VACUUM_MAX_PAGES_PER_TICK = 50_000;

/** Reclaims at most `pages` freelist pages; returns the number reclaimed. */
function incrementalVacuumChunk(pages: number): number {
  const before = db.pragma('freelist_count', { simple: true }) as number;
  if (before <= 0) return 0;
  db.pragma(`incremental_vacuum(${Math.max(1, Math.floor(pages))})`);
  const after = db.pragma('freelist_count', { simple: true }) as number;
  return Math.max(0, before - after);
}

/**
 * Reclaims freelist pages in bounded chunks, yielding to the event loop
 * between chunks, until the freelist is empty or maxPagesPerTick is spent.
 */
export async function reclaimFreelistBounded(
  opts: {
    chunkPages?: number;
    maxPagesPerTick?: number;
  } = {},
): Promise<number> {
  const chunkPages = opts.chunkPages ?? INCREMENTAL_VACUUM_CHUNK_PAGES;
  const maxPages =
    opts.maxPagesPerTick ?? INCREMENTAL_VACUUM_MAX_PAGES_PER_TICK;
  let reclaimed = 0;
  while (reclaimed < maxPages) {
    const got = incrementalVacuumChunk(
      Math.min(chunkPages, maxPages - reclaimed),
    );
    if (got <= 0) break;
    reclaimed += got;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return reclaimed;
}

// ─── test_run_summaries ─────────────────────────────────────────────────────

/**
 * True once this run's ingestion (summary + failure rows + digest) has been
 * written. Two roles, same predicate: the extraction sweep's own
 * idempotency check (has this run already been processed), and — for every
 * reader that used to branch on structured_result being null — the
 * canonical "was this run's report durably captured" signal.
 * structured_result itself is transient (clearExtractedStructuredResultsBatch
 * nulls it once this row exists), so a null value there is ambiguous: "never
 * acquired" pre-sweep, or "acquired and already recorded here" post-sweep.
 * This is what disambiguates the two — see getLatestTestRequestRun's own
 * EXISTS test_run_summaries escape for the SQL-level twin of this check.
 */
export function runHasExtractedReport(testRequestRunId: string): boolean {
  const row = db
    .prepare(`SELECT 1 FROM test_run_summaries WHERE test_request_run_id = ?`)
    .get(testRequestRunId);
  return row !== undefined;
}

export function getTestRunSummary(
  testRequestRunId: string,
): TestRunSummaryRow | undefined {
  return db
    .prepare(`SELECT * FROM test_run_summaries WHERE test_request_run_id = ?`)
    .get(testRequestRunId) as TestRunSummaryRow | undefined;
}

let _stmtInsertTestRunSummary: Database.Statement | null = null;

function insertTestRunSummary(
  testRequestRunId: string,
  projectId: string,
  counts: TestOutcomeCounts,
  totalCount: number,
  totalDurationMs: number,
  concurrentRunCount: number | null,
  oomKilled: boolean,
  incomplete: boolean,
): void {
  _stmtInsertTestRunSummary ??= db.prepare<{
    test_request_run_id: string;
    project_id: string;
    passed_count: number;
    failed_count: number;
    skipped_count: number;
    error_count: number;
    other_count: number;
    total_count: number;
    total_duration_ms: number;
    concurrent_run_count: number | null;
    oom_killed: number;
    incomplete: number;
    created_at: number;
  }>(`
    INSERT INTO test_run_summaries
      (test_request_run_id, project_id, passed_count, failed_count, skipped_count, error_count, other_count, total_count, total_duration_ms, concurrent_run_count, oom_killed, incomplete, created_at)
    VALUES
      (@test_request_run_id, @project_id, @passed_count, @failed_count, @skipped_count, @error_count, @other_count, @total_count, @total_duration_ms, @concurrent_run_count, @oom_killed, @incomplete, @created_at)
  `);
  _stmtInsertTestRunSummary.run({
    test_request_run_id: testRequestRunId,
    project_id: projectId,
    passed_count: counts.passed,
    failed_count: counts.failed,
    skipped_count: counts.skipped,
    error_count: counts.error,
    other_count: counts.other,
    total_count: totalCount,
    total_duration_ms: totalDurationMs,
    concurrent_run_count: concurrentRunCount,
    oom_killed: oomKilled ? 1 : 0,
    incomplete: incomplete ? 1 : 0,
    created_at: Date.now(),
  });
}

// ─── test_perf_baselines digest ─────────────────────────────────────────────
// The durable, fixed-width replacement for the per-test-id windowed reads
// that used to run against raw test_run_results rows
// (listRecentValidTestDurations, computeTestFlipRateFlag), now that passing
// results never get a row there. Every ingested (valid, per the existing
// concurrent_run_count = 0 AND oom_killed = 0 predicate) sample appends to
// two JSON arrays on the test's test_perf_baselines row: a duration ring
// (every valid outcome) and an outcome sequence (only 'passed'/'failed',
// matching computeTestFlipRateFlag's existing outcome filter). Both are
// newest-last and trimmed to a fixed capacity on every write, so neither
// grows with ingestion volume.

/** recordTestPerfDigestSample's per-test result, handed back to the in-transaction caller (ingestTestRunResultsTx). */
export interface TestPerfDigestSampleResult {
  /** False when only the outcome side advanced (a concurrent run) — durations/baseline are unchanged. */
  durationAdmitted: boolean;
}

/**
 * test_perf_baselines' t/updated_at columns hold whichever unit their writer
 * used: the live path (recordTestPerfDigestSample, via
 * ingestTestRunResultsTx's `baseSequence = Date.now() * 1000`) stamps
 * microseconds deliberately, to give every test in a run a unique, monotonic
 * sequence — but a historical backfill stamped milliseconds and was never
 * migrated, so both units coexist on rows written before the cutover. Any
 * epoch-millisecond cutoff callers pass in (a PR's created_at, a
 * computedAt-derived staleness bound) needs to be compared against whichever
 * unit a given stored value actually used.
 *
 * `THRESHOLD` sits between the millisecond and microsecond forms of any
 * plausible date: a millisecond timestamp for any date since 2001 is still
 * under 1e15, while a microsecond timestamp for any date since 1970 is
 * already over 1.7e18. Values under the threshold are treated as
 * milliseconds and scaled up; values at/above it are already microseconds.
 * This also makes it safe to run on the incoming cutoff itself (always a
 * legitimate epoch-millisecond value, so always converted).
 */
const MS_VS_US_THRESHOLD = 1e15;

function toDigestMicros(value: number): number {
  return value < MS_VS_US_THRESHOLD ? value * 1000 : value;
}

let _stmtUpsertTestPerfDigest: Database.Statement | null = null;

/**
 * Appends one sample to test_id's digest row, creating it if this is the
 * first sample ever seen for it. `sequencedAt` is a caller-assigned
 * strictly-increasing value (see ingestTestRunResultsTx) rather than a fresh
 * Date.now() call here — the flip-rate rollup candidate scan pages on this
 * column (project_id, updated_at, test_id), so it must never regress once
 * written, which a second independent Date.now() writer (e.g.
 * upsertTestPerfBaseline) could easily do by racing ahead or behind within
 * the same millisecond across thousands of tests in one run.
 *
 * Admission is split: outcome samples (P/F) are appended unless the run was
 * OOM-killed or timed out (contention-induced), regardless of concurrency;
 * duration samples are appended only for a clean solo run (no peer, no
 * foreign peer), since contention inflates timings. Otherwise a no-op.
 *
 * On a brand-new test_id, the INSERT branch below writes
 * median_duration_ms/mad_duration_ms/sample_count/is_regressed as literal
 * zeros — real values only land once upsertTestPerfBaseline's own recompute
 * runs. That's never externally observable: ingestTestRunResultsTx's
 * transaction (which calls this once per test) and testRequestLane.ts's
 * immediately-following computeTestPerfBaseline loop both run synchronously,
 * with no I/O yield point between them, so nothing outside this same call
 * stack can read the zero-placeholder row. The only way to see it is a hard
 * process crash inside that window, and even then it self-heals on this
 * test_id's next ingestion — and every existing reader (e.g.
 * getRegressedTestsForProject's `is_regressed = 1` filter) already treats a
 * sample_count = 0 row as "nothing to report", not a real baseline.
 */
export function recordTestPerfDigestSample(
  testId: string,
  projectId: string,
  name: string,
  outcome: string,
  durationMs: number,
  concurrentRunCount: number | null,
  oomKilled: boolean,
  sequencedAt: number,
  markers?: string[],
  foreignConcurrentRunCount?: number | null,
  contentHash?: string | null,
  timedOut?: boolean,
  runId?: string | null,
): TestPerfDigestSampleResult | null {
  if (oomKilled || timedOut) return null;
  const durationAdmitted =
    concurrentRunCount === 0 && (foreignConcurrentRunCount ?? 0) === 0;
  const outcomeAdmitted = outcome === 'passed' || outcome === 'failed';
  if (!durationAdmitted && !outcomeAdmitted) return null;

  _stmtUpsertTestPerfDigest ??= db.prepare<{
    test_id: string;
    project_id: string;
    name: string;
    last_duration_ms: number;
    markers: string | null;
    updated_at: number;
  }>(`
    INSERT INTO test_perf_baselines
      (test_id, project_id, name, median_duration_ms, mad_duration_ms, sample_count, last_duration_ms, is_regressed, markers, updated_at)
    VALUES
      (@test_id, @project_id, @name, 0, 0, 0, @last_duration_ms, 0, @markers, @updated_at)
    ON CONFLICT(test_id) DO UPDATE SET
      project_id = excluded.project_id,
      name = excluded.name,
      markers = COALESCE(excluded.markers, test_perf_baselines.markers),
      updated_at = excluded.updated_at
  `);
  _stmtUpsertTestPerfDigest.run({
    test_id: testId,
    project_id: projectId,
    name,
    last_duration_ms: durationAdmitted ? durationMs : 0,
    markers: markers && markers.length > 0 ? JSON.stringify(markers) : null,
    updated_at: sequencedAt,
  });

  insertTestSample(db, {
    testId,
    projectId,
    runId: runId ?? null,
    sequencedAt,
    outcome: outcomeAdmitted ? (outcome === 'passed' ? 'P' : 'F') : null,
    durationMs: durationAdmitted ? durationMs : null,
    contentHash: contentHash || null,
  });
  pruneTestSamples(db, testId);

  return { durationAdmitted };
}

/** Per-project count of digest elements the test_sample projection fails to reproduce; see verifyTestSamples. */
export function verifyTestSampleDigestParity(): TestSampleVerificationRow[] {
  return verifyTestSamples(db);
}

let lastIngestSequenceEnd = 0;

/**
 * Ingests one completed run's extracted test results: writes a
 * test_run_summaries row (outcome counts + total duration), writes a
 * test_run_results row only for non-passing outcomes, and folds every
 * outcome (passing included) into the test_perf_baselines digest — all in
 * one transaction, so a crash mid-ingestion never leaves the summary marker
 * without its digest updates or vice versa. Returns the computed counts so
 * the caller (ingestTestRunResults in testRequestLane.ts) can log/inspect
 * them without a second read.
 *
 * `onDigestSample`, when supplied, is invoked once per distinct test_id that
 * got a recorded digest sample (last-write-wins if a test_id repeats within
 * `tests`), synchronously inside this same transaction — never for a test
 * whose sample recordTestPerfDigestSample skipped (a non-solo run: a peer,
 * an OOM kill, or a foreign concurrent run). This is what lets the caller do
 * its own baseline/flip-rate writes as part of the one commit instead of an
 * autocommit statement per test, and read the post-record digest state from
 * memory instead of re-querying it.
 */
export function ingestTestRunResultsTx(
  testRequestRunId: string,
  projectId: string,
  tests: NewTestRunResultRow[],
  concurrentRunCount: number | null,
  oomKilled: boolean,
  incomplete: boolean,
  foreignConcurrentRunCount?: number | null,
  contentHash?: string | null,
  onDigestSample?: (testId: string, sample: TestPerfDigestSampleResult) => void,
  timedOut?: boolean,
): TestOutcomeCounts {
  const counts: TestOutcomeCounts = {
    passed: 0,
    failed: 0,
    skipped: 0,
    error: 0,
    other: 0,
  };
  let totalDurationMs = 0;
  for (const t of tests) {
    totalDurationMs += t.duration_ms;
    if (t.outcome === 'passed') counts.passed++;
    else if (t.outcome === 'failed') counts.failed++;
    else if (t.outcome === 'skipped') counts.skipped++;
    else if (t.outcome === 'error') counts.error++;
    else counts.other++;
  }
  const failing = tests.filter((t) => t.outcome !== 'passed');
  // Strictly beyond any prior ingestion's range: test_sample's (test_id,
  // sequenced_at) key would otherwise silently drop a same-ms sample.
  const baseSequence = Math.max(Date.now() * 1000, lastIngestSequenceEnd);
  lastIngestSequenceEnd = baseSequence + tests.length;

  const tx = db.transaction(() => {
    insertTestRunResults(
      testRequestRunId,
      projectId,
      failing,
      concurrentRunCount,
      oomKilled,
    );
    insertTestRunSummary(
      testRequestRunId,
      projectId,
      counts,
      tests.length,
      totalDurationMs,
      concurrentRunCount,
      oomKilled,
      incomplete,
    );
    const digestResults = new Map<string, TestPerfDigestSampleResult>();
    tests.forEach((t, index) => {
      const result = recordTestPerfDigestSample(
        t.test_id,
        projectId,
        t.name,
        t.outcome,
        t.duration_ms,
        concurrentRunCount,
        oomKilled,
        baseSequence + index,
        t.markers,
        foreignConcurrentRunCount,
        contentHash,
        timedOut,
        testRequestRunId,
      );
      if (result) digestResults.set(t.test_id, result);
    });
    if (onDigestSample) {
      for (const [testId, result] of digestResults) {
        onDigestSample(testId, result);
      }
    }
  });
  tx();
  return counts;
}

/** Batch bound for testRunIngestionWorker.ts's per-transaction extraction commits. */
export const TEST_RUN_INGESTION_WORKER_BATCH_SIZE = 500;

export interface TestRunIngestionWorkerResult {
  alreadyExtracted: boolean;
  processed: number;
  /** Number of write transactions committed against this run's tables — 0 when alreadyExtracted or via the sync fallback. */
  commitCount: number;
}

/**
 * Dispatches one completed run's full extraction + digest + baseline
 * recompute (ingestTestRunResultsTx's write-side plus
 * orchestration/testRequestLane.ts's computeTestPerfBaseline, folded
 * together) to testRunIngestionWorker.ts on a worker thread, mirroring
 * replaceFlaggedFlakyTestsRollupOffMainThread's precedent — see that
 * function and flakyTestRollupWorker.ts's doc comment for why this can't
 * import db.ts/queries.ts and instead opens its own connection against the
 * same on-disk file.
 *
 * Falls back to the caller-supplied `syncFallback` for `:memory:`/no
 * `targetPath` (test-mode databases have no on-disk file a worker thread
 * could open), keeping the existing unit-test suite runnable without a real
 * worker thread.
 *
 * Callers MUST single-flight dispatch per project — see
 * testRequestLane.ts's per-project ingestion queue; two connections against
 * the same file racing recordTestPerfDigestSample's read-modify-write would
 * last-writer-wins and silently drop samples.
 */
export function ingestTestRunResultsOffMainThread(
  targetPath: string | undefined,
  args: {
    testRequestRunId: string;
    projectId: string;
    tests: NewTestRunResultRow[];
    concurrentRunCount: number | null;
    oomKilled: boolean;
    incomplete: boolean;
    foreignConcurrentRunCount: number | null;
    timedOut: boolean;
    contentHash: string | null;
    flipRateWindowN: number;
    flipRateThresholdK: number;
  },
  syncFallback: () => void,
): Promise<TestRunIngestionWorkerResult> {
  if (!targetPath || targetPath === ':memory:') {
    syncFallback();
    return Promise.resolve({
      alreadyExtracted: false,
      processed: args.tests.length,
      commitCount: 0,
    });
  }
  return new Promise((resolve, reject) => {
    const isTsNode = __filename.endsWith('.ts');
    const workerPath = path.join(
      __dirname,
      isTsNode ? 'testRunIngestionWorker.ts' : 'testRunIngestionWorker.js',
    );
    const worker = new Worker(workerPath, {
      workerData: {
        dbPath: targetPath,
        testRequestRunId: args.testRequestRunId,
        projectId: args.projectId,
        tests: args.tests,
        concurrentRunCount: args.concurrentRunCount,
        oomKilled: args.oomKilled,
        incomplete: args.incomplete,
        foreignConcurrentRunCount: args.foreignConcurrentRunCount,
        timedOut: args.timedOut,
        contentHash: args.contentHash,
        batchSize: TEST_RUN_INGESTION_WORKER_BATCH_SIZE,
        flipRateWindowN: args.flipRateWindowN,
        flipRateThresholdK: args.flipRateThresholdK,
      },
      execArgv: isTsNode ? ['-r', 'ts-node/register/transpile-only'] : [],
    });
    let settled = false;
    worker.once(
      'message',
      (
        msg:
          | { ok: true; result: TestRunIngestionWorkerResult }
          | { ok: false; error: string },
      ) => {
        settled = true;
        if (msg.ok) {
          resolve(msg.result);
        } else {
          reject(new Error(`[test_run_ingestion] worker failed: ${msg.error}`));
        }
        void worker.terminate();
      },
    );
    worker.once('error', (err) => {
      settled = true;
      reject(err);
    });
    worker.once('exit', (code) => {
      if (!settled) {
        reject(
          new Error(
            `[test_run_ingestion] worker exited with code ${code} before reporting a result`,
          ),
        );
      }
    });
  });
}

/**
 * Per-run cap for listTestRunResultsForRun. Since ingestTestRunResultsTx
 * only writes a test_run_results row for non-passing outcomes, this now
 * returns only a run's failing tests, not every test in it — callers that
 * need the full per-outcome counts (including how many passed) should read
 * the run's test_run_summaries row (getTestRunSummary) instead; that's the
 * "per-run reads that enumerate every test" digest replacement.
 */
export const TEST_RUN_RESULTS_PER_RUN_CAP = 500;

export function listTestRunResultsForRun(
  testRequestRunId: string,
  limit: number = TEST_RUN_RESULTS_PER_RUN_CAP,
): TestRunResultRow[] {
  return db
    .prepare(
      `SELECT id, test_request_run_id, project_id, test_id, name, outcome, duration_ms, concurrent_run_count, oom_killed, failure_message, failure_trace_excerpt, created_at
       FROM test_run_results
       WHERE test_request_run_id = ?
       ORDER BY id ASC
       LIMIT ?`,
    )
    .all(testRequestRunId, limit) as TestRunResultRow[];
}

/** Total test_run_results row count for one run — used to detect truncation against TEST_RUN_RESULTS_PER_RUN_CAP without pulling every row. */
export function countTestRunResultsForRun(testRequestRunId: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) as count FROM test_run_results WHERE test_request_run_id = ?`,
    )
    .get(testRequestRunId) as { count: number };
  return row.count;
}

// ─── test_perf_baselines ────────────────────────────────────────────────────

/**
 * Newest `limit` duration-bearing test_sample rows (clean solo runs only —
 * recordTestPerfDigestSample's admission rule), newest first. `limit` must not
 * exceed the test_sample duration retention (32).
 */
export function listRecentValidTestDurations(
  testId: string,
  limit: number,
): number[] {
  return readRecentTestDurations(db, testId, limit);
}

const LIST_PASSED_DURATION_SAMPLES_SQL = `SELECT s.test_id AS test_id, COALESCE(b.name, '') AS name, s.duration_ms AS duration_ms
       FROM test_sample s
       LEFT JOIN test_perf_baselines b ON b.test_id = s.test_id
       WHERE s.run_id = ? AND s.outcome = 'P' AND s.duration_ms > ?`;

/** Passed test_sample rows one run wrote with duration_ms above minDurationMs, with the test's last-known name. */
export function listPassedDurationSamplesForRun(
  runId: string,
  minDurationMs = 0,
): { test_id: string; name: string; duration_ms: number }[] {
  return db
    .prepare(LIST_PASSED_DURATION_SAMPLES_SQL)
    .all(runId, minDurationMs) as {
    test_id: string;
    name: string;
    duration_ms: number;
  }[];
}

const PRE_SESSION_BASELINE_CHUNK = 500;

/**
 * Median duration per test over duration-bearing test_sample rows that
 * predate the session: rows sequenced before the session's started_at, of
 * runs by a different session (a NULL session_id counts as different) or with
 * a NULL run_id (backfill). Runs on the session's worktree or its
 * .gate-scratch trees (the PR's own gate runs) and the judged run's own rows
 * are always excluded. Tests with no such row are absent from the result.
 */
export function getPreSessionDurationMedians(
  testIds: string[],
  sessionId: string,
  excludeRunId: string,
): Map<string, number> {
  const out = new Map<string, number>();
  const session = getStmtGetSession().get({ session_id: sessionId }) as
    | { started_at: number | null; worktree_path: string | null }
    | undefined;
  // sequenced_at is ms or µs (see toDigestMicros); compare in µs.
  const startedMicros = session?.started_at
    ? toDigestMicros(session.started_at)
    : Number.MAX_SAFE_INTEGER;
  const worktree = session?.worktree_path ?? null;
  const scratchLike = worktree
    ? `${gateScratchPrefix(worktree).replace(/[\\%_]/g, '\\$&')}%`
    : null;
  for (let i = 0; i < testIds.length; i += PRE_SESSION_BASELINE_CHUNK) {
    const chunk = testIds.slice(i, i + PRE_SESSION_BASELINE_CHUNK);
    const rows = db
      .prepare(
        `SELECT s.test_id AS test_id, s.duration_ms AS duration_ms
         FROM test_sample s
         LEFT JOIN test_request_runs r ON r.id = s.run_id
         WHERE s.test_id IN (${chunk.map(() => '?').join(',')})
           AND s.duration_ms IS NOT NULL
           AND (s.run_id IS NULL OR (s.run_id != ? AND r.session_id IS NOT ?))
           AND (CASE WHEN s.sequenced_at < 1e15 THEN s.sequenced_at * 1000 ELSE s.sequenced_at END) < ?
           AND (r.worktree_path IS NULL OR (r.worktree_path IS NOT ? AND (? IS NULL OR r.worktree_path NOT LIKE ? ESCAPE '\\')))`,
      )
      .all(
        ...chunk,
        excludeRunId,
        sessionId,
        startedMicros,
        worktree,
        scratchLike,
        scratchLike,
      ) as {
      test_id: string;
      duration_ms: number;
    }[];
    const byTest = new Map<string, number[]>();
    for (const r of rows) {
      const list = byTest.get(r.test_id);
      if (list) list.push(r.duration_ms);
      else byTest.set(r.test_id, [r.duration_ms]);
    }
    for (const [testId, list] of byTest) {
      list.sort((a, b) => a - b);
      const mid = list.length >> 1;
      out.set(
        testId,
        list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2,
      );
    }
  }
  return out;
}

let _stmtUpsertTestPerfBaseline: Database.Statement | null = null;

/**
 * Recomputes (not appends) the median/MAD summary columns for a test_id's
 * already-existing identity row. Never touches project_id/name/updated_at —
 * those are owned exclusively by recordTestPerfDigestSample, whose caller-assigned `updated_at` value
 * the flip-rate rollup candidate scan depends on staying monotonic; a second
 * Date.now() writer here could regress it.
 */
export function upsertTestPerfBaseline(row: NewTestPerfBaselineRow): void {
  _stmtUpsertTestPerfBaseline ??= db.prepare<{
    test_id: string;
    median_duration_ms: number;
    mad_duration_ms: number;
    sample_count: number;
    last_duration_ms: number;
    is_regressed: number;
    updated_at: number;
  }>(`
    INSERT INTO test_perf_baselines
      (test_id, median_duration_ms, mad_duration_ms, sample_count, last_duration_ms, is_regressed, updated_at)
    VALUES
      (@test_id, @median_duration_ms, @mad_duration_ms, @sample_count, @last_duration_ms, @is_regressed, @updated_at)
    ON CONFLICT(test_id) DO UPDATE SET
      median_duration_ms = excluded.median_duration_ms,
      mad_duration_ms = excluded.mad_duration_ms,
      sample_count = excluded.sample_count,
      last_duration_ms = excluded.last_duration_ms,
      is_regressed = excluded.is_regressed
  `);
  _stmtUpsertTestPerfBaseline.run({
    test_id: row.test_id,
    median_duration_ms: row.median_duration_ms,
    mad_duration_ms: row.mad_duration_ms,
    sample_count: row.sample_count,
    last_duration_ms: row.last_duration_ms,
    is_regressed: row.is_regressed ? 1 : 0,
    updated_at: Date.now(),
  });
}

export function getTestPerfBaseline(
  testId: string,
): TestPerfBaselineRow | undefined {
  return db
    .prepare(`SELECT * FROM test_perf_baselines WHERE test_id = ?`)
    .get(testId) as TestPerfBaselineRow | undefined;
}

export interface TestFlipRateFlag {
  testId: string;
  sampleCount: number;
  transitionCount: number;
  flagged: boolean;
}

/**
 * Live pass<->fail flip-rate flag for one test id, recomputed from its last
 * `windowN` valid samples (concurrent_run_count = 0 and oom_killed = false —
 * a row failing either check never occupies a window slot, so it can't be a
 * pass, a fail, or a transition). A pass<->fail pair only counts as a
 * transition when both samples carry the same content_hash (`h`) — a
 * genuine regression a PR introduces fails on that PR's tree and passes on
 * every other tree, which is an alternation across distinct hashes, not
 * within one; only a same-tree flip is evidence of flakiness. Legacy
 * samples with no `h` (or a hash mismatch across the pair) never count.
 * Flagged once transitionCount >= thresholdK.
 * Nothing is persisted here — every call reflects the current window, so the
 * flag clears on its own the moment a fresh ingestion's recomputation drops
 * the transition count back below K; there is no sticky marker to reset.
 *
 * Reads the newest outcome-bearing test_sample rows. `windowN` must not
 * exceed the test_sample outcome retention (200) — see flip_rate_window_n's
 * .max() bound in config/settings.ts.
 */
export function computeTestFlipRateFlag(
  testId: string,
  windowN: number,
  thresholdK: number,
  // Excludes samples at/after this timestamp — the lane-side flaky
  // auto-disposition's "predates this PR's first run" masking guard
  // (see PRMergeWatcher.tryF2LaneAutoDisposition). Defaults to "no cutoff"
  // for every other caller (listFlaggedFlakyTests, the lane-health rollup).
  beforeMs: number = Number.MAX_SAFE_INTEGER,
): TestFlipRateFlag {
  const windowed = readRecentTestOutcomes(
    db,
    testId,
    windowN,
    beforeMs === Number.MAX_SAFE_INTEGER ? undefined : beforeMs,
  );

  let transitionCount = 0;
  for (let i = 1; i < windowed.length; i++) {
    const prev = windowed[i - 1];
    const cur = windowed[i];
    if (cur.o !== prev.o && prev.h && cur.h && prev.h === cur.h) {
      transitionCount++;
    }
  }

  return {
    testId,
    sampleCount: windowed.length,
    transitionCount,
    flagged: transitionCount >= thresholdK,
  };
}

export interface TestFailureBreadthFlag {
  testId: string;
  distinctContentHashCount: number;
  flagged: boolean;
}

let _stmtTestFailureBreadth: Database.Statement | null = null;
let _stmtTestFailureBreadthMessages: Database.Statement | null = null;
let _stmtSessionsForBreadthSeed: Database.Statement | null = null;
let _stmtSessionsForBreadthTask: Database.Statement | null = null;

/** The subject's own runs, excluded from a breadth count by identity. */
export interface BreadthOwnTree {
  sessionIds: string[];
  worktreePaths: string[];
  /** Normalized ids of the task(s) the subject's sessions belong to — the scope of any operator test override. */
  taskNorms?: string[];
}

/** Every session of the subject's task (same project), plus the given ids. */
export function resolveBreadthOwnTree(
  projectId: string,
  subject: { sessionId?: string | null; worktreePath?: string | null },
): BreadthOwnTree {
  const sessionIds = new Set<string>();
  const worktreePaths = new Set<string>();
  const taskNorms = new Set<string>();
  if (subject.sessionId) sessionIds.add(subject.sessionId);
  if (subject.worktreePath) worktreePaths.add(subject.worktreePath);

  type Seed = {
    session_id: string;
    task_id: string | null;
    worktree_path: string | null;
  };
  const addSeed = (r: Seed): void => {
    sessionIds.add(r.session_id);
    if (r.worktree_path) worktreePaths.add(r.worktree_path);
    if (r.task_id) taskNorms.add(normalizeBoardId(r.task_id));
  };

  if (subject.sessionId) {
    const row = getStmtGetSession().get({ session_id: subject.sessionId }) as
      | Seed
      | undefined;
    if (row) addSeed(row);
  }
  if (subject.worktreePath) {
    _stmtSessionsForBreadthSeed ??= db.prepare<{
      project_id: string;
      worktree_path: string;
    }>(`
      SELECT session_id, task_id, worktree_path FROM sessions
      WHERE project_id = @project_id AND worktree_path = @worktree_path
    `);
    for (const r of _stmtSessionsForBreadthSeed.all({
      project_id: projectId,
      worktree_path: subject.worktreePath,
    }) as Seed[]) {
      addSeed(r);
    }
  }

  _stmtSessionsForBreadthTask ??= db.prepare<{
    project_id: string;
    a: string;
    b: string;
  }>(`
    SELECT session_id, task_id, worktree_path FROM sessions
    WHERE project_id = @project_id AND task_id_norm IN (@a, @b)
  `);
  for (const norm of taskNorms) {
    const rows = _stmtSessionsForBreadthTask.all({
      project_id: projectId,
      a: norm,
      b: 'notion:' + norm,
    }) as Seed[];
    for (const r of rows) {
      sessionIds.add(r.session_id);
      if (r.worktree_path) worktreePaths.add(r.worktree_path);
    }
  }
  return {
    sessionIds: [...sessionIds],
    worktreePaths: [...worktreePaths],
    taskNorms: [...taskNorms],
  };
}

function isTerminalTaskStatusInCache(taskId: string): boolean {
  const row = getTaskCache(normalizeTaskId(taskId));
  if (!row) return false;
  try {
    const status = (JSON.parse(row.raw_json) as { status?: string }).status;
    return !!status && /done|deferred/i.test(status);
  } catch {
    return false;
  }
}

let _stmtOwnTreePassedTest: Database.Statement | null = null;

/**
 * The test ids an approved (committed) test.override currently excuses for
 * the subject's own tree. Scoped strictly to the override's owning task —
 * an override never applies to a tree whose task set doesn't contain it.
 * Each override stops excusing, evaluated at read time, at the first of:
 * its owning task reaching a terminal state, its linked fix task reaching
 * Done, or a run of the task's own tree passing the test after approval.
 */
export function getActiveTestOverrideTestIds(
  projectId: string,
  ownTree: BreadthOwnTree,
): Set<string> {
  const active = new Set<string>();
  const taskNorms = new Set(ownTree.taskNorms ?? []);
  if (taskNorms.size === 0) return active;

  const rows = db
    .prepare(
      `SELECT payload, updated_at FROM staged_intent
       WHERE project_id = ? AND kind = 'test.override' AND state = 'committed'`,
    )
    .all(projectId) as Array<{ payload: string; updated_at: number }>;

  _stmtOwnTreePassedTest ??= db.prepare<{
    test_id: string;
    since_ms: number;
    own_sessions: string;
    own_worktrees: string;
  }>(`
    SELECT 1 FROM test_run_results t
    JOIN test_request_runs r ON r.id = t.test_request_run_id
    WHERE t.test_id = @test_id
      AND t.outcome = 'passed'
      AND t.created_at >= @since_ms
      AND (r.session_id IN (SELECT value FROM json_each(@own_sessions))
           OR r.worktree_path IN (SELECT value FROM json_each(@own_worktrees)))
    LIMIT 1
  `);

  for (const row of rows) {
    let p: {
      taskId?: string;
      testIds?: string[];
      linkedFixTaskId?: string;
    };
    try {
      p = JSON.parse(row.payload);
    } catch {
      continue;
    }
    if (!p.taskId || !Array.isArray(p.testIds)) continue;
    if (!taskNorms.has(normalizeBoardId(p.taskId))) continue;
    if (isTerminalTaskStatusInCache(p.taskId)) continue;
    if (p.linkedFixTaskId) {
      const fixRow = getTaskCache(normalizeTaskId(p.linkedFixTaskId));
      let fixStatus: string | undefined;
      try {
        fixStatus = fixRow
          ? (JSON.parse(fixRow.raw_json) as { status?: string }).status
          : undefined;
      } catch {
        fixStatus = undefined;
      }
      if (fixStatus && /done/i.test(fixStatus)) continue;
    }
    for (const testId of p.testIds) {
      if (active.has(testId)) continue;
      const passed = _stmtOwnTreePassedTest.get({
        test_id: testId,
        since_ms: row.updated_at,
        own_sessions: JSON.stringify(ownTree.sessionIds),
        own_worktrees: JSON.stringify(ownTree.worktreePaths),
      });
      if (!passed) active.add(testId);
    }
  }
  return active;
}

/**
 * The breadth-of-origins masking signal, supplementing computeTestFlipRateFlag:
 * counts the distinct test_request_runs.breadth_origin values (owning
 * session, else per-tree content hash) a test failed under within [asOfMs - windowHours, asOfMs), excluding the subject's own
 * tree by identity (`ownTree`: runs by its sessions or in its worktrees), so
 * a PR's/session's own re-runs can't inflate this signal while evidence from
 * other trees that arrives later is still seen. Runs with no worktree_path
 * never contribute. A failure appearing across `breadthN` or more distinct
 * other trees cannot be attributable to any single diff — see
 * evaluateF2LaneFlakyDisposition.
 *
 * `subjectMessage` makes the count signature-matched: when it is a non-empty
 * failure message, only other origins whose volatile-token-normalized message
 * for this test_id equals the subject's normalized message count (message-less
 * rows are not evidence for it). A null/empty subject message keeps the
 * test_id-only count.
 */
const BREADTH_FROM_WHERE = `
    FROM test_run_results t
    JOIN (
      SELECT r.*, COALESCE(r.breadth_origin, CASE
          WHEN r.session_id IS NOT NULL THEN 'session:' || r.session_id
          ELSE COALESCE(
            (SELECT 'session:' || MIN(s.session_id) FROM sessions s
               WHERE s.project_id = r.project_id AND s.worktree_path = r.worktree_path
               HAVING COUNT(*) = 1),
            'tree:' || r.content_hash)
        END) AS origin
      FROM test_request_runs r
    ) o ON o.id = t.test_request_run_id
    WHERE t.test_id = @test_id
      AND t.outcome IN ('failed', 'error')
      AND t.created_at >= @since_ms
      AND t.created_at < @before_ms
      AND o.worktree_path IS NOT NULL
      AND o.worktree_path NOT IN (SELECT value FROM json_each(@own_worktrees))
      AND (o.session_id IS NULL
           OR o.session_id NOT IN (SELECT value FROM json_each(@own_sessions)))
      AND o.origin NOT IN (SELECT 'session:' || value FROM json_each(@own_sessions))
`;

export function computeTestFailureBreadthFlag(
  testId: string,
  windowHours: number,
  breadthN: number,
  asOfMs: number,
  ownTree: BreadthOwnTree,
  subjectMessage?: string | null,
): TestFailureBreadthFlag {
  const params = {
    test_id: testId,
    since_ms: asOfMs - windowHours * 60 * 60 * 1000,
    before_ms: asOfMs,
    own_sessions: JSON.stringify(ownTree.sessionIds),
    own_worktrees: JSON.stringify(ownTree.worktreePaths),
  };
  let distinctContentHashCount: number;
  if (hasFailureMessage(subjectMessage)) {
    _stmtTestFailureBreadthMessages ??= db.prepare(
      `SELECT o.origin AS origin, t.failure_message AS message ${BREADTH_FROM_WHERE}
      AND t.failure_message IS NOT NULL AND TRIM(t.failure_message) <> ''`,
    );
    const wanted = normalizeFailureMessage(subjectMessage);
    const origins = new Set<string>();
    for (const r of _stmtTestFailureBreadthMessages.all(params) as Array<{
      origin: string;
      message: string;
    }>) {
      if (normalizeFailureMessage(r.message) === wanted) origins.add(r.origin);
    }
    distinctContentHashCount = origins.size;
  } else {
    _stmtTestFailureBreadth ??= db.prepare(
      `SELECT COUNT(DISTINCT o.origin) AS distinct_hashes ${BREADTH_FROM_WHERE}`,
    );
    distinctContentHashCount = (
      _stmtTestFailureBreadth.get(params) as { distinct_hashes: number }
    ).distinct_hashes;
  }
  return {
    testId,
    distinctContentHashCount,
    flagged: distinctContentHashCount >= breadthN,
  };
}

let _stmtOtherTreePasses: Database.Statement | null = null;

/**
 * Distinct other-tree origins (same origin derivation as
 * computeTestFailureBreadthFlag) with a passing result for `testId` created
 * strictly after `sinceMs`, excluding the subject's own tree.
 */
export function countDistinctOtherOriginPassesSince(
  testId: string,
  sinceMs: number,
  ownTree: BreadthOwnTree,
  opts: { untilMs?: number; projectId?: string } = {},
): number {
  _stmtOtherTreePasses ??= db.prepare<{
    test_id: string;
    since_ms: number;
    until_ms: number;
    project_id: string | null;
    own_sessions: string;
    own_worktrees: string;
  }>(`
    SELECT COUNT(DISTINCT o.origin) AS n
    FROM test_run_results t
    JOIN (
      SELECT r.*, COALESCE(r.breadth_origin, CASE
          WHEN r.session_id IS NOT NULL THEN 'session:' || r.session_id
          ELSE COALESCE(
            (SELECT 'session:' || MIN(s.session_id) FROM sessions s
               WHERE s.project_id = r.project_id AND s.worktree_path = r.worktree_path
               HAVING COUNT(*) = 1),
            'tree:' || r.content_hash)
        END) AS origin
      FROM test_request_runs r
    ) o ON o.id = t.test_request_run_id
    WHERE t.test_id = @test_id
      AND t.outcome = 'passed'
      AND t.created_at > @since_ms
      AND t.created_at <= @until_ms
      AND (@project_id IS NULL OR o.project_id = @project_id)
      AND o.worktree_path IS NOT NULL
      AND o.worktree_path NOT IN (SELECT value FROM json_each(@own_worktrees))
      AND (o.session_id IS NULL
           OR o.session_id NOT IN (SELECT value FROM json_each(@own_sessions)))
      AND o.origin NOT IN (SELECT 'session:' || value FROM json_each(@own_sessions))
  `);
  const row = _stmtOtherTreePasses.get({
    test_id: testId,
    since_ms: sinceMs,
    until_ms: opts.untilMs ?? Number.MAX_SAFE_INTEGER,
    project_id: opts.projectId ?? null,
    own_sessions: JSON.stringify(ownTree.sessionIds),
    own_worktrees: JSON.stringify(ownTree.worktreePaths),
  }) as { n: number };
  return row.n;
}

let _stmtBreadthSignatureExcusals: Database.Statement | null = null;

/**
 * Distinct excusal times per (project, test) written by the signature-match
 * breadth rule ('breadth_signature'). Legacy 'breadth_corpus' rows are never
 * read: the long-excused signal counts only the new provenance.
 */
export function listBreadthSignatureExcusalTimes(): Array<{
  project_id: string;
  test_id: string;
  excused_at: number;
}> {
  _stmtBreadthSignatureExcusals ??= db.prepare(`
    SELECT DISTINCT r.project_id AS project_id, t.test_id AS test_id,
           t.excused_at AS excused_at
    FROM test_run_results t
    JOIN test_request_runs r ON r.id = t.test_request_run_id
    WHERE t.excused_reason = 'breadth_signature'
      AND t.excused_at IS NOT NULL
      AND r.project_id IS NOT NULL
    ORDER BY r.project_id, t.test_id, t.excused_at
  `);
  return _stmtBreadthSignatureExcusals.all() as Array<{
    project_id: string;
    test_id: string;
    excused_at: number;
  }>;
}

/**
 * Per-run base-attributability replacement for the retired whole-tree
 * checkBaseBranchHealth verdict: `runId`'s own failing tests are
 * attributable — not to any single diff — only when EVERY one of them
 * clears computeTestFailureBreadthFlag (failed across `breadthN`+ distinct
 * content hashes within `windowHours` of `beforeMs`). A run with no
 * per-test breakdown (nothing failed, or none was ever recorded) is never
 * attributable — there's nothing to attribute, so this fails closed to
 * false rather than treating an empty set as vacuously true.
 */
export function isRunFailureBreadthAttributable(
  runId: string,
  breadthN: number,
  breadthWindowHours: number,
  asOfMs: number,
  ownTree: BreadthOwnTree,
): boolean {
  const failing = getFailingTestIdsForRun(runId);
  if (failing.length === 0) return false;
  return failing.every(
    (t) =>
      computeTestFailureBreadthFlag(
        t.test_id,
        breadthWindowHours,
        breadthN,
        asOfMs,
        ownTree,
        t.failure_message,
      ).flagged,
  );
}

/**
 * Which of `candidateTestIds` are a non-passing per-test id in the given runs
 * or in any run owned by a session of `taskId`, plus one example failing id
 * from those runs (null when none exist) — the stage-time check that a
 * test.override names ids the exact-match excusal can actually hit.
 */
export function matchFailingTestIdsForOverride(
  candidateTestIds: string[],
  runIds: string[],
  taskId: string,
): { matched: Set<string>; example: string | null } {
  const scope = `
    FROM test_run_results t
    JOIN test_request_runs r ON r.id = t.test_request_run_id
    WHERE t.outcome IN ('failed', 'error')
      AND (r.id IN (SELECT value FROM json_each(@run_ids))
           OR r.task_id = @task_id
           OR r.session_id IN (SELECT session_id FROM sessions WHERE task_id = @task_id))`;
  const params = {
    run_ids: JSON.stringify(runIds),
    task_id: taskId,
  };
  const matchedRows = db
    .prepare(
      `SELECT DISTINCT t.test_id AS test_id ${scope}
       AND t.test_id IN (SELECT value FROM json_each(@candidates))`,
    )
    .all({
      ...params,
      candidates: JSON.stringify(candidateTestIds),
    }) as Array<{ test_id: string }>;
  const exampleRow = db
    .prepare(`SELECT t.test_id AS test_id ${scope} LIMIT 1`)
    .get(params) as { test_id: string } | undefined;
  return {
    matched: new Set(matchedRows.map((r) => r.test_id)),
    example: exampleRow?.test_id ?? null,
  };
}

let _stmtFailingTestIdsForRun: Database.Statement | null = null;

/**
 * The failed/errored test_run_results rows for one test_request_run — the
 * per-test failure set the lane-side f2 auto-disposition check evaluates
 * against computeTestFlipRateFlag and the touched-file masking guard (see
 * PRMergeWatcher.tryF2LaneAutoDisposition / testRequestLane.ts's
 * evaluateF2LaneFlakyDisposition). Empty when the run has no per-test
 * detail (structured_result never ingested) — the caller treats that as
 * not-eligible, never as "no failures". Includes each test's recorded
 * failure_message/failure_trace_excerpt (nullable — see the test_run_results
 * migration adding those columns) so a caller comparing a PR's failure
 * against a base probe's failure for the same test id can do so on content,
 * not just test id.
 */
export interface FailingTestForRun {
  test_id: string;
  name: string;
  failure_message: string | null;
  failure_trace_excerpt: string | null;
  outcome?: string;
}

export function getFailingTestIdsForRun(
  testRequestRunId: string,
): FailingTestForRun[] {
  _stmtFailingTestIdsForRun ??= db.prepare<{ run_id: string }>(`
    SELECT test_id, name, failure_message, failure_trace_excerpt, outcome FROM test_run_results
    WHERE test_request_run_id = @run_id
      AND outcome IN ('failed', 'error')
  `);
  return _stmtFailingTestIdsForRun.all({
    run_id: testRequestRunId,
  }) as FailingTestForRun[];
}

let _stmtUnexcusedFailingTestIdsForRun: Database.Statement | null = null;

/**
 * The subset of getFailingTestIdsForRun's rows that do NOT carry the
 * per-test excused marker (excused_at IS NULL) — see markTestResultExcused
 * and the pre-PR test_request gate (AgentSession.ts's
 * testRequestRunSatisfiesGate), the sole caller: a run whose failing tests
 * are all excused still satisfies the gate, while any test_id left in this
 * result set still blocks PR creation.
 */
export function getUnexcusedFailingTestIdsForRun(
  testRequestRunId: string,
): FailingTestForRun[] {
  _stmtUnexcusedFailingTestIdsForRun ??= db.prepare<{ run_id: string }>(`
    SELECT test_id, name, failure_message, failure_trace_excerpt FROM test_run_results
    WHERE test_request_run_id = @run_id
      AND outcome IN ('failed', 'error')
      AND excused_at IS NULL
  `);
  return _stmtUnexcusedFailingTestIdsForRun.all({
    run_id: testRequestRunId,
  }) as FailingTestForRun[];
}

/** Failing tests of a run with their excusal reason (null = charged). */
export function getFailingTestExcusalsForRun(
  testRequestRunId: string,
): Array<{ test_id: string; name: string; excused_reason: string | null }> {
  return db
    .prepare(
      `SELECT test_id, name,
              CASE WHEN excused_at IS NULL THEN NULL ELSE COALESCE(excused_reason, 'unknown') END AS excused_reason
       FROM test_run_results
       WHERE test_request_run_id = ? AND outcome IN ('failed', 'error')`,
    )
    .all(testRequestRunId) as Array<{
    test_id: string;
    name: string;
    excused_reason: string | null;
  }>;
}

let _stmtMarkTestResultExcused: Database.Statement | null = null;

/**
 * Writes the per-test excused marker onto the (test_request_run_id, test_id)
 * row itself — see TestExcusalSource. Attaching it to the test_run_results
 * row's own natural lifecycle (rather than a standalone claims table) means
 * it needs no independent release condition: the marker dies exactly when
 * its row does. Called by both flaky.confirm(gate:'test_request') and the
 * fully-automatic base-attributable filter, so the two paths write the same
 * marker shape. A row that doesn't exist (e.g. an unmapped test_id) is
 * silently a no-op — nothing to attach the marker to.
 */
export function markTestResultExcused(
  testRequestRunId: string,
  testId: string,
  source: TestExcusalSource,
  evidenceCount?: number,
): void {
  _stmtMarkTestResultExcused ??= db.prepare<{
    test_request_run_id: string;
    test_id: string;
    excused_at: number;
    excused_reason: string;
    excused_evidence_count: number | null;
  }>(`
    UPDATE test_run_results
    SET excused_at = @excused_at, excused_reason = @excused_reason,
        excused_evidence_count = @excused_evidence_count
    WHERE test_request_run_id = @test_request_run_id AND test_id = @test_id
  `);
  _stmtMarkTestResultExcused.run({
    test_request_run_id: testRequestRunId,
    test_id: testId,
    excused_at: Date.now(),
    excused_reason: source,
    excused_evidence_count: evidenceCount ?? null,
  });
}

/**
 * Failed test-request runs with no per-test report (no summary row with any
 * tests, and no live structured_result) grouped by failure_reason — the
 * measured base for deciding whether whole-run failures merit a
 * failure-signature corpus. SQL twin of hasNoPerTestReport in
 * orchestration/testRequestLane.ts.
 */
export function countFailedRunsWithoutPerTestReport(): Array<{
  failure_reason: string;
  count: number;
}> {
  return db
    .prepare(
      `SELECT COALESCE(r.failure_reason, 'generic') AS failure_reason, COUNT(*) AS count
       FROM test_request_runs r
       WHERE r.state = 'failed'
         AND r.structured_result IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM test_run_summaries s
           WHERE s.test_request_run_id = r.id AND s.total_count > 0
         )
       GROUP BY COALESCE(r.failure_reason, 'generic')`,
    )
    .all() as Array<{ failure_reason: string; count: number }>;
}

export interface FlaggedFlakyTest {
  testId: string;
  name: string;
  sampleCount: number;
  transitionCount: number;
  /** Whether this test_id is currently tracked under an open remediation task — see flaky_remediation_tracking. Always false from listFlaggedFlakyTests, which only backs the rollup-table write path. */
  remediationTaskOpen: boolean;
  /** The linked remediation task id, set only when remediationTaskOpen is true. */
  remediationTaskId: string | null;
}

let _stmtDistinctProjectTestIds: Database.Statement | null = null;

/**
 * Every test under `projectId` currently flagged by computeTestFlipRateFlag —
 * computed from full test_run_results history. This is the expensive
 * from-scratch computation (unbounded aggregate over every row ever recorded
 * for the project) — see the module comment on flagged_flaky_tests_rollup in
 * schema.ts. NOT called on the lane-health request path; only
 * replaceFlaggedFlakyTestsRollup (driven by FlakyTestRollupJob's scheduler
 * cadence) calls this. The request path reads getFlaggedFlakyTestsRollup
 * instead. test_run_results carries no project_id column, so scoping joins
 * through test_request_runs.
 */
export function listFlaggedFlakyTests(
  projectId: string,
  windowN: number,
  thresholdK: number,
): FlaggedFlakyTest[] {
  // GROUP BY test_id (not DISTINCT test_id, name) — a test's recorded name
  // can vary across runs, and DISTINCT on both columns would fan out into
  // duplicate testId rows. MAX(created_at) picks the most recent run's name
  // per test_id, mirroring getRegressedTestsForProject's same bare-column-
  // with-MAX() convention.
  _stmtDistinctProjectTestIds ??= db.prepare<{ project_id: string }>(`
    SELECT trr.test_id AS test_id, trr.name AS name, MAX(trr.created_at) AS created_at
    FROM test_run_results trr
    JOIN test_request_runs r ON r.id = trr.test_request_run_id
    WHERE r.project_id = @project_id
    GROUP BY trr.test_id
  `);
  const rows = _stmtDistinctProjectTestIds.all({
    project_id: projectId,
  }) as { test_id: string; name: string }[];

  const flagged: FlaggedFlakyTest[] = [];
  for (const row of rows) {
    const flag = computeTestFlipRateFlag(row.test_id, windowN, thresholdK);
    if (flag.flagged) {
      flagged.push({
        testId: row.test_id,
        name: row.name,
        sampleCount: flag.sampleCount,
        transitionCount: flag.transitionCount,
        remediationTaskOpen: false,
        remediationTaskId: null,
      });
    }
  }
  return flagged;
}

interface FlakyRollupWatermark {
  updatedAt: number;
  testId: string;
}

let _stmtGetFlakyRollupWatermark: Database.Statement | null = null;
let _stmtSetFlakyRollupWatermark: Database.Statement | null = null;

/**
 * `projectId`'s position in test_perf_baselines' (project_id, updated_at,
 * test_id) digest ordering, already folded into flagged_flaky_tests_rollup —
 * the keyset-pagination watermark the candidate scan resumes from.
 * (0, '') (never recomputed) if no row exists. Moved off
 * test_run_results.id — see the test_perf_baselines digest comment in
 * schema.ts — since a passing-only test never gets a test_run_results row
 * to advance a row-id watermark, which would leave it permanently
 * unre-examinable (e.g. stuck flagged after it stops flapping).
 */
function getFlakyRollupWatermark(projectId: string): FlakyRollupWatermark {
  _stmtGetFlakyRollupWatermark ??= db.prepare<{ project_id: string }>(`
    SELECT last_digest_updated_at, last_digest_test_id
    FROM flagged_flaky_tests_rollup_watermark
    WHERE project_id = @project_id
  `);
  const row = _stmtGetFlakyRollupWatermark.get({
    project_id: projectId,
  }) as
    | { last_digest_updated_at: number; last_digest_test_id: string }
    | undefined;
  return {
    updatedAt: row?.last_digest_updated_at ?? 0,
    testId: row?.last_digest_test_id ?? '',
  };
}

function setFlakyRollupWatermark(
  projectId: string,
  watermark: FlakyRollupWatermark,
  updatedAt: number,
): void {
  _stmtSetFlakyRollupWatermark ??= db.prepare<{
    project_id: string;
    last_digest_updated_at: number;
    last_digest_test_id: string;
    updated_at: number;
  }>(`
    INSERT INTO flagged_flaky_tests_rollup_watermark
      (project_id, last_digest_updated_at, last_digest_test_id, updated_at)
    VALUES (@project_id, @last_digest_updated_at, @last_digest_test_id, @updated_at)
    ON CONFLICT(project_id) DO UPDATE SET
      last_digest_updated_at = excluded.last_digest_updated_at,
      last_digest_test_id = excluded.last_digest_test_id,
      updated_at = excluded.updated_at
  `);
  _stmtSetFlakyRollupWatermark.run({
    project_id: projectId,
    last_digest_updated_at: watermark.updatedAt,
    last_digest_test_id: watermark.testId,
    updated_at: updatedAt,
  });
}

interface FlakyRollupCandidates {
  testIds: string[];
  names: Map<string, string>;
  rowsExamined: number;
  watermark: FlakyRollupWatermark;
}

let _stmtFlakyRollupCandidateTestIds: Database.Statement | null = null;

/**
 * The test ids in `projectId`'s digest (test_perf_baselines) touched past
 * `since` in (updated_at, test_id) keyset order, plus each one's latest name
 * — the bounded replacement for listFlaggedFlakyTests' unscoped project-wide
 * GROUP BY. Every ingested test touches its digest row regardless of
 * outcome (recordTestPerfDigestSample), so — unlike the old test_run_results
 * row-id watermark — a test that stops flapping and only passes still
 * advances past this watermark and gets re-evaluated (and un-flagged).
 */
function getFlakyRollupCandidates(
  projectId: string,
  since: FlakyRollupWatermark,
): FlakyRollupCandidates {
  _stmtFlakyRollupCandidateTestIds ??= db.prepare<{
    project_id: string;
    since_updated_at: number;
    since_test_id: string;
  }>(`
    SELECT test_id AS test_id, name AS name, updated_at AS updated_at
    FROM test_perf_baselines
    WHERE project_id = @project_id
      AND (updated_at > @since_updated_at
           OR (updated_at = @since_updated_at AND test_id > @since_test_id))
    ORDER BY updated_at ASC, test_id ASC
  `);
  const rows = _stmtFlakyRollupCandidateTestIds.all({
    project_id: projectId,
    since_updated_at: since.updatedAt,
    since_test_id: since.testId,
  }) as { test_id: string; name: string; updated_at: number }[];

  if (rows.length === 0) {
    return { testIds: [], names: new Map(), rowsExamined: 0, watermark: since };
  }

  const names = new Map<string, string>();
  for (const row of rows) names.set(row.test_id, row.name);
  const last = rows[rows.length - 1];

  return {
    testIds: rows.map((r) => r.test_id),
    names,
    rowsExamined: rows.length,
    watermark: { updatedAt: last.updated_at, testId: last.test_id },
  };
}

/**
 * How long a test_perf_baselines row can go untouched before a flagged
 * rollup row pinned to it is treated as a ghost rather than a genuinely
 * still-flaky test that simply hasn't run recently. A renamed/deleted test's
 * old test_id stops receiving digest updates entirely (recordTestPerfDigestSample
 * only ever writes under the CURRENT literal test_id), so its
 * test_perf_baselines row freezes at whatever updated_at it last had —
 * forever behind flagged_flaky_tests_rollup_watermark, and so never
 * revisited by getFlakyRollupCandidates' keyset scan. There is no way to
 * distinguish "permanently dead" from "temporarily quiet" from position
 * alone (both sit behind the watermark); only elapsed time since the last
 * real update does. A project's suite is expected to exercise a still-live
 * flaky test at least once in this window.
 */
const FLAGGED_FLAKY_ROLLUP_GHOST_STALE_MS = 7 * 24 * 60 * 60 * 1000;

let _stmtPruneGhostFlaggedFlakyTests: Database.Statement | null = null;
let _stmtHasGhostFlaggedFlakyTests: Database.Statement | null = null;

/**
 * Read-only existence check for pruneGhostFlaggedFlakyTests' DELETE
 * predicate — same WHERE clause, wrapped in a SELECT EXISTS instead. Under
 * WAL mode a read never blocks on, or is blocked by, a concurrent writer
 * holding the single shared write lock, so this can run on every tick for
 * free, while the DELETE itself (a write) only runs when it would actually
 * change something. Must stay predicate-identical to the DELETE below —
 * this only gates *when* the write fires, never *which* rows it would hit.
 */
function hasGhostFlaggedFlakyTests(
  projectId: string,
  computedAt: number,
): boolean {
  _stmtHasGhostFlaggedFlakyTests ??= db.prepare<{
    project_id: string;
    stale_before: number;
    unit_threshold: number;
  }>(`
    SELECT EXISTS(
      SELECT 1 FROM flagged_flaky_tests_rollup
      WHERE project_id = @project_id
        AND test_id NOT IN (
          SELECT test_id FROM test_perf_baselines
          WHERE project_id = @project_id
            AND (CASE WHEN updated_at < @unit_threshold THEN updated_at * 1000 ELSE updated_at END) > @stale_before
        )
    ) AS has_ghost
  `);
  const row = _stmtHasGhostFlaggedFlakyTests.get({
    project_id: projectId,
    stale_before: toDigestMicros(
      computedAt - FLAGGED_FLAKY_ROLLUP_GHOST_STALE_MS,
    ),
    unit_threshold: MS_VS_US_THRESHOLD,
  }) as { has_ghost: number };
  return row.has_ghost === 1;
}

/**
 * Deletes `projectId`'s flagged_flaky_tests_rollup rows whose test_id has no
 * test_perf_baselines row updated within FLAGGED_FLAKY_ROLLUP_GHOST_STALE_MS
 * of `computedAt` — either the baseline row was deleted outright, or (the
 * renamed/retired-test case) it still exists but has stopped receiving new
 * samples. Runs on every recompute tick, independent of and in addition to
 * the keyset-candidate pass below, since a ghost's own test_id can never
 * cross flagged_flaky_tests_rollup_watermark again to get itself reconsidered
 * by that scan. Returns the number of rows pruned.
 *
 * Callers should gate this behind hasGhostFlaggedFlakyTests — see
 * replaceFlaggedFlakyTestsRollupSync — so a genuinely zero-work tick issues
 * no write and never contends for the shared single-writer SQLite lock.
 */
function pruneGhostFlaggedFlakyTests(
  projectId: string,
  computedAt: number,
): number {
  _stmtPruneGhostFlaggedFlakyTests ??= db.prepare<{
    project_id: string;
    stale_before: number;
    unit_threshold: number;
  }>(`
    DELETE FROM flagged_flaky_tests_rollup
    WHERE project_id = @project_id
      AND test_id NOT IN (
        SELECT test_id FROM test_perf_baselines
        WHERE project_id = @project_id
          AND (CASE WHEN updated_at < @unit_threshold THEN updated_at * 1000 ELSE updated_at END) > @stale_before
      )
  `);
  const result = _stmtPruneGhostFlaggedFlakyTests.run({
    project_id: projectId,
    stale_before: toDigestMicros(
      computedAt - FLAGGED_FLAKY_ROLLUP_GHOST_STALE_MS,
    ),
    unit_threshold: MS_VS_US_THRESHOLD,
  });
  return result.changes;
}

let _stmtDeleteFlaggedFlakyTestForId: Database.Statement | null = null;
let _stmtInsertFlaggedFlakyTestsRollup: Database.Statement | null = null;
let _txReplaceFlaggedFlakyTestsRollup: ((...args: unknown[]) => void) | null =
  null;

/**
 * Recomputes `projectId`'s flagged-flaky set incrementally, on the shared
 * main-thread `db` connection: only test ids touched (any outcome) past
 * flagged_flaky_tests_rollup_watermark are re-run through
 * computeTestFlipRateFlagsForTestIds, and only those test ids' rows in
 * flagged_flaky_tests_rollup are touched — every other project test's
 * previously-computed flag is left untouched, since nothing about its own
 * sample window changed. The watermark then advances to the highest
 * (updated_at, test_id) folded in by this tick. Only safe to call directly
 * against an in-memory (test) or otherwise unknown-path database — see
 * replaceFlaggedFlakyTestsRollupOffMainThread, which dispatches this same
 * recompute to a worker thread for a real on-disk database instead. Called
 * on FlakyTestRollupJob's scheduler cadence, never on the lane-health
 * request path.
 *
 * Also prunes ghost rows (see pruneGhostFlaggedFlakyTests) — flagged rows
 * whose test_id's test_perf_baselines row has gone stale, meaning the
 * underlying test was renamed or deleted and can never cross the watermark
 * again on its own to get re-examined. The prune DELETE only actually runs
 * when hasGhostFlaggedFlakyTests' read-only check finds something to prune,
 * so a genuinely zero-work tick (no new candidates, no ghosts) issues no
 * writes at all.
 *
 * `itemsProcessed` reports the number of test ids actually recomputed this
 * tick (work performed) plus any ghost rows pruned, not the number flagged —
 * a tick that examines new rows but flags nothing is still real work, not an
 * idle no-op.
 */
function replaceFlaggedFlakyTestsRollupSync(
  projectId: string,
  windowN: number,
  thresholdK: number,
  computedAt: number,
): { itemsProcessed: number } {
  const since = getFlakyRollupWatermark(projectId);
  const candidates = getFlakyRollupCandidates(projectId, since);
  const ghostsPruned = hasGhostFlaggedFlakyTests(projectId, computedAt)
    ? pruneGhostFlaggedFlakyTests(projectId, computedAt)
    : 0;

  if (candidates.testIds.length === 0) {
    return { itemsProcessed: ghostsPruned };
  }

  const flags = computeTestFlipRateFlagsForTestIds(
    candidates.testIds,
    windowN,
    thresholdK,
  );

  _stmtDeleteFlaggedFlakyTestForId ??= db.prepare<{
    project_id: string;
    test_id: string;
  }>(`
    DELETE FROM flagged_flaky_tests_rollup
    WHERE project_id = @project_id AND test_id = @test_id
  `);
  _stmtInsertFlaggedFlakyTestsRollup ??= db.prepare<{
    project_id: string;
    test_id: string;
    name: string;
    sample_count: number;
    transition_count: number;
    computed_at: number;
  }>(`
    INSERT INTO flagged_flaky_tests_rollup
      (project_id, test_id, name, sample_count, transition_count, computed_at)
    VALUES
      (@project_id, @test_id, @name, @sample_count, @transition_count, @computed_at)
  `);
  _txReplaceFlaggedFlakyTestsRollup ??= db.transaction(
    (
      pid: string,
      testFlags: TestFlipRateFlag[],
      names: Map<string, string>,
      at: number,
      newWatermark: FlakyRollupWatermark,
    ) => {
      for (const flag of testFlags) {
        _stmtDeleteFlaggedFlakyTestForId!.run({
          project_id: pid,
          test_id: flag.testId,
        });
        if (flag.flagged) {
          _stmtInsertFlaggedFlakyTestsRollup!.run({
            project_id: pid,
            test_id: flag.testId,
            name: names.get(flag.testId) ?? flag.testId,
            sample_count: flag.sampleCount,
            transition_count: flag.transitionCount,
            computed_at: at,
          });
        }
      }
      setFlakyRollupWatermark(pid, newWatermark, at);
    },
  ) as unknown as (...args: unknown[]) => void;
  _txReplaceFlaggedFlakyTestsRollup(
    projectId,
    flags,
    candidates.names,
    computedAt,
    candidates.watermark,
  );

  return { itemsProcessed: candidates.testIds.length + ghostsPruned };
}

export interface FlakyRollupTimings {
  spawnToOnlineMs: number;
  dbOpenMs: number;
  candidatesMs: number;
  ghostCheckMs: number;
  workerTotalMs: number;
}

export interface FlakyRollupResult {
  itemsProcessed: number;
  /** Absent on the in-process (`:memory:`) fallback, which has no worker. */
  timings?: FlakyRollupTimings;
}

/**
 * Dispatches replaceFlaggedFlakyTestsRollupSync's recompute to a worker
 * thread that opens its OWN connection against `targetPath`, instead of
 * running it on the shared main-thread `db` connection. The recompute is
 * incremental (scoped to test ids with rows past the watermark) on every
 * tick after the first, but the first-ever tick for a project — and any
 * tick after a watermark reset — still walks that project's full
 * test_run_results history, and better-sqlite3 has no async API to yield
 * within it, so running it inline would block every Express route,
 * WebSocket handler, and other scheduled job for that scan's full duration
 * (previously documented at 7.6s+ at 1.5M rows, growing daily). See
 * flakyTestRollupWorker.ts for the worker entry point, and
 * runWalTruncateCheckpointOffMainThread in db.ts for the identical pattern
 * applied to the hourly WAL TRUNCATE checkpoint.
 *
 * Falls back to the in-process sync path for `:memory:` (no second
 * connection can open against an in-memory database) and for any other
 * falsy path, as a defensive default rather than handing an unusable
 * value to `new Database()` as a real worker target.
 */
export function replaceFlaggedFlakyTestsRollupOffMainThread(
  targetPath: string | undefined,
  projectId: string,
  windowN: number,
  thresholdK: number,
  computedAt: number,
): Promise<FlakyRollupResult> {
  if (!targetPath || targetPath === ':memory:') {
    return Promise.resolve(
      replaceFlaggedFlakyTestsRollupSync(
        projectId,
        windowN,
        thresholdK,
        computedAt,
      ),
    );
  }
  return new Promise((resolve, reject) => {
    const isTsNode = __filename.endsWith('.ts');
    const workerPath = path.join(
      __dirname,
      isTsNode ? 'flakyTestRollupWorker.ts' : 'flakyTestRollupWorker.js',
    );
    const spawnedAt = performance.now();
    let spawnToOnlineMs = 0;
    const worker = new Worker(workerPath, {
      workerData: {
        dbPath: targetPath,
        projectId,
        windowN,
        thresholdK,
        computedAt,
      },
      execArgv: isTsNode ? ['-r', 'ts-node/register/transpile-only'] : [],
    });
    let settled = false;
    worker.once('online', () => {
      spawnToOnlineMs = performance.now() - spawnedAt;
    });
    worker.once(
      'message',
      (
        msg:
          | {
              ok: true;
              result: {
                itemsProcessed: number;
                timings: Omit<FlakyRollupTimings, 'spawnToOnlineMs'>;
              };
            }
          | { ok: false; error: string },
      ) => {
        settled = true;
        if (msg.ok) {
          resolve({
            itemsProcessed: msg.result.itemsProcessed,
            timings: { spawnToOnlineMs, ...msg.result.timings },
          });
        } else {
          reject(new Error(`[flaky_test_rollup] worker failed: ${msg.error}`));
        }
        void worker.terminate();
      },
    );
    worker.once('error', (err) => {
      settled = true;
      reject(err);
    });
    worker.once('exit', (code) => {
      if (!settled) {
        reject(
          new Error(
            `[flaky_test_rollup] worker exited with code ${code} before reporting a result`,
          ),
        );
      }
    });
  });
}

/**
 * Public entry point used by FlakyTestRollupJob: recomputes `projectId`'s
 * flagged-flaky set off the shared main-thread `db` connection. See
 * replaceFlaggedFlakyTestsRollupOffMainThread for why.
 *
 * Dispatches against `db.name` (better-sqlite3's own record of the path it
 * was opened with) rather than the `dbPath` sibling export from db.ts — a
 * test file that mocks db.js to swap in its own in-memory `db` (see e.g.
 * flakyTestRollup.queries.test.ts) has no reason to also stub `dbPath`, so
 * reading that binding here would silently see whatever the real db.ts
 * module resolved it to and dispatch a worker against the wrong file.
 * `db.name` can never disagree with the connection actually in use.
 */
export function replaceFlaggedFlakyTestsRollup(
  projectId: string,
  windowN: number,
  thresholdK: number,
  computedAt: number,
): Promise<FlakyRollupResult> {
  return replaceFlaggedFlakyTestsRollupOffMainThread(
    db.name,
    projectId,
    windowN,
    thresholdK,
    computedAt,
  );
}

let _stmtGetFlaggedFlakyTestsRollup: Database.Statement | null = null;

/**
 * The lane-health rollup's flaky-test tier, read from the precomputed
 * flagged_flaky_tests_rollup table (project_id-indexed) rather than
 * recomputed from full test_run_results history. See
 * replaceFlaggedFlakyTestsRollup for the write side.
 */
export function getFlaggedFlakyTestsRollup(
  projectId: string,
): FlaggedFlakyTest[] {
  _stmtGetFlaggedFlakyTestsRollup ??= db.prepare<{ project_id: string }>(`
    SELECT
      f.test_id AS test_id,
      f.name AS name,
      f.sample_count AS sample_count,
      f.transition_count AS transition_count,
      t.remediation_task_open AS remediation_task_open,
      t.remediation_task_id AS remediation_task_id
    FROM flagged_flaky_tests_rollup f
    LEFT JOIN flaky_remediation_tracking t ON t.test_id = f.test_id
    WHERE f.project_id = @project_id
    ORDER BY f.test_id ASC
  `);
  const rows = _stmtGetFlaggedFlakyTestsRollup.all({
    project_id: projectId,
  }) as {
    test_id: string;
    name: string;
    sample_count: number;
    transition_count: number;
    remediation_task_open: number | null;
    remediation_task_id: string | null;
  }[];
  return rows.map((r) => ({
    testId: r.test_id,
    name: r.name,
    sampleCount: r.sample_count,
    transitionCount: r.transition_count,
    remediationTaskOpen: r.remediation_task_open === 1,
    remediationTaskId:
      r.remediation_task_open === 1 ? r.remediation_task_id : null,
  }));
}

/** Rollup rows for `projectId` restricted to the given test ids; unrequested rows are never read. */
export function getFlaggedFlakyTestsRollupForTests(
  projectId: string,
  testIds: string[],
): { testId: string; sampleCount: number; transitionCount: number }[] {
  if (testIds.length === 0) return [];
  const placeholders = testIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT test_id, sample_count, transition_count
       FROM flagged_flaky_tests_rollup
       WHERE project_id = ? AND test_id IN (${placeholders})`,
    )
    .all(projectId, ...testIds) as {
    test_id: string;
    sample_count: number;
    transition_count: number;
  }[];
  return rows.map((r) => ({
    testId: r.test_id,
    sampleCount: r.sample_count,
    transitionCount: r.transition_count,
  }));
}

// ─── session_test_request_cycles ───────────────────────────────────────────

export function getSessionTestRequestCycleCount(sessionId: string): number {
  const row = db
    .prepare(
      `SELECT count FROM session_test_request_cycles WHERE session_id = ?`,
    )
    .get(sessionId) as { count: number } | undefined;
  return row?.count ?? 0;
}

/** Increment the per-session test.request cycle counter and return the new count. */
export function incrementSessionTestRequestCycleCount(
  sessionId: string,
): number {
  const now = Date.now();
  db.prepare(
    `INSERT INTO session_test_request_cycles (session_id, count, updated_at)
     VALUES (?, 1, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       count = count + 1,
       updated_at = excluded.updated_at`,
  ).run(sessionId, now);
  return getSessionTestRequestCycleCount(sessionId);
}

/**
 * Undoes one prior increment — used when a test.request cycle's failure
 * couldn't be judged against the session's own diff at all: either the base
 * tree itself whole-process-crashed (baseAttributableFilter's
 * `inconclusive` outcome) or no usable base-health probe existed for the
 * current base content hash (`unknown` outcome). Neither case counts
 * against test_request_cycle_limit. Floors at 0 rather than going negative.
 */
export function decrementSessionTestRequestCycleCount(
  sessionId: string,
): number {
  const now = Date.now();
  db.prepare(
    `UPDATE session_test_request_cycles
     SET count = MAX(0, count - 1), updated_at = ?
     WHERE session_id = ?`,
  ).run(now, sessionId);
  return getSessionTestRequestCycleCount(sessionId);
}

// ─── completeness_disposition ───────────────────────────────────────────────

let _stmtInsertCompletenessDisposition: Database.Statement | null = null;
let _stmtListCompletenessDispositions: Database.Statement | null = null;

/** Durable write-through for a /design completeness-critic run — symmetric with the gate/seed accretion markers. */
export function insertCompletenessDisposition(
  row: NewCompletenessDispositionRow,
): CompletenessDispositionRow {
  _stmtInsertCompletenessDisposition ??=
    db.prepare<NewCompletenessDispositionRow>(`
    INSERT INTO completeness_disposition
      (source_task_id, project, milestone, questions, run_at)
    VALUES
      (@source_task_id, @project, @milestone, @questions, @run_at)
  `);
  const result = _stmtInsertCompletenessDisposition.run({
    ...row,
    source_task_id: normalizeTaskId(row.source_task_id),
  });
  return {
    id: Number(result.lastInsertRowid),
    ...row,
    source_task_id: normalizeTaskId(row.source_task_id),
  };
}

/** Audit read of every completeness-disposition run recorded for a source design task, newest first. */
export function listCompletenessDispositions(
  sourceTaskId: string,
): CompletenessDispositionRow[] {
  _stmtListCompletenessDispositions ??= db.prepare<{
    source_task_id: string;
  }>(`
    SELECT * FROM completeness_disposition
    WHERE source_task_id = @source_task_id
    ORDER BY run_at DESC, id DESC
  `);
  return _stmtListCompletenessDispositions.all({
    source_task_id: normalizeTaskId(sourceTaskId),
  }) as CompletenessDispositionRow[];
}

let _stmtGetCompletenessDisposition: Database.Statement | null = null;
let _stmtUpdateCompletenessDispositionApproval: Database.Statement | null =
  null;
let _stmtDeleteCompletenessDisposition: Database.Statement | null = null;

/** Point read of one completeness-disposition run by id — the row a staged `completeness.disposition` intent's payload names. */
function getCompletenessDisposition(
  id: number,
): CompletenessDispositionRow | undefined {
  _stmtGetCompletenessDisposition ??= db.prepare<{ id: number }>(`
    SELECT * FROM completeness_disposition WHERE id = @id
  `);
  return _stmtGetCompletenessDisposition.get({ id }) as
    | CompletenessDispositionRow
    | undefined;
}

/**
 * Advances every question in one completeness-disposition run's record off
 * `proposed` to `approved`, once the operator approves the run's staged
 * intent. The durable write-through at critic time (`proposed`) happens
 * immediately, before this ever runs, so a session dying mid-pass never
 * loses the findings; this only resolves the lifecycle once the operator has
 * actually approved them. A rejection instead deletes the row outright — see
 * deleteCompletenessDisposition — so there is no `rejected` terminal state
 * to advance to here.
 */
export function updateCompletenessDispositionApproval(
  id: number,
  approvalStatus: 'approved',
): CompletenessDispositionRow | undefined {
  const row = getCompletenessDisposition(id);
  if (!row) return undefined;
  const record = JSON.parse(row.questions) as CompletenessDispositionRecord;
  const updatedRecord: CompletenessDispositionRecord = {
    probed: record.probed,
    questions: record.questions.map((q) => ({ ...q, approvalStatus })),
  };
  const updatedQuestions = JSON.stringify(updatedRecord);
  _stmtUpdateCompletenessDispositionApproval ??= db.prepare<{
    id: number;
    questions: string;
  }>(`
    UPDATE completeness_disposition SET questions = @questions WHERE id = @id
  `);
  _stmtUpdateCompletenessDispositionApproval.run({
    id,
    questions: updatedQuestions,
  });
  return { ...row, questions: updatedQuestions };
}

/**
 * Removes a completeness-disposition run outright — the reject-time
 * counterpart to insertCompletenessDisposition's stage-time durable write.
 * Rejecting the run's staged `completeness.disposition` intent calls this
 * (routes/stagedIntents.ts) so the store never carries an orphaned row for
 * a run the operator explicitly declined; a session is still free to re-run
 * the critic and stage a fresh disposition afterward.
 */
export function deleteCompletenessDisposition(id: number): void {
  _stmtDeleteCompletenessDisposition ??= db.prepare<{ id: number }>(`
    DELETE FROM completeness_disposition WHERE id = @id
  `);
  _stmtDeleteCompletenessDisposition.run({ id });
}

/**
 * Shared row-shape builder for the completeness-disposition durable write —
 * used identically by the completeness.disposition MCP tool
 * (mcp/tools/completenessTools.ts) and the device-authed HTTP route
 * (routes/design.ts), so the two writers can never diverge on defaulting.
 * `probed` is stored verbatim (the caller has already validated it is
 * non-empty). Every question defaults to `approvalStatus: 'proposed'`
 * (recorded is not approved), and `runAt` is normalized to a full ISO
 * timestamp — a bare date-only string (or any other Date-parseable value)
 * round-trips to one via `toISOString()`; the caller is expected to have
 * already rejected a value Date cannot parse.
 */
export function buildCompletenessDispositionRow(input: {
  taskId: string;
  project: string | null;
  milestone: string | null;
  probed: CompletenessProbedGapClass[];
  questions: CompletenessDispositionQuestion[];
  runAt: string;
}): NewCompletenessDispositionRow {
  const parsedRunAt = new Date(input.runAt);
  const runAt = Number.isNaN(parsedRunAt.getTime())
    ? input.runAt
    : parsedRunAt.toISOString();
  const record: CompletenessDispositionRecord = {
    probed: input.probed,
    questions: input.questions.map((q) => ({
      approvalStatus: 'proposed' as const,
      ...q,
    })),
  };
  return {
    source_task_id: input.taskId,
    project: input.project,
    milestone: input.milestone,
    questions: JSON.stringify(record),
    run_at: runAt,
  };
}

// ─── staged_intent ────────────────────────────────────────────────────────
// The durable per-intent lifecycle store: staged -> approved -> committed |
// rejected | superseded. Content-idempotent dedup keys on (project_id, kind,
// task_id, payload_hash) — see findActiveStagedIntentForTask / stageOrDedup
// callers in routes/stagedIntents.ts.

/** Canonical (key-sorted) JSON stringify so structurally-equal payloads hash equal regardless of key order. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

export function hashIntentPayload(payload: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalize(payload ?? null)))
    .digest('hex');
}

// staged -> committed is legal directly (not only via approved): apply today
// is a single human-gated action with no separate approve step yet (that's
// the M12 decision-surface task) — apply implicitly approves-then-commits.
const STAGED_INTENT_TRANSITIONS: Record<
  StagedIntentState,
  StagedIntentState[]
> = {
  staged: [
    'pending_verification',
    'approved',
    'committed',
    'rejected',
    'needs_revision',
    'superseded',
    'withdrawn',
  ],
  pending_verification: ['staged', 'needs_revision'],
  // 'staged' is reachable here only via the operator-initiated wedged-group
  // recovery route (POST /staged-intents/group/:groupId/recover) — it
  // re-surfaces an intent onto the normal staged/approved surface so the
  // usual commit or per-item disposition routes can act on it again.
  needs_revision: ['staged', 'rejected', 'superseded', 'withdrawn'],
  approved: [
    'staged',
    'committed',
    'rejected',
    'needs_revision',
    'superseded',
    'withdrawn',
  ],
  committed: [],
  rejected: [],
  superseded: [],
  withdrawn: [],
};

export class IllegalStagedIntentTransitionError extends Error {
  constructor(id: string, from: StagedIntentState, to: StagedIntentState) {
    super(`[staged_intent] illegal transition for "${id}": ${from} -> ${to}`);
    this.name = 'IllegalStagedIntentTransitionError';
  }
}

let _stmtInsertStagedIntent: Database.Statement | null = null;
let _stmtGetStagedIntent: Database.Statement | null = null;
let _stmtListStagedIntentsByProject: Database.Statement | null = null;
let _stmtListStagedIntentsByGroup: Database.Statement | null = null;
let _stmtFindActiveStagedIntentForTask: Database.Statement | null = null;
let _stmtUpdateStagedIntentState: Database.Statement | null = null;
let _stmtHasStagedIntentForTask: Database.Statement | null = null;
let _stmtHasActiveCapabilityRequestForSession: Database.Statement | null = null;
let _stmtHasPendingDecisionForTask: Database.Statement | null = null;
let _stmtHasDecisionPickOneForTask: Database.Statement | null = null;

export function insertStagedIntent(row: StagedIntentRow): void {
  _stmtInsertStagedIntent ??= db.prepare<StagedIntentRow>(`
    INSERT INTO staged_intent
      (id, kind, payload, payload_hash, task_id, project_id, session_id,
       group_id, milestone, state, supersedes, annotation, decision_proposal, investigation, groom_proposal,
       advisory, disposition_reason, answer, applied_task_id, created_at, updated_at)
    VALUES
      (@id, @kind, @payload, @payload_hash, @task_id, @project_id, @session_id,
       @group_id, @milestone, @state, @supersedes, @annotation, @decision_proposal, @investigation, @groom_proposal,
       @advisory, @disposition_reason, @answer, @applied_task_id, @created_at, @updated_at)
  `);
  // `row.investigation`/`row.applied_task_id` default to null for callers
  // built before these columns existed (test fixtures, older call sites) —
  // better-sqlite3's named-param binding otherwise throws on a key absent
  // from the object.
  _stmtInsertStagedIntent.run({
    ...row,
    investigation: row.investigation ?? null,
    applied_task_id: row.applied_task_id ?? null,
  });
}

let _stmtSetStagedIntentAppliedTaskId: Database.Statement | null = null;

/**
 * Durably records that this intent's apply already produced `resultId` — a
 * plain UPDATE, unrestricted by STAGED_INTENT_TRANSITIONS, so it always
 * succeeds even if the row's own state transition (staged/approved ->
 * committed) is about to lose a race against a concurrent supersede. See
 * StagedIntentRow.applied_task_id's doc comment.
 */
export function setStagedIntentAppliedTaskId(
  id: string,
  resultId: string,
): void {
  _stmtSetStagedIntentAppliedTaskId ??= db.prepare<{
    id: string;
    applied_task_id: string;
  }>(
    `UPDATE staged_intent SET applied_task_id = @applied_task_id WHERE id = @id`,
  );
  _stmtSetStagedIntentAppliedTaskId.run({ id, applied_task_id: resultId });
}

export function getStagedIntent(id: string): StagedIntentRow | undefined {
  _stmtGetStagedIntent ??= db.prepare<{ id: string }>(
    `SELECT * FROM staged_intent WHERE id = @id`,
  );
  return _stmtGetStagedIntent.get({ id }) as StagedIntentRow | undefined;
}

/**
 * True if ANY planning-session attempt for this task has ever staged at
 * least one intent (any lifecycle state), across the task's full crash/retry
 * history — not just the current session. Used to distinguish a genuinely
 * decision-less planning task (backstop: planning_terminal_no_decision) from
 * one where a decision was staged on an earlier attempt before it crashed.
 */
export function hasStagedIntentForTask(taskId: string): boolean {
  _stmtHasStagedIntentForTask ??= db.prepare<{ task_id: string }>(
    `SELECT 1 FROM staged_intent WHERE task_id = @task_id LIMIT 1`,
  );
  return _stmtHasStagedIntentForTask.get({ task_id: taskId }) !== undefined;
}

let _stmtHasUndispositionedStagedIntentsForSession: Database.Statement | null =
  null;

/**
 * True if this session holds any staged intent still awaiting operator
 * disposition (state IN staged/approved — the same set
 * sweepStagedIntentsForTerminalSessions reaps). Used by boot orphan recovery
 * to distinguish a planning session that merely parked awaiting the operator
 * from one that genuinely finished with nothing pending: only the latter
 * should settle to 'done' from a stuck-result row.
 */
export function hasUndispositionedStagedIntentsForSession(
  sessionId: string,
): boolean {
  _stmtHasUndispositionedStagedIntentsForSession ??= db.prepare<{
    session_id: string;
  }>(
    `SELECT 1 FROM staged_intent
     WHERE session_id = @session_id AND state IN ('staged', 'approved')
     LIMIT 1`,
  );
  return (
    _stmtHasUndispositionedStagedIntentsForSession.get({
      session_id: sessionId,
    }) !== undefined
  );
}

let _stmtHasPendingReviewDisputeForPR: Database.Statement | null = null;

/** True if a review.dispute for this PR is staged and awaiting the operator. */
export function hasPendingReviewDisputeForPR(
  prNumber: number,
  repo: string,
): boolean {
  _stmtHasPendingReviewDisputeForPR ??= db.prepare<{
    pr_number: number;
    repo: string;
  }>(
    `SELECT 1 FROM staged_intent
     WHERE kind = 'review.dispute' AND state = 'staged'
       AND json_extract(payload, '$.prNumber') = @pr_number
       AND json_extract(payload, '$.repo') = @repo
     LIMIT 1`,
  );
  return (
    _stmtHasPendingReviewDisputeForPR.get({
      pr_number: prNumber,
      repo,
    }) !== undefined
  );
}

let _stmtHasUndispositionedNoOpForSession: Database.Statement | null = null;

/**
 * True if this session holds a standalone planning.noOp still awaiting
 * operator Approve/Reject (state IN staged/approved, no group_id — a grouped
 * noOp commits only via its group and is never operator-dispositioned on its
 * own). Used by StalledPRReconciler to suppress its stall nudge for a
 * session parked on the operator per the 2026-09-27 ruling — nudging it to
 * "continue" makes no sense while its conclusion is pending an approval only
 * the operator can give.
 */
export function hasUndispositionedNoOpForSession(sessionId: string): boolean {
  _stmtHasUndispositionedNoOpForSession ??= db.prepare<{
    session_id: string;
  }>(
    `SELECT 1 FROM staged_intent
     WHERE session_id = @session_id AND kind = 'planning.noOp'
       AND group_id IS NULL AND state IN ('staged', 'approved')
     LIMIT 1`,
  );
  return (
    _stmtHasUndispositionedNoOpForSession.get({
      session_id: sessionId,
    }) !== undefined
  );
}

/**
 * Batched counterpart to hasUndispositionedStagedIntentsForSession, for a
 * periodic sweep that used to call it once per row (session_liveness
 * reconciler): one query for the whole candidate set instead of one per
 * session_id. Returns the subset of `sessionIds` holding a staged/approved
 * intent; membership in the set is the same predicate the single-id version
 * checks.
 */
export function getUndispositionedStagedIntentSessionIds(
  sessionIds: string[],
): Set<string> {
  if (sessionIds.length === 0) return new Set();
  const placeholders = sessionIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT DISTINCT session_id FROM staged_intent
       WHERE state IN ('staged', 'approved') AND session_id IN (${placeholders})`,
    )
    .all(...sessionIds) as { session_id: string }[];
  return new Set(rows.map((r) => r.session_id));
}

/**
 * True if this task has at least one decision.pickOne intent, staged by any
 * session, in a non-withdrawn/non-superseded state. decision.pickOne carries
 * no taskId of its own the way grouped kinds do (extractTaskId returns null
 * for it — see stagedIntents.ts's assertCompletenessApproval doc comment), so
 * this joins staged_intent to sessions on session_id and scopes by the
 * session's own bound task_id instead — normalized the same way
 * getTerminalSessionsForTask normalizes, so a hyphenated/bare id mismatch
 * never hides a real predecessor decision. Scoped to the *task*, not the
 * staging session, so a resumed or re-dispatched design session sees
 * decisions an earlier session on the same task already staged or had
 * answered.
 */
export function listOpenDecisionPickOneIdsForStagingSession(
  sessionId: string,
): string[] {
  return (
    db
      .prepare<{ session_id: string }>(
        `SELECT id FROM staged_intent
         WHERE kind = 'decision.pickOne'
           AND state IN ('staged', 'pending_verification', 'approved')
           AND session_id = @session_id
         ORDER BY id`,
      )
      .all({ session_id: sessionId }) as Array<{ id: string }>
  ).map((r) => r.id);
}

export function hasOpenDecisionPickOneForStagingSession(
  sessionId: string,
): boolean {
  return listOpenDecisionPickOneIdsForStagingSession(sessionId).length > 0;
}

export function hasDecisionPickOneForTask(taskId: string): boolean {
  _stmtHasDecisionPickOneForTask ??= db.prepare<{ task_id: string }>(
    `SELECT 1 FROM staged_intent si
     JOIN sessions s ON s.session_id = si.session_id
     WHERE si.kind = 'decision.pickOne'
       AND si.state NOT IN ('withdrawn', 'superseded')
       AND REPLACE(COALESCE(s.task_id, ''), '-', '') = @task_id
     LIMIT 1`,
  );
  return (
    _stmtHasDecisionPickOneForTask.get({
      task_id: taskId.replace(/-/g, ''),
    }) !== undefined
  );
}

/**
 * True if this task has a staged_intent outstanding in a state the operator
 * still owns a disposition for — staged/needs_revision/pending_verification.
 * Used by StrandedOpsTaskMonitor to distinguish "legitimately waiting on the
 * operator" (never reported, however old) from "nothing exists that can
 * move this" (reported once stale).
 */
export function hasPendingDecisionForTask(taskId: string): boolean {
  _stmtHasPendingDecisionForTask ??= db.prepare<{ task_id: string }>(
    `SELECT 1 FROM staged_intent
     WHERE task_id = @task_id
       AND state IN ('staged', 'needs_revision', 'pending_verification')
     LIMIT 1`,
  );
  return _stmtHasPendingDecisionForTask.get({ task_id: taskId }) !== undefined;
}

let _stmtGetLatestNoOpForTask: Database.Statement | null = null;

/**
 * The task's most recent planning.noOp staged intent (by creation order),
 * in whatever state it currently holds. isNoOpSuppressed reads its
 * state/updated_at to decide whether the deliberate decision it recorded —
 * a groom/design "leave it at Backlog", or a standard/ops session's
 * "already resolved elsewhere" — still stands.
 */
function getLatestNoOpForTask(taskId: string): StagedIntentRow | undefined {
  _stmtGetLatestNoOpForTask ??= db.prepare<{ task_id: string }>(
    `SELECT * FROM staged_intent
     WHERE task_id = @task_id AND kind = 'planning.noOp'
     ORDER BY created_at DESC
     LIMIT 1`,
  );
  return _stmtGetLatestNoOpForTask.get({ task_id: taskId }) as
    | StagedIntentRow
    | undefined;
}

/** States in which a planning.noOp is still awaiting operator disposition — see findSuppressingNoOpForTask. */
const NOOP_UNDISPOSITIONED_STATES: ReadonlySet<StagedIntentState> = new Set([
  'staged',
  'needs_revision',
  'pending_verification',
]);

/**
 * The planning.noOp that actually governs a task's suppression, walking
 * past a fresh, still-undispositioned latest no-op to the standing
 * conclusion it merely restages. A repeated groom/design/ops pass that finds
 * nothing new to decide re-stages `planning.noOp`, which — via the dedup
 * mechanism in stagedIntents.ts — auto-supersedes the task's prior *active*
 * no-op (never a committed one; findActiveStagedIntentForTask only searches
 * staged/approved). Taking the literal newest row by created_at would treat
 * that fresh restage's own `staged` state as "nothing decided yet" and drop
 * suppression, even though every pass so far reached the identical
 * conclusion with no operator ever weighing in — exactly the pattern that
 * let a dispatcher relaunch the same task over and over. So when the latest
 * no-op is itself still undispositioned, this walks back one or more hops
 * through its `supersedes` chain (only through other planning.noOp rows for
 * the same task) to the most recent ancestor that represents a real
 * standing conclusion — `committed`, or itself `superseded` (meaning some
 * later no-op in the chain reaffirmed it) — and uses that ancestor instead.
 * An explicit terminal disposition as the latest row (`rejected`,
 * `withdrawn`) is never walked past: that is an operator (or the session
 * itself) actively overriding the standing conclusion, not an automatic
 * restage, so it must not fall back to an earlier no-op.
 */
function findSuppressingNoOpForTask(
  taskId: string,
): StagedIntentRow | undefined {
  const latest = getLatestNoOpForTask(taskId);
  if (!latest) return undefined;
  if (latest.state === 'committed') return latest;
  if (!NOOP_UNDISPOSITIONED_STATES.has(latest.state)) return undefined;

  let current = latest;
  while (current.supersedes) {
    const predecessor = getStagedIntent(current.supersedes);
    if (
      !predecessor ||
      predecessor.kind !== 'planning.noOp' ||
      predecessor.task_id !== taskId
    ) {
      break;
    }
    if (
      predecessor.state === 'committed' ||
      predecessor.state === 'superseded'
    ) {
      return predecessor;
    }
    current = predecessor;
  }
  return undefined;
}

/**
 * True while a task's most recent planning.noOp still suppresses
 * auto-grooming candidacy AND re-dispatch/orphan-revert candidacy (see
 * orchestration/planningCandidates.ts, orchestration/AutoLauncher.ts, and
 * orchestration/OrphanedTaskSweeper.ts — the single predicate every
 * candidacy/revert check must consult, never a parallel one). A no-op
 * suppresses once it (or an ancestor it restages — see
 * findSuppressingNoOpForTask) reached `committed`, or was `superseded` by a
 * later no-op in the same chain; a standalone `staged`/`rejected` no-op with
 * nothing behind it never suppresses. Suppression is derived from the
 * governing intent itself, not from the staging session's status, so it
 * holds after that session reaches a terminal state (see isGroomCandidate).
 * It retires the moment a task_body_updated or task_deps_updated audit event
 * lands for the task after the governing no-op's timestamp (its
 * `updated_at`) — the conditions the no-op was reasoned against changing
 * reopens candidacy with no operator action required.
 */
export function isNoOpSuppressed(taskId: string): boolean {
  const noOp = findSuppressingNoOpForTask(taskId);
  if (!noOp) return false;
  return !hasTaskEditSinceTimestamp(taskId, noOp.updated_at);
}

/**
 * A planning flow whose candidacy predicate needs to consult operator kills —
 * see isPlanningKillSuppressed.
 */
export type KillSuppressiblePlanningFlow = 'groom' | 'design' | 'ops';

/**
 * True while a task's most recent planning session of `flow` was ended by an
 * explicit operator kill (reason `user_kill`) and no orchestrator-authored
 * edit (task_body_updated / task_deps_updated) has landed for the task since
 * that kill — the deliberate-kill analog of isNoOpSuppressed, generalized
 * across groom/design/ops. A kill is deliberately excluded from the crash
 * budget (SessionManager's UNCOUNTED_REASONS) so it never triggers a revert or
 * needs_attention; without this gate that exclusion left the task fully
 * candidate-eligible again, re-dispatching on the very next scan tick despite
 * the operator's explicit stop. A session ending for any other reason
 * (done/error/launch_failed/etc.) never suppresses candidacy. The
 * session_errored audit event this reads is written unconditionally by
 * markSessionErrored for every terminal session, including kills.
 *
 * The most-recent-session lookup matches against sessions.task_id_norm (the
 * same STORED generated column hasActiveSessionForTask matches against)
 * instead of a JS `.find()` over every session ever run for `flow`,
 * account-wide and unbounded by status. That previously fetched and
 * hydrated the full per-flow session history on every groom/ops/design
 * candidate that cleared the earlier gates; scoping the query to this
 * task's task_id_norm turns it into a single indexed lookup for at most
 * this task's own (small) session history.
 */
export function isPlanningKillSuppressed(
  taskId: string,
  flow: KillSuppressiblePlanningFlow,
): boolean {
  const norm = taskId.replace(/-/g, '');
  const session = db
    .prepare<{ task_id_norm: string; flow: string }, Session>(
      // INDEXED BY pins this to the task-scoped composite index. Without
      // it, SQLite's planner — lacking ANALYZE stats on a fresh/small
      // table — can instead pick idx_sessions_session_type_started_at
      // (which also satisfies ORDER BY started_at DESC), walking the
      // flow's entire session history looking for a task_id_norm match
      // rather than seeking directly to this task's own (small) history.
      `SELECT * FROM sessions INDEXED BY idx_sessions_task_id_norm_flow_started_at
       WHERE task_id_norm = @task_id_norm AND session_type = @flow
       ORDER BY started_at DESC
       LIMIT 1`,
    )
    .get({ task_id_norm: norm, flow }) as Session | undefined;
  if (!session || session.status !== 'killed') return false;

  const event = db
    .prepare<{ actor_id: string }, { payload: string }>(
      `SELECT payload FROM audit_log
       WHERE event_type = 'session_errored' AND actor_id = @actor_id
       ORDER BY ts DESC LIMIT 1`,
    )
    .get({ actor_id: session.session_id }) as { payload: string } | undefined;
  if (!event) return false;

  const payload = JSON.parse(event.payload) as { reason?: string };
  if (payload.reason !== 'user_kill') return false;

  return !hasTaskEditSinceTimestamp(taskId, session.ended_at ?? 0);
}

/**
 * Count of session_mcp_unreachable_respawned + session_mcp_unreachable_respawn_declined
 * audit events recorded for this session — doubles as both the respawn-attempt
 * counter (next attempt number = this + 1) and the grace-window anchor's
 * fallback source (see getMcpUnreachableSweepFacts's lastRespawnTs). A
 * declined respawn (e.g. worktree missing) counts as an attempt so a
 * permanently un-respawnable session still reaches the exhaustion cap
 * instead of being re-detected forever.
 */
export function countMcpUnreachableRespawnAttempts(sessionId: string): number {
  const row = db
    .prepare<[string], { cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM audit_log
       WHERE event_type IN ('session_mcp_unreachable_respawned', 'session_mcp_unreachable_respawn_declined')
         AND actor_id = ?`,
    )
    .get(sessionId);
  return row?.cnt ?? 0;
}

export interface McpUnreachableSweepFacts {
  exhausted: boolean;
  lastRespawnTs: number | null;
}

/**
 * Batched replacement for per-session hasMcpUnreachableExhaustedEvent +
 * getLatestMcpUnreachableRespawnTimestamp calls: one grouped query over the
 * two session_mcp_unreachable_* event types for every given session id,
 * instead of two point queries per live session per sweep. Sessions with
 * neither event type are absent from the returned map — callers should
 * treat a missing entry the same as { exhausted: false, lastRespawnTs: null }.
 */
export function getMcpUnreachableSweepFacts(
  sessionIds: string[],
): Map<string, McpUnreachableSweepFacts> {
  const facts = new Map<string, McpUnreachableSweepFacts>();
  if (sessionIds.length === 0) return facts;

  const placeholders = sessionIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT actor_id, event_type, MAX(ts) AS max_ts
       FROM audit_log
       WHERE actor_id IN (${placeholders})
         AND event_type IN ('session_mcp_unreachable_respawn_exhausted', 'session_mcp_unreachable_respawned')
       GROUP BY actor_id, event_type`,
    )
    .all(...sessionIds) as {
    actor_id: string;
    event_type: string;
    max_ts: number;
  }[];

  for (const row of rows) {
    const entry = facts.get(row.actor_id) ?? {
      exhausted: false,
      lastRespawnTs: null,
    };
    if (row.event_type === 'session_mcp_unreachable_respawn_exhausted') {
      entry.exhausted = true;
    } else {
      entry.lastRespawnTs = row.max_ts;
    }
    facts.set(row.actor_id, entry);
  }
  return facts;
}

/**
 * Batched replacement for per-session getLatestOrchestratorMcpStatusSince
 * calls: every session_orchestrator_mcp_status_reported row for the given
 * session ids, newest-first per session. Each session's grace-window anchor
 * (lastSpawnMs) is only known after combining sessions.started_at with
 * getMcpUnreachableSweepFacts's lastRespawnTs, so the `ts > since` filter is
 * applied per session in JS (see resolveLatestOrchestratorMcpStatus below)
 * rather than in this query.
 */
export function getOrchestratorMcpStatusEventsForSessions(
  sessionIds: string[],
): Map<string, { ts: number; status: string | undefined }[]> {
  const events = new Map<
    string,
    { ts: number; status: string | undefined }[]
  >();
  if (sessionIds.length === 0) return events;

  const placeholders = sessionIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT actor_id, ts, payload FROM audit_log
       WHERE actor_id IN (${placeholders})
         AND event_type = 'session_orchestrator_mcp_status_reported'
       ORDER BY actor_id, ts DESC`,
    )
    .all(...sessionIds) as { actor_id: string; ts: number; payload: string }[];

  for (const row of rows) {
    let status: string | undefined;
    try {
      const payload = JSON.parse(row.payload) as { status?: string };
      status = typeof payload.status === 'string' ? payload.status : undefined;
    } catch {
      status = undefined;
    }
    const list = events.get(row.actor_id) ?? [];
    list.push({ ts: row.ts, status });
    events.set(row.actor_id, list);
  }
  return events;
}

/**
 * Resolves getOrchestratorMcpStatusEventsForSessions's per-session event
 * list (newest-first) down to the single "latest status reported after
 * sinceMs" value that getLatestOrchestratorMcpStatusSince computes per call —
 * undefined means "still initialising", not "unreachable" (see that
 * function's doc comment).
 */
export function resolveLatestOrchestratorMcpStatus(
  events: { ts: number; status: string | undefined }[] | undefined,
  sinceMs: number,
): string | undefined {
  if (!events) return undefined;
  for (const event of events) {
    if (event.ts > sinceMs) return event.status;
  }
  return undefined;
}

/**
 * True if this session has an unresolved `session.requestCapability` intent
 * (state `staged` or `approved`) awaiting an operator decision — the sanctioned
 * ask-permission path a dispatched verify/ops session uses instead of being
 * silently blocked or fabricating a result. A gate-verify (one-shot) session
 * with an outstanding request must park idle for grant-on-re-dispatch rather
 * than being concluded done (see AgentSession.handleCleanExit).
 */
export function hasActiveCapabilityRequestForSession(
  sessionId: string,
): boolean {
  _stmtHasActiveCapabilityRequestForSession ??= db.prepare<{
    session_id: string;
  }>(
    `SELECT 1 FROM staged_intent
     WHERE session_id = @session_id
       AND kind = 'session.requestCapability'
       AND state IN ('staged', 'approved')
     LIMIT 1`,
  );
  return (
    _stmtHasActiveCapabilityRequestForSession.get({ session_id: sessionId }) !==
    undefined
  );
}

/**
 * True when an `idle` session is idling specifically because it is parked
 * awaiting a capability disposition — a named, expected state distinct from
 * a generic idle. This is always a legitimate park: the session asked for a
 * capability and is waiting for an answer only the operator can give, never
 * a stalled or abandoned session. Consumers that treat generic idle as a
 * candidate for staleness handling (orphan sweep, nudge, revert-to-Ready,
 * crash-budget accounting) must check this first and skip if true, rather
 * than re-deriving "awaiting a capability" from intent state themselves.
 */
export function isSessionAwaitingCapabilityDisposition(
  session: Pick<Session, 'status' | 'session_id'>,
): boolean {
  return (
    session.status === 'idle' &&
    hasActiveCapabilityRequestForSession(session.session_id)
  );
}

// ── awaiting-operator-decision ───────────────────────────────────────────────
//
// Extends the isSessionAwaitingCapabilityDisposition precedent above from one
// specific question (a capability grant) to any question only the operator
// can answer — e.g. a session that correctly refuses to self-authorize an
// ambiguous instruction and asks rather than guessing. Stored directly on the
// session row (awaiting_operator_question / awaiting_operator_asked_at)
// rather than a side table: unlike a capability request, there is no
// separate approve/reject workflow to model, just "is someone waiting on an
// answer, and since when."

let _stmtSetSessionAwaitingOperatorDecision: Database.Statement | null = null;
let _stmtClearSessionAwaitingOperatorDecision: Database.Statement | null = null;

/** Parks a session awaiting an operator decision, carrying the question it asked. */
export function setSessionAwaitingOperatorDecision(
  sessionId: string,
  question: string,
  askedAt: number,
): void {
  _stmtSetSessionAwaitingOperatorDecision ??= db.prepare<{
    session_id: string;
    question: string;
    asked_at: number;
  }>(
    `UPDATE sessions
     SET awaiting_operator_question = @question,
         awaiting_operator_asked_at = @asked_at
     WHERE session_id = @session_id`,
  );
  _stmtSetSessionAwaitingOperatorDecision.run({
    session_id: sessionId,
    question,
    asked_at: askedAt,
  });
}

/** Discharges the awaiting-operator-decision state — call once the operator has answered. */
export function clearSessionAwaitingOperatorDecision(sessionId: string): void {
  _stmtClearSessionAwaitingOperatorDecision ??= db.prepare<{
    session_id: string;
  }>(
    `UPDATE sessions
     SET awaiting_operator_question = NULL,
         awaiting_operator_asked_at = NULL
     WHERE session_id = @session_id`,
  );
  _stmtClearSessionAwaitingOperatorDecision.run({ session_id: sessionId });
}

/** The pending question and when it was asked, or null if the session isn't awaiting one. */
export function getSessionOperatorQuestion(
  sessionId: string,
): { question: string; askedAt: number } | null {
  const row = getStmtGetSession().get({ session_id: sessionId }) as
    | Pick<Session, 'awaiting_operator_question' | 'awaiting_operator_asked_at'>
    | undefined;
  if (!row || row.awaiting_operator_question === null) return null;
  return {
    question: row.awaiting_operator_question,
    askedAt: row.awaiting_operator_asked_at ?? 0,
  };
}

/**
 * True when an `idle` session is idling specifically because it asked the
 * operator a question only they can answer and is waiting for the reply —
 * the generalized sibling of isSessionAwaitingCapabilityDisposition above.
 * Always a legitimate park, never a candidate for staleness handling (orphan
 * sweep, nudge, revert-to-Ready, session_inert classification) — until
 * isOperatorDecisionPastWindow says otherwise (see below).
 */
export function isSessionAwaitingOperatorDecision(
  session: Pick<Session, 'status' | 'awaiting_operator_question'>,
): boolean {
  return (
    session.status === 'idle' && session.awaiting_operator_question !== null
  );
}

/**
 * True once a session has sat in the awaiting-operator-decision state longer
 * than `windowMs` — the bound that keeps a waiting session from becoming
 * permanently unreapable. A session past this window should be surfaced to
 * the operator like any other stalled session, rather than protected
 * forever by isSessionAwaitingOperatorDecision.
 */
export function isOperatorDecisionPastWindow(
  session: Pick<Session, 'awaiting_operator_asked_at'>,
  windowMs: number,
  now: number = Date.now(),
): boolean {
  return (
    session.awaiting_operator_asked_at !== null &&
    now - session.awaiting_operator_asked_at > windowMs
  );
}

/** Active (non-terminal-tombstone) intents for a project — superseded rows are always hidden. */
export function listStagedIntentsByProject(
  projectId: string,
): StagedIntentRow[] {
  _stmtListStagedIntentsByProject ??= db.prepare<{ project_id: string }>(
    `SELECT * FROM staged_intent
     WHERE project_id = @project_id AND state IN ('staged', 'approved')
     ORDER BY created_at ASC`,
  );
  return _stmtListStagedIntentsByProject.all({
    project_id: projectId,
  }) as StagedIntentRow[];
}

let _stmtListStagedIntentsByState: Database.Statement | null = null;

/**
 * Runs the 'staged' and 'approved' branches as two single-value equality
 * searches (each merge-sortable) rather than one `state IN (...)` query.
 * idx_staged_intent_state_created_at(state, created_at) satisfies a
 * single-value equality's ORDER BY directly from the index, but SQLite
 * can't do the same for a multi-value IN — it probes each value separately
 * and falls back to a temp b-tree to merge them into one sorted result. The
 * two already-sorted branches are merged here instead.
 */
export function listAllActiveStagedIntents(): StagedIntentRow[] {
  _stmtListStagedIntentsByState ??= db.prepare<{ state: StagedIntentState }>(
    `SELECT * FROM staged_intent WHERE state = @state ORDER BY created_at ASC`,
  );
  const staged = _stmtListStagedIntentsByState.all({
    state: 'staged',
  }) as StagedIntentRow[];
  const approved = _stmtListStagedIntentsByState.all({
    state: 'approved',
  }) as StagedIntentRow[];

  const merged: StagedIntentRow[] = [];
  let i = 0;
  let j = 0;
  while (i < staged.length && j < approved.length) {
    merged.push(
      staged[i].created_at <= approved[j].created_at
        ? staged[i++]
        : approved[j++],
    );
  }
  while (i < staged.length) merged.push(staged[i++]);
  while (j < approved.length) merged.push(approved[j++]);
  return merged;
}

/** The milestone key the ?milestone list lens uses to bucket legacy/unattributable rows — never a real milestone's canonical_short_id. */
export const UNATTRIBUTED_MILESTONE_BUCKET = 'unattributed';

/**
 * The decision-inbox visibility set: intent states where the operator still
 * owns a disposition — active (staged/approved) plus blocked
 * (needs_revision/pending_verification). Terminal states (committed,
 * rejected, superseded, withdrawn) are never included. This is the single
 * source of truth for "awaiting operator disposition" — reuse it rather than
 * re-listing the state names, so other surfaces (e.g. the grooming
 * burndown's awaiting-disposition state) can't drift from the inbox they
 * mirror.
 */
const DECISION_INBOX_VISIBLE_STATES: readonly StagedIntentState[] = [
  'staged',
  'approved',
  'needs_revision',
  'pending_verification',
];

let _stmtListStagedIntentsByMilestone: Database.Statement | null = null;
let _stmtListStagedIntentsUnattributed: Database.Statement | null = null;
let _stmtHasAwaitingDispositionIntentForTask: Database.Statement | null = null;

/**
 * Active (staged/approved) *plus* blocked (needs_revision/pending_verification)
 * intents for a project scoped to one milestone — the decision-inbox's
 * ?milestone list lens. Blocked states are included, not just active ones,
 * so a group with a blocked member still surfaces as a card the operator can
 * act on (decline the member, or reject the group) instead of silently
 * vanishing from the inbox the moment a member falls out of staged/approved —
 * exactly the state that used to leave a wedged group with no operator-usable
 * surface at all. `UNATTRIBUTED_MILESTONE_BUCKET` resolves to every row with
 * milestone IS NULL (legacy rows, or a stage-time attribution that couldn't
 * be resolved) instead of an exact-match filter — these rows are never
 * dropped from the surface, just bucketed separately.
 */
export function listStagedIntentsByMilestone(
  projectId: string,
  milestone: string,
): StagedIntentRow[] {
  if (milestone === UNATTRIBUTED_MILESTONE_BUCKET) {
    _stmtListStagedIntentsUnattributed ??= db.prepare<{
      project_id: string;
    }>(
      `SELECT * FROM staged_intent
       WHERE project_id = @project_id AND milestone IS NULL
         AND state IN ('staged', 'approved', 'needs_revision', 'pending_verification')
         AND NOT (kind = 'test.request' AND state = 'approved')
       ORDER BY created_at DESC`,
    );
    return _stmtListStagedIntentsUnattributed.all({
      project_id: projectId,
    }) as StagedIntentRow[];
  }
  _stmtListStagedIntentsByMilestone ??= db.prepare<{
    project_id: string;
    milestone: string;
  }>(
    `SELECT * FROM staged_intent
     WHERE project_id = @project_id AND milestone = @milestone
       AND state IN ('staged', 'approved', 'needs_revision', 'pending_verification')
       AND NOT (kind = 'test.request' AND state = 'approved')
     ORDER BY created_at DESC`,
  );
  return _stmtListStagedIntentsByMilestone.all({
    project_id: projectId,
    milestone,
  }) as StagedIntentRow[];
}

/**
 * True if this task has at least one staged_intent in the decision-inbox
 * visibility set (see DECISION_INBOX_VISIBLE_STATES) — i.e. the operator
 * still owns a disposition for it. Used by buildTaskViewFromRow to surface
 * "groomed, awaiting disposition" as a distinct grooming-bar state from
 * untouched.
 */
export function hasAwaitingDispositionIntentForTask(taskId: string): boolean {
  _stmtHasAwaitingDispositionIntentForTask ??= db.prepare<unknown[]>(
    `SELECT 1 FROM staged_intent
     WHERE task_id = ?
       AND state IN (${DECISION_INBOX_VISIBLE_STATES.map(() => '?').join(', ')})
     LIMIT 1`,
  );
  return (
    _stmtHasAwaitingDispositionIntentForTask.get(
      taskId,
      ...DECISION_INBOX_VISIBLE_STATES,
    ) !== undefined
  );
}

/**
 * Best-effort, run-once-at-boot backfill for rows staged before the
 * milestone column existed: for every staged_intent with milestone IS NULL
 * and a task_id, attempts to resolve the owning milestone via
 * resolveMilestoneForTaskId and, if found, persists it. Rows that can't be
 * resolved (no cached board membership, non-milestone task, etc.) are left
 * NULL — they stay visible in the "unattributed" bucket rather than being
 * dropped. Never throws; a resolution failure for one row just skips it.
 */
export function backfillStagedIntentMilestones(
  resolve: (projectId: string, taskId: string) => string | null,
): number {
  const rows = db
    .prepare(
      `SELECT id, project_id, task_id FROM staged_intent WHERE milestone IS NULL AND task_id IS NOT NULL`,
    )
    .all() as { id: string; project_id: string; task_id: string }[];
  if (rows.length === 0) return 0;

  const update = db.prepare<{ id: string; milestone: string }>(
    `UPDATE staged_intent SET milestone = @milestone WHERE id = @id`,
  );
  let updated = 0;
  for (const row of rows) {
    let milestone: string | null;
    try {
      milestone = resolve(row.project_id, row.task_id);
    } catch {
      milestone = null;
    }
    if (milestone) {
      update.run({ id: row.id, milestone });
      updated += 1;
    }
  }
  return updated;
}

/** All intents (any state, including tombstones) for a group — used by group-scoped invariant checks. */
export function listStagedIntentsByGroup(groupId: string): StagedIntentRow[] {
  _stmtListStagedIntentsByGroup ??= db.prepare<{ group_id: string }>(
    `SELECT * FROM staged_intent WHERE group_id = @group_id ORDER BY created_at ASC`,
  );
  return _stmtListStagedIntentsByGroup.all({
    group_id: groupId,
  }) as StagedIntentRow[];
}

/**
 * States that count as "this task's decision group is still open" — the same
 * set a blocked-member recovery pass or a group commit guard cares about.
 * `committed`/`rejected`/`superseded`/`withdrawn` are terminal: once every
 * member of a task's prior group lands there, that task has no open group and
 * a fresh groupId is free to be chosen for the next grooming pass.
 */
const OPEN_DECISION_GROUP_STATES: readonly StagedIntentState[] = [
  'staged',
  'approved',
  'needs_revision',
  'pending_verification',
];

let _stmtFindOpenGroupForTask: Database.Statement | null = null;

/**
 * The group_id (and its owning session_id) of this task's already-open
 * decision group, if any — used at stage time to enforce one decision group
 * per task per grooming pass rather than trusting a session-authored
 * group_id. `taskId` is expected already normalized (stageIntent only ever
 * calls this off a task_id that went through
 * validateAndNormalizeTaskReferences), so an exact match against the
 * persisted column is sufficient.
 */
export function findOpenGroupForTask(
  taskId: string,
): { groupId: string; sessionId: string | null } | null {
  _stmtFindOpenGroupForTask ??= db.prepare<unknown[]>(
    `SELECT group_id, session_id FROM staged_intent
     WHERE task_id = ?
       AND group_id IS NOT NULL
       AND state IN (${OPEN_DECISION_GROUP_STATES.map(() => '?').join(', ')})
     ORDER BY created_at ASC
     LIMIT 1`,
  );
  const row = _stmtFindOpenGroupForTask.get(
    taskId,
    ...OPEN_DECISION_GROUP_STATES,
  ) as { group_id: string; session_id: string | null } | undefined;
  return row ? { groupId: row.group_id, sessionId: row.session_id } : null;
}

/** Staged-intent kinds a groom pass emits — task.setStatus/setDependsOn/updateBody/patchBodySection (the task-edit proposals), plus gate.accrete and seed.stage (the gate/seed groom sub-flows). */
const GROOM_FLOW_INTENT_KINDS: readonly string[] = [
  'task.setStatus',
  'task.setDependsOn',
  'task.updateBody',
  'task.patchBodySection',
  'gate.accrete',
  'seed.stage',
];

/** States in which a groom decision group still awaits operator disposition — narrower than OPEN_DECISION_GROUP_STATES (excludes pending_verification, which isNoOpSuppressed-adjacent callers don't need here). */
const OPEN_GROOM_GROUP_STATES: readonly StagedIntentState[] = [
  'staged',
  'approved',
  'needs_revision',
];

let _stmtHasOpenGroomGroupForTask: Database.Statement | null = null;

/**
 * True while this task has any groom-flow staged_intent (see
 * GROOM_FLOW_INTENT_KINDS) still awaiting operator disposition — regardless
 * of the staging session's status. A groom session that stages a decision
 * and then goes `done` (readiness-gate rejections, a closed turn, a crash)
 * leaves that decision group open; only the operator closing it (commit,
 * reject, or the session's own withdraw) releases the task, never the
 * session reaching a terminal status. Consulted by isGroomCandidate so the
 * dispatcher doesn't keep relaunching groom sessions against a task whose
 * prior session already produced a decision nobody has acted on yet — each
 * relaunch would only restage the same conclusion, or worse, a conflicting
 * one, while the original group still sits unresolved. `taskId` is run
 * through normalizeTaskId so a bare Notion UUID and its `notion:`-prefixed,
 * canonically-hyphenated form both match the same persisted column value.
 */
export function hasOpenGroomGroupForTask(taskId: string): boolean {
  const normalized = normalizeTaskId(taskId);
  _stmtHasOpenGroomGroupForTask ??= db.prepare<unknown[]>(
    `SELECT 1 FROM staged_intent
     WHERE task_id = ?
       AND kind IN (${GROOM_FLOW_INTENT_KINDS.map(() => '?').join(', ')})
       AND state IN (${OPEN_GROOM_GROUP_STATES.map(() => '?').join(', ')})
     LIMIT 1`,
  );
  return (
    _stmtHasOpenGroomGroupForTask.get(
      normalized,
      ...GROOM_FLOW_INTENT_KINDS,
      ...OPEN_GROOM_GROUP_STATES,
    ) !== undefined
  );
}

let _stmtFindGroupOwnerSessions: Database.Statement | null = null;

/**
 * Every distinct session_id that has EVER staged a member of groupId, in any state.
 * A groupId belongs to the first session that staged into it; a finished group's name
 * is never free for another session.
 */
export function findGroupOwnerSessions(groupId: string): string[] {
  _stmtFindGroupOwnerSessions ??= db.prepare<unknown[]>(
    `SELECT DISTINCT session_id FROM staged_intent
     WHERE group_id = ? AND session_id IS NOT NULL`,
  );
  const rows = _stmtFindGroupOwnerSessions.all(groupId) as {
    session_id: string;
  }[];
  return rows.map((r) => r.session_id);
}

let _stmtListActiveBodyPatchIntentsForTask: Database.Statement | null = null;

/**
 * Active (staged/approved) task.updateBody / task.patchBodySection intents
 * for a task, regardless of group — the same-task body-patch set
 * computeProposedBody (routes/stagedIntents.ts) folds into its preview so an
 * ungrouped body patch is never invisible to a grouped Ready-flip's gate
 * check just because it wasn't staged into that group. task.patchBodySection
 * rows store their dedup-scoped `<taskId>::<section>` compound key in the
 * task_id column (see extractTaskId in stagedIntents.ts), not the bare
 * taskId — the LIKE clause matches that compound form alongside
 * task.updateBody's plain taskId.
 */
export function listActiveBodyPatchIntentsForTask(
  taskId: string,
): StagedIntentRow[] {
  _stmtListActiveBodyPatchIntentsForTask ??= db.prepare<{
    task_id: string;
    task_id_prefix: string;
  }>(
    `SELECT * FROM staged_intent
     WHERE (task_id = @task_id OR task_id LIKE @task_id_prefix)
       AND kind IN ('task.updateBody', 'task.patchBodySection')
       AND state IN ('staged', 'approved')
     ORDER BY created_at ASC`,
  );
  return _stmtListActiveBodyPatchIntentsForTask.all({
    task_id: taskId,
    task_id_prefix: `${taskId}::%`,
  }) as StagedIntentRow[];
}

let _stmtListStagedIntentsBySession: Database.Statement | null = null;

/**
 * All intents (any state, including tombstones) originated by a session —
 * used by PlanningOrchestrator to correlate operator dispositions back to
 * the parked planning session and to detect end-of-turn terminal state.
 */
export function listStagedIntentsBySession(
  sessionId: string,
): StagedIntentRow[] {
  _stmtListStagedIntentsBySession ??= db.prepare<{ session_id: string }>(
    `SELECT * FROM staged_intent WHERE session_id = @session_id ORDER BY created_at ASC`,
  );
  return _stmtListStagedIntentsBySession.all({
    session_id: sessionId,
  }) as StagedIntentRow[];
}

let _stmtHasActiveStagedIntentForSession: Database.Statement | null = null;
let _stmtHasBlockedStagedIntentForSession: Database.Statement | null = null;
let _stmtHasBlockedStagedIntentForSessionInGroup: Database.Statement | null =
  null;

/**
 * True when the session owns at least one staged_intent row parked in
 * needs_revision or pending_verification — the same pair of states
 * commitGroupIntents' blocked-member guard (routes/stagedIntents.ts) refuses
 * a group over. Read directly off the persisted table, never a live session
 * handle, so this stays correct across a backend restart.
 *
 * When `groupId` is supplied, the check is scoped to that group's own
 * members only — a blocked row the session left behind in a *different*
 * group (e.g. a stale needs_revision intent from an earlier, unrelated
 * decision) must not wedge this group. Omitting `groupId` checks across the
 * session's entire history, for callers with no single group in view.
 */
function hasBlockedStagedIntentForSession(
  sessionId: string,
  groupId?: string | null,
): boolean {
  if (groupId) {
    _stmtHasBlockedStagedIntentForSessionInGroup ??= db.prepare<{
      session_id: string;
      group_id: string;
    }>(
      `SELECT 1 FROM staged_intent
       WHERE session_id = @session_id AND group_id = @group_id
         AND state IN ('needs_revision', 'pending_verification')
       LIMIT 1`,
    );
    return (
      _stmtHasBlockedStagedIntentForSessionInGroup.get({
        session_id: sessionId,
        group_id: groupId,
      }) !== undefined
    );
  }
  _stmtHasBlockedStagedIntentForSession ??= db.prepare<{
    session_id: string;
  }>(
    `SELECT 1 FROM staged_intent
     WHERE session_id = @session_id AND state IN ('needs_revision', 'pending_verification')
     LIMIT 1`,
  );
  return (
    _stmtHasBlockedStagedIntentForSession.get({ session_id: sessionId }) !==
    undefined
  );
}

/**
 * Derived "is this session's proposal set complete" signal — never a
 * persisted flag. True exactly when the session's turn is not in flight, it
 * has at least one currently-active (staged/approved) staged intent, and
 * none of its staged intents are wedged in needs_revision/pending_verification
 * (a blocked member means the owning session isn't done turning on its own
 * proposal set — the same predicate commitGroupIntents' blocked-member guard
 * enforces at commit time, mirrored here so a session reads incomplete
 * rather than fail open). Turn-in-flight lives only on the live AgentSession
 * instance and is never persisted (see AgentSession.hasActiveTurn()/
 * _turnInFlight) — callers must supply it; a session with no live instance
 * in this process (parked across a restart, or never spawned here) has no
 * turn in flight by construction. A wake (AgentSession.sendMessage) flips
 * turn-in-flight back to true, so a previously-complete session's staged
 * intents refuse disposition again until the resumed turn ends — no extra
 * bookkeeping needed.
 *
 * A session in a terminal status (done/error/killed) or archived can never
 * resume its turn — nothing is being "awaited" from it, so it always reads
 * complete regardless of any stale blocked intent left behind in its
 * history. This is checked ahead of the blocked-intent lookup so a finished
 * session's stale needs_revision/pending_verification row from an unrelated
 * group can never wedge anything. A sessionId with no row at all falls
 * through to the ordinary blocked/active checks below, unchanged from
 * before — it is not treated as terminal.
 *
 * `groupId`, when supplied, scopes the blocked-intent check to that group's
 * own members — see hasBlockedStagedIntentForSession. Pass the group being
 * committed/displayed so a blocked member in a sibling group never counts
 * against it.
 */
export function isSessionComplete(
  sessionId: string,
  turnInFlight: boolean,
  groupId?: string | null,
): boolean {
  if (turnInFlight) return false;
  const session = getStmtGetSession().get({ session_id: sessionId }) as
    | Session
    | undefined;
  if (
    session &&
    (TERMINAL_SESSION_STATUSES.has(session.status) || session.archived)
  ) {
    return true;
  }
  if (hasBlockedStagedIntentForSession(sessionId, groupId)) {
    // A session that parked on its blocked members (nudge budget spent,
    // pause surfaced) has no turn coming: the operator owns them now.
    return (
      session?.status === 'idle' &&
      !!session.task_id &&
      getTaskPauseReason(session.task_id)?.reason ===
        'planning_terminal_blocked_members'
    );
  }
  _stmtHasActiveStagedIntentForSession ??= db.prepare<{
    session_id: string;
  }>(
    `SELECT 1 FROM staged_intent
     WHERE session_id = @session_id AND state IN ('staged', 'approved')
     LIMIT 1`,
  );
  return (
    _stmtHasActiveStagedIntentForSession.get({ session_id: sessionId }) !==
    undefined
  );
}

/** The standing staged/approved intent (if any) for this project+kind+task — the dedup slot. */
export function findActiveStagedIntentForTask(
  projectId: string,
  kind: string,
  taskId: string,
): StagedIntentRow | undefined {
  _stmtFindActiveStagedIntentForTask ??= db.prepare<{
    project_id: string;
    kind: string;
    task_id: string;
  }>(
    `SELECT * FROM staged_intent
     WHERE project_id = @project_id AND kind = @kind AND task_id = @task_id
       AND state IN ('staged', 'approved')
     ORDER BY created_at DESC
     LIMIT 1`,
  );
  return _stmtFindActiveStagedIntentForTask.get({
    project_id: projectId,
    kind,
    task_id: taskId,
  }) as StagedIntentRow | undefined;
}

let _txnStageNoOpIfAbsent: ((...args: unknown[]) => boolean) | null = null;

/**
 * Atomically checks findActiveStagedIntentForTask(kind: 'planning.noOp') and
 * inserts `row` only if nothing active was found — the transactional guard
 * NoOpInvestigator.ts's stageInvestigatorResolvedNoOp needs so two
 * concurrent callers (e.g. two investigator runs racing each other, or an
 * investigator run racing a standard/ops session's own no-op declaration)
 * can never both pass the emptiness check and insert duplicate standalone
 * no-ops for the same task. `row.kind` must be 'planning.noOp' and
 * `row.task_id` must be non-null — both already guaranteed by every caller.
 * Returns true if `row` was inserted, false if an active no-op already stood
 * (in which case `row` is discarded).
 */
export function stageNoOpIfAbsent(row: StagedIntentRow): boolean {
  _txnStageNoOpIfAbsent ??= db.transaction((r: StagedIntentRow) => {
    if (findActiveStagedIntentForTask(r.project_id, r.kind, r.task_id!)) {
      return false;
    }
    insertStagedIntent(r);
    return true;
  }) as unknown as (...args: unknown[]) => boolean;
  return _txnStageNoOpIfAbsent(row);
}

let _stmtListActiveOpsSetStateIntentsForTask: Database.Statement | null = null;

/**
 * Live (staged/approved) journal.setState intents for a task, oldest first —
 * the in-flight ops-journal transition chain a session may be building up
 * within one turn (e.g. pending -> candidate staged, then candidate ->
 * resolved staged in the same closing group). Used to fold the effective
 * "current" state a new journal.setState should be validated against at
 * stage time, since the applied row alone only reflects the last *applied*
 * hop, not staged-but-not-yet-applied ones. See
 * ops/opsJournal.ts's foldOpsTransitionChain.
 */
export function listActiveOpsSetStateIntentsForTask(
  projectId: string,
  taskId: string,
): StagedIntentRow[] {
  _stmtListActiveOpsSetStateIntentsForTask ??= db.prepare<{
    project_id: string;
    task_id: string;
  }>(
    `SELECT * FROM staged_intent
     WHERE project_id = @project_id AND task_id = @task_id AND kind = 'journal.setState'
       AND state IN ('staged', 'approved')
     ORDER BY created_at ASC`,
  );
  return _stmtListActiveOpsSetStateIntentsForTask.all({
    project_id: projectId,
    task_id: taskId,
  }) as StagedIntentRow[];
}

/** Every live (staged/approved/needs_revision) journal.setState intent, across projects. */
export function listAllActiveJournalSetStateIntents(): StagedIntentRow[] {
  return db
    .prepare(
      `SELECT * FROM staged_intent
       WHERE kind = 'journal.setState'
         AND state IN ('staged', 'approved', 'needs_revision')
       ORDER BY created_at ASC`,
    )
    .all() as StagedIntentRow[];
}

let _stmtFindActiveStagedIntentByTitleForSession: Database.Statement | null =
  null;

/**
 * The standing staged/approved intent (if any) for this project+kind+session
 * whose payload title normalizes to the same value — the dedup slot for
 * kinds with no pre-existing task to key on (task.create, arch.createUnit).
 * Scoped to session_id, not just project_id: two different sessions
 * proposing similarly-titled tasks are not duplicates (see
 * findActiveStagedIntentForTask for the task-scoped counterpart).
 */
export function findActiveStagedIntentByTitleForSession(
  projectId: string,
  kind: string,
  sessionId: string,
  normalizedTitle: string,
): StagedIntentRow | undefined {
  _stmtFindActiveStagedIntentByTitleForSession ??= db.prepare<{
    project_id: string;
    kind: string;
    session_id: string;
    normalized_title: string;
  }>(
    `SELECT * FROM staged_intent
     WHERE project_id = @project_id AND kind = @kind AND session_id = @session_id
       AND state IN ('staged', 'approved')
       AND lower(trim(json_extract(payload, '$.title'))) = @normalized_title
     ORDER BY created_at DESC
     LIMIT 1`,
  );
  return _stmtFindActiveStagedIntentByTitleForSession.get({
    project_id: projectId,
    kind,
    session_id: sessionId,
    normalized_title: normalizedTitle,
  }) as StagedIntentRow | undefined;
}

let _stmtFindActiveDecisionPickOneForSession: Database.Statement | null = null;

/**
 * The standing staged/approved decision.pickOne (if any) for this session
 * whose payload prompt normalizes to the same value — the dedup slot for
 * question-intents, which carry no taskId to dedup on. Keyed on
 * (sessionId, normalized prompt) rather than session alone, mirroring
 * findActiveStagedIntentByTitleForSession's title-keying for task.create:
 * a session staging several independent open questions must keep them all
 * live, while re-staging the same question still retires its own prior
 * draft (see findActiveStagedIntentForTask for the task-scoped counterpart).
 */
export function findActiveDecisionPickOneForSession(
  sessionId: string,
  normalizedPrompt: string,
): StagedIntentRow | undefined {
  _stmtFindActiveDecisionPickOneForSession ??= db.prepare<{
    session_id: string;
    normalized_prompt: string;
  }>(
    `SELECT * FROM staged_intent
     WHERE session_id = @session_id AND kind = 'decision.pickOne'
       AND state IN ('staged', 'approved')
       AND lower(trim(json_extract(payload, '$.prompt'))) = @normalized_prompt
     ORDER BY created_at DESC
     LIMIT 1`,
  );
  return _stmtFindActiveDecisionPickOneForSession.get({
    session_id: sessionId,
    normalized_prompt: normalizedPrompt,
  }) as StagedIntentRow | undefined;
}

const _stmtFindActiveGateVerifyMirrorForItemByOrigin = new Map<
  string,
  Database.Statement
>();

/**
 * The standing staged/approved `gate.verify` mirror intent (if any) for a
 * given gate_item — the dedup slot for the reconciler's mirror step
 * (gateReconciler.ts's reconcileHumanObservationMirrors), which carries no
 * taskId to key on via findActiveStagedIntentForTask (gate.verify intents
 * key on payload.gateItemId, not payload.taskId). Scoped to a specific
 * payload.origin — `'mirror'` for a runnable Human-Observation item,
 * `'consent'` for a Prod-Mutating item held at pending-approval — so a
 * genuine verifier-originated gate.verify report, or the other origin's
 * mirror, for the same item is never mistaken for a live one of this kind.
 */
export type GateVerifyMirrorOrigin =
  | 'mirror'
  | 'consent'
  | 'unresolved-source'
  | 'reclassify'
  | 'long-excused';

export function findActiveGateVerifyMirrorForItem(
  gateItemId: string,
  origin: GateVerifyMirrorOrigin = 'mirror',
): StagedIntentRow | undefined {
  let stmt = _stmtFindActiveGateVerifyMirrorForItemByOrigin.get(origin);
  if (!stmt) {
    stmt = db.prepare<{ gate_item_id: string; origin: string }>(
      `SELECT * FROM staged_intent
       WHERE kind = 'gate.verify' AND state IN ('staged', 'approved')
         AND json_extract(payload, '$.origin') = @origin
         AND json_extract(payload, '$.gateItemId') = @gate_item_id
       ORDER BY created_at DESC
       LIMIT 1`,
    );
    _stmtFindActiveGateVerifyMirrorForItemByOrigin.set(origin, stmt);
  }
  return stmt.get({
    gate_item_id: gateItemId,
    origin,
  }) as StagedIntentRow | undefined;
}

let _stmtLongExcusedIntentsForTest: Database.Statement | undefined;

/**
 * Every gate.verify 'long-excused' intent ever staged for (project, test), in
 * any state — the caller finds the live one (dedup) and any prior one for the
 * current episode (an operator dismissal is terminal for its episode).
 */
export function listLongExcusedIntentsForTest(
  projectId: string,
  testId: string,
): StagedIntentRow[] {
  _stmtLongExcusedIntentsForTest ??= db.prepare<{
    project_id: string;
    test_id: string;
  }>(
    `SELECT * FROM staged_intent
     WHERE kind = 'gate.verify' AND project_id = @project_id
       AND json_extract(payload, '$.origin') = 'long-excused'
       AND json_extract(payload, '$.testId') = @test_id`,
  );
  return _stmtLongExcusedIntentsForTest.all({
    project_id: projectId,
    test_id: testId,
  }) as StagedIntentRow[];
}

let _stmtHasLiveGateVerifyIntentForItem: Database.Statement | undefined;

/**
 * True when ANY live (staged/approved) `gate.verify` intent exists for this
 * gate item — a verdict or a mirror of either origin. Widens
 * findActiveGateVerifyMirrorForItem's same-origin-only dedup: the mirror
 * reconciler must skip staging a mirror not just when a same-origin mirror
 * is already live, but whenever any live gate.verify intent already covers
 * the item (e.g. a genuine verifier report awaiting operator disposition),
 * since that already surfaces the item on the decision surface and a mirror
 * would just be a redundant second card for the same item.
 */
export function hasLiveGateVerifyIntentForItem(gateItemId: string): boolean {
  _stmtHasLiveGateVerifyIntentForItem ??= db.prepare<{
    gate_item_id: string;
  }>(
    `SELECT 1 FROM staged_intent
     WHERE kind = 'gate.verify' AND state IN ('staged', 'approved')
       AND json_extract(payload, '$.gateItemId') = @gate_item_id
     LIMIT 1`,
  );
  return (
    _stmtHasLiveGateVerifyIntentForItem.get({
      gate_item_id: gateItemId,
    }) !== undefined
  );
}

let _stmtFindLiveGenuineGateVerifyIntentForItem: Database.Statement | undefined;

/**
 * The live (staged/approved) genuine `gate.verify` intent for a gate item —
 * a real dispatched verifier's own staged report (payload.origin unset),
 * never a mirror/consent/unresolved-source intent (all of which carry
 * payload.origin and, unlike a genuine intent, have no owning session to
 * drive terminal). Used by the direct GateReadinessPanel Pass/Fail/Defer/
 * reject/reopen paths (gateService.ts) to detect and retire a stranded
 * verify session's staged intent when the item resolves through that path
 * instead of the intent's own disposition route — see
 * withdrawGateVerifyMirror + PlanningOrchestrator.checkTerminal.
 */
export function findLiveGenuineGateVerifyIntentForItem(
  gateItemId: string,
): StagedIntentRow | undefined {
  _stmtFindLiveGenuineGateVerifyIntentForItem ??= db.prepare<{
    gate_item_id: string;
  }>(
    `SELECT * FROM staged_intent
     WHERE kind = 'gate.verify' AND state IN ('staged', 'approved')
       AND json_extract(payload, '$.origin') IS NULL
       AND json_extract(payload, '$.gateItemId') = @gate_item_id
     ORDER BY created_at DESC
     LIMIT 1`,
  );
  return _stmtFindLiveGenuineGateVerifyIntentForItem.get({
    gate_item_id: gateItemId,
  }) as StagedIntentRow | undefined;
}

let _stmtListLiveGateVerifyIntentsForMilestoneAndDisposition:
  | Database.Statement
  | undefined;

/**
 * Every live (staged/approved), non-mirror `gate.verify` intent for a
 * milestone whose verdict matches the given disposition class — the
 * auto-commit policy's backlog sweep, run when a policy is armed/updated so
 * an already-staged backlog is committed immediately rather than only
 * intents staged afterward. Excludes mirrors/reclassify-origin intents
 * (payload.origin set) and reclassify-carrying verdicts other than
 * needs-setup — neither is eligible for policy-driven auto-commit.
 */
export function listLiveGateVerifyIntentsForMilestoneAndDisposition(
  milestoneId: string,
  dispositionClass: string,
): StagedIntentRow[] {
  _stmtListLiveGateVerifyIntentsForMilestoneAndDisposition ??= db.prepare<{
    milestone_id: string;
    disposition_class: string;
  }>(
    `SELECT * FROM staged_intent
     WHERE kind = 'gate.verify' AND state IN ('staged', 'approved')
       AND milestone = @milestone_id
       AND json_extract(payload, '$.origin') IS NULL
       AND (json_extract(payload, '$.reclassify') IS NULL
            OR json_extract(payload, '$.disposition') = 'needs-setup')
       AND json_extract(payload, '$.disposition') = @disposition_class`,
  );
  return _stmtListLiveGateVerifyIntentsForMilestoneAndDisposition.all({
    milestone_id: milestoneId,
    disposition_class: dispositionClass,
  }) as StagedIntentRow[];
}

const _stmtListActiveGateVerifyMirrorsByOrigin = new Map<
  string,
  Database.Statement
>();

/**
 * Every live (staged/approved) mirror intent of the given origin, across all
 * projects — the reconciler's level-triggered retirement scan reads this
 * each pass to withdraw mirrors whose gate_item has since resolved (via the
 * direct GateReadinessPanel/consent path) or, for `'mirror'`, been
 * reclassified away from Human-Observation, so a stale card never lingers
 * in the Decision Inbox.
 */
export function listActiveGateVerifyMirrors(
  origin: GateVerifyMirrorOrigin = 'mirror',
): StagedIntentRow[] {
  let stmt = _stmtListActiveGateVerifyMirrorsByOrigin.get(origin);
  if (!stmt) {
    stmt = db.prepare<{ origin: string }>(
      `SELECT * FROM staged_intent
       WHERE kind = 'gate.verify' AND state IN ('staged', 'approved')
         AND json_extract(payload, '$.origin') = @origin`,
    );
    _stmtListActiveGateVerifyMirrorsByOrigin.set(origin, stmt);
  }
  return stmt.all({ origin }) as StagedIntentRow[];
}

/**
 * Enforces the per-intent lifecycle state machine. `committed` is a terminal,
 * immutable state — no outgoing transition is legal. Throws
 * IllegalStagedIntentTransitionError on any other disallowed edge.
 */
export function transitionStagedIntent(
  id: string,
  toState: StagedIntentState,
  opts?: {
    annotation?: string | null;
    updatedAt?: number;
    /** Operator rationale for a reject disposition — set on the rejected transition, left untouched otherwise. */
    dispositionReason?: string | null;
    /** JSON-serialized StagedIntentAnswer — set on a decision.pickOne's answered (committed) transition, left untouched otherwise. */
    answer?: string | null;
  },
): StagedIntentRow {
  const current = getStagedIntent(id);
  if (!current) {
    throw new Error(`[staged_intent] "${id}" not found`);
  }
  const allowed = STAGED_INTENT_TRANSITIONS[current.state] ?? [];
  if (!allowed.includes(toState)) {
    throw new IllegalStagedIntentTransitionError(id, current.state, toState);
  }
  _stmtUpdateStagedIntentState ??= db.prepare<{
    id: string;
    state: StagedIntentState;
    annotation: string | null;
    disposition_reason: string | null;
    answer: string | null;
    updated_at: number;
  }>(
    `UPDATE staged_intent SET state = @state, annotation = @annotation, disposition_reason = @disposition_reason, answer = @answer, updated_at = @updated_at WHERE id = @id`,
  );
  const updatedAt = opts?.updatedAt ?? Date.now();
  const annotation =
    opts && 'annotation' in opts
      ? (opts.annotation ?? null)
      : current.annotation;
  const dispositionReason =
    opts && 'dispositionReason' in opts
      ? (opts.dispositionReason ?? null)
      : current.disposition_reason;
  const answer =
    opts && 'answer' in opts ? (opts.answer ?? null) : current.answer;
  _stmtUpdateStagedIntentState.run({
    id,
    state: toState,
    annotation,
    disposition_reason: dispositionReason,
    answer,
    updated_at: updatedAt,
  });
  return {
    ...current,
    state: toState,
    annotation,
    disposition_reason: dispositionReason,
    answer,
    updated_at: updatedAt,
  };
}

let _stmtExpireStagedIntentsForSession: Database.Statement | null = null;

/**
 * Bulk-transitions a session's `staged`/`approved` staged_intent rows to
 * `superseded` with a disposition reason, preserving the audit trail.
 * Committed, rejected, already-superseded, and in-flight-verification
 * (`pending_verification`/`needs_revision`) rows are left untouched — the
 * latter resolve through their own verify loop.
 *
 * This is a raw building block, not itself a policy: a session's staged
 * intents are a finished artifact awaiting operator disposition, and the
 * session's own termination does not invalidate them (see "A killed session
 * must not void the findings it already staged"). Callers must not invoke
 * this merely because a session reached a terminal status — see
 * reapStagedIntentsForNeverStagedSession for the one narrow, content-based
 * condition under which auto-reaping on session termination is still safe.
 * Returns the number of rows reaped.
 */
export function expireStagedIntentsForSession(
  sessionId: string,
  reason: string,
  now: number,
): number {
  _stmtExpireStagedIntentsForSession ??= db.prepare<{
    session_id: string;
    reason: string;
    now: number;
  }>(`
    UPDATE staged_intent
    SET state = 'superseded', disposition_reason = @reason, updated_at = @now
    WHERE session_id = @session_id AND state IN ('staged', 'approved')
  `);
  const result = _stmtExpireStagedIntentsForSession.run({
    session_id: sessionId,
    reason,
    now,
  });
  return result.changes;
}

let _stmtSessionHasAnyStagedIntent: Database.Statement | null = null;

/**
 * True if this session has ever staged a staged_intent row, in ANY
 * lifecycle state (including committed/rejected/superseded history) — not
 * just staged/approved. This is the discriminator for
 * reapStagedIntentsForNeverStagedSession below: a session that staged
 * something, however that something was later dispositioned, produced a
 * real artifact and its death must never be the reason that artifact (or a
 * still-pending sibling) disappears.
 */
export function sessionHasNeverStagedAnyIntent(sessionId: string): boolean {
  _stmtSessionHasAnyStagedIntent ??= db.prepare<{ session_id: string }>(
    `SELECT 1 FROM staged_intent WHERE session_id = @session_id LIMIT 1`,
  );
  return (
    _stmtSessionHasAnyStagedIntent.get({ session_id: sessionId }) === undefined
  );
}

/**
 * Narrowed, content-based replacement for the removed status-keyed
 * auto-reap ("session reached done/error/killed" -> supersede its
 * staged/approved intents). Session liveness is not a disposition: a
 * staged (or already operator-approved) intent from a session that emitted
 * a clean result must stay on the decision surface after that session
 * ends, so its findings can still be dispositioned by an operator — see "A
 * killed session must not void the findings it already staged".
 *
 * The one condition still safe to auto-reap on is a session that never
 * staged anything of its own (sessionHasNeverStagedAnyIntent) — such a
 * session has no staged/approved row for expireStagedIntentsForSession to
 * touch, so this call is an inert no-op safeguard (e.g. for a respawn that
 * fails before the session gets a chance to stage anything), not a
 * status-keyed branch across call sites. Returns the number of rows
 * reaped — always 0 for a session with any staged_intent history.
 */
export function reapStagedIntentsForNeverStagedSession(
  sessionId: string,
  reason: string,
  now: number,
): number {
  if (!sessionHasNeverStagedAnyIntent(sessionId)) return 0;
  return expireStagedIntentsForSession(sessionId, reason, now);
}

/**
 * Backstop for the terminal-transition hook. Previously reaped every
 * `staged`/`approved` intent whose owning session sat at a terminal DB
 * status (done/error/killed), keyed on status alone — the same defect
 * described in "A killed session must not void the findings it already
 * staged": a session's termination is not a disposition of the artifacts it
 * already staged.
 *
 * The only condition safe to auto-reap on is
 * reapStagedIntentsForNeverStagedSession's — a session with zero
 * staged_intent rows of its own. By construction that session has no
 * staged/approved row for a sweep like this to find, so this backstop is
 * now permanently a no-op. It is kept (rather than deleted) as the
 * documented call site for SessionManager's reapStagedIntentsBackstopSweep,
 * and as the home for any future backstop keyed on a genuine content-based
 * invalidation instead of status. Returns [] always.
 */
export function sweepStagedIntentsForTerminalSessions(
  _reason: string,
  _now: number,
): Array<{
  sessionId: string;
  expired: Array<Pick<StagedIntentRow, 'id' | 'kind' | 'group_id'>>;
}> {
  return [];
}

/**
 * Supersedes `oldId` (tombstones it, retained for audit, hidden from the
 * active surface) and inserts `newRow` pointing back at it via `supersedes`.
 * Per-intent: only this one row transitions, a sibling's approval in the
 * same group is untouched.
 */
export function supersedeStagedIntent(
  oldId: string,
  newRow: StagedIntentRow,
): StagedIntentRow {
  const tx = db.transaction(() => {
    transitionStagedIntent(oldId, 'superseded');
    insertStagedIntent({ ...newRow, supersedes: oldId });
  });
  tx();
  return getStagedIntent(newRow.id) as StagedIntentRow;
}

export class DecisionSupersedeError extends Error {
  constructor(
    public readonly code:
      | 'target_not_found'
      | 'target_not_decision'
      | 'target_wrong_project'
      | 'target_not_committed'
      | 'successor_not_found'
      | 'successor_not_decision'
      | 'successor_wrong_project'
      | 'successor_not_committed'
      | 'successor_is_target'
      | 'successor_already_linked',
    message: string,
  ) {
    super(message);
    this.name = 'DecisionSupersedeError';
  }
}

/**
 * Operator-authorized supersession of a committed decision.pickOne, across
 * sessions. One transaction: the target moves committed -> superseded (an edge
 * the per-intent state machine deliberately omits, so it is written directly),
 * the successor — an existing committed decision in the same project, or a
 * new committed row — gets `supersedes` = target, and one audit row is written.
 */
export function supersedeCommittedDecision(opts: {
  targetId: string;
  projectId: string;
  successorId?: string;
  newSuccessor?: StagedIntentRow;
  operatorId: string | null;
  decidingTaskId: string;
  reason: string | null;
}): { target: StagedIntentRow; successor: StagedIntentRow } {
  const tx = db.transaction(() => {
    const target = getStagedIntent(opts.targetId);
    if (!target) {
      throw new DecisionSupersedeError(
        'target_not_found',
        `decision "${opts.targetId}" not found`,
      );
    }
    if (target.kind !== 'decision.pickOne') {
      throw new DecisionSupersedeError(
        'target_not_decision',
        `"${opts.targetId}" is a ${target.kind} intent, not a decision.pickOne`,
      );
    }
    if (target.project_id !== opts.projectId) {
      throw new DecisionSupersedeError(
        'target_wrong_project',
        `decision "${opts.targetId}" belongs to a different project`,
      );
    }
    if (target.state !== 'committed') {
      throw new DecisionSupersedeError(
        'target_not_committed',
        `decision "${opts.targetId}" is ${target.state}, only a committed decision can be superseded`,
      );
    }

    let successorId: string;
    if (opts.newSuccessor) {
      successorId = opts.newSuccessor.id;
    } else {
      successorId = opts.successorId as string;
      if (successorId === opts.targetId) {
        throw new DecisionSupersedeError(
          'successor_is_target',
          'a decision cannot supersede itself',
        );
      }
      const existing = getStagedIntent(successorId);
      if (!existing) {
        throw new DecisionSupersedeError(
          'successor_not_found',
          `successor decision "${successorId}" not found`,
        );
      }
      if (existing.kind !== 'decision.pickOne') {
        throw new DecisionSupersedeError(
          'successor_not_decision',
          `successor "${successorId}" is not a decision.pickOne`,
        );
      }
      if (existing.project_id !== opts.projectId) {
        throw new DecisionSupersedeError(
          'successor_wrong_project',
          `successor "${successorId}" belongs to a different project`,
        );
      }
      if (existing.state !== 'committed') {
        throw new DecisionSupersedeError(
          'successor_not_committed',
          `successor "${successorId}" is ${existing.state}, it must be committed`,
        );
      }
      if (existing.supersedes) {
        throw new DecisionSupersedeError(
          'successor_already_linked',
          `successor "${successorId}" already supersedes "${existing.supersedes}"`,
        );
      }
    }

    const now = Date.now();
    db.prepare(
      `UPDATE staged_intent SET state = 'superseded', updated_at = ? WHERE id = ?`,
    ).run(now, target.id);
    if (opts.newSuccessor) {
      insertStagedIntent({ ...opts.newSuccessor, supersedes: target.id });
    } else {
      db.prepare(
        `UPDATE staged_intent SET supersedes = ?, updated_at = ? WHERE id = ?`,
      ).run(target.id, now, successorId);
    }
    recordEvent({
      event_type: 'decision_superseded',
      actor_type: 'operator',
      actor_id: opts.operatorId,
      project_id: opts.projectId,
      task_id: opts.decidingTaskId,
      payload: {
        supersededDecisionId: target.id,
        successorDecisionId: successorId,
        restaged: Boolean(opts.newSuccessor),
        decidingTaskId: opts.decidingTaskId,
        reason: opts.reason,
      },
    });
    return {
      target: getStagedIntent(target.id) as StagedIntentRow,
      successor: getStagedIntent(successorId) as StagedIntentRow,
    };
  });
  return tx();
}

/** Rows of one project filtered by kind and a set of states, newest first — backs the decision-store read route. */
export function listStagedIntentsByProjectKindStates(
  projectId: string,
  kind: string | null,
  states: StagedIntentState[],
): StagedIntentRow[] {
  const clauses = ['project_id = ?'];
  const params: unknown[] = [projectId];
  if (kind) {
    clauses.push('kind = ?');
    params.push(kind);
  }
  if (states.length > 0) {
    clauses.push(`state IN (${states.map(() => '?').join(',')})`);
    params.push(...states);
  }
  return db
    .prepare(
      `SELECT * FROM staged_intent WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`,
    )
    .all(...params) as StagedIntentRow[];
}

let _stmtSetStagedIntentAnnotation: Database.Statement | null = null;

/** Sets the blocked-apply annotation without moving the intent off its current state. */
export function setStagedIntentAnnotation(
  id: string,
  annotation: string | null,
): void {
  _stmtSetStagedIntentAnnotation ??= db.prepare<{
    id: string;
    annotation: string | null;
    updated_at: number;
  }>(
    `UPDATE staged_intent SET annotation = @annotation, updated_at = @updated_at WHERE id = @id`,
  );
  _stmtSetStagedIntentAnnotation.run({
    id,
    annotation,
    updated_at: Date.now(),
  });
}

let _stmtSetStagedIntentGroup: Database.Statement | null = null;

/**
 * Sets group_id on a matched re-stage without moving the intent off its
 * current state or minting a new row — group_id is settable grouping
 * metadata, not part of the content-idempotent (task_id, payload_hash)
 * identity a re-stage dedups on. See stageIntent (routes/stagedIntents.ts).
 */
export function setStagedIntentGroup(
  id: string,
  groupId: string,
): StagedIntentRow {
  _stmtSetStagedIntentGroup ??= db.prepare<{
    id: string;
    group_id: string;
    updated_at: number;
  }>(
    `UPDATE staged_intent SET group_id = @group_id, updated_at = @updated_at WHERE id = @id`,
  );
  _stmtSetStagedIntentGroup.run({
    id,
    group_id: groupId,
    updated_at: Date.now(),
  });
  return getStagedIntent(id) as StagedIntentRow;
}

let _stmtClearStagedIntentGroup: Database.Statement | null = null;

/**
 * Strips group_id back to null — the wedged-group recovery counterpart to
 * setStagedIntentGroup. Used when recovering a needs_revision intent that
 * should never have carried a groupId (e.g. session.requestCapability),
 * so re-surfacing it to `staged` cannot route it back into the same
 * group-commit apply path that wedged it in the first place.
 */
export function clearStagedIntentGroup(id: string): StagedIntentRow {
  _stmtClearStagedIntentGroup ??= db.prepare<{
    id: string;
    updated_at: number;
  }>(
    `UPDATE staged_intent SET group_id = NULL, updated_at = @updated_at WHERE id = @id`,
  );
  _stmtClearStagedIntentGroup.run({
    id,
    updated_at: Date.now(),
  });
  return getStagedIntent(id) as StagedIntentRow;
}

let _stmtSetStagedIntentAdvisory: Database.Statement | null = null;

/**
 * Sets the Tier-3 semantic readiness advisory without moving the intent off
 * its current state or touching `annotation` — the two channels are
 * independent (advisory-only, never gates a transition).
 */
export function setStagedIntentAdvisory(
  id: string,
  advisory: string | null,
): void {
  _stmtSetStagedIntentAdvisory ??= db.prepare<{
    id: string;
    advisory: string | null;
    updated_at: number;
  }>(
    `UPDATE staged_intent SET advisory = @advisory, updated_at = @updated_at WHERE id = @id`,
  );
  _stmtSetStagedIntentAdvisory.run({
    id,
    advisory,
    updated_at: Date.now(),
  });
}

let _stmtGetStagedIntentGroup: Database.Statement | null = null;
let _stmtUpsertStagedIntentGroup: Database.Statement | null = null;

export function getStagedIntentGroup(
  groupId: string,
): StagedIntentGroupRow | undefined {
  _stmtGetStagedIntentGroup ??= db.prepare<{ group_id: string }>(
    `SELECT * FROM staged_intent_group WHERE group_id = @group_id`,
  );
  return _stmtGetStagedIntentGroup.get({
    group_id: groupId,
  }) as StagedIntentGroupRow | undefined;
}

const DEFAULT_ROUTE_BACK_CAP = 3;

/**
 * Increments a group's automatic Tier-3 route-back counter. Once the count
 * reaches `cap` (default 3, mirroring max_review_iterations), the group is
 * marked escalated and further automatic route-backs should stop — callers
 * check `.escalated` and surface the group to the operator instead.
 */
export function incrementRouteBackCount(
  groupId: string,
  cap = DEFAULT_ROUTE_BACK_CAP,
): StagedIntentGroupRow {
  const existing = getStagedIntentGroup(groupId);
  const nextCount = (existing?.route_back_count ?? 0) + 1;
  const escalated = nextCount >= cap ? 1 : (existing?.escalated ?? 0);
  const updatedAt = Date.now();
  _stmtUpsertStagedIntentGroup ??= db.prepare<{
    group_id: string;
    route_back_count: number;
    escalated: number;
    updated_at: number;
  }>(`
    INSERT INTO staged_intent_group (group_id, route_back_count, escalated, updated_at)
    VALUES (@group_id, @route_back_count, @escalated, @updated_at)
    ON CONFLICT(group_id) DO UPDATE SET
      route_back_count = excluded.route_back_count,
      escalated = excluded.escalated,
      updated_at = excluded.updated_at
  `);
  _stmtUpsertStagedIntentGroup.run({
    group_id: groupId,
    route_back_count: nextCount,
    escalated,
    updated_at: updatedAt,
  });
  return {
    group_id: groupId,
    route_back_count: nextCount,
    escalated,
    updated_at: updatedAt,
  };
}

// ─── trust-precision signals ───────────────────────────────────────────────

/** The auto-dispatch flows the trust-precision rejection/abstain-rate signal covers. */
export type TrustPrecisionFlow =
  | 'groom'
  | 'design'
  | 'ops'
  | 'investigate'
  | 'gate-verify';

const STAGED_INTENT_FLOWS: ReadonlySet<TrustPrecisionFlow> = new Set([
  'groom',
  'design',
  'ops',
  'investigate',
]);

/** A staged intent an operator sent back for revision or outright declined, vs one they approved through. */
const STAGED_INTENT_REJECTED_STATES: StagedIntentState[] = [
  'needs_revision',
  'rejected',
];
/** Terminal-or-dispositioned states — the denominator for the staging-flow rejection rate; excludes still-pending states (staged, pending_verification, superseded, withdrawn). */
const STAGED_INTENT_DISPOSITIONED_STATES: StagedIntentState[] = [
  ...STAGED_INTENT_REJECTED_STATES,
  'approved',
  'committed',
];

export interface FlowRejectionRateResult {
  flow: TrustPrecisionFlow;
  project: string;
  milestone: string;
  /** Dispositioned items this rate was computed over (rejected + approved for staging flows; pass + fail + needs-setup for gate-verify). */
  total: number;
  /** Rejected/abstained items within `total`. */
  rejected: number;
  /** `rejected / total`, or null when there's no denominator yet. */
  rate: number | null;
}

/**
 * Per-flow rejection/abstain rate — the Milestone panel's trust-precision
 * read on auto-dispatch output (Technical Architecture § "Auto-dispatch
 * trust gates"). Flow-family-specific:
 *  - groom/design/ops: the rate at which a staged intent from that flow's
 *    sessions was rejected by the operator — pushback (-> needs_revision) or
 *    decline (-> rejected) — rather than approved (-> approved/committed).
 *    Scoped to project+milestone via staged_intent.milestone (the canonical
 *    short id, e.g. "M13" — same key space as gate_item.milestone).
 *  - gate-verify: auto-disposes on pass, so there is no operator
 *    "rejection" — the signal instead is the abstain rate, needs-setup
 *    dispositions read off gate_item_event, scoped to the given
 *    project+milestone via gate_item.
 * Informative only — no auto-disarm; the operator reads this and disarms
 * auto-dispatch manually via the arm toggle if it looks untrustworthy.
 */
export function getFlowRejectionRate(
  project: string,
  milestone: string,
  flow: TrustPrecisionFlow,
): FlowRejectionRateResult {
  if (!STAGED_INTENT_FLOWS.has(flow)) {
    const row = db
      .prepare(
        `
        SELECT
          SUM(CASE WHEN e.disposition = 'needs-setup' THEN 1 ELSE 0 END) AS rejected,
          COUNT(*) AS total
        FROM gate_item_event e
        JOIN gate_item i ON i.id = e.gate_item_id
        WHERE i.project = ? AND i.milestone = ?
          AND e.disposition IN ('pass', 'fail', 'needs-setup')
      `,
      )
      .get(project, milestone) as {
      rejected: number | null;
      total: number | null;
    };
    const total = row.total ?? 0;
    const rejected = row.rejected ?? 0;
    return {
      flow,
      project,
      milestone,
      total,
      rejected,
      rate: total > 0 ? rejected / total : null,
    };
  }

  const rejectedPlaceholders = STAGED_INTENT_REJECTED_STATES.map(
    () => '?',
  ).join(', ');
  const dispositionedPlaceholders = STAGED_INTENT_DISPOSITIONED_STATES.map(
    () => '?',
  ).join(', ');
  const row = db
    .prepare(
      `
      SELECT
        SUM(CASE WHEN si.state IN (${rejectedPlaceholders}) THEN 1 ELSE 0 END) AS rejected,
        COUNT(*) AS total
      FROM staged_intent si
      JOIN sessions s ON s.session_id = si.session_id
      WHERE s.project_id = ? AND s.session_type = ? AND si.milestone = ?
        AND si.state IN (${dispositionedPlaceholders})
    `,
    )
    .get(
      ...STAGED_INTENT_REJECTED_STATES,
      project,
      flow,
      milestone,
      ...STAGED_INTENT_DISPOSITIONED_STATES,
    ) as { rejected: number | null; total: number | null };
  const total = row.total ?? 0;
  const rejected = row.rejected ?? 0;
  return {
    flow,
    project,
    milestone,
    total,
    rejected,
    rate: total > 0 ? rejected / total : null,
  };
}

// ─── flake-recovery misclassification signal ──────────────────────────────

/** The gates a flake-recovery re-run can target — see PRMergeWatcher. */
type FlakeRecoveryGate = 'ci';

const FLAKE_RECOVERY_EVENT_TO_GATE: Record<string, FlakeRecoveryGate> = {
  flake_recovery_ci_rerun: 'ci',
};

export interface FlakeRecoveryMisclassificationRateResult {
  project: string;
  gate: FlakeRecoveryGate;
  conclusive: number;
  failed: number;
  inconclusive: number;
  rate: number | null;
}

/**
 * The transient-failure contract's self-falsification rate: of flake-recovery
 * re-runs that reached a conclusive outcome (passed/failed — see
 * FlakeRecoveryOutcome), what fraction ended in `failed`. Inconclusive
 * re-runs (head_sha drifted mid-run) are reported alongside but excluded
 * from both the numerator and denominator, so they never silently dilute or
 * inflate the rate. Informative only — mirrors getFlowRejectionRate's
 * no-gating posture; nothing reads this to auto-disarm anything.
 */
export function getFlakeRecoveryMisclassificationRates(
  project?: string,
): FlakeRecoveryMisclassificationRateResult[] {
  const eventTypes = Object.keys(FLAKE_RECOVERY_EVENT_TO_GATE);
  const placeholders = eventTypes.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `
      SELECT
        project_id AS project,
        event_type AS eventType,
        SUM(CASE WHEN json_extract(payload, '$.outcome') = 'failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN json_extract(payload, '$.outcome') IN ('passed', 'failed') THEN 1 ELSE 0 END) AS conclusive,
        SUM(CASE WHEN json_extract(payload, '$.outcome') = 'inconclusive' THEN 1 ELSE 0 END) AS inconclusive
      FROM audit_log
      WHERE event_type IN (${placeholders})
        AND project_id IS NOT NULL
        ${project ? 'AND project_id = ?' : ''}
      GROUP BY project_id, event_type
    `,
    )
    .all(...eventTypes, ...(project ? [project] : [])) as Array<{
    project: string;
    eventType: string;
    failed: number | null;
    conclusive: number | null;
    inconclusive: number | null;
  }>;

  return rows.map((row) => {
    const conclusive = row.conclusive ?? 0;
    const failed = row.failed ?? 0;
    return {
      project: row.project,
      gate: FLAKE_RECOVERY_EVENT_TO_GATE[row.eventType],
      conclusive,
      failed,
      inconclusive: row.inconclusive ?? 0,
      rate: conclusive > 0 ? failed / conclusive : null,
    };
  });
}

// ─── Tier-3 classifier chronic-error-rate signal ──────────────────────────

/** The classifier outcomes tracked as a chronic-error signal — see deferralClassifier.ts's Advisory['status']. */
type Tier3ClassifierErrorKind = 'errored' | 'usage_limited';

export interface Tier3ClassifierErrorRateResult {
  project: string;
  kind: Tier3ClassifierErrorKind;
  windowSeconds: number;
  /** All tier3_semantic_advisory classify calls for this project within the window — the shared denominator for both kinds. */
  total: number;
  /** Of `total`, the ones that resolved to this kind. */
  matched: number;
  /** `matched / total`, or null when there's no denominator yet. */
  rate: number | null;
}

let _stmtTier3ClassifierErrorCounts: Database.Statement | null = null;

/**
 * Per-(project, kind) rolling-window chronic-error rate for the Tier-3
 * semantic-advisory classifier — the operator-visible signal locked by the
 * Tier-3 classifier chronic-error-rate signal design (see
 * classifyReadyProposal, tasks/deferralClassifier.ts, which writes one
 * `readiness_override` audit_log event with `payload.reason ===
 * 'tier3_semantic_advisory'` and `payload.status` per classify call — no new
 * table or write path). `errored` and `usage_limited` are reported as two
 * independent rates against the same `total` denominator (every classify
 * call in the window), never combined into one signal — mirrors
 * getAutoGrantDisagreementRate's per-kind grouping above. Grain is per
 * project only: `readiness_override` events already carry `project_id`, no
 * milestone join needed. `now` is injectable for deterministic window-
 * boundary tests; the window's lower bound (`now - windowSeconds * 1000`) is
 * inclusive. There is no upper bound — a future-dated row can't occur in
 * practice, and events stamped exactly at `now` (the common case for
 * anything just recorded) must still count.
 * Purely observational — no gating, no auto-disarm.
 */
export function getTier3ClassifierErrorRates(
  project: string,
  windowSeconds: number,
  now: number = Date.now(),
): Tier3ClassifierErrorRateResult[] {
  _stmtTier3ClassifierErrorCounts ??= db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN json_extract(payload, '$.status') = 'errored' THEN 1 ELSE 0 END) AS errored,
      SUM(CASE WHEN json_extract(payload, '$.status') = 'usage_limited' THEN 1 ELSE 0 END) AS usageLimited
    FROM audit_log
    WHERE event_type = 'readiness_override'
      AND project_id = ?
      AND json_extract(payload, '$.reason') = 'tier3_semantic_advisory'
      AND ts >= ?
  `);
  const cutoff = now - windowSeconds * 1000;
  const row = _stmtTier3ClassifierErrorCounts.get(project, cutoff) as {
    total: number | null;
    errored: number | null;
    usageLimited: number | null;
  };
  const total = row.total ?? 0;

  const buildResult = (
    kind: Tier3ClassifierErrorKind,
    matched: number,
  ): Tier3ClassifierErrorRateResult => ({
    project,
    kind,
    windowSeconds,
    total,
    matched,
    rate: total > 0 ? matched / total : null,
  });

  return [
    buildResult('errored', row.errored ?? 0),
    buildResult('usage_limited', row.usageLimited ?? 0),
  ];
}

// ─── lane-health rollup ────────────────────────────────────────────────────

/** p50/p90/p99 of a duration distribution, in ms. Null fields mean no samples were available. */
interface DurationPercentiles {
  p50: number | null;
  p90: number | null;
  p99: number | null;
  sampleCount: number;
}

interface RegressedTestSummary {
  testId: string;
  name: string;
  medianDurationMs: number;
  lastDurationMs: number;
}

export interface LaneHealthRollup {
  project: string;
  totalRuns: number;
  passRate: number | null;
  timeoutRate: number | null;
  /** started_at - requested_at — time spent behind the admission/coalescing semaphore, not test execution. */
  queueWaitMs: DurationPercentiles;
  /** finished_at - started_at — actual lane execution time. */
  executionTimeMs: DurationPercentiles;
  /** Tests currently flagged is_regressed=1 (per-test median/MAD baseline) among this project's tests — display-only, per Open Question 5. */
  regressedTests: RegressedTestSummary[];
  /** Tests currently flagged by the per-test flip-rate flag — see getFlaggedFlakyTestsRollup. */
  flakyTests: {
    count: number;
    tests: FlaggedFlakyTest[];
  };
  /**
   * Count of `test_request_cycle_limit_crossed` audit events for this
   * project — sessions whose test.request cycle count reached
   * test_request_cycle_limit. Past the limit the request still
   * auto-approves (see maybeAutoApproveTestRequest); this is the
   * non-blocking record of the thrash, not a count of anything paused.
   */
  cycleLimitCrossings: number;
  /** max(test_perf_baselines.updated_at) for the project, epoch ms; null when no digest exists. Far behind latestCompletedFullRunAt means the digest has gone stale. */
  lastDigestUpdateAt: number | null;
  /** finished_at of the project's latest completed (passed/failed) full run; null when none. */
  latestCompletedFullRunAt: number | null;
}

/**
 * Tests currently flagged `is_regressed` for this project — test_perf_baselines
 * carries its own project_id/name (see the digest extension in schema.ts),
 * populated by recordTestPerfDigestSample on every ingested sample, so this
 * no longer needs to join through test_run_results/test_request_runs (which
 * a passing-only regressed test — regression is duration-based, independent
 * of pass/fail — would no longer have a row in).
 */
let _stmtHasRegressedTests: Database.Statement | null = null;

function getRegressedTestsForProject(
  projectId: string,
): RegressedTestSummary[] {
  // Guard the query: test_perf_baselines is 0 rows until the baseline job
  // populates it, and the lookup costs nothing to skip when there's nothing
  // regressed anywhere in the table, project or not.
  _stmtHasRegressedTests ??= db.prepare(
    `SELECT 1 FROM test_perf_baselines WHERE is_regressed = 1 LIMIT 1`,
  );
  if (!_stmtHasRegressedTests.get()) return [];

  const rows = db
    .prepare<{ project_id: string }>(
      `SELECT test_id AS test_id, name AS name,
              median_duration_ms AS median_duration_ms,
              last_duration_ms AS last_duration_ms
       FROM test_perf_baselines
       WHERE is_regressed = 1 AND project_id = @project_id
       ORDER BY name ASC`,
    )
    .all({ project_id: projectId }) as Array<{
    test_id: string;
    name: string;
    median_duration_ms: number;
    last_duration_ms: number;
  }>;

  return rows.map((r) => ({
    testId: r.test_id,
    name: r.name,
    medianDurationMs: r.median_duration_ms,
    lastDurationMs: r.last_duration_ms,
  }));
}

export function percentilesOf(samples: number[]): DurationPercentiles {
  if (samples.length === 0) {
    return { p50: null, p90: null, p99: null, sampleCount: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number): number => {
    const idx = Math.min(
      sorted.length - 1,
      Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
    );
    return sorted[idx];
  };
  return {
    p50: at(50),
    p90: at(90),
    p99: at(99),
    sampleCount: sorted.length,
  };
}

/** How long test_run_results rows are retained before TestRunResultsPruner deletes them. */
export const TEST_RUN_RESULTS_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

interface TestHistorySample {
  sequencedAt: number;
  outcome: 'P' | 'F' | null;
  durationMs: number | null;
  contentHash: string | null;
}

interface TestHistoryBucket {
  weekStart: number;
  passCount: number;
  failCount: number;
  transitionCount: number;
  durationCount: number;
  durationSumMs: number;
  durationMinMs: number | null;
  durationMaxMs: number | null;
}

interface TestHistoryFailure {
  testRequestRunId: string;
  outcome: string;
  durationMs: number;
  failureMessage: string | null;
  failureTraceExcerpt: string | null;
  createdAt: number;
}

export interface TestHistory {
  testId: string;
  name: string | null;
  outcomeSamples: TestHistorySample[];
  durationSamples: TestHistorySample[];
  weeklyBuckets: TestHistoryBucket[];
  failures: TestHistoryFailure[];
  failureRetentionMs: number;
  failureHorizonMs: number;
}

interface TestSampleReadRow {
  sequenced_at: number;
  outcome: 'P' | 'F' | null;
  duration_ms: number | null;
  content_hash: string | null;
}

function toHistorySample(r: TestSampleReadRow): TestHistorySample {
  return {
    sequencedAt: r.sequenced_at,
    outcome: r.outcome,
    durationMs: r.duration_ms,
    contentHash: r.content_hash,
  };
}

/**
 * Per-test history for one (project, test_id): newest outcome- and
 * duration-bearing test_sample rows (oldest-first in sequenced_at order),
 * test_sample_history weekly buckets, and test_run_results failure detail
 * within its retention window. Never reads the digest recent_* blobs.
 */
export function getTestHistory(
  projectId: string,
  testId: string,
  now: number = Date.now(),
): TestHistory {
  const outcomeSamples = (
    db
      .prepare(
        `SELECT sequenced_at, outcome, duration_ms, content_hash FROM test_sample
         WHERE project_id = ? AND test_id = ? AND outcome IS NOT NULL
         ORDER BY sequenced_at DESC LIMIT 200`,
      )
      .all(projectId, testId) as TestSampleReadRow[]
  )
    .reverse()
    .map(toHistorySample);
  const durationSamples = (
    db
      .prepare(
        `SELECT sequenced_at, outcome, duration_ms, content_hash FROM test_sample
         WHERE project_id = ? AND test_id = ? AND duration_ms IS NOT NULL
         ORDER BY sequenced_at DESC LIMIT 32`,
      )
      .all(projectId, testId) as TestSampleReadRow[]
  )
    .reverse()
    .map(toHistorySample);
  const weeklyBuckets = (
    db
      .prepare(
        `SELECT week_start, pass_count, fail_count, transition_count,
                duration_count, duration_sum_ms, duration_min_ms, duration_max_ms
         FROM test_sample_history
         WHERE project_id = ? AND test_id = ? ORDER BY week_start ASC`,
      )
      .all(projectId, testId) as Array<{
      week_start: number;
      pass_count: number;
      fail_count: number;
      transition_count: number;
      duration_count: number;
      duration_sum_ms: number;
      duration_min_ms: number | null;
      duration_max_ms: number | null;
    }>
  ).map((b) => ({
    weekStart: b.week_start,
    passCount: b.pass_count,
    failCount: b.fail_count,
    transitionCount: b.transition_count,
    durationCount: b.duration_count,
    durationSumMs: b.duration_sum_ms,
    durationMinMs: b.duration_min_ms,
    durationMaxMs: b.duration_max_ms,
  }));
  const horizon = now - TEST_RUN_RESULTS_RETENTION_MS;
  const failures = (
    db
      .prepare(
        `SELECT test_request_run_id, outcome, duration_ms, failure_message,
                failure_trace_excerpt, created_at
         FROM test_run_results
         WHERE project_id = ? AND test_id = ? AND created_at >= ?
           AND (failure_message IS NOT NULL OR failure_trace_excerpt IS NOT NULL)
         ORDER BY created_at DESC LIMIT 50`,
      )
      .all(projectId, testId, horizon) as Array<{
      test_request_run_id: string;
      outcome: string;
      duration_ms: number;
      failure_message: string | null;
      failure_trace_excerpt: string | null;
      created_at: number;
    }>
  ).map((r) => ({
    testRequestRunId: r.test_request_run_id,
    outcome: r.outcome,
    durationMs: r.duration_ms,
    failureMessage: r.failure_message,
    failureTraceExcerpt: r.failure_trace_excerpt,
    createdAt: r.created_at,
  }));
  const nameRow = db
    .prepare(
      `SELECT name FROM test_perf_baselines WHERE project_id = ? AND test_id = ?`,
    )
    .get(projectId, testId) as { name: string } | undefined;
  return {
    testId,
    name: nameRow?.name ?? null,
    outcomeSamples,
    durationSamples,
    weeklyBuckets,
    failures,
    failureRetentionMs: TEST_RUN_RESULTS_RETENTION_MS,
    failureHorizonMs: horizon,
  };
}

type TestRunBand =
  | 'executed_passed'
  | 'executed_failed'
  | 'executed_failed_all_excused'
  | 'oom_or_timeout'
  | 'no_verdict'
  | 'nothing_exercised'
  | 'reused';

export interface TestRunClassifierInput {
  state: string;
  failure_reason: string | null;
  oom_killed: number;
  coverage_source_run_id: string | null;
  nothing_exercised: number;
  finished_at: number | null;
  /** Failing test_run_results rows with no excusal. */
  unexcused_failures: number;
  /** Failing test_run_results rows that carry an excusal. */
  excused_failures: number;
}

export interface TestRunClassification {
  band: TestRunBand;
  /**
   * False only for a failed run whose results are past retention and so
   * can't tell excused from charged ("failed, excusal not retained"). The
   * run is then charged as executed_failed.
   */
  excusalRetained: boolean;
}

const NO_VERDICT_REASONS: ReadonlySet<string> = new Set([
  'cancelled',
  'interrupted_queued',
  'interrupted_running',
  'superseded',
]);

function isExecutedBand(band: TestRunBand): boolean {
  return (
    band === 'executed_passed' ||
    band === 'executed_failed' ||
    band === 'executed_failed_all_excused' ||
    band === 'oom_or_timeout'
  );
}

/** The one assignment of a finished test_request_run to a single band. */
export function classifyTestRequestRun(
  run: TestRunClassifierInput,
  now: number = Date.now(),
): TestRunClassification {
  const retained = { excusalRetained: true };
  // coverage_source_run_id, not runner_executed (0 on every row).
  if (run.coverage_source_run_id !== null)
    return { band: 'reused', ...retained };
  if (run.failure_reason !== null && NO_VERDICT_REASONS.has(run.failure_reason))
    return { band: 'no_verdict', ...retained };
  if (run.state === 'passed' && run.nothing_exercised === 1)
    return { band: 'nothing_exercised', ...retained };
  // A passed run with oom_killed set (e.g. a retried per-test OOM) still
  // executed and verified green; only non-passed runs can be oom_or_timeout.
  if (
    run.state !== 'passed' &&
    (run.failure_reason === 'timeout' ||
      run.failure_reason === 'oom_killed' ||
      run.oom_killed === 1)
  )
    return { band: 'oom_or_timeout', ...retained };
  if (run.state === 'passed') return { band: 'executed_passed', ...retained };
  if (run.unexcused_failures > 0)
    return { band: 'executed_failed', ...retained };
  if (run.excused_failures > 0)
    return { band: 'executed_failed_all_excused', ...retained };
  const pastRetention =
    run.finished_at !== null &&
    now - run.finished_at > TEST_RUN_RESULTS_RETENTION_MS;
  return { band: 'executed_failed', excusalRetained: !pastRetention };
}

type TestRunBandCounts = Record<TestRunBand, number>;

function emptyBandCounts(): TestRunBandCounts {
  return {
    executed_passed: 0,
    executed_failed: 0,
    executed_failed_all_excused: 0,
    oom_or_timeout: 0,
    no_verdict: 0,
    nothing_exercised: 0,
    reused: 0,
  };
}

/** executed_passed ÷ (executed_passed + executed_failed + executed_failed_all_excused + oom_or_timeout); null with no denominator. */
function passRateOfBands(counts: TestRunBandCounts): number | null {
  const denominator =
    counts.executed_passed +
    counts.executed_failed +
    counts.executed_failed_all_excused +
    counts.oom_or_timeout;
  return denominator > 0 ? counts.executed_passed / denominator : null;
}

// Failure rows only matter for a failed, non-reused run (the sole bands that
// read them); gating keeps passed/reused runs from paying for the subqueries.
// Each subquery is served by idx_test_run_results_run_id.
const CLASSIFIER_FAILURE_COUNT_COLUMNS = `
  CASE WHEN state = 'failed' AND coverage_source_run_id IS NULL THEN
    (SELECT COUNT(*) FROM test_run_results t
       WHERE t.test_request_run_id = test_request_runs.id
         AND t.outcome IN ('failed', 'error') AND t.excused_at IS NULL)
  ELSE 0 END AS unexcused_failures,
  CASE WHEN state = 'failed' AND coverage_source_run_id IS NULL THEN
    (SELECT COUNT(*) FROM test_run_results t
       WHERE t.test_request_run_id = test_request_runs.id
         AND t.outcome IN ('failed', 'error') AND t.excused_at IS NOT NULL)
  ELSE 0 END AS excused_failures,
  CASE WHEN state = 'failed' AND coverage_source_run_id IS NULL THEN
    (SELECT json_group_array(reason) FROM (
       SELECT DISTINCT COALESCE(t.excused_reason, 'unknown') AS reason FROM test_run_results t
       WHERE t.test_request_run_id = test_request_runs.id
         AND t.outcome IN ('failed', 'error') AND t.excused_at IS NOT NULL))
  ELSE NULL END AS excused_reasons`;

/** Upper bound on runs scanned per analytics read, keeping main-thread cost bounded regardless of window. */
const ANALYTICS_RUN_SCAN_CAP = 20000;

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_ANALYTICS_WINDOW_DAYS = 30;
const MAX_ANALYTICS_WINDOW_DAYS = 90;

export function clampAnalyticsWindowDays(days: number | undefined): number {
  if (days === undefined || !Number.isFinite(days) || days < 1)
    return DEFAULT_ANALYTICS_WINDOW_DAYS;
  return Math.min(MAX_ANALYTICS_WINDOW_DAYS, Math.floor(days));
}

function utcDayOf(ms: number): string {
  return new Date(Math.floor(ms / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
}

interface AnalyticsRunRow extends TestRunClassifierInput {
  run_kind: string;
  requested_at: number | null;
  started_at: number | null;
  excused_reasons: string | null;
}

function listFinishedRunsInWindow(
  projectId: string,
  windowDays: number,
  now: number,
): AnalyticsRunRow[] {
  return db
    .prepare<{ project_id: string; since: number }>(
      `SELECT state, failure_reason, oom_killed, coverage_source_run_id, nothing_exercised,
              run_kind, requested_at, started_at, finished_at,
              ${CLASSIFIER_FAILURE_COUNT_COLUMNS}
       FROM test_request_runs
       WHERE project_id = @project_id AND state NOT IN ('running', 'queued')
         AND finished_at IS NOT NULL AND finished_at >= @since
       ORDER BY finished_at DESC
       LIMIT ${ANALYTICS_RUN_SCAN_CAP}`,
    )
    .all({
      project_id: projectId,
      since: now - windowDays * DAY_MS,
    }) as AnalyticsRunRow[];
}

interface PassRateTrendDay {
  day: string;
  bands: TestRunBandCounts;
  /** Failed runs whose excusal aged out of test_run_results retention (charged as executed_failed). */
  failedExcusalNotRetained: number;
  /** Runs per excused_reason across executed_failed_all_excused runs. */
  excusedBySource: Record<string, number>;
  passRate: number | null;
}

export interface PassRateTrend {
  project: string;
  windowDays: number;
  runKinds: Record<string, PassRateTrendDay[]>;
}

export function getPassRateTrend(
  projectId: string,
  windowDays?: number,
  now: number = Date.now(),
): PassRateTrend {
  const days = clampAnalyticsWindowDays(windowDays);
  const byKind = new Map<string, Map<string, PassRateTrendDay>>();
  for (const run of listFinishedRunsInWindow(projectId, days, now)) {
    const { band, excusalRetained } = classifyTestRequestRun(run, now);
    const kindDays = byKind.get(run.run_kind) ?? new Map();
    byKind.set(run.run_kind, kindDays);
    const day = utcDayOf(run.finished_at as number);
    let bucket = kindDays.get(day);
    if (!bucket) {
      bucket = {
        day,
        bands: emptyBandCounts(),
        failedExcusalNotRetained: 0,
        excusedBySource: {},
        passRate: null,
      };
      kindDays.set(day, bucket);
    }
    bucket.bands[band] += 1;
    if (!excusalRetained) bucket.failedExcusalNotRetained += 1;
    if (band === 'executed_failed_all_excused') {
      const reasons: string[] = run.excused_reasons
        ? JSON.parse(run.excused_reasons)
        : ['unknown'];
      for (const reason of reasons) {
        bucket.excusedBySource[reason] =
          (bucket.excusedBySource[reason] ?? 0) + 1;
      }
    }
  }
  const runKinds: Record<string, PassRateTrendDay[]> = {};
  for (const [kind, kindDays] of byKind) {
    runKinds[kind] = [...kindDays.values()]
      .map((d) => ({ ...d, passRate: passRateOfBands(d.bands) }))
      .sort((a, b) => a.day.localeCompare(b.day));
  }
  return { project: projectId, windowDays: days, runKinds };
}

/** One run's queue-wait sample, or null for runs that don't count (not executed, or missing started_at/requested_at). */
export function queueWaitSampleOf(
  run: TestRunClassifierInput & {
    requested_at: number | null;
    started_at: number | null;
  },
  now: number = Date.now(),
): { day: string; waitMs: number } | null {
  if (run.started_at === null || run.requested_at === null) return null;
  if (!isExecutedBand(classifyTestRequestRun(run, now).band)) return null;
  return {
    day: utcDayOf(run.started_at),
    waitMs: run.started_at - run.requested_at,
  };
}

export interface QueueWaitDay extends DurationPercentiles {
  day: string;
}

/** Per-UTC-day queue-wait (started_at − requested_at) over executed runs; reused, no_verdict, nothing_exercised and null-started_at runs are excluded. */
export function getQueueWaitDistribution(
  projectId: string,
  windowDays?: number,
  now: number = Date.now(),
): { project: string; windowDays: number; days: QueueWaitDay[] } {
  const days = clampAnalyticsWindowDays(windowDays);
  const samples = new Map<string, number[]>();
  for (const run of listFinishedRunsInWindow(projectId, days, now)) {
    const wait = queueWaitSampleOf(run, now);
    if (wait === null) continue;
    const list = samples.get(wait.day) ?? [];
    list.push(wait.waitMs);
    samples.set(wait.day, list);
  }
  return {
    project: projectId,
    windowDays: days,
    days: [...samples.entries()]
      .map(([day, list]) => ({ day, ...percentilesOf(list) }))
      .sort((a, b) => a.day.localeCompare(b.day)),
  };
}

const HOUR_MS = 60 * 60 * 1000;

export interface LaneRunInterval {
  requested_at: number | null;
  started_at: number | null;
  finished_at: number | null;
  coverage_source_run_id: string | null;
}

export interface LaneOccupancyBucket {
  /** Bucket start, epoch ms. */
  t: number;
  peakRunning: number;
  peakQueued: number;
}

/**
 * Peak running / queued counts per bucket over [windowStart, windowEnd).
 * Queued = [requested_at, started_at ?? finished_at ?? windowEnd); running =
 * [started_at, finished_at ?? windowEnd), omitted for reused (coverage) runs and
 * runs that never started.
 */
export function computeLaneOccupancy(
  runs: LaneRunInterval[],
  windowStart: number,
  windowEnd: number,
  bucketMs: number = HOUR_MS,
): LaneOccupancyBucket[] {
  const events: Array<{ at: number; running: number; queued: number }> = [];
  const addInterval = (
    from: number,
    to: number,
    kind: 'running' | 'queued',
  ) => {
    if (to <= from) return;
    const dRun = kind === 'running' ? 1 : 0;
    const dQ = kind === 'queued' ? 1 : 0;
    events.push({ at: from, running: dRun, queued: dQ });
    events.push({ at: to, running: -dRun, queued: -dQ });
  };
  for (const run of runs) {
    if (run.requested_at === null) continue;
    const queuedEnd = run.started_at ?? run.finished_at ?? windowEnd;
    addInterval(run.requested_at, queuedEnd, 'queued');
    if (run.started_at !== null && run.coverage_source_run_id === null) {
      addInterval(run.started_at, run.finished_at ?? windowEnd, 'running');
    }
  }
  // Ends sort before starts at the same instant so back-to-back runs don't double-count.
  events.sort(
    (a, b) => a.at - b.at || a.running + a.queued - (b.running + b.queued),
  );

  const buckets: LaneOccupancyBucket[] = [];
  let running = 0;
  let queued = 0;
  let i = 0;
  while (i < events.length && events[i].at < windowStart) {
    running += events[i].running;
    queued += events[i].queued;
    i += 1;
  }
  for (let t = windowStart; t < windowEnd; t += bucketMs) {
    let peakRunning = running;
    let peakQueued = queued;
    const bucketEnd = t + bucketMs;
    while (i < events.length && events[i].at < bucketEnd) {
      running += events[i].running;
      queued += events[i].queued;
      peakRunning = Math.max(peakRunning, running);
      peakQueued = Math.max(peakQueued, queued);
      i += 1;
    }
    buckets.push({ t, peakRunning, peakQueued });
  }
  return buckets;
}

interface LaneOccupancyLane {
  lane: 'full' | 'targeted';
  capacity: number;
  buckets: LaneOccupancyBucket[];
}

export interface LaneOccupancy {
  project: string;
  windowDays: number;
  bucketMs: number;
  lanes: LaneOccupancyLane[];
}

/** In-flight lane occupancy over the window: the targeted lane is its own queue; every other run_kind shares the full lane. */
export function getLaneOccupancy(
  projectId: string,
  windowDays: number | undefined,
  capacities: { full: number; targeted: number },
  now: number = Date.now(),
): LaneOccupancy {
  const days = clampAnalyticsWindowDays(windowDays);
  const windowEnd = Math.ceil(now / HOUR_MS) * HOUR_MS;
  const windowStart = windowEnd - days * DAY_MS;
  const rows = db
    .prepare<{ project_id: string; since: number; until: number }>(
      `SELECT run_kind, requested_at, started_at, finished_at, coverage_source_run_id
       FROM test_request_runs
       WHERE project_id = @project_id AND requested_at IS NOT NULL
         AND requested_at < @until
         AND (finished_at IS NULL OR finished_at >= @since)
       ORDER BY requested_at DESC
       LIMIT ${ANALYTICS_RUN_SCAN_CAP}`,
    )
    .all({
      project_id: projectId,
      since: windowStart,
      until: windowEnd,
    }) as Array<LaneRunInterval & { run_kind: string }>;
  const targeted = rows.filter((r) => r.run_kind === 'targeted');
  const full = rows.filter((r) => r.run_kind !== 'targeted');
  return {
    project: projectId,
    windowDays: days,
    bucketMs: HOUR_MS,
    lanes: [
      {
        lane: 'full',
        capacity: capacities.full,
        buckets: computeLaneOccupancy(full, windowStart, windowEnd),
      },
      {
        lane: 'targeted',
        capacity: capacities.targeted,
        buckets: computeLaneOccupancy(targeted, windowStart, windowEnd),
      },
    ],
  };
}

export interface BaselineTestSummary {
  testId: string;
  name: string;
  medianDurationMs: number;
  lastDurationMs: number;
  sampleCount: number;
}

/** Slowest and regressed tests from the narrow baseline scalars only — never the recent_* blobs. */
export function getSlowestAndRegressedTests(
  projectId: string,
  limit = 20,
): { slowest: BaselineTestSummary[]; regressed: BaselineTestSummary[] } {
  const cap = Math.min(100, Math.max(1, Math.floor(limit)));
  const read = (where: string): BaselineTestSummary[] =>
    (
      db
        .prepare<{ project_id: string; cap: number }>(
          `SELECT test_id, name, median_duration_ms, last_duration_ms, sample_count
           FROM test_perf_baselines
           WHERE project_id = @project_id ${where}
           ORDER BY median_duration_ms DESC LIMIT @cap`,
        )
        .all({ project_id: projectId, cap }) as Array<{
        test_id: string;
        name: string;
        median_duration_ms: number;
        last_duration_ms: number;
        sample_count: number;
      }>
    ).map((r) => ({
      testId: r.test_id,
      name: r.name,
      medianDurationMs: r.median_duration_ms,
      lastDurationMs: r.last_duration_ms,
      sampleCount: r.sample_count,
    }));
  return { slowest: read(''), regressed: read('AND is_regressed = 1') };
}

/**
 * Project-scoped lane-health rollup over test_request_runs: pass rate,
 * timeout rate, and — critically — queue-wait vs execution-time kept as
 * separate distributions (see requested_at/started_at/finished_at split on
 * TestRequestRunRow) so 'this suite is slow' (execution-time) can be told
 * apart from 'this run was starved by a concurrent peer' (queue-wait).
 * Scoped to finished (non-`running`) runs; `limit` bounds how many of the
 * most recent finished runs are considered (most-recent-first).
 */
export function getLaneHealthRollup(
  projectId: string,
  limit = 500,
): LaneHealthRollup {
  // Served by idx_test_request_runs_project_finished(project_id,
  // finished_at DESC) — see schema.ts for why the rowid DESC tiebreaker
  // can't also be covered by that index.
  const rows = db
    .prepare<{ project_id: string; limit: number }>(
      `SELECT state, requested_at, started_at, finished_at, failure_reason,
              oom_killed, coverage_source_run_id, nothing_exercised,
              ${CLASSIFIER_FAILURE_COUNT_COLUMNS}
       FROM test_request_runs
       WHERE project_id = @project_id AND state NOT IN ('running', 'queued')
       ORDER BY finished_at DESC, rowid DESC
       LIMIT @limit`,
    )
    .all({ project_id: projectId, limit }) as Array<
    TestRunClassifierInput & {
      state: TestRequestRunState;
      requested_at: number | null;
      started_at: number;
      failure_reason: TestRequestFailureReason | null;
    }
  >;

  const totalRuns = rows.length;
  const bandCounts = emptyBandCounts();
  for (const r of rows) bandCounts[classifyTestRequestRun(r).band] += 1;
  const timedOut = rows.filter(
    (r) => r.state === 'failed' && r.failure_reason === 'timeout',
  ).length;

  const executedRows = rows.filter((r) =>
    isExecutedBand(classifyTestRequestRun(r).band),
  );
  const queueWaitSamples = executedRows
    .filter((r) => r.requested_at !== null)
    .map((r) => r.started_at - (r.requested_at as number));
  const executionTimeSamples = executedRows
    .filter((r) => r.finished_at !== null)
    .map((r) => (r.finished_at as number) - r.started_at);

  const flakyTests = getFlaggedFlakyTestsRollup(projectId);

  return {
    project: projectId,
    totalRuns,
    passRate: passRateOfBands(bandCounts),
    timeoutRate: totalRuns > 0 ? timedOut / totalRuns : null,
    queueWaitMs: percentilesOf(queueWaitSamples),
    executionTimeMs: percentilesOf(executionTimeSamples),
    regressedTests: getRegressedTestsForProject(projectId),
    flakyTests: { count: flakyTests.length, tests: flakyTests },
    cycleLimitCrossings: getCycleLimitCrossingsForProject(projectId),
    lastDigestUpdateAt: getLastDigestUpdateAt(projectId),
    latestCompletedFullRunAt: getLatestCompletedFullRunAt(projectId),
  };
}

function getLastDigestUpdateAt(projectId: string): number | null {
  const row = db
    .prepare<{ project_id: string }>(
      `SELECT MAX(CASE WHEN updated_at < ${MS_VS_US_THRESHOLD} THEN updated_at ELSE updated_at / 1000 END) AS last_at
       FROM test_perf_baselines WHERE project_id = @project_id`,
    )
    .get({ project_id: projectId }) as { last_at: number | null } | undefined;
  return row?.last_at == null ? null : Math.floor(row.last_at);
}

function getLatestCompletedFullRunAt(projectId: string): number | null {
  const row = db
    .prepare<{ project_id: string }>(
      `SELECT MAX(finished_at) AS finished_at FROM test_request_runs
       WHERE project_id = @project_id AND run_kind = 'full' AND state IN ('passed', 'failed')`,
    )
    .get({ project_id: projectId }) as
    | { finished_at: number | null }
    | undefined;
  return row?.finished_at ?? null;
}

let _stmtCycleLimitCrossings: Database.Statement | null = null;

function getCycleLimitCrossingsForProject(projectId: string): number {
  _stmtCycleLimitCrossings ??= db.prepare<{ project_id: string }>(
    `SELECT COUNT(*) AS cnt FROM audit_log
     WHERE event_type = 'test_request_cycle_limit_crossed' AND project_id = @project_id`,
  );
  const row = _stmtCycleLimitCrossings.get({ project_id: projectId }) as
    | { cnt: number }
    | undefined;
  return row?.cnt ?? 0;
}

/** The auto-grant kinds the disagreement-rate signal covers. */
export type AutoGrantKind = 'gate.accrete' | 'seed.stage';

export interface AutoGrantDisagreementRateResult {
  kind: AutoGrantKind;
  project: string;
  milestone: string;
  /** Auto-granted (annotation.autoApproved) commits of this kind this rate was computed over. */
  total: number;
  /** Of `total`, the ones whose accreted item(s) were later disagreed with by an independent verification. */
  disagreed: number;
  /** `disagreed / total`, or null when there's no denominator yet. */
  rate: number | null;
}

let _stmtAutoGrantCommittedIntents: Database.Statement | null = null;
let _stmtAutoGrantGateItemIds: Database.Statement | null = null;
let _stmtAutoGrantGateItemEvents: Database.Statement | null = null;
let _stmtAutoGrantSeedItemIds: Database.Statement | null = null;
let _stmtAutoGrantSeedItemEvents: Database.Statement | null = null;

/**
 * Per-(project, milestone, kind) auto-grant disagreement rate — the
 * measurable proxy for the auto-grant accuracy claim (Technical
 * Architecture § "Auto-grant disagreement-rate signal"). Scoped to
 * `kind ∈ {gate.accrete, seed.stage}`: the two staged-intent kinds that
 * commit to `staged_intent`, tagged `annotation: {autoApproved: true}`, and
 * whose accreted item(s) are readable off `gate_item_source`/
 * `seed_item_source` (keyed by `source_task_id`).
 *
 * Numerator: committed auto-granted rows of this kind whose accreted
 * item(s) later received an independent-verification disagreement —
 * a `fail` `gate_item_event.disposition` (gate.accrete) or a `blocked`
 * `seed_item_event.outcome` (seed.stage), or a `needs-setup` disposition
 * recurring 2+ times on the same gate item (a single needs-setup is
 * evidence gathering, not disagreement; seed items have no needs-setup
 * equivalent). Denominator: all committed auto-granted rows of this kind —
 * operator-approved commits of the same kinds are covered by the existing
 * `getFlowRejectionRate` and are excluded here.
 *
 * Purely observational: no threshold, no auto-disarm, no new arm/disarm
 * ladder — the operator reads this like the other trust-precision signals.
 */
export function getAutoGrantDisagreementRate(
  project: string,
  milestone: string,
  kind: AutoGrantKind,
): AutoGrantDisagreementRateResult {
  _stmtAutoGrantCommittedIntents ??= db.prepare(`
    SELECT payload, annotation
    FROM staged_intent
    WHERE kind = ? AND project_id = ? AND milestone = ? AND state = 'committed'
  `);
  const rows = _stmtAutoGrantCommittedIntents.all(kind, project, milestone) as {
    payload: string;
    annotation: string | null;
  }[];

  const autoApprovedSourceTaskIds: string[] = [];
  for (const row of rows) {
    if (!row.annotation) continue;
    let annotation: { autoApproved?: unknown };
    try {
      annotation = JSON.parse(row.annotation) as { autoApproved?: unknown };
    } catch {
      continue;
    }
    if (annotation.autoApproved !== true) continue;
    try {
      const payload = JSON.parse(row.payload) as {
        sourceTask?: { id?: unknown };
      };
      const rawId = payload?.sourceTask?.id;
      if (typeof rawId === 'string') {
        autoApprovedSourceTaskIds.push(normalizeTaskId(rawId));
      }
    } catch {
      /* malformed payload — excluded from both numerator and denominator */
    }
  }

  const total = autoApprovedSourceTaskIds.length;
  let disagreed = 0;

  if (kind === 'gate.accrete') {
    _stmtAutoGrantGateItemIds ??= db.prepare(`
      SELECT DISTINCT gate_item_id FROM gate_item_source WHERE source_task_id = ?
    `);
    _stmtAutoGrantGateItemEvents ??= db.prepare(`
      SELECT disposition FROM gate_item_event WHERE gate_item_id = ?
    `);
    for (const sourceTaskId of autoApprovedSourceTaskIds) {
      const itemIds = _stmtAutoGrantGateItemIds.all(sourceTaskId) as {
        gate_item_id: string;
      }[];
      const disagreedHere = itemIds.some(({ gate_item_id }) => {
        const events = _stmtAutoGrantGateItemEvents!.all(gate_item_id) as {
          disposition: string | null;
        }[];
        if (events.some((e) => e.disposition === 'fail')) return true;
        const needsSetupCount = events.filter(
          (e) => e.disposition === 'needs-setup',
        ).length;
        return needsSetupCount >= 2;
      });
      if (disagreedHere) disagreed++;
    }
  } else {
    _stmtAutoGrantSeedItemIds ??= db.prepare(`
      SELECT DISTINCT seed_item_id FROM seed_item_source WHERE source_task_id = ?
    `);
    _stmtAutoGrantSeedItemEvents ??= db.prepare(`
      SELECT outcome FROM seed_item_event WHERE seed_item_id = ?
    `);
    for (const sourceTaskId of autoApprovedSourceTaskIds) {
      const itemIds = _stmtAutoGrantSeedItemIds.all(sourceTaskId) as {
        seed_item_id: string;
      }[];
      const disagreedHere = itemIds.some(({ seed_item_id }) => {
        const events = _stmtAutoGrantSeedItemEvents!.all(seed_item_id) as {
          outcome: string;
        }[];
        return events.some((e) => e.outcome === 'blocked');
      });
      if (disagreedHere) disagreed++;
    }
  }

  return {
    kind,
    project,
    milestone,
    total,
    disagreed,
    rate: total > 0 ? disagreed / total : null,
  };
}

// ─── arch_unit ────────────────────────────────────────────────────────────
// Statements are cached lazily (prepared on first use, not at module load) so
// importing this module doesn't fail on a not-yet-migrated db handle.

let _stmtGetArchUnit: Database.Statement | null = null;
let _stmtInsertArchUnit: Database.Statement | null = null;
let _stmtUpdateArchUnit: Database.Statement | null = null;
let _stmtListArchUnitEvents: Database.Statement | null = null;
let _stmtInsertArchUnitEvent: Database.Statement | null = null;

export function getArchUnit(id: string): ArchUnitRow | undefined {
  _stmtGetArchUnit ??= db.prepare<{ id: string }>(
    `SELECT * FROM arch_unit WHERE id = @id`,
  );
  return _stmtGetArchUnit.get({ id }) as ArchUnitRow | undefined;
}

export function insertArchUnit(row: NewArchUnitRow): void {
  _stmtInsertArchUnit ??= db.prepare<ArchUnitRow>(`
    INSERT INTO arch_unit
      (id, project, title, kind, topic, regions, status, body, supersedes, superseded_by, version, created_at, updated_at)
    VALUES
      (@id, @project, @title, @kind, @topic, @regions, @status, @body, @supersedes, @superseded_by, @version, @created_at, @updated_at)
  `);
  _stmtInsertArchUnit.run({
    ...row,
    superseded_by: row.superseded_by ?? null,
  });
}

export function updateArchUnit(row: ArchUnitRow): void {
  _stmtUpdateArchUnit ??= db.prepare<ArchUnitRow>(`
    UPDATE arch_unit SET
      title = @title,
      kind = @kind,
      topic = @topic,
      regions = @regions,
      status = @status,
      body = @body,
      supersedes = @supersedes,
      superseded_by = @superseded_by,
      version = @version,
      updated_at = @updated_at
    WHERE id = @id
  `);
  _stmtUpdateArchUnit.run(row);
}

export function listArchUnitEvents(archUnitId: string): ArchUnitEventRow[] {
  _stmtListArchUnitEvents ??= db.prepare<{ arch_unit_id: string }>(
    `SELECT * FROM arch_unit_event WHERE arch_unit_id = @arch_unit_id ORDER BY id ASC`,
  );
  return _stmtListArchUnitEvents.all({
    arch_unit_id: archUnitId,
  }) as ArchUnitEventRow[];
}

export function insertArchUnitEvent(row: NewArchUnitEventRow): void {
  _stmtInsertArchUnitEvent ??= db.prepare<NewArchUnitEventRow>(`
    INSERT INTO arch_unit_event
      (arch_unit_id, event_type, payload, at)
    VALUES
      (@arch_unit_id, @event_type, @payload, @at)
  `);
  _stmtInsertArchUnitEvent.run(row);
}

/**
 * Query the arch_unit table by topic/kind/region/status. Active-set by
 * default (superseded excluded) unless includeSuperseded is set or status
 * explicitly requests 'superseded'.
 */
export function queryArchUnits(query: ArchUnitQuery = {}): ArchUnitRow[] {
  const clauses: string[] = [];
  const params: Record<string, string> = {};

  if (query.project) {
    clauses.push('project = @project');
    params.project = query.project;
  }
  if (query.topic) {
    clauses.push('topic = @topic');
    params.topic = query.topic;
  }
  if (query.kind) {
    clauses.push('kind = @kind');
    params.kind = query.kind;
  }
  if (query.region) {
    clauses.push('regions LIKE @region');
    params.region = `%${query.region}%`;
  }
  if (query.title) {
    clauses.push(`LOWER(title) LIKE @title ESCAPE '\\'`);
    params.title = `%${query.title.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
  }
  if (query.status) {
    clauses.push('status = @status');
    params.status = query.status;
  } else if (!query.includeSuperseded) {
    clauses.push(`status != 'superseded'`);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM arch_unit ${where} ORDER BY updated_at DESC`)
    .all(params) as ArchUnitRow[];
}

/**
 * Distinct topic values across the whole arch_unit table (all statuses) —
 * the live topic vocabulary, used to tell "topic not recognized" apart from
 * "topic recognized but currently empty" when a queryArchUnits call by
 * topic returns zero rows.
 */
export function listArchUnitTopics(project?: string): string[] {
  const rows = project
    ? (db
        .prepare(
          `SELECT DISTINCT topic FROM arch_unit WHERE project = @project ORDER BY topic`,
        )
        .all({ project }) as { topic: string }[])
    : (db
        .prepare(`SELECT DISTINCT topic FROM arch_unit ORDER BY topic`)
        .all() as { topic: string }[]);
  return rows.map((r) => r.topic);
}

/**
 * Distinct region values across the whole arch_unit table (all statuses),
 * flattened out of each row's JSON regions array — the live region
 * vocabulary a region substring filter is checked against.
 */
export function listArchUnitRegions(project?: string): string[] {
  const rows = project
    ? (db
        .prepare(
          `SELECT DISTINCT r.value AS region
           FROM arch_unit, json_each(arch_unit.regions) AS r
           WHERE arch_unit.project = @project
           ORDER BY region`,
        )
        .all({ project }) as { region: string }[])
    : (db
        .prepare(
          `SELECT DISTINCT r.value AS region
           FROM arch_unit, json_each(arch_unit.regions) AS r
           ORDER BY region`,
        )
        .all() as { region: string }[]);
  return rows.map((r) => r.region);
}

// ─── flow_arm ──────────────────────────────────────────────────────────────

let _stmtGetFlowArm: Database.Statement | undefined;
let _stmtUpsertFlowArm: Database.Statement | undefined;

/** flow_arm row for (milestoneId, flow), or null if absent (caller applies DEFAULT_ARM). */
function getFlowArmRow(milestoneId: string, flow: FlowId): FlowArmRow | null {
  _stmtGetFlowArm ??= db.prepare<{ milestone_id: string; flow: string }>(
    `SELECT * FROM flow_arm WHERE milestone_id = @milestone_id AND flow = @flow`,
  );
  return (
    (_stmtGetFlowArm.get({
      milestone_id: milestoneId,
      flow,
    }) as FlowArmRow | undefined) ?? null
  );
}

/**
 * Effective arm state: the flow_arm row's value if present, else DEFAULT_ARM[flow].
 * `milestoneId` is the milestone's DB id (UUID), NOT its gate_item/seed_item
 * display name (e.g. "M13") — flow_arm.milestone_id is keyed by id. Resolve
 * a display name to its row (e.g. via resolveMilestoneRowForProject) before
 * calling this.
 */
export function getArm(milestoneId: string, flow: FlowId): boolean {
  const row = getFlowArmRow(milestoneId, flow);
  return row ? row.armed === 1 : DEFAULT_ARM[flow];
}

/** Effective per-flow arm state for a milestone, with the source of each value. */
export function listArm(
  milestoneId: string,
): Record<FlowId, { armed: boolean; source: 'row' | 'default' }> {
  const result = {} as Record<
    FlowId,
    { armed: boolean; source: 'row' | 'default' }
  >;
  for (const flow of FLOW_IDS) {
    const row = getFlowArmRow(milestoneId, flow);
    result[flow] = row
      ? { armed: row.armed === 1, source: 'row' }
      : { armed: DEFAULT_ARM[flow], source: 'default' };
  }
  return result;
}

/**
 * Upsert the arm state for (milestoneId, flow). Returns the previous
 * effective value (row value if present, else DEFAULT_ARM[flow]) so the
 * caller can audit the transition.
 */
export function upsertArm(
  milestoneId: string,
  flow: FlowId,
  armed: boolean,
  updatedAt: number,
): { previous: boolean } {
  const previous = getArm(milestoneId, flow);
  _stmtUpsertFlowArm ??= db.prepare<{
    milestone_id: string;
    flow: string;
    armed: number;
    updated_at: number;
  }>(`
    INSERT INTO flow_arm (milestone_id, flow, armed, updated_at)
    VALUES (@milestone_id, @flow, @armed, @updated_at)
    ON CONFLICT (milestone_id, flow) DO UPDATE SET
      armed = excluded.armed,
      updated_at = excluded.updated_at
  `);
  _stmtUpsertFlowArm.run({
    milestone_id: milestoneId,
    flow,
    armed: armed ? 1 : 0,
    updated_at: updatedAt,
  });
  return { previous };
}

// ─── gate_verify_auto_commit_policy ────────────────────────────────────────

let _stmtGetGateVerifyAutoCommitPolicy: Database.Statement | undefined;
let _stmtUpsertGateVerifyAutoCommitPolicy: Database.Statement | undefined;
let _stmtListGateVerifyAutoCommitPolicy: Database.Statement | undefined;

/** Every disposition class this milestone has an armed/disarmed row for — absent classes are implicitly disarmed. */
export function listGateVerifyAutoCommitPolicy(
  milestoneId: string,
): GateVerifyAutoCommitPolicyRow[] {
  _stmtListGateVerifyAutoCommitPolicy ??= db.prepare<{
    milestone_id: string;
  }>(
    `SELECT * FROM gate_verify_auto_commit_policy WHERE milestone_id = @milestone_id`,
  );
  return _stmtListGateVerifyAutoCommitPolicy.all({
    milestone_id: milestoneId,
  }) as GateVerifyAutoCommitPolicyRow[];
}

/**
 * Effective auto-commit policy for (milestoneId, dispositionClass) — false
 * (never auto-commit) when no row exists, mirroring flow_arm's
 * absent-row-means-default shape. dispositionClass is one of the four
 * verifier-report dispositions (pass/fail/needs-setup/not-yet-triggerable);
 * `deferred` never reaches here since it is mirror-only and mirrors are
 * excluded from auto-commit eligibility upstream.
 */
export function getGateVerifyAutoCommitPolicy(
  milestoneId: string,
  dispositionClass: string,
): boolean {
  _stmtGetGateVerifyAutoCommitPolicy ??= db.prepare<{
    milestone_id: string;
    disposition_class: string;
  }>(
    `SELECT * FROM gate_verify_auto_commit_policy
     WHERE milestone_id = @milestone_id AND disposition_class = @disposition_class`,
  );
  const row = _stmtGetGateVerifyAutoCommitPolicy.get({
    milestone_id: milestoneId,
    disposition_class: dispositionClass,
  }) as GateVerifyAutoCommitPolicyRow | undefined;
  return row ? row.armed === 1 : false;
}

/** Upsert the auto-commit policy for (milestoneId, dispositionClass). Returns the previous effective value, for audit. */
export function upsertGateVerifyAutoCommitPolicy(
  milestoneId: string,
  dispositionClass: string,
  armed: boolean,
  updatedAt: number,
): { previous: boolean } {
  const previous = getGateVerifyAutoCommitPolicy(milestoneId, dispositionClass);
  _stmtUpsertGateVerifyAutoCommitPolicy ??= db.prepare<{
    milestone_id: string;
    disposition_class: string;
    armed: number;
    updated_at: number;
  }>(`
    INSERT INTO gate_verify_auto_commit_policy (milestone_id, disposition_class, armed, updated_at)
    VALUES (@milestone_id, @disposition_class, @armed, @updated_at)
    ON CONFLICT (milestone_id, disposition_class) DO UPDATE SET
      armed = excluded.armed,
      updated_at = excluded.updated_at
  `);
  _stmtUpsertGateVerifyAutoCommitPolicy.run({
    milestone_id: milestoneId,
    disposition_class: dispositionClass,
    armed: armed ? 1 : 0,
    updated_at: updatedAt,
  });
  return { previous };
}

// ─── usage_deferral ─────────────────────────────────────────────────────────
// Global (account-wide) admission-gate state for the plan-usage five_hour /
// seven_day windows. A row's presence with deferred_until in the future means
// "do not launch/resume/dispatch a session until then" — persisted so the
// gate survives a backend restart.

export type UsageDeferralWindow = 'five_hour' | 'seven_day';

let _stmtGetUsageDeferral: Database.Statement | null = null;
let _stmtUpsertUsageDeferral: Database.Statement | null = null;
let _stmtDeleteUsageDeferral: Database.Statement | null = null;

/**
 * Returns the recorded deferred-until timestamp (ms) for `window`, or null
 * if no deferral is recorded or the recorded instant has already passed —
 * in the latter case the stale row is deleted so it doesn't linger.
 */
export function getUsageDeferral(window: UsageDeferralWindow): number | null {
  _stmtGetUsageDeferral ??= db.prepare(
    `SELECT deferred_until FROM usage_deferral WHERE window = ?`,
  );
  const row = _stmtGetUsageDeferral.get(window) as
    | { deferred_until: number }
    | undefined;
  if (!row) return null;
  if (row.deferred_until <= Date.now()) {
    clearUsageDeferral(window);
    return null;
  }
  return row.deferred_until;
}

export function setUsageDeferral(
  window: UsageDeferralWindow,
  deferredUntil: number,
): void {
  _stmtUpsertUsageDeferral ??= db.prepare<{
    window: string;
    deferred_until: number;
    recorded_at: number;
  }>(`
    INSERT INTO usage_deferral (window, deferred_until, recorded_at)
    VALUES (@window, @deferred_until, @recorded_at)
    ON CONFLICT (window) DO UPDATE SET
      deferred_until = excluded.deferred_until,
      recorded_at = excluded.recorded_at
  `);
  _stmtUpsertUsageDeferral.run({
    window,
    deferred_until: deferredUntil,
    recorded_at: Date.now(),
  });
}

export function clearUsageDeferral(window: UsageDeferralWindow): void {
  _stmtDeleteUsageDeferral ??= db.prepare(
    `DELETE FROM usage_deferral WHERE window = ?`,
  );
  _stmtDeleteUsageDeferral.run(window);
}

// ─── cli_auth_lapse ──────────────────────────────────────────────────────────
// Singleton account-wide "CLI auth lapsed" state; see schema.ts.

/** Returns the ms timestamp the lapse was first recorded, or null when clear. */
export function getCliAuthLapse(): number | null {
  const row = db
    .prepare(`SELECT lapsed_at FROM cli_auth_lapse WHERE id = 1`)
    .get() as { lapsed_at: number } | undefined;
  return row ? row.lapsed_at : null;
}

/** Records the lapse; keeps the original timestamp if already lapsed. */
export function setCliAuthLapse(lapsedAt: number): void {
  db.prepare(
    `INSERT INTO cli_auth_lapse (id, lapsed_at) VALUES (1, ?)
     ON CONFLICT (id) DO NOTHING`,
  ).run(lapsedAt);
}

export function clearCliAuthLapse(): void {
  db.prepare(`DELETE FROM cli_auth_lapse WHERE id = 1`).run();
}

/** True when any session currently has an open auth_failed pause interval. */
export function hasAuthParkedSession(): boolean {
  const row = db
    .prepare(
      `SELECT 1 FROM session_pause_intervals i
       JOIN sessions s ON s.session_id = i.session_id
       WHERE i.resumed_at IS NULL AND i.pause_reason LIKE '%"auth_failed"%'
         AND s.status NOT IN ('done', 'error', 'killed', 'superseded')
       LIMIT 1`,
    )
    .get();
  return row !== undefined;
}

// ─── completing_signal_ledger ────────────────────────────────────────────────
// New, additive infrastructure for session/sessionStatusDeriver.ts — no
// existing writer inserts into this table yet. See the schema comment on
// completing_signal_ledger in schema.ts.

let _stmtInsertCompletingSignal: Database.Statement | null = null;
let _stmtListCompletingSignalsForSession: Database.Statement | null = null;

/** Append a completing-signal observation for a session. Synchronous, single-row insert — never batched. */
export function insertCompletingSignal(
  entry: NewCompletingSignalLedgerRow,
): void {
  _stmtInsertCompletingSignal ??= db.prepare<NewCompletingSignalLedgerRow>(`
    INSERT INTO completing_signal_ledger
      (session_id, task_id, session_type, signal_class, signal_value, recorded_at)
    VALUES
      (@session_id, @task_id, @session_type, @signal_class, @signal_value, @recorded_at)
  `);
  _stmtInsertCompletingSignal.run(entry);
}

/** All completing-signal ledger rows for a session, oldest first. */
export function listCompletingSignalsForSession(
  sessionId: string,
): CompletingSignalLedgerRow[] {
  _stmtListCompletingSignalsForSession ??= db.prepare<{
    session_id: string;
  }>(`
    SELECT * FROM completing_signal_ledger
    WHERE session_id = @session_id
    ORDER BY recorded_at ASC, id ASC
  `);
  return _stmtListCompletingSignalsForSession.all({
    session_id: sessionId,
  }) as CompletingSignalLedgerRow[];
}

// ─── investigate live-health snapshot (read-only) ───────────────────────────

export interface InvestigateProjectRow {
  id: string;
  name: string;
  projectDir: string;
  mid: string | null;
}

export function getInvestigateProject(
  projectId: string,
): InvestigateProjectRow | null {
  const row = db
    .prepare(
      `SELECT id, name, project_dir AS projectDir, auto_launch_milestone_id AS mid FROM projects WHERE id = ?`,
    )
    .get(projectId) as InvestigateProjectRow | undefined;
  return row ?? null;
}

export interface InvestigateMilestoneRow {
  id: string;
  name: string;
  shortId: string | null;
  boardId: string | null;
}

export function getInvestigateMilestone(
  milestoneId: string,
): InvestigateMilestoneRow | null {
  const row = db
    .prepare(
      `SELECT id, name, canonical_short_id AS shortId, source_id AS boardId FROM milestones WHERE id = ?`,
    )
    .get(milestoneId) as InvestigateMilestoneRow | undefined;
  return row ?? null;
}

export interface InvestigateErroredSessionRow {
  sessionId: string;
  taskId: string | null;
  taskName: string | null;
  sessionType: string;
  status: string;
  endedAt: number | null;
  worktreePath: string | null;
  prUrl: string | null;
  lastErrorDetail: string | null;
}

export function listInvestigateErroredSessions(
  projectId: string,
  limit: number,
): InvestigateErroredSessionRow[] {
  return db
    .prepare(
      `SELECT session_id AS sessionId, task_id AS taskId, task_name AS taskName, session_type AS sessionType,
              status, ended_at AS endedAt, worktree_path AS worktreePath, pr_url AS prUrl,
              last_error_detail AS lastErrorDetail
         FROM sessions
        WHERE project_id = ? AND status = 'error'
        ORDER BY COALESCE(ended_at, started_at) DESC
        LIMIT ?`,
    )
    .all(projectId, limit) as InvestigateErroredSessionRow[];
}

export interface InvestigatePlanningSessionRow {
  sessionId: string;
  taskId: string | null;
  taskName: string | null;
  sessionType: string;
  status: string;
  startedAt: number;
  endedAt: number | null;
  worktreePath: string | null;
  pauseReason: string | null;
  lastErrorDetail: string | null;
  grantedCapabilities: string | null;
}

export function listInvestigateNonDonePlanningSessions(
  projectId: string,
  planningTypes: readonly string[],
  sinceMs: number,
  limit: number,
): InvestigatePlanningSessionRow[] {
  return db
    .prepare(
      `SELECT session_id AS sessionId, task_id AS taskId, task_name AS taskName, session_type AS sessionType,
              status, started_at AS startedAt, ended_at AS endedAt, worktree_path AS worktreePath,
              pause_reason AS pauseReason, last_error_detail AS lastErrorDetail,
              granted_capabilities AS grantedCapabilities
         FROM sessions
        WHERE project_id = ? AND session_type IN (${planningTypes.map(() => '?').join(',')})
          AND status != 'done'
          AND COALESCE(ended_at, started_at) >= ?
        ORDER BY COALESCE(ended_at, started_at) DESC
        LIMIT ?`,
    )
    .all(
      projectId,
      ...planningTypes,
      sinceMs,
      limit,
    ) as InvestigatePlanningSessionRow[];
}

export interface InvestigateDeployRunRow {
  runId: string;
  targetSha: string;
  currentStep: string | null;
  status: string;
  startedAt: string;
  completedAt: string | null;
}

export function listInvestigateDeployRuns(
  projectId: string,
  limit: number,
): InvestigateDeployRunRow[] {
  return db
    .prepare(
      `SELECT run_id AS runId, target_sha AS targetSha, current_step AS currentStep, status,
              started_at AS startedAt, completed_at AS completedAt
         FROM deploy_run
        WHERE project = ?
        ORDER BY started_at DESC
        LIMIT ?`,
    )
    .all(projectId, limit) as InvestigateDeployRunRow[];
}

export interface InvestigateDeployEventRow {
  step: string;
  eventType: string;
  disposition: string | null;
  detail: string | null;
  at: string;
}

export function getInvestigateLastDeployEvent(
  runId: string,
): InvestigateDeployEventRow | null {
  const row = db
    .prepare(
      `SELECT step, event_type AS eventType, disposition, detail, at
         FROM deploy_run_event WHERE run_id = ? ORDER BY at DESC LIMIT 1`,
    )
    .get(runId) as InvestigateDeployEventRow | undefined;
  return row ?? null;
}

export interface InvestigateNeedsAttentionPrRow {
  prNumber: number;
  prUrl: string;
  repo: string;
  state: string;
  mergeState: string | null;
  pauseReason: string | null;
  headBranch: string | null;
  sessionId: string | null;
  taskId: string | null;
  updatedAt: string | number | null;
}

export function listInvestigateNeedsAttentionPrs(
  limit: number,
): InvestigateNeedsAttentionPrRow[] {
  return db
    .prepare(
      `SELECT pr_number AS prNumber, pr_url AS prUrl, repo, state, merge_state AS mergeState,
              pause_reason AS pauseReason, head_branch AS headBranch, session_id AS sessionId,
              task_id AS taskId, updated_at AS updatedAt
         FROM pull_requests
        WHERE state = 'open'
           OR (pause_reason IS NOT NULL AND state NOT IN ('merged', 'closed'))
        ORDER BY updated_at DESC
        LIMIT ?`,
    )
    .all(limit) as InvestigateNeedsAttentionPrRow[];
}

export interface InvestigateAuditEventRow {
  ts: number;
  eventType: string;
  actorType: string;
  taskId: string | null;
  payload: string | null;
}

export function listInvestigateAuditEvents(
  projectId: string,
  eventTypes: readonly string[],
  limit: number,
): InvestigateAuditEventRow[] {
  return db
    .prepare(
      `SELECT ts, event_type AS eventType, actor_type AS actorType, task_id AS taskId, payload
         FROM audit_log
        WHERE project_id = ? AND event_type IN (${eventTypes.map(() => '?').join(',')})
        ORDER BY ts DESC
        LIMIT ?`,
    )
    .all(projectId, ...eventTypes, limit) as InvestigateAuditEventRow[];
}

// ─── prior ops sessions on a task ──────────────────────────────────────────

export interface PriorOpsSession {
  sessionId: string;
  terminalCompletionReason: string | null;
  finalState: string | null;
  findingOrProposal: string | null;
  createdTasks: { title: string; taskId: string | null }[];
}

const SQL_NORMALIZED_SESSION_TASK_ID = `REPLACE(REPLACE(COALESCE(s.task_id, ''), 'notion:', ''), '-', '')`;

function normalizeLooseTaskId(id: string): string {
  return id.replace(/^notion:/, '').replace(/-/g, '');
}

function parseIntentPayload(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Earlier ops sessions on a task (newest first, capped), drawn from committed
 * staged_intent rows rather than the churning ops_journal row. Gate-verify
 * sessions (task_id gate-item:%) are excluded; task ids match on the
 * normalized form because the staged-intent write path stores mixed forms.
 */
export function getPriorOpsSessionsForTask(
  taskId: string,
  limit = 3,
): PriorOpsSession[] {
  const normalized = normalizeLooseTaskId(taskId);
  const sessions = db
    .prepare(
      `SELECT s.session_id, s.terminal_completion_reason FROM sessions s
       WHERE s.session_type = 'ops'
         AND COALESCE(s.task_id, '') NOT LIKE 'gate-item:%'
         AND ${SQL_NORMALIZED_SESSION_TASK_ID} = @task_id
       ORDER BY s.started_at DESC`,
    )
    .all({ task_id: normalized }) as {
    session_id: string;
    terminal_completion_reason: string | null;
  }[];
  const intentStmt = db.prepare(
    `SELECT si.kind, si.payload, si.applied_task_id FROM staged_intent si
     WHERE si.session_id = @session_id
       AND si.state = 'committed'
       AND si.kind IN ('journal.setState', 'task.create')
     ORDER BY si.created_at ASC, si.rowid ASC`,
  );
  const out: PriorOpsSession[] = [];
  for (const s of sessions) {
    const intents = intentStmt.all({ session_id: s.session_id }) as {
      kind: string;
      payload: string;
      applied_task_id: string | null;
    }[];
    let finalState: string | null = null;
    let finding: string | null = null;
    const createdTasks: PriorOpsSession['createdTasks'] = [];
    for (const i of intents) {
      const p = parseIntentPayload(i.payload);
      if (i.kind === 'journal.setState') {
        if (
          typeof p.taskId === 'string' &&
          normalizeLooseTaskId(p.taskId) !== normalized
        ) {
          continue;
        }
        finalState = typeof p.state === 'string' ? p.state : null;
        const fields = p.fields as Record<string, unknown> | undefined;
        finding =
          typeof fields?.findingOrProposal === 'string'
            ? fields.findingOrProposal
            : null;
      } else if (typeof p.title === 'string') {
        createdTasks.push({ title: p.title, taskId: i.applied_task_id });
      }
    }
    if (
      !s.terminal_completion_reason &&
      finalState === null &&
      createdTasks.length === 0
    ) {
      continue;
    }
    out.push({
      sessionId: s.session_id,
      terminalCompletionReason: s.terminal_completion_reason,
      finalState,
      findingOrProposal: finding,
      createdTasks,
    });
    if (out.length >= limit) break;
  }
  return out;
}

const MIN_BASELINE_SAMPLES = 5;

/**
 * p90 of a command's durationMs across the project's most recent passing
 * full runs. Null when fewer than 5 such runs carry a sample for the command.
 */
export function getPassingCommandDurationBaseline(
  projectId: string,
  command: string,
  opts: { limit?: number } = {},
): { n: number; p90Ms: number } | null {
  const rows = db
    .prepare<{ project_id: string; limit: number }>(
      `SELECT command_stats FROM test_request_runs
       WHERE project_id = @project_id AND state = 'passed' AND run_kind = 'full'
         AND command_stats IS NOT NULL
       ORDER BY COALESCE(finished_at, started_at, requested_at) DESC, rowid DESC
       LIMIT @limit`,
    )
    .all({ project_id: projectId, limit: opts.limit ?? 20 }) as {
    command_stats: string | null;
  }[];
  const durations: number[] = [];
  for (const row of rows) {
    if (!row.command_stats) continue;
    try {
      const stats = JSON.parse(row.command_stats) as unknown;
      if (!Array.isArray(stats)) continue;
      const hit = stats.find(
        (s: { command?: unknown; durationMs?: unknown }) =>
          s?.command === command && typeof s.durationMs === 'number',
      ) as { durationMs: number } | undefined;
      if (hit) durations.push(hit.durationMs);
    } catch {
      continue;
    }
  }
  if (durations.length < MIN_BASELINE_SAMPLES) return null;
  durations.sort((a, b) => a - b);
  const idx = Math.min(
    durations.length - 1,
    Math.ceil(0.9 * durations.length) - 1,
  );
  return { n: durations.length, p90Ms: durations[idx] };
}
