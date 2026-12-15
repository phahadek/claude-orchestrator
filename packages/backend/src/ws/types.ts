import type { ResolvedTask } from '../notion/types';
import type { DisplayStatus } from '../tasks/TaskStatusEngine';
import type { PauseReason } from '../db/types';
import type { EventKind } from '../session/eventKind';
import type { RecoveryDescriptor } from '../db/pauseReason';
import type { StagedIntent } from '../routes/stagedIntents';

// ── Server → Client ──────────────────────────────────────────────
export interface PermissionDenial {
  tool_name: string;
  tool_use_id: string;
  tool_input: Record<string, unknown>;
}

/**
 * Persistent state snapshot of a session as synced to frontend clients via
 * `session_started` WS messages. Populated from the `sessions` table joined
 * against `pull_requests` (for prUrl) on each WS connection.
 */
interface SessionState {
  sessionId: string;
  taskName: string;
  notionTaskUrl: string;
  taskType?: string;
  sessionType?: string;
  prNumber?: number;
  codeSessionId?: string;
  started_at?: number;
  ended_at?: number;
  archived?: boolean;
  favorited?: boolean;
  project_id?: string | null;
  note?: string | null;
  tags?: string[];
  grantedCapabilities?: string[];
  totalInputTokens?: number;
  totalOutputTokens?: number;
  compaction_count?: number;
  context_occupancy_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  model?: string | null;
  /** Resolved effort level used at session launch (e.g. "high") — null for historical rows. */
  effort?: string | null;
  /** PR URL linked to this session, resolved from the pull_requests join. */
  prUrl?: string;
  /** Notion task ID this session belongs to — enables targeted in-place task updates. */
  taskId?: string;
  /** True for gate-verify sessions (task_id 'gate-item:*'); absent means false. */
  isGateVerify?: boolean;
}

/** A single plan-usage window (5-hour session or 7-day/weekly), as rendered by a usage bar. */
export interface UsageWindow {
  percent: number;
  resetsAt: string;
  severity: 'normal' | string;
}

/** Cached Claude subscription plan-usage snapshot, polled from the oauth/usage endpoint. */
export interface PlanUsage {
  available: boolean;
  fiveHour?: UsageWindow;
  weekly?: UsageWindow;
  /** True when this snapshot is a retained last-known-good value from before a transient poll failure. */
  stale?: boolean;
  /** ISO time of the 200 response this snapshot was taken from. */
  fetchedAt?: string;
}

/**
 * The reason an admission gate is blocking dispatch — shared across every
 * gate (AutoLauncher's hasCapacity) so the sustained-block signal isn't
 * memory-gate-specific. See AdmissionStallState below.
 */
export type AdmissionBlockReason =
  | 'memory_admission'
  | 'usage_deferral'
  | 'usage_threshold_paused'
  | 'cli_auth_lapsed'
  | 'capacity_exhausted';

/**
 * Current sustained-admission-block state, as reported by AutoLauncher and
 * surfaced both over WS (admission_stalled / admission_stall_cleared) and via
 * REST (GET /api/diagnostics/admission-stall) for reconnect reconciliation —
 * the WS stream alone is not authoritative for a client that loads or
 * reconnects mid-stall.
 */
export interface AdmissionStallState {
  reason: AdmissionBlockReason;
  /** Count of eligible candidates that went unadmitted on the tick the block was detected. */
  eligibleCount: number;
  /** ms epoch when the sustained block was first detected. */
  since: number;
  detail?: Record<string, unknown>;
}

/**
 * The test.request lane run lifecycle, as broadcast by testRequestLane.ts on
 * run-started and run-completed transitions — independent of
 * isVisibleOnDecisionSurface, since a lane run's progress is not a
 * decision-surface concept (unlike the test.request staged intent itself,
 * which staged_intent_changed withholds while `state === 'approved'`).
 * Mirrors the REST-truth + WS-notification pattern of task_updated: GET
 * /test-request-runs is the fetch/apply source of truth for an on-load
 * snapshot, this message only tells a connected client to refetch.
 */
type TestRequestRunStatus =
  | 'running'
  | 'passed'
  | 'failed-with-cause'
  | 'withdrawn'
  | 'cancelled';

export interface TestRequestRunStatusPayload {
  runId: string;
  projectId: string;
  contentHash: string;
  status: TestRequestRunStatus;
  /** Present only when status is 'failed-with-cause' — the run's captured output. */
  output?: string;
  /** Originating session, when the run was triggered by a test.request staged intent — the correlation key a session-scoped client (TaskCard/SessionPanel) filters on. */
  sessionId: string | null;
  /** When the run was requested — startedAt - requestedAt is the admission-wait a session spent queued behind the per-project concurrency cap before execution actually began. */
  requestedAt?: number;
  startedAt: number;
  finishedAt?: number;
}

/** Full live-state snapshot of a task, sent in task_updated WS messages. */
export interface TaskView {
  taskId: string;
  taskName: string;
  notionStatus: string;
  displayStatus: DisplayStatus;
  /** Non-null when the task is paused (e.g. 'max_reviews', 'stuck_timeout'). */
  pauseReason: PauseReason | null;
  /** Optional free-text detail for the pause reason (e.g. stall kind + attempt count). */
  pauseDetail?: string | null;
  /** Full concurrent pause set (not the severity-resolved single entry). */
  pauseEntries?: {
    reason: string;
    detail?: string | null;
    blocks_merge?: boolean;
  }[];
  priority: string;
  /** Canonical priority level from the shared normalizer; null when unset/unrecognised. */
  priorityLevel?: 'critical' | 'high' | 'medium' | 'low' | null;
  /** Sort rank: critical 0, high 1, medium 2, low 3, unset 4. Absent sorts as unset. */
  priorityRank?: number;
  notionUrl: string;
  taskType: string;
  blocked: boolean;
  blockerNames: string[];
  wave: number;
  /** Ops-eligible task's dependency satisfaction (deploy-aware, not just ✅ Done) — absent for non-ops task types. */
  opsDepBlocked?: boolean;
  /** Human-readable reason when opsDepBlocked, e.g. "waiting on <dep title>". */
  opsDepBlockedReason?: string | null;
  /** 🔲 Backlog task's groom dep-gate satisfaction (passesGroomDepGate) — absent for non-Backlog tasks. */
  groomDepBlocked?: boolean;
  /** Human-readable reason when groomDepBlocked, e.g. "waiting on <dep title>". */
  groomDepBlockedReason?: string | null;
  /** True when at least one Depends-On id resolves to no task on any board of the project — a dead reference, distinct from an ordinary (possibly cross-board) blocker. */
  groomDepDangling?: boolean;
  /** Raw dangling dependency ids, for display — absent/empty when groomDepDangling is false. */
  groomDepDanglingIds?: string[];
  codeSession: {
    sessionId: string;
    status: string;
    sessionType?: string | null;
    startedAt: number;
    endedAt: number | null;
    lastMessage: string;
    inputTokens: number;
    outputTokens: number;
    context_occupancy_tokens?: number;
    compaction_count?: number;
    model?: string | null;
  } | null;
  /** Latest launched planning (groom/design/ops) session for this task, if any. */
  planningSession: {
    sessionId: string;
    status: string;
    sessionType: string;
    startedAt: number;
    endedAt: number | null;
    inputTokens: number;
    outputTokens: number;
  } | null;
  pr: {
    prNumber: number;
    prUrl: string;
    state: string;
    draft: boolean;
    mergeState: string | null;
    preReviewStage?: string | null;
  } | null;
  review: {
    sessionId: string;
    status: string;
    verdict: string | null;
    iterationCount: number;
    inputTokens: number;
    outputTokens: number;
  } | null;
  totalTokens?: { input: number; output: number };
  /** Assigned target repo slug for multi-repo projects, e.g. "owner/repo". Null when unassigned. */
  assignedRepo: string | null;
  /** Operator Urgent flag (direct flag only — inherited urgency and rank are computed elsewhere). */
  urgent?: boolean;
  /** Execution-priority rank within the task's board; null/absent when not ranked. */
  executionRank?: {
    group: 'execute_now' | 'urgent' | 'blocker' | 'priority';
    urgent: boolean;
    urgentInherited: boolean;
    urgentVia: string[];
    blocksCount: number;
    /** Per-task dispatch-order key; ascending lexicographic compare matches AutoLauncher's order. */
    sortKey?: (number | string)[];
  } | null;
  /** True when this task has a staged intent in the decision-inbox visibility set (staged/approved/needs_revision/pending_verification) — the operator still owns a disposition for it. */
  hasAwaitingDispositionIntent: boolean;
  /** Recovery action available for this task when paused. */
  recoveryDescriptor?: RecoveryDescriptor;
}

export type ServerMessage =
  | ({ type: 'session_starting' } & SessionState)
  | ({ type: 'session_started' } & SessionState)
  | {
      type: 'session_event';
      sessionId: string;
      eventType: EventKind;
      content: string;
      messageId?: string;
    }
  | {
      type: 'session_status';
      sessionId: string;
      status:
        | 'starting'
        | 'running'
        | 'needs_permission'
        | 'idle'
        | 'done'
        | 'error'
        | 'killed'
        | 'retrying';
      replay?: boolean;
    }
  | {
      type: 'permission_request';
      sessionId: string;
      toolName: string;
      proposedAction: string;
    }
  | {
      type: 'permission_denials';
      sessionId: string;
      denials: PermissionDenial[];
    }
  | {
      type: 'session_ended';
      sessionId: string;
      status: string;
      prUrl?: string;
      taskId?: string;
    }
  | {
      /**
       * Live session-level completeness signal for the milestone decision
       * inbox (see resolveSessionCompleteForDisplay) — broadcast whenever a
       * session's completeness can have changed: a turn-ending result, the
       * session reaching a terminal status (done/error/killed), or the
       * session being archived. A staged intent's `sessionComplete` field is
       * a point-in-time snapshot taken at serialisation time; this message
       * is the correction for every intent of this session, superseding
       * that snapshot on the client without a refetch. Unlike
       * `staged_intent_changed`, this is not gated on any single intent's
       * visibility — a session's completeness is a fact about the session,
       * not about one of its intents.
       */
      type: 'session_completeness';
      sessionId: string;
      complete: boolean;
    }
  | { type: 'pr_created'; sessionId: string; prUrl: string; taskId?: string }
  | {
      type: 'session_updated';
      sessionId: string;
      note?: string | null;
      tags?: string[];
      grantedCapabilities?: string[];
      totalInputTokens?: number;
      totalOutputTokens?: number;
      compactionCount?: number;
      model?: string;
      contextOccupancyTokens?: number;
      contextOccupancyFraction?: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
    }
  | { type: 'tasks_ready'; tasks: ResolvedTask[] }
  | {
      type: 'pr_review_complete';
      prNumber: number;
      repo: string;
      verdict: string;
      summary: string;
      draft?: boolean;
      replay?: boolean;
    }
  | { type: 'push_detected'; sessionId: string; prNumber: number; repo: string }
  | {
      // Outbound broadcast of a *settled* PR conformance verdict to the
      // dashboard — distinct from the session->service `review_verdict_recorded`
      // event (github/types.ts's ReviewVerdictRecordedPayload, emitted by
      // AgentSession.recordReviewVerdict) that carries the review.verdict MCP
      // tool's raw payload into PRReviewService.waitForVerdict. Do not conflate
      // the two.
      type: 'review_verdict';
      prNumber: number;
      repo: string;
      verdict: string;
      summary: string;
      iteration: number;
      replay?: boolean;
    }
  | { type: 'pr_merged'; prNumber: number; repo: string; sha: string }
  | { type: 'pr_closed'; prNumber: number; repo: string }
  | { type: 'pr_reconciled'; prNumber: number; repo: string }
  | {
      type: 'pr_state_changed';
      prNumber: number;
      repo: string;
      mergeable: boolean | null;
      mergeState: string | null;
    }
  | {
      type: 'pr_mergeability_changed';
      prNumber: number;
      repo: string;
      mergeable: boolean | null;
      mergeState: string | null;
      failingChecks?: string[] | null;
    }
  | {
      type: 'review_escalated';
      prNumber: number;
      repo: string;
      message: string;
    }
  | {
      type: 'review_not_dispatched';
      prNumber: number;
      repo: string;
      reason: string;
    }
  | {
      type: 'autofix_noop_retry_skipped';
      prNumber: number;
      repo: string;
      stage: string;
      headSha: string;
      reason: string;
    }
  | {
      type: 'review_failed';
      prNumber: number;
      repo: string;
      message: string;
    }
  | {
      type: 'review_incomplete';
      prNumber: number;
      repo: string;
      message: string;
    }
  | {
      type: 'deploy_needs_attention';
      runKind: 'deploy' | 'wrap';
      runId: string;
      project: string;
      stepId: string;
      reason: string;
    }
  | {
      type: 'stuck_session_notified';
      sessionId: string;
      taskName: string;
      message: string;
    }
  | {
      type: 'stuck_session_paused';
      sessionId: string;
      taskName: string;
      prNumber?: number;
      repo?: string;
    }
  | { type: 'stuck_session_killed'; sessionId: string; taskName: string }
  | {
      type: 'stuck_session_idle_open_pr';
      sessionId: string;
      taskId: string | null;
      prUrl: string | null;
    }
  | {
      type: 'api_overloaded_paused';
      sessionId: string;
      prNumber?: number;
      repo?: string;
    }
  | {
      type: 'session_audit';
      sessionId: string;
      prOpened: boolean;
      prTargetsBranch: string | null;
      violations: (string | import('../db/types').WorktreeEscapeViolation)[];
      specMismatch: string | null;
      auditedAt: string;
    }
  | { type: 'task_status_changed'; notionTaskId: string; newStatus: string }
  | { type: 'task_updated'; task: TaskView }
  | {
      type: 'project_code_auto_approve_changed';
      projectId: string;
      codeAutoApproveEnabled: boolean;
    }
  | {
      /**
       * Streams staged-intent lifecycle changes (create/approve/reject/
       * commit/supersede) for the SessionPanel decision panel and the
       * milestone decision inbox — mirrors the REST-truth + WS-notification
       * pattern of task_updated: the frontend treats `intent` as a live
       * snapshot, never a delta, and REST (stagedIntentsApi) stays the
       * source of truth for apply/reject. Only broadcast when
       * isVisibleOnDecisionSurface(row) holds — an intent that route's
       * decision-surface visibility gate would withhold (e.g. an
       * auto-rejected needs_revision row whose owning session hasn't gone
       * terminal) is never sent over this channel, so a subscriber never has
       * to reimplement that (session-status-dependent) predicate itself. A
       * subscriber must still compare `intent.projectId` against its own
       * scope — this payload is not pre-filtered by project or milestone.
       */
      type: 'staged_intent_changed';
      intent: StagedIntent;
    }
  | ({ type: 'test_request_run_status' } & TestRequestRunStatusPayload)
  | {
      type: 'auto_launch';
      projectId: string;
      taskId: string;
      taskTitle: string;
      sessionId: string;
    }
  | {
      type: 'auto_launch_paused';
      taskId: string;
      reason:
        | 'launch_failed'
        | 'planning_crashed'
        | 'planning_first_turn_empty'
        | 'planning_terminal_no_decision';
      detail: string;
    }
  | { type: 'session_launch_failed'; taskId: string; sessionId: string }
  | {
      type: 'github_rate_limit_hit';
      resetAt: string; // ISO-8601
      limit: number;
      used: number;
    }
  | { type: 'github_rate_limit_cleared' }
  | ({ type: 'admission_stalled' } & AdmissionStallState)
  | { type: 'admission_stall_cleared' }
  | { type: 'cli_auth_lapse'; lapsed: boolean; since?: number }
  | { type: 'plan_usage'; usage: PlanUsage }
  | { type: 'error'; message: string }
  | { type: 'pr_pause_cleared'; prNumber: number; repo: string }
  | {
      type: 'pr_flake_recovery_exhausted';
      prNumber: number;
      repo: string;
      attempts: number;
      maxRetries: number;
    }
  | { type: 'autofix_started'; prNumber: number; repo: string }
  | {
      type: 'autofix_complete';
      prNumber: number;
      repo: string;
      success: boolean;
      summary?: string;
      restoredPaths?: string[];
    }
  | { type: 'review_started'; prNumber: number; sessionId: string }
  | {
      type: 'pipeline_stage_entered';
      prNumber: number;
      repo: string;
      stage: string;
    }
  | {
      type: 'pipeline_stage_passed';
      prNumber: number;
      repo: string;
      stage: string;
      summary?: string;
    }
  | {
      type: 'pipeline_stage_failed';
      prNumber: number;
      repo: string;
      stage: string;
      summary?: string;
      failedCommand?: string;
    }
  | {
      type: 'pr_gate_lane_run_admitted';
      prNumber: number;
      repo: string;
      runId: string;
    }
  | {
      type: 'pr_gate_lane_run_settled';
      prNumber: number;
      repo: string;
      runId: string;
    }
  | {
      type: 'local_branch_submitted';
      projectId: string;
      sessionId: string;
      branchName: string;
      baseBranch: string;
    }
  | {
      type: 'local_branch_merged';
      projectId: string;
      sessionId: string;
      branchName: string;
      commitSha: string | null;
    }
  | {
      type: 'enrollment_request';
      code: string;
      deviceName: string;
      userAgent: string;
      ip: string;
      expiresAt: number;
    }
  | {
      type: 'enrollment_approved';
      code: string;
      deviceId: string;
    }
  | {
      type: 'update_available';
      version: string;
      releaseNotesUrl: string;
    }
  | {
      type: 'ci_billing_blocked';
      prNumber: number;
      repo: string;
      message: string;
    }
  | { type: 'session_archived'; sessionId: string }
  | { type: 'context_overflow_detected'; sessionId: string }
  | { type: 'large_model_escalation_started'; sessionId: string }
  | { type: 'missed_pr_nudge'; sessionId: string }
  | {
      type: 'session_auto_pushed';
      sessionId: string;
      branch: string;
      commits: number;
    }
  | {
      type: 'task_cache_updated';
      projectId: string;
      boardId: string;
      taskCount: number;
      refreshedAt: number;
    }
  | {
      /**
       * A requested session action was declined. `reason` values seen from
       * the send_message/sendOrResume path include: 'session_not_found',
       * 'terminal_session', 'still_initializing', and 'usage_limit_deferred'.
       * Memory admission never appears here — it only gates the creation of
       * new sessions (AutoLauncher), not resuming one that already exists.
       * It is a free-form string rather than a closed union so new refusal
       * branches never need a type change here — see SessionManager's
       * respawnSession/_doSendOrResume, which emit this on every one of
       * their null-returning branches so a decline is never silent.
       */
      type: 'session_action_failed';
      sessionId: string;
      action: string;
      reason: string;
      detail: string;
    }
  | {
      /**
       * Transient in-progress delivery state, not a failure: a disposition
       * has been enqueued for this session and is being delivered via
       * sendOrResume, which may require resuming a parked session (spawning
       * a fresh CLI process) before it lands. Cleared once the underlying
       * inbox items are marked delivered (or once the delivery attempt
       * concludes, success or failure) — must never be rendered as a fault
       * or needs-attention condition the way session_action_failed is.
       */
      type: 'session_feedback_pending';
      sessionId: string;
      pending: boolean;
    }
  | {
      type: 'boot_reconciliation_started';
      steps: string[];
      started_at: string;
    }
  | {
      type: 'boot_reconciliation_step';
      step: string;
      status: 'started' | 'completed' | 'failed';
      duration_ms?: number;
      items_processed?: number;
      error?: string;
    }
  | {
      /** Emitted mid-step by a long-running boot step to report it's still working, and how much is left. */
      type: 'boot_reconciliation_progress';
      step: string;
      remaining: number;
    }
  | {
      type: 'boot_reconciliation_completed';
      duration_ms: number;
      completed_at: string;
    }
  | {
      type: 'scheduler_job_run';
      job: string;
      status: 'ok' | 'failed' | 'skipped' | 'degraded';
      started_at: string;
      completed_at: string;
      duration_ms: number;
      next_run_at: string | null;
      items_processed?: number;
      error?: { message: string; stack?: string };
    }
  | {
      type: 'pr_stalled_escalated';
      prNumber: number;
      repo: string;
      kind:
        | 'incomplete_verdict'
        | 'errored_review_session'
        | 'gate_failed'
        | 'analyze_failing'
        | 'pre_review_interrupted'
        | 'conflict_dead_session'
        | 'undelivered_review_feedback'
        | 'orphaned_no_task_link'
        | 'no_relaunch_target'
        | 'session_inert';
    };

// ── Client → Server ──────────────────────────────────────────────
export type ClientMessage =
  | {
      type: 'dispatch';
      tasks: {
        taskUrl?: string;
        taskId?: string;
        projectContextUrl: string;
        taskType?: string;
        projectId: string;
        milestoneId?: string | null;
        taskKind?: 'milestone' | 'non_milestone';
        taskName?: string;
      }[];
    }
  | { type: 'approve'; sessionId: string }
  | { type: 'deny'; sessionId: string; reason?: string }
  | { type: 'send_message'; sessionId: string; message: string }
  | { type: 'kill'; sessionId: string }
  | { type: 'interrupt'; sessionId: string }
  | { type: 'end_session'; sessionId: string }
  | {
      type: 'fetch_tasks';
      projectId: string;
      milestoneId: string;
      skipCache?: boolean;
    }
  | { type: 'enrollment_approve'; code: string };
