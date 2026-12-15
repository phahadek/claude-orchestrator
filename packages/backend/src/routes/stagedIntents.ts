import { Router } from 'express';
import type { Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { runWithConcurrency } from '../utils/concurrency';
import { getTaskBackend } from '../tasks/TaskBackend';
import {
  assertTaskIdResolves,
  assertNoDependencyCycle,
  TaskReferenceValidationError,
  DependencyCycleError,
} from '../tasks/taskReferenceValidation';
import {
  BackendTaskWriteCommands,
  NotionWriteCommands,
  getCachedType,
  getCachedStatus,
  type TaskStatus,
  type TaskType,
  type MoveTaskContent,
  type MoveTaskMilestoneRef,
  type MoveTaskTargetMilestone,
  type CreateTaskCommandFields,
} from '../tasks/TaskWriteCommands';
import {
  NotionClient,
  NotionPageEditPartialApplyError,
} from '../notion/NotionClient';
import type {
  TaskPropertiesPatch,
  PatchBodySectionOperation,
} from '../tasks/TaskBackend';
import type { TaskBodySections } from '../tasks/bodyRender';
import {
  splicePatchBodySection,
  type SplicePatchResult,
} from '../tasks/bodySections';
import {
  checkReadiness,
  composeProposedBody,
  ReadinessGateError,
  parseManualVerificationItems,
  parseOperationalSeedItems,
  checkAccretionContentMatch,
  hashReadinessViolations,
  type ReadinessViolation,
} from '../tasks/readinessGate';
import {
  GroomingGateError,
  MIGRATION_NUMBER_GUARD_ID,
  findMigrationNumberQuestion,
  findLiteralMigrationNumberPath,
  checkGroomingPromotionGate,
  checkCandidateDispositions,
  findAutoApproveIneligibleTaskCreate,
  type GroomingGateEntry,
} from '../groom/groomGate';
import type { TrackedFileSetCache } from '../groom/groomLoad';
import { extractPathToken } from '../groom/groomLoad';
import {
  CODE_AUTO_APPROVE_STANDARD_VERSION,
  CODE_AUTO_APPROVE_TYPE,
  ALLOWED_MEMBER_KINDS,
  memberTaskId,
  evaluateCodeAutoApprove,
  evaluateTriageCleanAutoApprove,
  extractDeclaredPaths,
  sizeBackstop,
} from '../groom/codeAutoApprove';
import {
  evaluateTripwire,
  TRIPWIRE_VERSION,
} from '../groom/codeAutoApproveTripwire';
import type { GateVerifyProposedFix } from '../mcp/tools/schemas';
import {
  isInteractiveTaskType,
  isTriageEligibleType,
} from '../planning/triage';
import {
  isPlanningSession,
  isInvestigateSession,
  isOperatorConcludedSession,
} from '../session/sessionPredicates';
import type {
  StagedIntentRow,
  StagedIntentState,
  StagedIntentRejectOutcome,
  DecisionPickOnePayload,
  StagedIntentAnswer,
  AvoidableGuardClass,
  GroomProposalFields,
  CompletenessDispositionQuestion,
  CompletenessProbedGapClass,
  ReviewDisputePayload,
  TestOverridePayload,
  OpsPrIntentPayload,
  ReportFilePayload,
} from '../db/types';
import {
  TERMINAL_ON_APPROVE_INTENT_KINDS,
  AVOIDABLE_GUARD_CLASSES,
} from '../db/types';
import {
  isAvoidableGuardClass,
  rejectStageGuard,
  StageGuardRejectionError,
} from './stageGuard';
import { verifyStateClaims } from './stateClaims';
import {
  hashIntentPayload,
  insertStagedIntent,
  getStagedIntent as getStagedIntentRow,
  listStagedIntentsByProject,
  listAllActiveStagedIntents,
  listStagedIntentsByMilestone,
  UNATTRIBUTED_MILESTONE_BUCKET,
  listStagedIntentsByGroup,
  listActiveBodyPatchIntentsForTask,
  listStagedIntentsBySession,
  findActiveStagedIntentForTask,
  listActiveOpsSetStateIntentsForTask,
  listAllActiveJournalSetStateIntents,
  findActiveStagedIntentByTitleForSession,
  findActiveDecisionPickOneForSession,
  transitionStagedIntent,
  supersedeStagedIntent,
  supersedeCommittedDecision,
  DecisionSupersedeError,
  listStagedIntentsByProjectKindStates,
  setStagedIntentAnnotation,
  setStagedIntentAppliedTaskId,
  setStagedIntentGroup,
  clearStagedIntentGroup,
  findOpenGroupForTask,
  findGroupOwnerSessions,
  getSession,
  getGrantedCapabilities,
  hasActiveCapabilityRequestForSession,
  hasDecisionPickOneForTask,
  listOpenDecisionPickOneIdsForStagingSession,
  updateCompletenessDispositionApproval,
  deleteCompletenessDisposition,
  isSessionComplete,
  TERMINAL_SESSION_STATUSES,
  getPRByNumber,
  getPRBySessionId,
  setPRReviewResult,
  getSessionDeclaredWrites,
  getLatestOpsSessionByTaskId,
  getAllBoardCacheTasks,
  listMilestonesByProject,
  getTaskCache,
  type CachedBoardTaskEntry,
  markSessionDone,
  setSessionTerminalCompletionReason,
  getGateVerifyAutoCommitPolicy,
  listLiveGateVerifyIntentsForMilestoneAndDisposition,
  recordReadinessRetryAttempt,
  resetReadinessRetryCount,
  getTestRequestRunOutput,
  matchFailingTestIdsForOverride,
  getFailingTestIdsForRun,
} from '../db/queries';
import type { OpsReconciliationAssertion } from '../db/types';
import { DependencyResolver } from '../notion/DependencyResolver';
import {
  resolveProjectDepStatus,
  isLaterMilestone,
} from '../orchestration/DispatchTriggerEvaluator';
import { canonicalMilestoneKey } from '../projects/milestoneResolver';
import type { MilestoneRow } from '../db/types';
import {
  parseTaskId,
  normalizeTaskId,
  normalizeBoardId,
} from '../tasks/taskId';
import { NotionApiError } from '../notion/types';
import { recordEvent, queryAuditLogByProject } from '../audit/AuditLog';
import { requireDeviceAuth } from '../auth/DeviceAuth';
import type {
  GateContributionSourceTask,
  GateContributionItemInput,
  GateContributionDecision,
  SeedContributionSourceTask,
  SeedContributionItemInput,
  SeedContributionDecision,
} from '../tasks/TaskWriteCommands';
import {
  setEntryState,
  getEntry as getOpsJournalEntry,
  isValidOpsTransition,
  foldOpsTransitionChain,
  legalOpsTargets,
  opsCompletionRequiresReconciliation,
  opsResolveRequiresReconciliationOrReason,
  hasReconciliationOrNoChangeReason,
  type OpsState,
  type OpsJournalEntry,
} from '../ops/opsJournal';
import { classifyReadyProposal } from '../tasks/deferralClassifier';
import type { PlanningOrchestrator } from '../orchestration/PlanningOrchestrator';
import { closeDeferredOpsTask } from '../orchestration/PlanningOrchestrator';
import type { SessionManager } from '../session/SessionManager';
import {
  BackendArchWriteCommands,
  StaleArchUnitVersionError,
  ArchUnitAlreadySupersededError,
  type NewArchUnitCommandFields,
} from '../architecture/ArchWriteCommands';
import {
  ArchUnitNoChangeError,
  type ArchUnitUpdateFields,
} from '../architecture/ArchUnitStore';
import type {
  ArchUnitKind,
  ArchUnitStatus,
  GateItemClassification,
} from '../db/types';
import {
  getGateItem,
  probeGitAncestry,
  proposeGateItemReclassification,
} from '../gate/gateService';
import * as gateStore from '../gate/gateStore';
import {
  routeVerificationResult,
  defaultFollowupFiler,
  type GateVerificationResult,
} from '../gate/gateReconciler';
import type { ServerMessage, TestRequestRunStatusPayload } from '../ws/types';
import { logger } from '../logger';
import { getMilestoneConvergence } from '../convergence/convergenceService';
import {
  UnknownMilestoneError,
  resolveMilestoneForProject,
  resolveMilestoneRowForProject,
} from '../projects/milestoneResolver';
import {
  insertReport,
  updateReportState,
  getReportsForBatchTaskId,
} from '../investigation/reportStore';
import { rankDecisions } from '../convergence/decisionRanking';
import { resolveSessionCompleteForDisplay } from '../convergence/attentionSignals';
import {
  isToolShapedCapability,
  parseSessionRecordReadCapability,
  parseAuditLogReadCapability,
  parseSessionEventsReadCapability,
  parsePathReadCapability,
  refusePathReadCapability,
  isSanctionedAutoApproveCapability,
  getReadonlyQueryPrefix,
  isGrantable,
  isTestRunnerCapability,
  isDeclaredWriteAutoApprove,
  bashCapabilityConfersFileMutation,
  bashCapabilityConfersPrivilegeEscalation,
  bashCapabilityConfersNetworkMutation,
} from '../session/orchestrator-config';
import {
  runtimeSettings,
  getProjectById,
  getProjectByGithubRepo,
} from '../config';
import type { ReviewOrchestrator } from '../github/ReviewOrchestrator';
import '../projects/ProjectService';
import { getDataDir } from '../config/dataDir';
import { typedGetSetting } from '../config/settings';
import {
  loadOrchestratorConfig,
  type OrchestratorConfig,
} from '../session/orchestrator-config';
import { computeWholeTreeContentHash } from '../session/analyzeGating';
import {
  getChangedFiles,
  expandAutofixCommand,
} from '../session/autofix-runner';
import { matchesPathDiff } from '../deploy/pathDiffPredicate';
import type { TestCommandResult } from '../session/test-runner';
import { truncateForDelivery } from '../session/test-runner';
import {
  admitTestRequest,
  checkTestRequestHold,
  cancelTestRequestRun,
  type TestRequestAdmission,
  type TestRequestAdmissionStatus,
  type TestRequestRunResult,
} from '../orchestration/testRequestLane';
import {
  getSessionTestRequestCycleCount,
  incrementSessionTestRequestCycleCount,
  decrementSessionTestRequestCycleCount,
  listRunningTestRequestRuns,
  getLatestTestRequestRun,
  getLatestTestRequestRunForSession,
  getTestRequestRunById,
  updateTestRequestRunState,
  markTestRequestRunAwaitingDisposition,
  getTestRunSummary,
  listTestRequestRunsForPrSession,
  listTestRequestRunsForProject,
  listTestRunResultsForRun,
  countTestRunResultsForRun,
  getTaskTestFlipRateFlags,
  isRunFailureBreadthAttributable,
  resolveBreadthOwnTree,
  getProjectRowById,
  computeTestFailureBreadthFlag,
  computeTestFlipRateFlag,
} from '../db/queries';
import { classifyTestRunOutcome } from '../orchestration/testRequestLane';
import type {
  TestRequestFailureReason,
  TestRequestPayload,
  TestRequestRunRow,
} from '../db/types';
import {
  appendAwaitingDispositionInstruction,
  appendSlowTestNotice,
  buildTestResultDigestFromOutcomes,
  type UnattributedView,
} from '../session/testResultDigest';
import { getRunTestOutcomes } from '../orchestration/runTestOutcomes';
import {
  evaluateSlowTestVerdict,
  loadSlowTestConfig,
} from '../orchestration/slowTestVerdict';
import {
  resolveSuspectedHang,
  buildSuspectedHangMessage,
} from '../orchestration/timeoutClassification';
import {
  filterBaseAttributableFailuresForF2Gate,
  renderBaseAttributableFilterDigest,
  shouldMarkAwaitingDisposition,
  type FailingTest,
  type BaseAttributableFilterResult,
} from '../orchestration/baseAttributableFilter';
import type {
  PRReviewService,
  PRReviewResult,
} from '../github/PRReviewService';
import { applyResolvedNoOp } from '../github/NoOpInvestigator';
import { asyncHandler } from './asyncHandler';

// ── Broadcast infrastructure ─────────────────────────────────────────────────
// Mirrors tasks.ts's task_updated wiring: REST stays the fetch/apply source of
// truth, WS only notifies clients (e.g. SessionPanel's decision panel) that a
// refetch-worthy change happened, carrying a live snapshot of the intent.
let stagedIntentBroadcastFn: ((msg: ServerMessage) => void) | null = null;

export function setStagedIntentBroadcast(
  fn: (msg: ServerMessage) => void,
): void {
  stagedIntentBroadcastFn = fn;
}

/**
 * Gates the WS broadcast on the same decision-surface visibility rule the
 * REST fetch applies (see isVisibleOnDecisionSurface) — an intent that fetch
 * would withhold (e.g. an auto-rejected needs_revision row whose owning
 * session hasn't gone terminal) must never reach a live subscriber, since
 * the client cannot reliably re-derive that session-status-dependent
 * predicate itself. Uses the already-computed API shape (`intent.state`,
 * `intent.annotation`, `intent.sessionId`) rather than re-reading the row,
 * since every call site already has one on hand.
 */
function parseCommandStats(raw: string | null | undefined): unknown[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function broadcastIntentChange(intent: StagedIntent): void {
  if (!isIntentVisibleOnDecisionSurface(intent, stagedIntentSessionManager)) {
    return;
  }
  stagedIntentBroadcastFn?.({ type: 'staged_intent_changed', intent });
}

/**
 * Exported for tests: re-reads the row by id and re-broadcasts through the
 * same visibility gate broadcastIntentChange applies, so a test can assert
 * the gate's behavior (e.g. an auto-rejected row staying silent until its
 * owning session goes terminal) without depending on which production
 * call site happens to trigger the re-broadcast.
 */
export function broadcastIntentById(id: string): void {
  const row = getStagedIntentRow(id);
  if (row) broadcastIntentChange(rowToApi(row));
}

/**
 * Broadcasts the session-level completeness signal (see
 * resolveSessionCompleteForDisplay) that supersedes every one of this
 * session's staged intents' frozen `sessionComplete` snapshot on the
 * client. Unlike broadcastIntentChange, this is never gated on decision-
 * surface visibility — completeness is a fact about the session, not about
 * any one intent — and it fires regardless of whether the session currently
 * owns any staged intents at all, since the client's live map is keyed on
 * sessionId independent of which intents have arrived. The session archive
 * route (routes/sessions.ts) needs the same signal but has no staged_intent
 * row to key a rebroadcast off; it computes and broadcasts it independently
 * via resolveSessionCompleteForDisplay rather than importing this, since it
 * has its own `_broadcast` wiring already.
 */
export function broadcastSessionCompleteness(
  sessionId: string,
  sessionManager: SessionManager | undefined,
): void {
  const complete = resolveSessionCompleteForDisplay(sessionId, sessionManager);
  stagedIntentBroadcastFn?.({
    type: 'session_completeness',
    sessionId,
    complete,
  });
}

/**
 * The Ready-path member set: the staged-intent kinds that only ever belong to
 * a single Ready-flip grooming decision — gate.accrete, seed.stage,
 * task.setDependsOn, and task.setStatus when its target status is Ready —
 * and so must always carry the same groupId as the rest of that decision.
 * Single-sourced here so both the stage-time invariant (assertReadyPathGrouped
 * below) and the existing per-task completeness guards
 * (DependsOnCompletenessError, ManualVerificationStripCompletenessError) read
 * the same set, rather than a future Ready-path kind being taught the rule in
 * prose and slipping past enforcement — see isReadyPathKind, which resolves
 * task.setStatus's conditional (target-status-Ready-only) membership.
 */
export const READY_PATH_KINDS: readonly string[] = [
  'gate.accrete',
  'seed.stage',
  'task.setDependsOn',
  'task.setStatus',
];

/**
 * True when this staged-intent (kind, payload) pair is a live Ready-path
 * member. task.setStatus is conditional on its target status — a Deferred (or
 * any non-Ready) flip is a single standalone intent and never gated; every
 * other kind in READY_PATH_KINDS is unconditionally a member.
 */
function isReadyPathKind(kind: string, payload: unknown): boolean {
  if (kind === 'task.setStatus') {
    return (payload as Partial<SetStatusPayload> | null)?.status === 'Ready';
  }
  return READY_PATH_KINDS.includes(kind);
}

/**
 * The stage-time twin of DependsOnCompletenessError /
 * ManualVerificationStripCompletenessError: those two run at commit time and
 * check completeness *within* a group, so an intent staged with no group at
 * all — group_id NULL — never reaches either check and silently lands outside
 * the decision group it belongs to. This closes that gap by rejecting a
 * Ready-path member the moment it is staged without a groupId, naming the
 * member set so the staging session can self-correct in-turn.
 */
class ReadyPathMissingGroupError extends Error {
  constructor(kind: string) {
    super(
      `[stagedIntents] "${kind}" is a Ready-path member (${READY_PATH_KINDS.join(', ')}) staged with no ` +
        'groupId. Every Ready-path intent — gate.accrete, seed.stage, task.setDependsOn, and ' +
        'task.setStatus targeting Ready — must share the same groupId as one grooming decision. ' +
        'Stage it again with a groupId.',
    );
    this.name = 'ReadyPathMissingGroupError';
  }
}

/**
 * Stage-time enforcement of the Ready-path grouping invariant (see
 * ReadyPathMissingGroupError above): rejects a live Ready-path member staged
 * with no groupId at all, before the row ever reaches `staged`. Kinds outside
 * the Ready-path member set — decision.pickOne (which cannot belong to a
 * group at all), planning.noOp (which may be staged standalone via the
 * acknowledge route, or as a member of a design closing-synthesis group —
 * see assertExpectedTerminalKinds), and a Deferred-target task.setStatus —
 * are untouched.
 */
function assertReadyPathGrouped(
  kind: string,
  payload: unknown,
  groupId: string | null | undefined,
): void {
  if (groupId) return;
  if (isReadyPathKind(kind, payload)) {
    throw new ReadyPathMissingGroupError(kind);
  }
}

/**
 * The ops-terminal member set: the staged-intent kinds an ops/investigation
 * session's closing decision is made of — the journal.setState transition
 * that closes the investigation, the task-body write recording the finding
 * (task.updateBody / task.patchBodySection), and the follow-on task.create(s)
 * the investigation produces. Single-sourced here, right beside
 * READY_PATH_KINDS, so both member sets live in the same place and cannot
 * independently drift — see isOpsTerminalKind, which (mirroring
 * isReadyPathKind's task.setStatus handling) resolves journal.setState's
 * conditional (target-state-`resolved`-only) membership.
 */
export const OPS_TERMINAL_KINDS: readonly string[] = [
  'journal.setState',
  'task.updateBody',
  'task.patchBodySection',
  'task.create',
];

/**
 * True when this staged-intent (kind, payload) pair is a live ops-terminal
 * member. journal.setState is conditional on its target state: an
 * incidental mid-run journal.setState (recording a gap without closing the
 * investigation — see "incidental-tooling-gap-not-a-blocker" in
 * procedureCore.ts) never targets `resolved` or carries a reconciliation
 * assertion, so only a transition to `resolved` (the Investigation no-change
 * terminal, staged directly) or to `applied-pending-confirm` carrying a
 * reconciliation assertion (the Operational completing intent — the
 * orchestrator's own automatic follow-through to `resolved` happens after
 * this intent applies, see applyIntent's 'journal.setState' case) is a
 * member — the same shape as task.setStatus's target-status-Ready-only
 * membership in the Ready path. task.updateBody / task.patchBodySection /
 * task.create are only ops-terminal when staged by an ops session
 * (`session_type === 'ops'`) — every other session type stages those same
 * kinds for unrelated reasons (design's closing synthesis, a split's
 * narrowed original, groom's Manual-verification strip), which this must not
 * reach.
 */
function isOpsTerminalKind(
  kind: string,
  payload: unknown,
  sessionId: string | null | undefined,
): boolean {
  if (kind === 'journal.setState') {
    const p = payload as Partial<JournalSetStatePayload> | null;
    return (
      p?.state === 'resolved' ||
      (p?.state === 'applied-pending-confirm' && !!p.reconciliation)
    );
  }
  if (!OPS_TERMINAL_KINDS.includes(kind) || !sessionId) return false;
  const session = getSession(sessionId);
  return (
    session?.session_type === 'ops' && !isInvestigateSession(session.task_id)
  );
}

/**
 * The ops-terminal twin of ReadyPathMissingGroupError: rejects an
 * ops-terminal member the moment it is staged without a groupId, naming the
 * member set so the staging session can self-correct in-turn.
 */
class OpsTerminalMissingGroupError extends Error {
  constructor(kind: string) {
    super(
      `[stagedIntents] "${kind}" is an ops-terminal member (${OPS_TERMINAL_KINDS.join(', ')}) staged with no ` +
        "groupId. An ops/investigation session's closing set — the journal.setState transition to " +
        '"resolved", any task-body write recording the finding (task.updateBody / task.patchBodySection), ' +
        'and any follow-on task.create the investigation produces — must share the same groupId as one ' +
        'closing decision. Stage it again with a groupId.',
    );
    this.name = 'OpsTerminalMissingGroupError';
  }
}

/**
 * Stage-time enforcement of the ops-terminal grouping invariant, mirroring
 * assertReadyPathGrouped: rejects a live ops-terminal member staged with no
 * groupId at all, before the row ever reaches `staged`. An incidental
 * mid-run journal.setState, and any planning.noOp / decision.pickOne, are
 * untouched.
 */
function assertOpsTerminalGrouped(
  kind: string,
  payload: unknown,
  groupId: string | null | undefined,
  sessionId: string | null | undefined,
): void {
  if (groupId) return;
  if (isOpsTerminalKind(kind, payload, sessionId)) {
    throw new OpsTerminalMissingGroupError(kind);
  }
}

/**
 * True when this group carries at least one live ops-terminal member (any of
 * OPS_TERMINAL_KINDS, subject to isOpsTerminalKind's conditional membership)
 * — i.e. this is a closing group for an ops/investigation session, whether or
 * not it also carries the journal.setState -> "resolved" transition that
 * closes it. Checked against the durable store (GROUP_COMPLETENESS_ACTIVE),
 * the same shape as hasGroupDependsOn.
 */
function groupHasOpsTerminalMember(groupId: string): boolean {
  return listStagedIntentsByGroup(groupId).some((row) => {
    if (!GROUP_COMPLETENESS_ACTIVE.includes(row.state)) return false;
    return isOpsTerminalKind(row.kind, JSON.parse(row.payload), row.session_id);
  });
}

/**
 * True when this staged-intent row is itself a member of an ops-terminal
 * closing set — either its own (kind, payload) pair is a live ops-terminal
 * member (isOpsTerminalKind), or it shares a groupId with a sibling that is.
 * Unlike groupHasOpsTerminalMember (which only scans
 * GROUP_COMPLETENESS_ACTIVE siblings, since it exists to answer "does this
 * group still need its closing transition staged"), this also evaluates the
 * row's own kind directly and considers inactive siblings — so a
 * rejected/needs_revision row that *is* the closing transition itself (or
 * the sole staged member of what would be its closing group) is still
 * recognized as a closing-set member, not silently treated as an orthogonal,
 * non-blocking decline.
 *
 * Exported for PlanningOrchestrator's completeOpsTask/closeDeferredOpsTask,
 * which use it to scope their rejected/needs_revision guard to a session's
 * closing set instead of every intent the session ever staged — see those
 * functions for why a decline that is orthogonal to the closing set must not
 * block the task's closure.
 */
export function isOpsTerminalClosingSetMember(row: StagedIntentRow): boolean {
  if (isOpsTerminalKind(row.kind, JSON.parse(row.payload), row.session_id)) {
    return true;
  }
  if (!row.group_id) return false;
  return listStagedIntentsByGroup(row.group_id).some(
    (sibling) =>
      sibling.id !== row.id &&
      isOpsTerminalKind(
        sibling.kind,
        JSON.parse(sibling.payload),
        sibling.session_id,
      ),
  );
}

/**
 * The non-terminal OpsState values that, when explicitly staged as a live
 * journal.setState target in a group, count as the session honestly
 * declaring the task still open — not as evidence the group is abandoning
 * the journal by omission. `pending` is excluded: it is the journal's
 * default source state, never a legitimate transition target.
 */
const OPS_JOURNAL_EXPLICIT_NON_TERMINAL_STATES: readonly OpsState[] = [
  'candidate',
  'blocked',
  'incident-frozen',
  'staged-proposal',
];

/**
 * True when this group already carries a live journal.setState closing
 * transition — the one member of the ops-terminal closing set that actually
 * closes the task: `resolved` directly (Investigation's no-change terminal),
 * or `applied-pending-confirm` carrying a reconciliation assertion
 * (Operational's completing intent — completeOpsTask's synchronous check
 * still only fires for the direct-to-`resolved` case; the Operational path
 * reaches `resolved`, and closes the task, automatically after this intent
 * applies, see closeDeferredOpsTask). Checked against the durable store so a
 * sibling committed in an earlier apply of the same group still satisfies
 * the invariant for a later apply, the same tolerance hasGroupDependsOn
 * gives task.setDependsOn.
 */
function hasGroupOpsTerminalResolvedJournal(groupId: string): boolean {
  return liveGroupJournalSetStateTargets(groupId).some(
    (state) => state.terminal,
  );
}

/**
 * True when this group carries a live journal.setState explicitly targeting
 * one of OPS_JOURNAL_EXPLICIT_NON_TERMINAL_STATES — the session honestly
 * recording that the task stays open (e.g. `candidate`, blocked on unwritten
 * follow-on work), as opposed to a closing group left incomplete by
 * omission. This is the distinction the guard was missing: a follow-on
 * task.create alongside a declared non-terminal state is not a closing
 * group at all, and must not be forced into asserting `resolved`.
 */
function hasGroupOpsTerminalExplicitNonTerminalJournal(
  groupId: string,
): boolean {
  return liveGroupJournalSetStateTargets(groupId).some(
    (state) => state.explicitNonTerminal,
  );
}

/**
 * Shared scan over a group's live journal.setState members, classifying each
 * staged target state once so hasGroupOpsTerminalResolvedJournal and
 * hasGroupOpsTerminalExplicitNonTerminalJournal don't each re-derive it.
 */
function liveGroupJournalSetStateTargets(
  groupId: string,
): Array<{ terminal: boolean; explicitNonTerminal: boolean }> {
  return listStagedIntentsByGroup(groupId)
    .filter(
      (row) =>
        row.kind === 'journal.setState' &&
        GROUP_COMPLETENESS_ACTIVE.includes(row.state),
    )
    .map((row) => {
      const payload = JSON.parse(row.payload) as JournalSetStatePayload;
      return {
        terminal:
          payload.state === 'resolved' ||
          (payload.state === 'applied-pending-confirm' &&
            !!payload.reconciliation),
        explicitNonTerminal: (
          OPS_JOURNAL_EXPLICIT_NON_TERMINAL_STATES as string[]
        ).includes(payload.state),
      };
    });
}

/**
 * Group-completeness twin of DependsOnCompletenessError, for the ops-terminal
 * closing set: a group that carries any ops-terminal member (a task-body
 * write recording the finding, or a follow-on task.create) but never carries
 * ANY live journal.setState transition — closing (`resolved` for
 * Investigation, or `applied-pending-confirm` with a reconciliation
 * assertion for Operational) or an explicit non-terminal declaration
 * (OPS_JOURNAL_EXPLICIT_NON_TERMINAL_STATES) — is a group that can go
 * terminal without the session ever recording where the task's journal
 * stands. See the worked instance this guards against, where a closing
 * group contained only a task.create and the investigation's journal was
 * left stuck at `candidate` by omission, never staged. A group that DOES
 * carry a live journal.setState to one of the explicit non-terminal states
 * is not that failure — it is the session honestly recording the task stays
 * open, and must be allowed to commit (see ops/opsJournal.ts's `candidate`
 * state, which exists precisely for a task blocked on unwritten follow-on
 * work). Enforced at group-commit time (checkOpsTerminalGroupCompleteness /
 * precheckGroupCommit), not stage time — an ops-terminal group is
 * legitimately incomplete while the session is still assembling it.
 */
class OpsTerminalGroupIncompleteError extends Error {
  constructor(groupId: string) {
    super(
      `[stagedIntents] group "${groupId}" is an ops-terminal closing group but has no live ` +
        "journal.setState transition at all — an ops/investigation session's closing group must " +
        'carry a journal.setState transitioning to "resolved", to "applied-pending-confirm" with a ' +
        `reconciliation assertion, or to one of the acceptable non-terminal states (${OPS_JOURNAL_EXPLICIT_NON_TERMINAL_STATES.join(', ')}) ` +
        'honestly recording the task stays open, alongside any task-body write recording the ' +
        'finding and any follow-on task.create, before it can commit.',
    );
    this.name = 'OpsTerminalGroupIncompleteError';
  }
}

/**
 * Commit-time enforcement of the ops-terminal group-completeness invariant
 * (see OpsTerminalGroupIncompleteError): null when the group is not an
 * ops-terminal closing group at all, when it already carries its
 * journal.setState -> "resolved" (or reconciled applied-pending-confirm)
 * member, or when it carries a live journal.setState explicitly declaring
 * one of the acceptable non-terminal states.
 */
function checkOpsTerminalGroupCompleteness(
  groupId: string,
): OpsTerminalGroupIncompleteError | null {
  if (!groupHasOpsTerminalMember(groupId)) return null;
  if (hasGroupOpsTerminalResolvedJournal(groupId)) return null;
  if (hasGroupOpsTerminalExplicitNonTerminalJournal(groupId)) return null;
  return new OpsTerminalGroupIncompleteError(groupId);
}

/**
 * Session-terminal twin of checkOpsTerminalGroupCompleteness: every group
 * this session has staged into that is an ops-terminal closing group missing
 * its journal.setState -> "resolved" member — used by
 * PlanningOrchestrator.markTerminal to surface a session that reaches clean
 * exit with its closing group never completed, rather than letting it
 * complete (or fail to complete) silently. group-commit's own precheck
 * refuses this at commit time when both members are staged together in one
 * apply, but a session can still legitimately commit a partial group across
 * turns and then go terminal before ever staging the rest — this is the
 * backstop for that case.
 */
export function findIncompleteOpsTerminalGroupsForSession(
  sessionId: string,
): string[] {
  const groupIds = [
    ...new Set(
      listStagedIntentsBySession(sessionId)
        .map((row) => row.group_id)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  return groupIds.filter((groupId) =>
    checkOpsTerminalGroupCompleteness(groupId),
  );
}

/**
 * The durable replacement for groom-gate.mjs's self-reported hard_block_deps
 * array field: a task.setStatus->Ready apply is only allowed when its intent
 * group also carries a task.setDependsOn for the same task, forcing an
 * explicit dep-classification decision (an empty array is a valid "no deps").
 * Checked against the durable store, so a sibling committed in an earlier
 * apply in the same group still satisfies the invariant for a later apply.
 */
class DependsOnCompletenessError extends Error {
  constructor(taskId: string) {
    super(
      `[stagedIntents] task.setStatus -> Ready for task "${taskId}" is blocked: ` +
        'its intent group has no task.setDependsOn for this task. Stage an explicit ' +
        'dependency classification (an empty array is a valid "no deps") in the same group before promoting.',
    );
    this.name = 'DependsOnCompletenessError';
  }
}

/**
 * The Deferred twin of DependsOnCompletenessError, but about *other* tasks
 * rather than the subject itself: a task.setStatus -> Deferred apply, when
 * the task still has non-terminal dependents (DependencyResolver.findDependents
 * — anything not already ✅ Done/⏭️ Deferred whose Depends On names this
 * task), must never leave one silently wedged behind a blocker that can
 * never resolve (see DependencyResolver.findBlockers, which treats Deferred
 * as never-satisfied). computeDeferralAutoRepoints handles the mechanical
 * case — a dependent the group leaves unaddressed just has this task's id
 * dropped from its Depends On automatically, at apply time, no companion
 * intent required. This error is the fallback for the one case that
 * mechanical removal itself can't cover: the project's task backend doesn't
 * support task.setDependsOn writes at all (TaskWriteCommands.setDependsOn),
 * so there is no way to perform the removal — the deferral must fail loudly
 * rather than proceed and leave the dependent wedged. A dependent already
 * covered by a live companion task.setDependsOn in the same group (e.g.
 * re-pointing it to a substitute task) is unaffected either way — that
 * explicit value is used as-is.
 */
class DeferralOrphansDependentsError extends Error {
  constructor(
    public readonly taskId: string,
    public readonly dependentTaskIds: string[],
  ) {
    super(
      `[stagedIntents] task.setStatus -> Deferred for task "${taskId}" is blocked: ` +
        `it still has non-terminal dependent(s) (${dependentTaskIds.join(', ')}) that ` +
        "would be permanently wedged, and this project's task backend does not support " +
        'task.setDependsOn writes, so their Depends On cannot be automatically re-pointed away ' +
        'from this task. Stage a task.setDependsOn for each dependent in the same group before deferring.',
    );
    this.name = 'DeferralOrphansDependentsError';
  }
}

/**
 * Every still-live (non-Done, non-Deferred) task whose Depends On names
 * `taskId`, read off the board cache the same way
 * TaskWriteCommands.surfaceDependentsOfDeferredTask does — best-effort: an
 * empty/unavailable cache yields no dependents rather than failing the
 * guard open or closed on stale data. Returns the full cached entry (not
 * just the id) so callers can read each dependent's current Depends On.
 */
function findNonTerminalDependents(taskId: string): CachedBoardTaskEntry[] {
  const boardTasks = getAllBoardCacheTasks();
  if (boardTasks.length === 0) return [];
  return new DependencyResolver().findDependents(taskId, boardTasks);
}

/**
 * Computes the automatic Depends On repoint each of `taskId`'s non-terminal
 * dependents needs when the group leaves it unaddressed by a companion
 * task.setDependsOn (see DeferralOrphansDependentsError for why this is safe
 * to do mechanically) — each dependent's current Depends On minus just this
 * task's id, id comparison via normalizeBoardId (matching
 * DependencyResolver.findDependents), never a bare `[]`. A dependent already
 * covered by a live task.setDependsOn in the group (hasGroupDependsOn,
 * checked against the durable store so a companion committed in an earlier
 * apply of the same group still counts) is excluded — that sibling intent's
 * own apply supplies the value instead.
 */
function computeDeferralAutoRepoints(
  groupId: string | null | undefined,
  taskId: string,
): Array<{ rawDependentId: string; dependentId: string; dependsOn: string[] }> {
  const dependents = findNonTerminalDependents(taskId);
  if (dependents.length === 0) return [];
  // Board-cache ids are the raw Notion ids the board API returns, while a
  // staged task.setDependsOn's payload.taskId — and every write this
  // function feeds into TaskWriteCommands.setDependsOn — is always
  // normalized to "source:externalId" (see normalizeOrRejectTaskId). The
  // same representation mismatch DependencyResolver.findDependents bridges
  // internally via normalizeBoardId, but hasGroupDependsOn's lookup does a
  // plain string match against the stored payload, so each dependent id
  // must be normalized the same way before that lookup — and again before
  // it's used as a write target or reported in an error.
  const normTaskId = normalizeBoardId(taskId);
  return dependents
    .filter(
      (d) => !groupId || !hasGroupDependsOn(groupId, normalizeTaskId(d.id)),
    )
    .map((d) => ({
      rawDependentId: d.id,
      dependentId: normalizeTaskId(d.id),
      dependsOn: d.dependsOn
        .filter((depId) => normalizeBoardId(depId) !== normTaskId)
        .map((depId) => normalizeTaskId(depId)),
    }));
}

/**
 * Blocks a disposition against a staged intent whose owning session is not
 * yet "complete" — see isSessionComplete: the session must have staged at
 * least one intent since its last stop and its turn must have ended. A
 * session's staged intents are inert until the session itself goes
 * complete; this is the enforcement point for that invariant.
 */
class SessionIncompleteError extends Error {
  constructor(sessionId: string) {
    super(
      `[stagedIntents] session "${sessionId}" is not yet complete — its turn ` +
        'is still in flight or it has staged nothing since its last stop. ' +
        'Staged intents from this session cannot be applied/committed until it stops again.',
    );
    this.name = 'SessionIncompleteError';
  }
}

/**
 * True unless the intent is owned by a session that is not yet complete.
 * Human-staged intents (no sessionId) are never gated. Turn-in-flight is
 * read off the live AgentSession instance when one exists in this process;
 * absent that, the turn cannot be in flight (see isSessionComplete).
 */
function assertOwningSessionComplete(
  sessionId: string | null | undefined,
  sessionManager: SessionManager | undefined,
  groupId?: string | null,
): void {
  if (!sessionId) return;
  const turnInFlight =
    sessionManager?.getLiveSession?.(sessionId)?.hasActiveTurn() ?? false;
  if (!isSessionComplete(sessionId, turnInFlight, groupId)) {
    throw new SessionIncompleteError(sessionId);
  }
}

/**
 * A `session.requestCapability` intent reaches the decision surface only
 * once its staging session has parked awaiting the disposition — i.e. once
 * isSessionComplete is true for it, the same per-session turn-completeness
 * signal assertOwningSessionComplete gates disposition on. This makes the
 * premise "a capability request is only ever visible after the session has
 * stopped" true by construction: while the session's turn is still in
 * flight, staging the request writes the row immediately (never delayed),
 * but every decision-surface lens filters it out until the session parks.
 *
 * An auto-rejected member (see isAutoRejectedNeedsRevision) follows the same
 * shape for the same reason: it is the staging session's to fix — by
 * superseding it — for as long as that session still has a turn coming, so
 * surfacing it to the operator mid-correction would only invite a duplicate,
 * premature disposition. It is hidden while the owning session is still
 * live (non-terminal) and surfaced once that session reaches a terminal
 * state (done/error/killed) without correcting it — at which point no
 * further session-side fix is coming and it is the operator's to decline.
 * This is a listing-visibility rule only: getBlockedStagedIntent (the
 * per-item reject route's lookup) is state-based, not visibility-based, so
 * the operator can still individually decline a hidden auto-rejected member
 * by id at any time — it never vanishes from that surface, only from the
 * default listing.
 *
 * A `test.request` intent is auto-granted mechanically
 * (maybeAutoApproveTestRequest) and, per its own stage-time validator, never
 * needs an operator — it applies via a direct auto-grant + execution, never
 * a group commit. It is hidden for the entire `approved` phase (the lane run
 * it triggers), so it never occupies a decision-inbox slot for a decision no
 * operator makes. A rejected test.request (e.g. a structural decline) is
 * unaffected and stays visible, since that outcome is operator-actionable.
 *
 * Every other intent kind/state is unaffected — visibility for those is
 * unchanged.
 */
/**
 * The field-level core of the decision-surface visibility rule, shared by
 * isVisibleOnDecisionSurface (reads a DB row) and
 * isIntentVisibleOnDecisionSurface (reads the API-shaped StagedIntent the
 * WS broadcast carries) so the two never drift — see isVisibleOnDecisionSurface
 * for the rule itself.
 */
function isVisibleOnDecisionSurfaceCore(
  kind: string,
  state: string,
  sessionId: string | null | undefined,
  isAutoRejected: boolean,
  sessionManager: SessionManager | undefined,
  groupId?: string | null,
): boolean {
  // A test.request is auto-granted mechanically (maybeAutoApproveTestRequest)
  // and never needs an operator — see this function's module-level comment.
  // It sits at `approved` for the whole duration of the lane run it
  // triggers (up to the configured wall clock), so that state alone must be
  // withheld here rather than relying on the caller to filter it; a rejected
  // test.request (an operator-actionable outcome — see declineTestRequestAutoGrant)
  // is unaffected, since it never reaches `approved`.
  if (kind === 'test.request' && state === 'approved') {
    return false;
  }
  if (kind === 'session.requestCapability') {
    if (!sessionId) return true;
    const turnInFlight =
      sessionManager?.getLiveSession?.(sessionId)?.hasActiveTurn() ?? false;
    return isSessionComplete(sessionId, turnInFlight, groupId);
  }
  if (isAutoRejected) {
    if (!sessionId) return true;
    const owningSession = getSession(sessionId);
    return (
      !owningSession || TERMINAL_SESSION_STATUSES.has(owningSession.status)
    );
  }
  return true;
}

/** Exported for tests, alongside its API-shape twin below, so a test can assert the two never drift for an identical intent. */
export function isVisibleOnDecisionSurface(
  row: StagedIntentRow,
  sessionManager: SessionManager | undefined,
): boolean {
  return isVisibleOnDecisionSurfaceCore(
    row.kind,
    row.state,
    row.session_id,
    isAutoRejectedNeedsRevision(row),
    sessionManager,
    row.group_id,
  );
}

/**
 * API-shape twin of isVisibleOnDecisionSurface, used to gate the WS
 * broadcast (broadcastIntentChange) against every call site's already-
 * converted StagedIntent rather than requiring a second DB read.
 */
export function isIntentVisibleOnDecisionSurface(
  intent: StagedIntent,
  sessionManager: SessionManager | undefined,
): boolean {
  const isAutoRejected =
    intent.state === 'needs_revision' &&
    !!intent.annotation &&
    'autoRejected' in intent.annotation &&
    intent.annotation.autoRejected === true;
  return isVisibleOnDecisionSurfaceCore(
    intent.kind,
    intent.state,
    intent.sessionId,
    isAutoRejected,
    sessionManager,
    intent.groupId,
  );
}

// Group-completeness ACTIVE states: 'staged'/'approved'/'committed' cover a
// sibling live at commit time (precheckGroupCommit), and 'pending_verification'
// covers the same sibling mid-verifyGroup — verifyGroup transitions every
// group member to 'pending_verification' before running
// checkGroupArmingIntentCompleteness (see verifyGroup), so omitting it here
// would make every one of that group's own siblings invisible to its own
// completeness check.
const GROUP_COMPLETENESS_ACTIVE: StagedIntentState[] = [
  'staged',
  'pending_verification',
  'approved',
  'committed',
];

function hasGroupDependsOn(groupId: string, taskId: string): boolean {
  return listStagedIntentsByGroup(groupId).some((row) => {
    if (
      row.kind !== 'task.setDependsOn' ||
      !GROUP_COMPLETENESS_ACTIVE.includes(row.state)
    ) {
      return false;
    }
    const payload = JSON.parse(row.payload) as SetDependsOnPayload;
    return payload.taskId === taskId;
  });
}

const DEPENDENCY_DISPOSITION_GUARD_ID = 'dependency-candidate-dispositions';

/**
 * Ready-flip dependency guard: once a group carries both a task.setDependsOn
 * and a Ready task.setStatus for the same task, the setDependsOn must
 * disposition every dependency candidate the Ready flip's groomingGate names
 * (`dependencyCandidateIds`). Runs whichever of the two is staged second, and
 * rejects in-turn through the audited stage guard before the intent persists.
 */
function assertDependencyDispositions(
  kind: string,
  payload: unknown,
  groupId: string | null | undefined,
  sessionId: string | null | undefined,
  projectId: string,
): void {
  if (!groupId) return;
  let candidateIds: string[] | undefined;
  let dependsOnPayload: {
    taskId: string;
    dependsOn?: string[];
    candidateDispositions?: unknown;
  } | null = null;
  if (kind === 'task.setDependsOn') {
    dependsOnPayload = payload as typeof dependsOnPayload;
    const readyRow = listStagedIntentsByGroup(groupId).find((row) => {
      if (
        row.kind !== 'task.setStatus' ||
        !GROUP_COMPLETENESS_ACTIVE.includes(row.state)
      ) {
        return false;
      }
      const p = JSON.parse(row.payload) as SetStatusPayload;
      return p.status === 'Ready' && p.taskId === dependsOnPayload?.taskId;
    });
    if (!readyRow) return;
    candidateIds = (JSON.parse(readyRow.payload) as SetStatusPayload)
      .groomingGate?.dependencyCandidateIds;
  } else if (
    kind === 'task.setStatus' &&
    (payload as SetStatusPayload).status === 'Ready'
  ) {
    const statusPayload = payload as SetStatusPayload;
    candidateIds = statusPayload.groomingGate?.dependencyCandidateIds;
    const depRow = listStagedIntentsByGroup(groupId).find((row) => {
      if (
        row.kind !== 'task.setDependsOn' ||
        !GROUP_COMPLETENESS_ACTIVE.includes(row.state)
      ) {
        return false;
      }
      return (
        (JSON.parse(row.payload) as SetDependsOnPayload).taskId ===
        statusPayload.taskId
      );
    });
    if (!depRow) return;
    dependsOnPayload = JSON.parse(depRow.payload);
  } else {
    return;
  }
  if (!dependsOnPayload) return;
  const reasons = checkCandidateDispositions(
    candidateIds,
    dependsOnPayload.candidateDispositions,
    dependsOnPayload.dependsOn ?? [],
  );
  if (reasons.length === 0) return;
  rejectStageGuard({
    guardId: DEPENDENCY_DISPOSITION_GUARD_ID,
    evidence: reasons.join(' '),
    sessionId: sessionId ?? null,
    taskId: dependsOnPayload.taskId,
    projectId,
    intentKind: kind,
  });
}

/**
 * True when the group already stages a live gate.accrete/seed.stage intent
 * for this task — group-commit ordering (`ordered` in commitGroupIntents)
 * always applies it, for real, before the arming task.setStatus -> Ready
 * intent, so its durable marker will exist by the time the real
 * TaskWriteCommands.setStatus gate check runs. Used only by
 * precheckGroupCommit, at commit time, to skip the corresponding accretion
 * check ahead of that real application — the real check always still runs,
 * against the real marker, once the group's non-arming intents have
 * actually applied. runStageTimeReadyChecks does NOT use this: at stage
 * time a setStatus-first ordering means the accretions may not be staged
 * yet, so it defers the contribution check entirely for any grouped flip
 * rather than relying on this staged-order-sensitive lookup.
 */
function hasGroupAccretionIntent(
  groupId: string,
  taskId: string,
  kind: 'gate.accrete' | 'seed.stage',
): boolean {
  return listStagedIntentsByGroup(groupId).some((row) => {
    if (row.kind !== kind || !GROUP_COMPLETENESS_ACTIVE.includes(row.state)) {
      return false;
    }
    return extractTaskId(row.kind, JSON.parse(row.payload)) === taskId;
  });
}

/**
 * The group's live gate.accrete row for this task, when one is staged — used
 * by the strip⇔accrete content-match precheck to read the actual accreted
 * item texts (visible in the staged payload before the real accretion has
 * necessarily landed), the same "both sides visible in the proposed group"
 * read hasGroupAccretionIntent's ACTIVE-state lookup already relies on.
 * Returns the row itself (not just its payload) so a clean match can also
 * drive the mechanical-intent auto-grant (see autoApproveAccretionRow),
 * which needs the row's id/state to transition it.
 */
function getGroupGateAccreteRow(
  groupId: string,
  taskId: string,
): StagedIntentRow | undefined {
  return listStagedIntentsByGroup(groupId).find((r) => {
    if (
      r.kind !== 'gate.accrete' ||
      !GROUP_COMPLETENESS_ACTIVE.includes(r.state)
    ) {
      return false;
    }
    return extractTaskId('gate.accrete', JSON.parse(r.payload)) === taskId;
  });
}

/**
 * The seed.stage twin of getGroupGateAccreteRow — the group's live
 * seed.stage row for this task, when one is staged, used by the
 * seed_contribution content-match precheck.
 */
function getGroupSeedStageRow(
  groupId: string,
  taskId: string,
): StagedIntentRow | undefined {
  return listStagedIntentsByGroup(groupId).find((r) => {
    if (
      r.kind !== 'seed.stage' ||
      !GROUP_COMPLETENESS_ACTIVE.includes(r.state)
    ) {
      return false;
    }
    return extractTaskId('seed.stage', JSON.parse(r.payload)) === taskId;
  });
}

/** The exact heading text bodyRender.ts writes for the section (see bodyRender.ts:298,463). */
const MANUAL_VERIFICATION_SECTION = '👁️ Manual verification';

function isManualVerificationSection(section: string): boolean {
  return (
    section.trim().toLowerCase() === MANUAL_VERIFICATION_SECTION.toLowerCase()
  );
}

/** The exact heading text bodyRender.ts writes for the section (see bodyRender.ts:348,493). */
const IMPLEMENTATION_NOTES_SECTION = 'Implementation notes';

function isImplementationNotesSection(section: string): boolean {
  return (
    section.trim().toLowerCase() === IMPLEMENTATION_NOTES_SECTION.toLowerCase()
  );
}

/**
 * Thrown when a groom session stages a task.patchBodySection targeting
 * Implementation notes. That section is "the implementing session fills it"
 * per the authoring standard — the closing synthesis a design/ops session
 * legitimately writes there at the end of its run. Grooming's mandate is
 * validating a Backlog task's scope/size/dependencies, never producing (or
 * recording) the task's own deliverable — a groom writing to this section is
 * exactly a groom session executing its target's work instead of scoping it
 * (see the worked instance this guards against: a groom ran its target
 * Investigation to conclusion and filed the finding here). Scoped to groom
 * only — design and ops keep writing this section unchanged.
 */
class GroomImplementationNotesWriteRejectedError extends Error {
  constructor(taskId: string) {
    super(
      `[stagedIntents] task.patchBodySection targeting "Implementation notes" for task "${taskId}" ` +
        "is rejected from a groom session: that section records the task's own deliverable/decision, " +
        'filled in by the implementing (design/ops) session — grooming validates scope, size and ' +
        "dependencies, and must never execute or record the task's work itself.",
    );
    this.name = 'GroomImplementationNotesWriteRejectedError';
  }
}

/**
 * Stage-time twin of isOpsTerminalKind's session_type gating: rejects a
 * task.patchBodySection targeting Implementation notes the moment a groom
 * session stages it, before the row ever reaches `staged`.
 */
function assertGroomBodySectionAllowed(
  kind: string,
  payload: unknown,
  sessionId: string | null | undefined,
): void {
  if (kind !== 'task.patchBodySection' || !sessionId) return;
  const session = getSession(sessionId);
  if (session?.session_type !== 'groom') return;
  const p = payload as { taskId?: unknown; section?: unknown } | null;
  if (
    typeof p?.taskId === 'string' &&
    typeof p?.section === 'string' &&
    isImplementationNotesSection(p.section)
  ) {
    throw new GroomImplementationNotesWriteRejectedError(p.taskId);
  }
}

/**
 * The Manual-verification-strip twin of DependsOnCompletenessError: a
 * task.setStatus->Ready apply is only allowed when, for a task whose
 * pre-groom body carried a "### 👁️ Manual verification" section
 * (`groomingGate.hasManualVerificationSection`), its intent group also
 * carries a live task.patchBodySection remove targeting that heading —
 * forcing the strip to actually be staged rather than silently left in the
 * body post-promotion.
 */
class ManualVerificationStripCompletenessError extends Error {
  constructor(taskId: string) {
    super(
      `[stagedIntents] task.setStatus -> Ready for task "${taskId}" is blocked: ` +
        'its pre-groom body carries a "### 👁️ Manual verification" section and its intent group has no ' +
        'task.patchBodySection removing it. Stage a grouped remove patch for that section before promoting.',
    );
    this.name = 'ManualVerificationStripCompletenessError';
  }
}

/**
 * True when the group already stages a live task.patchBodySection remove
 * targeting the Manual verification heading for this task — same shape as
 * hasGroupDependsOn, checked against the durable store so a sibling
 * committed in an earlier apply in the same group still satisfies the
 * invariant for a later apply.
 */
function hasGroupManualVerificationStrip(
  groupId: string,
  taskId: string,
): boolean {
  return listStagedIntentsByGroup(groupId).some((row) => {
    if (
      row.kind !== 'task.patchBodySection' ||
      !GROUP_COMPLETENESS_ACTIVE.includes(row.state)
    ) {
      return false;
    }
    const payload = JSON.parse(row.payload) as PatchBodySectionPayload;
    return (
      payload.taskId === taskId &&
      payload.operation === 'remove' &&
      isManualVerificationSection(payload.section)
    );
  });
}

/**
 * Kinds whose payload carries a `taskId` naming an existing task this
 * session intends to mutate — the set a dispatched session must be bound to
 * its own `sessions.task_id` for. task.create is deliberately excluded: a
 * groom/design session legitimately files sibling and follow-on tasks, and a
 * new task has no id yet to compare. completeness.disposition is included: a
 * design session's disposition always targets its own bound task, never a
 * sibling or newly-created one — see the hasGroupTaskCreateForSession carve-out
 * below, which this kind is deliberately excluded from.
 */
const SESSION_TASK_BINDING_KINDS: ReadonlySet<string> = new Set([
  'task.updateBody',
  'task.patchBodySection',
  'task.setStatus',
  'task.setProperties',
  'task.setDependsOn',
  'planning.noOp',
  'completeness.disposition',
  'review.dispute',
]);

/**
 * The confirmed-bug guard: a dispatched planning session staged a
 * task.updateBody whose payload taskId was a different, unrelated task,
 * picked from its candidate-blockers list by mistake — a raw string
 * mismatch this class of bug always is, since the two id-spaces
 * (hyphenated/bare, notion:-prefixed/bare) otherwise let a mistaken id slip
 * past an == comparison. Thrown at stage time, before any row reaches
 * `staged`, the same shape as DependsOnCompletenessError /
 * ManualVerificationStripCompletenessError above.
 */
export class SessionTaskBindingError extends Error {
  constructor(kind: string, sessionTaskId: string, payloadTaskId: string) {
    super(
      `[stagedIntents] "${kind}" targets task "${payloadTaskId}", but the dispatching session's own task is ` +
        `"${sessionTaskId}" — a session may only stage a task-write against its own task, or a task it ` +
        'created earlier in the same intent group.',
    );
    this.name = 'SessionTaskBindingError';
  }
}

/**
 * True when the group already stages a live task.create intent from this
 * same session — the "create-then-wire" escape hatch: a task.create intent
 * carries no id of its own to compare (extractTaskId returns null for it),
 * so once it commits and the resulting task is wired up by a later grouped
 * intent (e.g. task.setDependsOn) in the same group, that grouped intent's
 * taskId legitimately differs from the session's own task_id.
 */
function hasGroupTaskCreateForSession(
  groupId: string,
  sessionId: string,
): boolean {
  const ACTIVE: StagedIntentState[] = ['staged', 'approved', 'committed'];
  return listStagedIntentsByGroup(groupId).some(
    (row) =>
      row.kind === 'task.create' &&
      row.session_id === sessionId &&
      ACTIVE.includes(row.state),
  );
}

/**
 * Stage-time enforcement of the session/task binding: for every kind in
 * SESSION_TASK_BINDING_KINDS, the payload's taskId must normalize to the
 * same task as the dispatching session's own `sessions.task_id` (see
 * taskId.ts's normalizeTaskId — comparing on the full normalized id, never a
 * prefix, is what catches two ids sharing a long structured prefix but
 * differing in full). A session with no bound task (human-driven surfaces
 * pass no sessionId) or no recorded task_id is not checked — there is
 * nothing to bind against.
 */
function assertSessionTaskBinding(
  kind: string,
  payload: unknown,
  sessionId: string | null | undefined,
  groupId: string | null | undefined,
): void {
  if (!sessionId || !SESSION_TASK_BINDING_KINDS.has(kind)) return;
  const payloadTaskId = (payload as { taskId?: unknown } | null)?.taskId;
  if (typeof payloadTaskId !== 'string' || !payloadTaskId) return;

  const session = getSession(sessionId);
  if (!session?.task_id) return;

  // An investigate session's planning.noOp targets one report from its own
  // dispatched batch, never the synthetic 'report-batch:<batchId>' task_id
  // itself — bind against the batch's dispatched report ids instead of the
  // generic session.task_id equality check below.
  if (kind === 'planning.noOp' && isInvestigateSession(session.task_id)) {
    const dispatchedReportIds = new Set(
      getReportsForBatchTaskId(session.task_id).map((r) => r.id),
    );
    if (dispatchedReportIds.has(payloadTaskId)) return;
    throw new SessionTaskBindingError(kind, session.task_id, payloadTaskId);
  }

  if (normalizeTaskId(payloadTaskId) === normalizeTaskId(session.task_id)) {
    return;
  }
  if (
    kind !== 'completeness.disposition' &&
    groupId &&
    hasGroupTaskCreateForSession(groupId, sessionId)
  ) {
    return;
  }

  throw new SessionTaskBindingError(kind, session.task_id, payloadTaskId);
}

/**
 * Thrown at stage time when a `task.create` arrives with no groupId while its
 * dispatching session already has an open decision group for the session's
 * own bound task — a split or spin-off's new task must carry the same
 * groupId as the decision that produced it (see hasGroupTaskCreateForSession
 * for the mirror-image "create-then-wire" carve-out), so it is dispositioned
 * atomically with that decision rather than surviving or vanishing on its own.
 */
export class TaskCreateMissingGroupError extends Error {
  constructor(openGroupId: string) {
    super(
      `[stagedIntents] "task.create" was staged with no groupId, but this session already has an open ` +
        `decision group ("${openGroupId}") for its own task — a task.create produced by a split or ` +
        'spin-off must carry the same groupId as the decision it belongs to, so it is dispositioned ' +
        'atomically with it.',
    );
    this.name = 'TaskCreateMissingGroupError';
  }
}

/**
 * True when this session already has a live (staged/approved/committed)
 * group_id among its own staged intents targeting its bound task — i.e. a
 * decision group is already open for the task this session was dispatched
 * against. Keys on "this session has an open group for its own task", not on
 * "task.create always needs a group": an investigation/design session with
 * no open decision group for its task may still file a genuinely standalone
 * task.create ungrouped.
 */
function findOpenGroupIdForSessionTask(
  sessionId: string,
  taskId: string,
): string | null {
  const ACTIVE: StagedIntentState[] = ['staged', 'approved', 'committed'];
  const row = listStagedIntentsBySession(sessionId).find(
    (r) =>
      !!r.group_id &&
      ACTIVE.includes(r.state) &&
      !!r.task_id &&
      normalizeTaskId(r.task_id) === taskId,
  );
  return row?.group_id ?? null;
}

/**
 * Stage-time enforcement of the split/spin-off grouping rule: a `task.create`
 * staged by a session that already has an open decision group for its own
 * task must carry that same groupId. A session with no bound task, or no
 * already-open group for that task, is not checked — the new task is
 * legitimately standalone.
 */
function assertTaskCreateGrouped(
  kind: string,
  sessionId: string | null | undefined,
  groupId: string | null | undefined,
): void {
  if (kind !== 'task.create' || groupId || !sessionId) return;
  const session = getSession(sessionId);
  if (!session?.task_id) return;

  const openGroupId = findOpenGroupIdForSessionTask(
    sessionId,
    normalizeTaskId(session.task_id),
  );
  if (openGroupId) {
    throw new TaskCreateMissingGroupError(openGroupId);
  }
}

/**
 * Thrown at stage time when a groom session stages a `task.create` against a
 * 📐 Design / 📋 Planning subject task: that type's follow-on Code tasks are
 * the design decision's own deliverable — produced once its open questions
 * lock, by a Design Execution session (/design) — never grooming's to
 * pre-author on the strength of bringing the Design/Planning task itself to
 * Ready.
 */
class GroomDesignFollowOnRejectedError extends Error {
  constructor(taskType: string) {
    super(
      `[stagedIntents] a groom session cannot stage "task.create" against a ${taskType} subject task — its ` +
        "follow-on Code tasks are that task's Design Execution session (/design) deliverable, produced once " +
        "its open questions lock, not grooming's to pre-author.",
    );
    this.name = 'GroomDesignFollowOnRejectedError';
  }
}

/**
 * Stage-time enforcement of "grooming doesn't pre-author a design's
 * follow-ons": a `task.create` staged by a session whose own bound task
 * (`sessions.task_id`) is 📐 Design / 📋 Planning is rejected when that
 * session is a groom session (session_type 'groom') — a Design Execution
 * session (session_type 'design') legitimately stages its own follow-on
 * task.create against the same subject type and is unaffected, as is a groom
 * session against any other subject type (its legitimate follow-on-filing
 * path, e.g. an Investigation task or a Code split).
 */
function assertGroomTaskCreateNotDesignFollowOn(
  kind: string,
  sessionId: string | null | undefined,
): void {
  if (kind !== 'task.create' || !sessionId) return;
  const session = getSession(sessionId);
  if (!session || session.session_type !== 'groom' || !session.task_id) return;
  const taskType = getCachedType(session.task_id);
  if (isInteractiveTaskType(taskType ?? undefined)) {
    throw new GroomDesignFollowOnRejectedError(taskType as string);
  }
}

/**
 * Thrown at stage time when a groom session stages a `task.patchBodySection`
 * or `task.updateBody` with no groupId while its dispatching session already
 * has an open decision group for its own bound task — a body edit staged by
 * grooming is not an independent write, it composes the body the promotion
 * gate validates from the group's own members (computeProposedBody), so it
 * must commit atomically with the rest of that Ready-flip decision rather
 * than being disposable on its own.
 */
export class GroomBodyEditMissingGroupError extends Error {
  constructor(kind: string, openGroupId: string) {
    super(
      `[stagedIntents] "${kind}" was staged with no groupId, but this session already has an open ` +
        `decision group ("${openGroupId}") for its own task — a groom body edit must carry the same ` +
        'groupId as the Ready-flip decision it belongs to, so it commits atomically with it. Stage it ' +
        `again with groupId "${openGroupId}".`,
    );
    this.name = 'GroomBodyEditMissingGroupError';
  }
}

/**
 * Stage-time enforcement of "a groom body edit joins its group": mirrors
 * assertTaskCreateGrouped's pattern — a `task.patchBodySection` /
 * `task.updateBody` staged by a groom session with no groupId is rejected
 * once a live decision group already exists for that session's own task
 * (findOpenGroupIdForSessionTask). A session with no bound task, no
 * already-open group for that task, or a non-groom session_type is not
 * checked — a body edit staged before any group exists for the task is
 * legitimately standalone (there is nothing to auto-assign it into; see
 * TaskCreateMissingGroupError's doc comment for the mirror-image case), and
 * design/ops sessions legitimately stage standalone body edits.
 */
function assertGroomBodyEditGrouped(
  kind: string,
  sessionId: string | null | undefined,
  groupId: string | null | undefined,
): void {
  if (
    (kind !== 'task.patchBodySection' && kind !== 'task.updateBody') ||
    groupId ||
    !sessionId
  ) {
    return;
  }
  const session = getSession(sessionId);
  if (session?.session_type !== 'groom' || !session.task_id) return;

  const openGroupId = findOpenGroupIdForSessionTask(
    sessionId,
    normalizeTaskId(session.task_id),
  );
  if (openGroupId) {
    throw new GroomBodyEditMissingGroupError(kind, openGroupId);
  }
}

function filesPathsTextOfBodyWrite(
  kind: string,
  payload: unknown,
): string | null {
  const p = payload as Record<string, unknown> | null;
  if (!p) return null;
  if (kind === 'task.updateBody') {
    const files = (p.sections as { filesAffected?: unknown } | undefined)
      ?.filesAffected;
    return Array.isArray(files) ? files.join('\n') : null;
  }
  if (kind === 'task.patchBodySection') {
    if (typeof p.section !== 'string' || !/files/i.test(p.section)) return null;
    return [p.content, p.replaceWith]
      .filter((v): v is string => typeof v === 'string')
      .join('\n');
  }
  if (kind === 'task.create' && typeof p.body === 'string') {
    const m =
      /^#{1,6}[^\n]*files[^\n]*\n([\s\S]*?)(?=^#{1,6} |(?![\s\S]))/im.exec(
        p.body,
      );
    return m ? m[1] : null;
  }
  return null;
}

/**
 * Grooming does not own migration numbers (the merge-time guard does): a
 * groom/design decision.pickOne asking to choose or renumber one, and a groom
 * body write naming a literal migration number in Files/paths, are rejected
 * in-turn with an audit event.
 */
function assertNoMigrationNumberOwnership(
  kind: string,
  payload: unknown,
  sessionId: string | null | undefined,
  projectId: string,
): void {
  if (!sessionId) return;
  const session = getSession(sessionId);
  const sessionType = session?.session_type;
  if (kind === 'decision.pickOne') {
    if (sessionType !== 'groom' && sessionType !== 'design') return;
    const p = payload as Partial<DecisionPickOnePayload> | null;
    const text = [
      p?.prompt,
      ...(Array.isArray(p?.options)
        ? p.options.flatMap((o) => [o?.label, o?.description])
        : []),
    ]
      .filter((v): v is string => typeof v === 'string')
      .join('\n');
    const hit = findMigrationNumberQuestion(text);
    if (hit) {
      rejectStageGuard({
        guardId: MIGRATION_NUMBER_GUARD_ID,
        evidence:
          `"${hit}" — grooming/design does not choose or renumber migration numbers; the merge-time ` +
          'guard (migration_number_collision) owns that and the implementing session renumbers. ' +
          'Do not ask; write "next free migration number" in the spec instead.',
        sessionId,
        taskId: session?.task_id ?? null,
        projectId,
        intentKind: kind,
      });
    }
    return;
  }
  if (sessionType !== 'groom') return;
  const text = filesPathsTextOfBodyWrite(kind, payload);
  if (!text) return;
  const hit = findLiteralMigrationNumberPath(text);
  if (hit) {
    rejectStageGuard({
      guardId: MIGRATION_NUMBER_GUARD_ID,
      evidence:
        `Files/paths names a literal migration number ("${hit}") — grooming does not own migration ` +
        'numbers. Write it as "migrations/<next free number>_name.sql".',
      sessionId,
      taskId: session?.task_id ?? null,
      projectId,
      intentKind: kind,
    });
  }
}

/**
 * States a standalone body-edit orphan can be adopted from. Mirrors
 * findOpenGroupIdForSessionTask's ACTIVE set plus `needs_revision` — an
 * orphan pushed back for revision is still adopted (its groupId is
 * reassigned without moving it off needs_revision), because that is exactly
 * the case the group-commit path's groupBlocked check is relying on to
 * surface it: adoption is the mechanism, not a separate annotation step.
 * `committed`/`rejected`/`superseded`/`withdrawn` rows are left alone — they
 * are no longer live decisions to fold in.
 */
const BODY_EDIT_ADOPTABLE_STATES: readonly StagedIntentState[] = [
  'staged',
  'approved',
  'needs_revision',
];

/**
 * Reconciliation sweep for the carve-out assertGroomBodyEditGrouped cannot
 * see: sessions naturally stage a body fix before the decision that groups
 * it, so the guard above finds no open group yet and allows the body edit
 * standalone — legitimately, since the group may never materialize (e.g. a
 * pass that ends in `planning.noOp`). But when the group *does* open
 * afterward, that earlier body edit is left stranded outside the atomic
 * decision it was meant to support, with no way for the guard (which only
 * fires on the body edit's own stage call) to retroactively catch it.
 *
 * This runs on the other side of that ordering: at every stage call that
 * itself carries a groupId for a groom session's own bound task — the same
 * trigger point assertGroomBodyEditGrouped already inspects — it adopts that
 * session's own still-open standalone task.patchBodySection / task.updateBody
 * rows for the task into the newly-carried group via setStagedIntentGroup
 * (the same primitive the re-stage/dedup branch below already uses). Running
 * on every such call, not only the first, also reconciles a group that was
 * already open before this sweep shipped: the next intent staged into it
 * picks up any stray pre-existing orphan, so no separate backfill migration
 * is needed.
 *
 * Scoped to a live decision group of the session's own bound task the way
 * findOpenGroupIdForSessionTask is — a non-groom session, a session with no
 * bound task, or a call with no groupId is a no-op.
 */
function sweepGroomBodyEditsIntoGroup(
  sessionId: string | null | undefined,
  groupId: string | null | undefined,
): void {
  if (!groupId || !sessionId) return;
  const session = getSession(sessionId);
  if (session?.session_type !== 'groom' || !session.task_id) return;
  const taskId = normalizeTaskId(session.task_id);

  // task.patchBodySection's task_id column carries a `${taskId}::${section}`
  // compound dedup key (see extractTaskId), never the bare taskId — the task
  // id portion (everything before the first `::`, since the id itself may
  // contain a `:` — e.g. `notion:xxx`) is pulled out and normalized the same
  // way the plain task.updateBody id is, rather than compared as-is.
  const orphans = listStagedIntentsBySession(sessionId).filter((r) => {
    if (
      (r.kind !== 'task.patchBodySection' && r.kind !== 'task.updateBody') ||
      r.group_id ||
      !BODY_EDIT_ADOPTABLE_STATES.includes(r.state) ||
      !r.task_id
    ) {
      return false;
    }
    const rowTaskId = r.task_id.includes('::')
      ? r.task_id.slice(0, r.task_id.indexOf('::'))
      : r.task_id;
    return normalizeTaskId(rowTaskId) === taskId;
  });
  for (const orphan of orphans) {
    const grouped = setStagedIntentGroup(orphan.id, groupId);
    broadcastIntentChange(rowToApi(grouped));
  }
}

/**
 * Thrown at stage time when a task already has an open decision group and
 * this stage supplies a different groupId for it — the enforcement behind
 * the rule task.updateBody/task.patchBodySection's tool descriptions already
 * state in prose ("pass that same groupId"), now backed by a mechanism
 * instead of trust in a session-authored free-text field. Names the existing
 * group id so the staging session can retry against it.
 */
class TaskGroupMismatchError extends Error {
  constructor(
    taskId: string,
    existingGroupId: string,
    suppliedGroupId: string,
  ) {
    super(
      `[stagedIntents] task "${taskId}" already has an open decision group ("${existingGroupId}"), but this ` +
        `stage supplied a different groupId ("${suppliedGroupId}") — a task's grooming pass stays in one ` +
        `group; stage again with groupId "${existingGroupId}".`,
    );
    this.name = 'TaskGroupMismatchError';
  }
}

/**
 * Thrown at stage time when the supplied groupId already has a live member
 * owned by a different session — prevents two sessions from merging their
 * proposals into one group by coincidence of a shared free-text id.
 */
class GroupOwnedByAnotherSessionError extends Error {
  constructor(groupId: string, ownerSessionId: string) {
    super(
      `[stagedIntents] groupId "${groupId}" belongs to session "${ownerSessionId}", which staged into it ` +
        '— group ids are owned per session in any state (even once every member is committed, rejected, superseded or withdrawn), ' +
        'so a different session cannot stage into it. Retry with a groupId unique to your own session, ' +
        'for example one containing your own session id.',
    );
    this.name = 'GroupOwnedByAnotherSessionError';
  }
}

/**
 * The task this intent's payload names, for the one-decision-group-per-task
 * check below — plain `payload.taskId`, never task.patchBodySection's
 * compound `<taskId>::<section>` dedup key (extractTaskId), since the group
 * rule is scoped to the task, not to any one section of its body. Kinds with
 * no plain `taskId` field (task.create, arch.*, gate.accrete, seed.stage,
 * gate.verify, decision.pickOne, test.request, ops.prIntent — the last two
 * explicitly can't belong to a group at all) naturally return null here and
 * are unaffected.
 */
function extractGroupScopeTaskId(payload: unknown): string | null {
  const taskId = (payload as { taskId?: unknown } | null)?.taskId;
  return typeof taskId === 'string' ? taskId : null;
}

/**
 * Stage-time enforcement of "one decision group per task per grooming pass":
 * a stage carrying a groupId for a task that already has a different open
 * decision group is rejected (TaskGroupMismatchError), and a stage carrying a
 * groupId some other session already opened is rejected
 * (GroupOwnedByAnotherSessionError) — independent of task, since a
 * coincidental id collision across two unrelated tasks/sessions is exactly
 * as unwanted as a same-task split. Deliberate re-staging into a session's
 * own already-open group for its own task (including a superseding member
 * pushed back for revision) is unaffected: the supplied groupId either
 * matches the task's open group or the group has no foreign owner, so
 * neither check fires. A task with no open group, or whose prior group is
 * fully terminal (findOpenGroupForTask sees nothing live), accepts any new
 * groupId. A no-op when no groupId is supplied — that case is governed by
 * assertTaskCreateGrouped / assertGroomBodyEditGrouped above, which decide
 * whether a groupId was required in the first place. The cross-session
 * ownership check is skipped when this call carries an explicitSupersedes
 * pointer: that path's own dedicated validation (stageIntent, below) already
 * rejects a target belonging to a different session, with a message specific
 * to the supersede target rather than the group — this generic check would
 * otherwise preempt it with a less precise rejection.
 */
function assertTaskGroupConsistency(
  payload: unknown,
  groupId: string | null | undefined,
  sessionId: string | null | undefined,
  explicitSupersedes: string | null | undefined,
): void {
  if (!groupId) return;

  if (sessionId && !explicitSupersedes) {
    const owners = findGroupOwnerSessions(groupId);
    const foreignOwner = owners.find((owner) => owner !== sessionId);
    if (foreignOwner) {
      throw new GroupOwnedByAnotherSessionError(groupId, foreignOwner);
    }
  }

  const taskId = extractGroupScopeTaskId(payload);
  if (!taskId) return;

  const existing = findOpenGroupForTask(taskId);
  if (existing && existing.groupId !== groupId) {
    throw new TaskGroupMismatchError(taskId, existing.groupId, groupId);
  }
}

/**
 * The general staged-intent surface: a single chokepoint producers (Groom(N),
 * Ops(N), and future callers) stage generic { kind, payload } intents through,
 * and a human applies or rejects. Apply always dispatches through
 * TaskWriteCommands — never a bespoke per-producer write.
 *
 * Backed by the durable staged_intent table (db/schema.ts, db/queries.ts):
 * per-intent lifecycle staged -> approved -> committed | rejected |
 * superseded, content-idempotent dedup, and per-intent supersede tombstones.
 */
export interface StagedIntent {
  id: string;
  kind: string;
  payload: unknown;
  projectId: string;
  createdAt: number;
  /** The originating session, for panel correlation + pushback routing. Null for human-staged intents. */
  sessionId?: string | null;
  /** Current lifecycle state. */
  state: StagedIntentState;
  /** Pointer to the intent this one replaces, if any. */
  supersedes?: string | null;
  /**
   * Set when the last apply attempt was hard-blocked by the readiness gate
   * (violations) or the grooming promotion gate (reasons).
   */
  annotation?:
    | { blocked: true; violations: ReadinessViolation[] }
    | { blocked: true; reasons: string[] }
    | {
        blocked: true;
        violations: ReadinessViolation[];
        /** Set when this rejection is terminal — see evaluateReadinessRetryCap: the session re-staged the same violation set READINESS_RETRY_CAP_LIMIT times in a row. */
        terminalReason: 'readiness_retry_cap';
        violationsHash: string;
        attempts: number;
      }
    | { advisory: true; violations: ReadinessViolation[] }
    | { autoRejected: true }
    | { autoApproved: true }
    | {
        /**
         * A test.request's live lane standing at the moment it was
         * auto-approved — set by maybeAutoApproveTestRequest, superseded by
         * the `{testRequest: {passed}}` annotation once the run commits.
         */
        testRequestQueue: {
          runId: string;
          status: TestRequestAdmissionStatus;
          position: number;
          queueDepth: number;
          reused: boolean;
          unchangedReplay: boolean;
        };
      }
    | null;
  /**
   * Correlates multiple intents that form one structural-change unit (e.g. a
   * split's updateBody + createTask + setDependsOn intents), so the shared
   * display can present/apply them as a group rather than unrelated rows.
   */
  groupId?: string | null;
  /** The milestone (canonical_short_id) this intent's target task belongs to. Null = unattributed (legacy row or unresolvable task). */
  milestone?: string | null;
  /**
   * The human-facing rationale/summary the decision surface renders beside
   * the payload — the producer's proposal for why this intent should be
   * applied, distinct from `annotation` (a blocked-apply diagnostic).
   */
  decisionProposal?: string | null;
  /**
   * The file:line / arch-page-section / API-result evidence
   * `decisionProposal`'s recommendation rests on — carried separately so
   * `decisionProposal` stays at design altitude. Rendered collapsed by
   * default. Null for kinds that don't carry one, and for rows created
   * before this field existed.
   */
  investigation?: string | null;
  /**
   * The /groom skill's structured proposal fields (presentation.md's
   * 4/5-point summary), carried by a dispatched groom session's Ready-flip
   * decision in place of a free-prose `decisionProposal`.
   */
  groomProposal?: GroomProposalFields | null;
  /**
   * Tier-3 semantic readiness advisory (paraphrased-deferral classifier) —
   * a caution signal distinct from `annotation`'s deterministic hard-block
   * channel. The surface reads annotation -> hard-block, advisory -> caution;
   * the two never coexist (Tier-3 only runs when the deterministic tiers
   * are not already blocking).
   */
  advisory?: {
    tier: 'semantic';
    status: 'pending' | 'clean' | 'flagged' | 'errored' | 'usage_limited';
    confidence: number;
    findings: { detail: string; location?: string; quote?: string }[];
    model: string;
    checkedAt: number;
  } | null;
  /** Operator-supplied rationale for a reject disposition (pushback | decline). Null until rejected. */
  dispositionReason?: string | null;
  /** The operator's answer to a decision.pickOne question-intent. Null until answered. */
  answer?: StagedIntentAnswer | null;
  /**
   * Derived per-session completeness (see isSessionComplete in db/queries.ts):
   * true once the owning session has staged something since its last stop
   * and its turn has ended — false while the turn is in flight or a wake has
   * reverted it to incomplete. Never persisted; recomputed on every read.
   * Null for human-staged intents (no owning session to gate on).
   */
  sessionComplete?: boolean | null;
  /**
   * The decision-surface case this intent's group belongs to, derived from
   * the owning session's session_type (and, for an ops session, its task's
   * cached Type) — never a live Notion call. Drives GroupCard's action-bar
   * copy and the provenance badge's human-readable label.
   */
  groupKind: 'groom' | 'investigation' | 'other';
  /** Latest non-committing auto-approve evaluation for this still-staged group; null when none. */
  autoApproveVerdict: AutoApproveVerdictApi | null;
  /**
   * `session.requestCapability` only: true when the requested `Bash(...)`
   * capability confers file mutation (see
   * `bashCapabilityConfersFileMutation`) — surfaced so the operator
   * dispositioning the request sees that a "run this command" grant is also
   * a "write to any reachable file" grant, distinct from a denied `Edit`
   * only by spelling. Advisory only: never blocks staging or approval.
   * Undefined for every other kind and for a non-`Bash(...)` capability.
   */
  confersFileMutation?: boolean;
  /** `session.requestCapability` only: advisory — the Bash command escalates privilege (sudo-class). */
  confersPrivilegeEscalation?: boolean;
  /** `session.requestCapability` only: advisory — the Bash command mutates something over the network. */
  confersNetworkMutation?: boolean;
  /**
   * Mirrors commitGroupIntents' non-committability predicate (the group
   * commit route's 409 guard): true when this intent's group has any member
   * — visible or not — in needs_revision/pending_verification, or any live
   * member's owning session is incomplete. Null for an ungrouped intent.
   * Computed over every member (`listStagedIntentsByGroup`), never the
   * decision-surface-filtered listing, so a group blocked solely by a
   * hidden auto-rejected member still reads blocked here.
   */
  groupBlocked?: boolean | null;
  /**
   * Count of this intent's group members — visible or not — sitting in
   * needs_revision/pending_verification. Distinct from `groupBlocked`
   * (which also folds in the incomplete-session leg): used by the decision
   * surface to render an accurate blocked-member banner even when the
   * blocking member itself is hidden (see isVisibleOnDecisionSurface).
   */
  groupBlockedMemberCount?: number | null;
  /**
   * True when some live member of this intent's group has an owning session
   * that hasn't gone complete for the turn — the incomplete-session leg of
   * `groupBlocked`, isolated so the milestone inbox can wire it through
   * GroupCard's `disabled` prop the same way DecisionPanel wires its
   * session-scoped `sessionIncomplete`, without also disabling the
   * blocked-member Recover/Decline affordances (which stay usable while
   * blocked — see the group reject route).
   */
  groupSessionIncomplete?: boolean | null;
  /**
   * When this group is blocked by a live member's incomplete owning session
   * rather than by its own members, the id of the *other* group that owns
   * the actual blocking (needs_revision/pending_verification) row — so the
   * decision surface can name and target the real blocker. Null when this
   * group's own members are the blocker, or when the blocking row has no
   * group of its own. Always null for an ungrouped intent.
   */
  blockingGroupId?: string | null;
  /** The blocked-member count of `blockingGroupId`, or null when that's null. */
  blockingGroupBlockedMemberCount?: number | null;
  /**
   * `planning.noOp` only: true for a standalone no-op staged by a standard
   * or ops session declaring the dispatched task's work already satisfied
   * elsewhere — the 2026-09-27 operator ruling requires an explicit
   * Approve/Reject for this case (see isOperatorNoOpCandidate) rather than
   * the informational-only Acknowledge a groom/design/split/docs no-op
   * keeps. Undefined for every other kind.
   */
  noOpOperatorApprovable?: boolean;
}

/**
 * Resolves a StagedIntentRow to its decision-surface groupKind: `groom` for
 * a groom session's Ready-flip decision, `investigation` for an ops
 * session's closing decision whose task Type is Investigation, `other` for
 * every remaining session_type (design, ops-operational, split, standard,
 * review) and for rows with no owning session. Reads the task's Type via
 * the existing per-project board cache (getCachedType), never a live
 * Notion call.
 */
function computeGroupKind(
  sessionId: string | null,
): 'groom' | 'investigation' | 'other' {
  if (!sessionId) return 'other';
  const session = getSession(sessionId);
  if (!session) return 'other';
  if (session.session_type === 'groom') return 'groom';
  if (session.session_type === 'ops' && session.task_id) {
    const taskType = getCachedType(session.task_id);
    if (taskType === '🔎 Investigation') return 'investigation';
  }
  return 'other';
}

/**
 * The SessionManager instance wired in by createStagedIntentsRouter, used by
 * rowToApi to compute the live sessionComplete field without threading a
 * sessionManager param through every one of rowToApi's call sites. Set once
 * at router construction (startup), read on every subsequent request.
 */
let stagedIntentSessionManager: SessionManager | undefined;

/**
 * The PlanningOrchestrator instance wired in by createStagedIntentsRouter —
 * mirrors stagedIntentSessionManager's module-level storage. Used by
 * sweepGateVerifyAutoCommitBacklog (invoked from routes/milestones.ts, which
 * has no PlanningOrchestrator/SessionManager of its own) so the auto-commit
 * backlog sweep can release each committed row's originating session exactly
 * like a manual commit does, without threading either instance through
 * milestones.ts's router construction.
 */
let stagedIntentPlanningOrchestrator: PlanningOrchestrator | undefined;

/**
 * Request-scoped memoization for the three per-row lookups rowToApi
 * recomputes independently for every row (groupKind, sessionComplete, and
 * computeGroupBlockedSignals' full-group re-read): without it, a `.map(
 * rowToApi)` over a milestone's staged-intent set re-reads every member of
 * a shared group once per member of that group (quadratic in group size —
 * see computeGroupBlockedSignals), and re-resolves the same session's
 * complete/kind state once per row that references it. Scoped to a single
 * request/list call — never held across requests, since sessionComplete and
 * groupKind can change between polls.
 */
interface RowToApiCache {
  sessionComplete: Map<string, boolean>;
  groupKind: Map<string, 'groom' | 'investigation' | 'other'>;
  groupBlockedSignals: Map<string, GroupBlockedSignals>;
  autoApproveVerdict: Map<string, AutoApproveVerdictApi | null>;
}

function createRowToApiCache(): RowToApiCache {
  return {
    sessionComplete: new Map(),
    groupKind: new Map(),
    groupBlockedSignals: new Map(),
    autoApproveVerdict: new Map(),
  };
}

function getSessionCompleteCached(
  sessionId: string,
  sessionManager: SessionManager | undefined,
  cache: RowToApiCache,
  groupId?: string | null,
): boolean {
  const key = `${sessionId}::${groupId ?? ''}`;
  const cached = cache.sessionComplete.get(key);
  if (cached !== undefined) return cached;
  const result = resolveSessionCompleteForDisplay(
    sessionId,
    sessionManager,
    groupId,
  );
  cache.sessionComplete.set(key, result);
  return result;
}

function getGroupKindCached(
  sessionId: string | null,
  cache: RowToApiCache,
): 'groom' | 'investigation' | 'other' {
  const key = sessionId ?? '';
  const cached = cache.groupKind.get(key);
  if (cached !== undefined) return cached;
  const result = computeGroupKind(sessionId);
  cache.groupKind.set(key, result);
  return result;
}

interface GroupBlockedSignals {
  blocked: boolean;
  blockedMemberCount: number;
  sessionIncomplete: boolean;
  /**
   * Retained for API compatibility with the decision surface's "blocked by
   * a sibling group" affordance. Session-completeness is now scoped to this
   * same group (see isSessionComplete's groupId param), so a blocked member
   * in a *different* group can never be the reason this group's session leg
   * reads incomplete — this always resolves null. Only turnInFlight (a
   * genuinely still-running session) can make `sessionIncomplete` true now,
   * and that has no other group to blame.
   */
  blockingGroupId: string | null;
  /** The blocked-member count of `blockingGroupId`, or null when that's null. */
  blockingGroupBlockedMemberCount: number | null;
}

/**
 * Mirrors commitGroupIntents' non-committability predicate for display: a
 * group is blocked when any member (any state, any visibility) sits in
 * needs_revision/pending_verification, or when any live member's owning
 * session hasn't gone complete (see isSessionComplete/
 * resolveSessionCompleteForDisplay), scoped to *this* group — a blocked
 * member the owning session left behind in a different group, or in a
 * terminal/archived session's history, never counts (see isSessionComplete).
 * Read every member via listStagedIntentsByGroup — the same unfiltered
 * source commitGroupIntents itself reads — never the decision-surface-
 * filtered listing, so a group whose only blocked member is hidden (a
 * live-session auto-rejected row) still reports blocked.
 */
function computeGroupBlockedSignals(
  groupId: string,
  sessionManager: SessionManager | undefined,
  cache?: RowToApiCache,
): GroupBlockedSignals {
  const cached = cache?.groupBlockedSignals.get(groupId);
  if (cached) return cached;
  const allMembers = listStagedIntentsByGroup(groupId);
  const blockedMemberCount = allMembers.filter(
    (r) => r.state === 'needs_revision' || r.state === 'pending_verification',
  ).length;
  const activeMembers = allMembers.filter((r) =>
    ACTIVE_STATES.includes(r.state),
  );
  const sessionIncomplete = activeMembers.some(
    (r) =>
      !!r.session_id &&
      !(cache
        ? getSessionCompleteCached(r.session_id, sessionManager, cache, groupId)
        : resolveSessionCompleteForDisplay(
            r.session_id,
            sessionManager,
            groupId,
          )),
  );
  const blockingGroupId: string | null = null;
  const blockingGroupBlockedMemberCount: number | null = null;
  const result: GroupBlockedSignals = {
    blocked: blockedMemberCount > 0 || sessionIncomplete,
    blockedMemberCount,
    sessionIncomplete,
    blockingGroupId,
    blockingGroupBlockedMemberCount,
  };
  cache?.groupBlockedSignals.set(groupId, result);
  return result;
}

/** Maps a test_request_runs row to the same shape testRequestLane.ts broadcasts over WS. */
function testRequestRunRowToApi(
  row: TestRequestRunRow,
): TestRequestRunStatusPayload {
  return {
    runId: row.id,
    projectId: row.project_id,
    contentHash: row.content_hash,
    status:
      row.state === 'running'
        ? 'running'
        : row.state === 'passed'
          ? 'passed'
          : 'failed-with-cause',
    output:
      row.state === 'failed' ? getTestRequestRunOutput(row.id) : undefined,
    sessionId: row.session_id,
    requestedAt: row.requested_at ?? undefined,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? undefined,
  };
}

function rowToApi(
  row: StagedIntentRow,
  cache: RowToApiCache = createRowToApiCache(),
): StagedIntent {
  const payload = JSON.parse(row.payload) as unknown;
  const capability =
    row.kind === 'session.requestCapability'
      ? (payload as Partial<CapabilityRequestPayload> | null)?.capability
      : undefined;
  return {
    id: row.id,
    kind: row.kind,
    payload,
    projectId: row.project_id,
    createdAt: row.created_at,
    sessionId: row.session_id,
    state: row.state,
    supersedes: row.supersedes,
    annotation: row.annotation
      ? (JSON.parse(row.annotation) as StagedIntent['annotation'])
      : null,
    groupId: row.group_id,
    milestone: row.milestone,
    decisionProposal: row.decision_proposal,
    investigation: row.investigation,
    groomProposal: row.groom_proposal
      ? (JSON.parse(row.groom_proposal) as GroomProposalFields)
      : null,
    advisory: row.advisory
      ? (JSON.parse(row.advisory) as StagedIntent['advisory'])
      : null,
    dispositionReason: row.disposition_reason,
    answer: row.answer ? (JSON.parse(row.answer) as StagedIntentAnswer) : null,
    // True only for a standalone planning.noOp staged by a standard/ops
    // session — the operator-approvable case the 2026-09-27 ruling requires
    // an explicit Approve/Reject for (see isOperatorNoOpCandidate). A
    // groom/design/split/docs informational no-op stays false, and the
    // frontend keeps rendering its existing Acknowledge-only affordance.
    noOpOperatorApprovable:
      row.kind === 'planning.noOp'
        ? isOperatorNoOpCandidate({
            kind: row.kind,
            groupId: row.group_id,
            sessionId: row.session_id,
          })
        : undefined,
    sessionComplete: row.session_id
      ? getSessionCompleteCached(
          row.session_id,
          stagedIntentSessionManager,
          cache,
          row.group_id,
        )
      : null,
    groupKind: getGroupKindCached(row.session_id, cache),
    autoApproveVerdict: autoApproveVerdictForRow(row, cache),
    confersFileMutation:
      typeof capability === 'string'
        ? bashCapabilityConfersFileMutation(capability)
        : undefined,
    confersPrivilegeEscalation:
      typeof capability === 'string'
        ? bashCapabilityConfersPrivilegeEscalation(capability)
        : undefined,
    confersNetworkMutation:
      typeof capability === 'string'
        ? bashCapabilityConfersNetworkMutation(capability)
        : undefined,
    ...(row.group_id
      ? (() => {
          const signals = computeGroupBlockedSignals(
            row.group_id!,
            stagedIntentSessionManager,
            cache,
          );
          return {
            groupBlocked: signals.blocked,
            groupBlockedMemberCount: signals.blockedMemberCount,
            groupSessionIncomplete: signals.sessionIncomplete,
            blockingGroupId: signals.blockingGroupId,
            blockingGroupBlockedMemberCount:
              signals.blockingGroupBlockedMemberCount,
          };
        })()
      : {
          groupBlocked: null,
          groupBlockedMemberCount: null,
          groupSessionIncomplete: null,
          blockingGroupId: null,
          blockingGroupBlockedMemberCount: null,
        }),
  };
}

/**
 * Kinds carry their target task at `payload.taskId`, except task.create — a
 * new task has no pre-existing id, so it dedups on title instead (see
 * extractTitleKey) — gate.accrete/seed.stage, whose source task lives at
 * `payload.sourceTask.id`, and gate.verify, which dedups on its gate item
 * (`payload.gateItemId`, no `taskId` field at all) via a `gate-item:<id>` key.
 */
function extractTaskId(kind: string, payload: unknown): string | null {
  if (kind === 'task.create' || kind === 'arch.createUnit') return null;
  if (kind === 'gate.accrete' || kind === 'seed.stage') {
    const sourceTaskId = (payload as { sourceTask?: { id?: unknown } } | null)
      ?.sourceTask?.id;
    return typeof sourceTaskId === 'string' ? sourceTaskId : null;
  }
  if (kind === 'arch.updateUnit' || kind === 'arch.supersedeUnit') {
    const unitId = (payload as { unitId?: unknown } | null)?.unitId;
    return typeof unitId === 'string' ? unitId : null;
  }
  if (kind === 'task.patchBodySection') {
    const p = payload as { taskId?: unknown; section?: unknown } | null;
    if (typeof p?.taskId !== 'string' || typeof p?.section !== 'string') {
      return null;
    }
    // Scoped to (taskId, section) rather than just taskId: two patches on
    // different sections of the same task must both stay active rather than
    // one superseding the other, while same-section patches still supersede
    // via the existing tombstone mechanism above.
    return `${p.taskId}::${p.section.trim()}`;
  }
  if (kind === 'gate.verify') {
    const long = payload as {
      origin?: unknown;
      testId?: unknown;
      project?: unknown;
    } | null;
    if (long?.origin === 'long-excused' && typeof long.testId === 'string') {
      return `long-excused:${String(long.project)}:${long.testId}`;
    }
    const gateItemId = (payload as { gateItemId?: unknown } | null)?.gateItemId;
    // Reuses the `gate-item:<id>` shape already established elsewhere for a
    // gate-verify session's own task_id sentinel (gateItemVerifier.ts,
    // sessionPredicates.ts, milestoneResolver.ts) — same identity, applied
    // here as the staged-intent dedup key so a second gate.verify for the
    // same item supersedes the first instead of accumulating alongside it.
    return typeof gateItemId === 'string' ? `gate-item:${gateItemId}` : null;
  }
  if (kind === 'planning.noOp') {
    const p = payload as Partial<NoOpPayload> | null;
    if (typeof p?.taskId !== 'string') return null;
    // One kind, N instances (decision 2): a `skippedKind`-carrying noOp
    // dedups on (taskId, skippedKind) rather than bare taskId — mirroring
    // task.patchBodySection's compound key above — so a pass staging a noOp
    // for `task.create` and another for `architecture` are two independent
    // standing markers, neither superseding the other. A whole-turn noOp
    // (no skippedKind) keeps the plain taskId dedup slot, unchanged.
    return p.skippedKind ? `${p.taskId}::noop:${p.skippedKind}` : p.taskId;
  }
  const taskId = (payload as { taskId?: unknown } | null)?.taskId;
  return typeof taskId === 'string' ? taskId : null;
}

/**
 * task.create/arch.createUnit's dedup identity: a not-yet-created task has no
 * id, but within one session a re-stage of the same proposed task is
 * identifiable by its (normalized) title — see
 * findActiveStagedIntentByTitleForSession. Narrower than decision.pickOne's
 * per-session rule, which would wrongly collapse distinct same-session tasks
 * that just happen to share no title.
 */
function extractTitleKey(kind: string, payload: unknown): string | null {
  if (kind !== 'task.create' && kind !== 'arch.createUnit') return null;
  const title = (payload as { title?: unknown } | null)?.title;
  if (typeof title !== 'string') return null;
  const normalized = title.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

/**
 * decision.pickOne's dedup identity: a question carries no taskId, so — like
 * task.create's title-keying above — it dedups on its own content within the
 * session, here the full normalized prompt rather than a truncation, so that
 * two distinct questions sharing a prefix never collide. A reworded question
 * is not caught by this key and instead relies on the caller passing
 * `explicitSupersedes` to retire its prior draft, the same escape a retitled
 * task.create uses.
 */
function extractPromptKey(kind: string, payload: unknown): string | null {
  if (kind !== 'decision.pickOne') return null;
  const prompt = (payload as { prompt?: unknown } | null)?.prompt;
  if (typeof prompt !== 'string') return null;
  const normalized = prompt.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

type CreateTaskPayload = CreateTaskCommandFields;
interface SetStatusPayload {
  taskId: string;
  status: TaskStatus;
  /** The /groom skill's size_check / type_check disposition — see groomGate.ts. */
  groomingGate?: GroomingGateEntry;
}
interface SetDependsOnPayload {
  taskId: string;
  dependsOn: string[];
}
interface UpdateBodyPayload {
  taskId: string;
  sections: TaskBodySections;
}
type PatchBodySectionPayload = {
  taskId: string;
  section: string;
} & PatchBodySectionOperation;
interface SetPropertiesPayload {
  taskId: string;
  patch: TaskPropertiesPatch;
}
interface SetTypePayload {
  taskId: string;
  type: TaskType;
}
interface ArchivePayload {
  taskId: string;
}
interface MoveTaskPayload {
  taskId: string;
  content: MoveTaskContent;
  sourceMilestone: MoveTaskMilestoneRef;
  targetMilestone: MoveTaskTargetMilestone;
  originalDisposition: 'archive' | 'defer';
}
interface GateAccretePayload {
  sourceTask: GateContributionSourceTask;
  items: GateContributionItemInput[];
  classification: GateContributionDecision;
  /** Required (and validated non-empty) when classification is 'none'/'n/a'. */
  reason?: string;
}
interface SeedStagePayload {
  sourceTask: SeedContributionSourceTask;
  seeds: SeedContributionItemInput[];
  decision: SeedContributionDecision;
}
interface JournalSetStatePayload {
  taskId: string;
  state: OpsState;
  fields?: Parameters<typeof setEntryState>[2];
  /**
   * Required on the Operational completing intent (target state
   * "applied-pending-confirm", every task Type except 🔎 Investigation —
   * see opsCompletionRequiresReconciliation): the orchestrator evaluates it
   * once this intent applies (applyIntent's 'journal.setState' case) and
   * advances or interrupts accordingly. Absent on every other
   * journal.setState target.
   */
  reconciliation?: OpsReconciliationAssertion;
  /**
   * Alternative to `reconciliation` on a non-Investigation -> "resolved"
   * from any state other than applied-pending-confirm: a non-empty reason
   * naming why no change was needed.
   */
  noChangeReason?: string;
  /**
   * Required on a transition to "blocked" staged by an ops session that has
   * never staged a session.requestCapability intent — a substantive
   * attestation naming why no capability request could unblock the task
   * (a design decision, a change ops must not make itself, an external
   * dependency with no sanctioned request path). See
   * assertOpsBlockedClosureRequestedCapability. Absent on every other
   * journal.setState target, and unread when the session did request a
   * capability.
   */
  standDownReason?: string;
}
/**
 * Payload for the gate.verify staged intent — a gate-verify session's
 * reported finding for the single gate item it was dispatched to verify,
 * staged for operator disposition rather than written straight to
 * gate_item_event. See mcp/tools/verdictTools.ts and
 * AgentSession.recordGateVerifyDisposition.
 */
interface GateVerifyIntentPayload {
  gateItemId: string;
  /**
   * Absent for a mirror intent (`origin: 'mirror'`) — a Human-Observation
   * item has no verifier to propose a disposition, so the operator supplies
   * one at apply time instead (see applyIntent's gate.verify case and POST
   * /staged-intents/:id/apply's `mirrorDisposition` body field). Always
   * present for a normal verifier-originated report.
   */
  disposition?:
    | 'pass'
    | 'fail'
    | 'needs-setup'
    | 'deferred'
    | 'not-yet-triggerable';
  evidence?: unknown;
  reclassify?: { to: GateItemClassification; reason: string };
  /**
   * A failing verify session's proposed follow-up fix task title/summary —
   * see gateVerifyProposedFixSchema in mcp/tools/schemas.ts. Absent for a
   * mirror intent, same as `disposition` above (no verify session runs on
   * that path). Threaded verbatim into the `GateVerificationResult` passed
   * to `routeVerificationResult` at apply time.
   */
  proposedFix?: GateVerifyProposedFix;
  /**
   * Marks a reconciler-originated stand-in the operator sees on the
   * decision surface instead of dispatching a real verify session (see
   * gateReconciler.reconcileHumanObservationMirrors). `'mirror'` is a
   * runnable Human-Observation gate_item that no headless session can
   * verify — reuses gate.verify's kind/shape and disposition-routing path
   * rather than inventing a new kind, since the only real difference is
   * *who* supplies the disposition and *when*. `'consent'` is a
   * Prod-Mutating gate_item held at pending-approval — it carries no
   * disposition at all (the pass is already recorded; the operator
   * approves or rejects the hold itself via the dedicated gate
   * approve/reject endpoints, not this intent's generic apply path).
   * `'unresolved-source'` is a gate_item whose source's merge_commit could
   * not be resolved after gateMergeConsumer.ts's catchUpMergeCommits
   * escalation ceiling — staged regardless of the item's own state (it may
   * still be `open`, never having reached `runnable`), carrying a static
   * `evidence` string naming why (dropped webhook vs. a cross-milestone
   * rehome) for the operator to act on. Absent for a genuine
   * verifier-originated report. `'reclassify'` is the session-free
   * classification decision split off an auto-committed needs-setup verdict
   * (see commitGateVerifyAutoCommit): it carries `reclassify` and no
   * disposition, and its approval only calls proposeGateItemReclassification.
   */
  origin?:
    | 'mirror'
    | 'consent'
    | 'unresolved-source'
    | 'reclassify'
    | 'long-excused';
  /**
   * `origin: 'long-excused'` only: the test that has stayed breadth-excused,
   * and the excused_at of its episode's first excusal (the episode identity —
   * a dismissal is terminal for that episode). Such an intent carries no
   * `gateItemId` and is acknowledge-only on apply/dismiss.
   */
  testId?: string;
  project?: string;
  episodeStart?: number;
}
/**
 * Payload for the notion.pageEdit staged intent — the Notion
 * source-of-truth-page twin of the task.* board-write kinds above. Each
 * content_updates entry is a find/replace pair applied against the page's
 * current full body at apply time; see NotionClient.applyPageEdit for the
 * stale-base (old_str no longer matches) rejection behaviour.
 */
interface NotionPageEditPayload {
  /**
   * A bare Notion page uuid or a `notion:<uuid>`-prefixed task id — either
   * form is accepted; NotionClient.applyPageEdit normalizes it before use.
   */
  page_id: string;
  content_updates: { old_str: string; new_str: string }[];
}
/**
 * How a dispatched session expresses a capability request: the exact
 * tool/command or read it wants — a Bash command prefix, a named MCP write
 * verb, or the one grantable own-record read
 * (`read:session-record:<targetSessionId>`, see
 * `session/orchestrator-config.ts#sessionRecordReadCapability`) — never a
 * category, the plan it intends to use it for, and the evidence behind the
 * request. The target session (whose grant this becomes, once approved) is
 * always this intent's own session_id (set by the staging auth context),
 * never a payload field — a session cannot request a grant onto another
 * session, even for a read whose target-session-id parameter names a
 * different session's records.
 */
interface CapabilityRequestPayload {
  capability: string;
  plan: string;
  evidence: string;
}

/**
 * Payload for the completeness.disposition staged intent — the operator-
 * approvable twin of the durable completeness_disposition write (see
 * mcp/tools/completenessTools.ts / routes/design.ts, and
 * db/queries.ts's buildCompletenessDispositionRow). `rowId` names the
 * already-durably-written completeness_disposition row this intent's
 * approval/rejection advances — the write happens immediately at critic
 * time (disposition-don't-drop), independent of and before this intent is
 * ever disposed of.
 */
export interface CompletenessDispositionIntentPayload {
  taskId: string;
  rowId: number;
  project: string | null;
  milestone: string | null;
  probed: CompletenessProbedGapClass[];
  questions: CompletenessDispositionQuestion[];
  runAt: string;
}

/** The kind/topic/regions/status envelope shared by all three arch.* kinds. */
interface ArchUnitMetadataPayload {
  kind: ArchUnitKind;
  topic: string;
  regions: string[];
  status?: ArchUnitStatus;
}
interface ArchCreateUnitPayload {
  title: string;
  metadata: ArchUnitMetadataPayload;
  body: string;
}
interface ArchUpdateUnitPayload {
  unitId: string;
  /** The unit's version this edit was composed against — optimistic concurrency. */
  baseVersion: number;
  title?: string;
  metadata?: Partial<ArchUnitMetadataPayload>;
  body?: string;
}
interface ArchSupersedeUnitPayload {
  unitId: string;
  /** The unit's version this supersede was composed against — optimistic concurrency. */
  baseVersion: number;
  replacement: ArchCreateUnitPayload;
}

function toNewArchUnitFields(
  payload: ArchCreateUnitPayload,
  projectId: string,
): NewArchUnitCommandFields {
  return {
    project: projectId,
    title: payload.title,
    kind: payload.metadata.kind,
    topic: payload.metadata.topic,
    regions: payload.metadata.regions,
    status: payload.metadata.status,
    body: payload.body,
  };
}

const ARCH_INTENT_KINDS = new Set([
  'arch.createUnit',
  'arch.updateUnit',
  'arch.supersedeUnit',
]);

class ArchStoreNotAdoptedError extends Error {
  constructor(
    public readonly projectId: string,
    kind: string,
  ) {
    super(
      `[stagedIntents] ${kind} rejected: project "${projectId}" has not adopted the architecture store ` +
        `(archStoreAdopted = false), so its sessions read architecture from Notion and would never see this unit. ` +
        `Surface the decision to the operator; the project must be migrated (units staged, then PATCH /api/projects/:id archStoreAdopted:true) before arch.* writes are accepted.`,
    );
    this.name = 'ArchStoreNotAdoptedError';
  }
}

// Operator-staged intents (no sessionId) are exempt so the migration path works.
function assertArchStoreAdopted(
  kind: string,
  projectId: string,
  sessionId: string | null | undefined,
): void {
  if (!ARCH_INTENT_KINDS.has(kind) || !sessionId) return;
  if (getProjectRowById(projectId)?.arch_store_adopted === 1) return;
  throw new ArchStoreNotAdoptedError(projectId, kind);
}

class ArchUnitPayloadValidationError extends Error {
  constructor(kind: string, reason: string) {
    super(`[stagedIntents] ${kind} rejected: ${reason}`);
    this.name = 'ArchUnitPayloadValidationError';
  }
}

const ARCH_UPDATE_UNIT_KEYS = [
  'unitId',
  'baseVersion',
  'title',
  'metadata',
  'body',
];
const ARCH_SUPERSEDE_UNIT_KEYS = ['unitId', 'baseVersion', 'replacement'];
const ARCH_UPDATE_METADATA_KEYS = ['kind', 'topic', 'regions', 'status'];

function validateArchUnitTargetPayload(
  kind: string,
  payload: unknown,
  acceptedKeys: string[],
): Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null) {
    throw new ArchUnitPayloadValidationError(kind, 'payload must be an object');
  }
  const p = payload as Record<string, unknown>;
  if (typeof p.unitId !== 'string' || !p.unitId.trim()) {
    throw new ArchUnitPayloadValidationError(
      kind,
      'payload.unitId must be a non-empty string',
    );
  }
  if (!Number.isInteger(p.baseVersion)) {
    throw new ArchUnitPayloadValidationError(
      kind,
      'payload.baseVersion must be an integer',
    );
  }
  for (const key of Object.keys(p)) {
    if (!acceptedKeys.includes(key)) {
      throw new ArchUnitPayloadValidationError(
        kind,
        `unknown payload key "${key}"; accepted top-level keys are ${acceptedKeys.join(', ')}`,
      );
    }
  }
  return p;
}

function validateArchUpdateUnitPayload(payload: unknown): void {
  const kind = 'arch.updateUnit';
  const p = validateArchUnitTargetPayload(kind, payload, ARCH_UPDATE_UNIT_KEYS);
  let metadataHasField = false;
  if (p.metadata !== undefined) {
    if (typeof p.metadata !== 'object' || p.metadata === null) {
      throw new ArchUnitPayloadValidationError(
        kind,
        'payload.metadata must be an object with optional kind, topic, regions, status',
      );
    }
    const m = p.metadata as Record<string, unknown>;
    for (const key of Object.keys(m)) {
      if (!ARCH_UPDATE_METADATA_KEYS.includes(key)) {
        throw new ArchUnitPayloadValidationError(
          kind,
          `unknown metadata key "${key}"; accepted metadata keys are ${ARCH_UPDATE_METADATA_KEYS.join(', ')}`,
        );
      }
    }
    metadataHasField = ARCH_UPDATE_METADATA_KEYS.some(
      (key) => m[key] !== undefined,
    );
  }
  if (p.title === undefined && p.body === undefined && !metadataHasField) {
    throw new ArchUnitPayloadValidationError(
      kind,
      'payload carries no field to change; supply at least one of title, body, or metadata.{kind,topic,regions,status} at the top level',
    );
  }
}

function validateArchSupersedeUnitPayload(payload: unknown): void {
  validateArchUnitTargetPayload(
    'arch.supersedeUnit',
    payload,
    ARCH_SUPERSEDE_UNIT_KEYS,
  );
}

function toArchUnitUpdateFields(
  payload: ArchUpdateUnitPayload,
): ArchUnitUpdateFields {
  return {
    title: payload.title,
    kind: payload.metadata?.kind,
    topic: payload.metadata?.topic,
    regions: payload.metadata?.regions,
    status: payload.metadata?.status,
    body: payload.body,
  };
}

/**
 * Locks the capability vocabulary at stage time (see the design task "Lock
 * the capability vocabulary for dispatched planning sessions" and its
 * follow-up "Capability request vocabulary is closed to tool-shaped,
 * session-record-read, and audit-log-read shapes"): a
 * session.requestCapability's `capability` must be tool-shaped
 * (`isToolShapedCapability` — `Bash(...)`/`mcp__...`), the registered
 * own-record-read prefix (`parseSessionRecordReadCapability` —
 * `read:session-record:<id>`), the registered audit-log-read prefix
 * (`parseAuditLogReadCapability` — `read:audit-log:<projectId>`), or the
 * registered session-events-read prefix (`parseSessionEventsReadCapability`
 * — `read:session-events:<projectId>`), since those are the only shapes
 * that ever actually widen a session's access. A
 * non-conforming string (e.g. "banana") is rejected here, before the row
 * ever reaches `staged`, rather than being durably granted and silently
 * never taking effect. A shape-non-conforming string that is ALSO
 * `isGrantable`-denylisted (e.g. `Edit`, which is bare — never tool-shaped —
 * and matches `/^Edit$/i`) is rejected as `CapabilityRequestDeniedError`
 * instead, below, so the session is told it is refused on policy grounds
 * rather than told it misspelled the request. `isGrantable` otherwise stays
 * a grant/approval-time check for well-formed-but-denylisted requests (e.g.
 * `mcp__github__resolve_review_thread`, which is tool-shaped and so reaches
 * `staged` normally — the denylist only blocks its eventual grant).
 */
class CapabilityRequestValidationError extends Error {
  constructor(capability: string) {
    super(
      `[stagedIntents] session.requestCapability rejected: "${capability}" is not a ` +
        (capability.startsWith('Bash(')
          ? 'well-formed Bash capability — expected "Bash(<prefix>:*)" or ' +
            '"Bash(<exact command>)" with a non-empty body and balanced parentheses; otherwise a ' +
            'supported capability shape'
          : 'supported capability shape') +
        ' — expected a tool-shaped capability ' +
        '("Bash(...)" or "mcp__...") or "read:session-record:<id>" or ' +
        '"read:audit-log:<projectId>" or "read:session-events:<projectId>"',
    );
    this.name = 'CapabilityRequestValidationError';
  }
}

/**
 * Sibling of CapabilityRequestValidationError for the case that error's own
 * doc comment carves out: a `capability` string that fails the tool-shape
 * check for the same reason a bare built-in tool name always will (`Edit`,
 * `Write`, `NotebookEdit`, `MultiEdit` are never `Bash(...)`/`mcp__...`), but
 * IS recognized by `isGrantable`'s denylist. Distinguished from
 * CapabilityRequestValidationError by `.name` (and by class identity via
 * `instanceof`) rather than by message text, so a caller can tell "this
 * capability is denied by policy" apart from "this string isn't a supported
 * capability shape at all" without parsing prose.
 */
class CapabilityRequestDeniedError extends Error {
  constructor(public readonly capability: string) {
    super(
      `[stagedIntents] session.requestCapability rejected: "${capability}" is denied — ` +
        'this capability can never be granted to a dispatched session. Stage the ' +
        'underlying change as a task instead, or request a specific, narrower capability.',
    );
    this.name = 'CapabilityRequestDeniedError';
  }
}

class CapabilityRequestTestRunnerError extends Error {
  constructor(public readonly capability: string) {
    super(
      `[stagedIntents] session.requestCapability rejected: "${capability}" runs tests — ` +
        'tests run only via mcp__orchestrator__test_request, never a Bash grant. ' +
        'If test_request is rejected because the project has no test: commands, ' +
        'stop and report that; do not request Bash access to run tests.',
    );
    this.name = 'CapabilityRequestTestRunnerError';
  }
}

/**
 * Records a refused `session.requestCapability` so the demand it represents
 * — a session reaching for a capability the orchestrator does not offer — is
 * queryable instead of surviving only in the requesting session's own
 * transcript. `gate` distinguishes the refusal sites that share this event
 * type: 'vocabulary' is validateCapabilityRequestPayload's stage-time shape
 * check below (a missing-tool demand signal), while 'denylist' covers both
 * validateCapabilityRequestPayload's stage-time policy check (a
 * shape-non-conforming AND denylisted request, e.g. `Write`) and
 * isGrantable's grant-time policy check in resumeCapabilityRequester (a
 * well-formed request denied on policy grounds at approval) — conflating
 * 'vocabulary' with either would make the demand signal unreadable.
 * `capability` is stored exactly as received, unnormalized, so a malformed
 * request and a coherent-but-unsupported one both stay verbatim-recoverable.
 * `projectId` is required (never resolved after the fact) so the row is
 * never dropped into the unattributed rows that `auditLog.query`'s project
 * scoping can't see.
 */
function recordCapabilityRequestRefusal(
  capability: unknown,
  projectId: string,
  sessionId: string | null | undefined,
  gate: 'vocabulary' | 'denylist' | 'test-runner',
): void {
  recordEvent({
    event_type: 'capability_request_refused',
    actor_type: 'ai',
    actor_id: sessionId ?? null,
    project_id: projectId,
    task_id: null,
    payload: { capability, gate },
  });
}

function validateCapabilityRequestPayload(
  payload: unknown,
  projectId: string,
  sessionId?: string | null,
): asserts payload is CapabilityRequestPayload {
  const p = payload as Partial<CapabilityRequestPayload> | null;
  const capability = p?.capability;
  if (typeof capability !== 'string') {
    recordCapabilityRequestRefusal(
      capability,
      projectId,
      sessionId,
      'vocabulary',
    );
    throw new CapabilityRequestValidationError(String(capability));
  }
  if (
    !isToolShapedCapability(capability) &&
    parseSessionRecordReadCapability(capability) === null &&
    parseAuditLogReadCapability(capability) === null &&
    parseSessionEventsReadCapability(capability) === null &&
    parsePathReadCapability(capability) === null
  ) {
    if (!isGrantable(capability)) {
      recordCapabilityRequestRefusal(
        capability,
        projectId,
        sessionId,
        'denylist',
      );
      throw new CapabilityRequestDeniedError(capability);
    }
    recordCapabilityRequestRefusal(
      capability,
      projectId,
      sessionId,
      'vocabulary',
    );
    throw new CapabilityRequestValidationError(capability);
  }
  const project = getProjectById(projectId);
  const requestedPath = parsePathReadCapability(capability);
  if (
    requestedPath !== null &&
    refusePathReadCapability(
      requestedPath,
      project?.projectDir,
      path.join(
        process.env.MCP_CONFIG_DIR || getDataDir(),
        'session-mcp-configs',
      ),
    ) !== null
  ) {
    recordCapabilityRequestRefusal(
      capability,
      projectId,
      sessionId,
      'vocabulary',
    );
    throw new CapabilityRequestValidationError(capability);
  }
  const testCommands = project
    ? (loadOrchestratorConfig(project.projectDir).test ?? [])
    : [];
  if (isTestRunnerCapability(capability, testCommands)) {
    recordCapabilityRequestRefusal(
      capability,
      projectId,
      sessionId,
      'test-runner',
    );
    throw new CapabilityRequestTestRunnerError(capability);
  }
}

/**
 * Payload for the `planning.noOp` staged intent — a dispatched planning
 * session's deliberate declaration that it reached terminal with nothing to
 * change, distinct from a silent park. Rendered on the decision surface as
 * informational/auditable and requires no operator disposition (see
 * StagedIntentPanel.tsx's NoOpHeadline) — its purpose is to make a
 * legitimate empty run visible to the operator, not to gate anything.
 */
interface NoOpPayload {
  taskId: string;
  reason: string;
  /**
   * The staged-intent kind this pass produced nothing of. Absent = the
   * existing whole-turn no-op semantics, unchanged. When present, this is
   * not merely informational — see EXPECTED_TERMINAL_KINDS_BY_WORKFLOW and
   * assertExpectedTerminalKinds below: a workflow's closing-synthesis write
   * cannot stage without either an intent of the expected kind, or a noOp
   * naming it. That is a deliberate widening of "requires no operator
   * disposition" (still true — this marker is never itself dispositioned),
   * NOT a numeric gate on count/content — it gates only on the presence of
   * a statement, the same class of check assertCompletenessApproval already
   * performs on this same closing-synthesis write.
   */
  skippedKind?: string;
  /** Full SHA of the base-branch commit that delivered this task's work. */
  satisfiedByCommit?: string;
  /** Required on a groom whole-turn no-op: closed code + server-verified ref. */
  blocker?: { code: string; ref: string };
}

/**
 * The no-op-as-escape-hatch guard: a bare `{}` or an empty reason would let
 * a session declare "nothing to do" without ever having to say why, which
 * defeats the point of the marker (the operator sees it and can judge
 * whether the reasoning holds up).
 */
class NoOpValidationError extends Error {
  constructor(reason: string) {
    super(`[stagedIntents] planning.noOp rejected: ${reason}`);
    this.name = 'NoOpValidationError';
  }
}

function validateNoOpPayload(payload: unknown): asserts payload is NoOpPayload {
  const p = payload as Partial<NoOpPayload> | null;
  if (typeof p?.taskId !== 'string' || !p.taskId.trim()) {
    throw new NoOpValidationError('payload.taskId is required');
  }
  if (typeof p?.reason !== 'string' || !p.reason.trim()) {
    throw new NoOpValidationError(
      'payload.reason is required — a one-line why-nothing-to-change explanation',
    );
  }
  if (p?.skippedKind !== undefined && !p.skippedKind.trim()) {
    throw new NoOpValidationError(
      'payload.skippedKind, when present, must be a non-empty staged-intent kind',
    );
  }
  if (
    p?.satisfiedByCommit !== undefined &&
    !/^[0-9a-f]{40}$/.test(p.satisfiedByCommit)
  ) {
    throw new NoOpValidationError(
      'payload.satisfiedByCommit, when present, must be a full 40-character lowercase hex SHA',
    );
  }
}

/**
 * Stage-time check that a noOp's satisfiedByCommit is actually on the base
 * branch the staging session's PR targets (else the project's configured base
 * branch). Only applies to operator-concluded sessions, whose noOp the
 * operator approves; async because it spawns git, so the staging transport
 * awaits it before stageIntent.
 */
export async function assertNoOpSatisfiedByCommit(
  payload: unknown,
  projectId: string,
  sessionId: string,
): Promise<void> {
  const commit = (payload as Partial<NoOpPayload> | null)?.satisfiedByCommit;
  if (commit === undefined) return;
  validateNoOpPayload(payload);
  if (!isOperatorNoOpCandidate({ kind: 'planning.noOp', sessionId })) return;
  const failure = await commitNotOnBaseReason(commit, projectId, sessionId);
  if (failure) throw new NoOpValidationError(failure);
}

async function commitNotOnBaseReason(
  commit: string,
  projectId: string,
  sessionId: string,
): Promise<string | null> {
  const project = getProjectById(projectId);
  const base =
    getPRBySessionId(sessionId)?.base_branch ?? project?.baseBranch ?? 'dev';
  const ancestry = await probeGitAncestry(
    project?.projectDir,
    commit,
    `origin/${base}`,
  );
  if (ancestry === true) return null;
  return ancestry === false
    ? `commit is not on origin/${base}`
    : 'commit unknown to the project checkout — fetch and re-stage';
}

const NOOP_BLOCKER_CODES = [
  'upstream-not-done',
  'superseded',
  'already-satisfied',
  'capability-pending',
] as const;
type NoOpBlockerCode = (typeof NOOP_BLOCKER_CODES)[number];

const NOOP_BLOCKER_GUARD_ID = 'noop-blocker';
const UPSTREAM_BLOCKING_TYPE_TOKENS = ['Design', 'Investigation', 'Planning'];

function isGroomWholeTurnNoOp(
  payload: unknown,
  sessionId: string | null | undefined,
): sessionId is string {
  if (!sessionId) return false;
  if ((payload as Partial<NoOpPayload> | null)?.skippedKind !== undefined) {
    return false;
  }
  const session = getSession(sessionId);
  return session?.session_type === 'groom';
}

function readNoOpBlocker(
  payload: unknown,
): { code: NoOpBlockerCode; ref: string } | string {
  const blocker = (payload as Partial<NoOpPayload> | null)?.blocker;
  if (!blocker || typeof blocker !== 'object') {
    return `a groom whole-turn planning.noOp requires blocker {code, ref}; code is one of: ${NOOP_BLOCKER_CODES.join(', ')}`;
  }
  const { code, ref } = blocker as { code?: unknown; ref?: unknown };
  if (
    typeof code !== 'string' ||
    !(NOOP_BLOCKER_CODES as readonly string[]).includes(code)
  ) {
    return `blocker.code ${JSON.stringify(code)} is not a known code; use one of: ${NOOP_BLOCKER_CODES.join(', ')}`;
  }
  if (typeof ref !== 'string' || !ref.trim()) {
    return `blocker.ref is required for code "${code}"`;
  }
  return { code: code as NoOpBlockerCode, ref: ref.trim() };
}

function upstreamNotDoneFailure(taskId: string, ref: string): string | null {
  const refId = normalizeBoardId(ref);
  const board = getAllBoardCacheTasks();
  const bound = board.find(
    (t) => normalizeBoardId(t.id) === normalizeBoardId(taskId),
  );
  if (!bound?.dependsOn.some((d) => normalizeBoardId(d) === refId)) {
    return `ref ${ref} is not a declared Depends-On of task ${taskId}`;
  }
  const type = getCachedType(ref);
  if (!type || !UPSTREAM_BLOCKING_TYPE_TOKENS.some((t) => type.includes(t))) {
    return `ref ${ref} is not a Design, Investigation or Planning task (type: ${type ?? 'unknown'})`;
  }
  const status =
    board.find((t) => normalizeBoardId(t.id) === refId)?.status ??
    getCachedStatus(ref);
  if (!status) return `status of ${ref} is unknown`;
  if (status.includes('Done')) return `upstream ${ref} is already Done`;
  return null;
}

/**
 * Stage-time guard for a groom session's whole-turn planning.noOp (no
 * skippedKind): the payload must carry a closed-set blocker code whose ref the
 * server re-checks live. Async because two codes hit git / the task backend.
 */
export async function assertGroomNoOpBlocker(
  payload: unknown,
  projectId: string,
  sessionId: string | null | undefined,
): Promise<void> {
  if (!isGroomWholeTurnNoOp(payload, sessionId)) return;
  const taskId = (payload as Partial<NoOpPayload> | null)?.taskId ?? null;
  const reject = (evidence: string): never =>
    rejectStageGuard({
      guardId: NOOP_BLOCKER_GUARD_ID,
      evidence,
      sessionId,
      taskId,
      projectId,
      intentKind: 'planning.noOp',
    });
  const blocker = readNoOpBlocker(payload);
  if (typeof blocker === 'string') return reject(blocker);
  const { code, ref } = blocker;
  let failure: string | null = null;
  switch (code) {
    case 'upstream-not-done':
      failure = upstreamNotDoneFailure(taskId ?? '', ref);
      break;
    case 'superseded':
      try {
        await assertTaskIdResolves(
          normalizeOrRejectTaskId(ref, 'blocker.ref'),
          projectId,
        );
      } catch {
        failure = `ref ${ref} does not resolve to an existing task`;
      }
      break;
    case 'already-satisfied':
      failure = /^[0-9a-f]{40}$/.test(ref)
        ? await commitNotOnBaseReason(ref, projectId, sessionId)
        : 'ref must be a full 40-character lowercase hex SHA';
      break;
    case 'capability-pending': {
      const row = getStagedIntentRow(ref);
      if (
        !row ||
        row.session_id !== sessionId ||
        row.kind !== 'session.requestCapability'
      ) {
        failure = `ref ${ref} is not a session.requestCapability intent staged by this session`;
      }
      break;
    }
  }
  if (failure) reject(`blocker ${code}: ${failure}`);
}

/**
 * Validates a decision.pickOne payload/staging request — throws
 * DecisionPickOneValidationError on the first violation. A question-intent
 * writes no task store, so it must carry its own substantive justification
 * (decisionProposal) and per-option descriptions rather than leaning on a
 * task-store diff for context; it also cannot belong to a group, since a
 * group is a structural-change unit and this stages no write at all.
 */
class DecisionPickOneValidationError extends Error {
  constructor(reason: string) {
    super(`[stagedIntents] decision.pickOne rejected: ${reason}`);
    this.name = 'DecisionPickOneValidationError';
  }
}

/**
 * Mechanical backstop for the prose-only "Decision output shape" design-
 * procedure rule (procedureCore.ts's "one thesis per paragraph"): a field
 * over the operator-configured threshold with zero `\n\n` breaks is an
 * unbroken wall of text a Design session failed to structure, regardless of
 * what the procedure asked for. Short fields are exempt — a single
 * paragraph under the threshold is legitimately prose, not a wall.
 */
function assertParagraphBreaksIfLong(fieldLabel: string, value: string): void {
  const threshold = runtimeSettings.decision_pick_one_paragraph_threshold;
  if (value.length > threshold && !value.includes('\n\n')) {
    throw new DecisionPickOneValidationError(
      `${fieldLabel} is ${value.length} characters with no paragraph breaks — ` +
        `text over ${threshold} characters must be split into multiple ` +
        'paragraphs separated by a blank line (\\n\\n)',
    );
  }
}

function validateDecisionPickOnePayload(
  payload: unknown,
  groupId: string | null | undefined,
  decisionProposal: string | null | undefined,
  investigation: string | null | undefined,
): asserts payload is DecisionPickOnePayload {
  if (groupId) {
    throw new DecisionPickOneValidationError(
      'a decision.pickOne question cannot belong to a group — it stages no concrete write',
    );
  }
  if (!decisionProposal?.trim()) {
    throw new DecisionPickOneValidationError(
      'a substantive decisionProposal (why this fork needs an operator decision) is required',
    );
  }
  assertParagraphBreaksIfLong('decisionProposal', decisionProposal);
  if (investigation?.trim()) {
    assertParagraphBreaksIfLong('investigation', investigation);
  }
  const p = payload as Partial<DecisionPickOnePayload> | null;
  if (!p || typeof p.prompt !== 'string' || !p.prompt.trim()) {
    throw new DecisionPickOneValidationError('payload.prompt is required');
  }
  if (!Array.isArray(p.options) || p.options.length < 1) {
    throw new DecisionPickOneValidationError(
      'payload.options must list at least one candidate option',
    );
  }
  for (const opt of p.options) {
    if (!opt || typeof opt.label !== 'string' || !opt.label.trim()) {
      throw new DecisionPickOneValidationError(
        'every option requires a non-empty label',
      );
    }
    if (typeof opt.description !== 'string' || !opt.description.trim()) {
      throw new DecisionPickOneValidationError(
        `option "${opt.label}" requires a substantive description`,
      );
    }
    assertParagraphBreaksIfLong(
      `option "${opt.label}" description`,
      opt.description,
    );
  }
  if (typeof p.allowFreeForm !== 'boolean') {
    throw new DecisionPickOneValidationError(
      'payload.allowFreeForm must be a boolean',
    );
  }
}

const HANDOFF_ACTOR =
  '(?:operator|human|user|implementer|implementing (?:session|agent)|coding (?:session|agent)|implementation (?:session|agent))';
const HANDOFF_ACTION =
  '(?:measure[sd]?|measuring|investigate[sd]?|investigating|profile[sd]?|profiling|benchmark(?:s|ed|ing)?|query|queries|queried|count[s]?|counted|determine[sd]?|collect[s]?|collected|check[s]?|checked|verif(?:y|ies|ied)|run[s]?|ran|look[s]? up|find[s]? out)';
const MEASUREMENT_HANDOFF_RE = new RegExp(
  `\\b${HANDOFF_ACTOR}\\b[^.\\n]{0,40}?\\b${HANDOFF_ACTION}\\b`,
  'i',
);

/**
 * Measurement-handoff stage guard: on a project that declares `readonly_query`,
 * a decision.pickOne option assigning a measurement/investigation to the
 * operator or implementer is rejected — the session can run the declared read
 * itself. Bypassed by `payload.failedRead` citing a failed read (a
 * `capabilityIntentId` or an `error`).
 */
function assertNoMeasurementHandoff(
  payload: unknown,
  projectId: string,
  sessionId: string | null | undefined,
): void {
  const p = payload as {
    options?: { label?: string; description?: string }[];
    failedRead?: { capabilityIntentId?: unknown; error?: unknown };
  };
  const cited = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
  if (cited(p.failedRead?.capabilityIntentId) || cited(p.failedRead?.error)) {
    return;
  }
  const prefix = getReadonlyQueryPrefix(projectId);
  if (!prefix) return;
  for (const opt of p.options ?? []) {
    const text = `${opt.label ?? ''}. ${opt.description ?? ''}`;
    if (MEASUREMENT_HANDOFF_RE.test(text)) {
      rejectStageGuard({
        guardId: 'measurement-handoff',
        evidence:
          `option "${opt.label}" hands a measurement or investigation to the operator or implementer, ` +
          `but this project declares a read-only query (Bash(${prefix}:*)). Request that capability via ` +
          'session.requestCapability and run the read yourself; if the read was attempted and failed, ' +
          'cite it in payload.failedRead ({capabilityIntentId} or {error}).',
        sessionId: sessionId ?? null,
        taskId: null,
        projectId,
        intentKind: 'decision.pickOne',
      });
    }
  }
}

/** Matches a full, unhyphenated-or-hyphenated v4-shaped uuid — the shape `crypto.randomUUID()` produces for every gate_item.id. */
const GATE_ITEM_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The gate.verify twin of orchestratorMcpServer.ts's guardTaskIdArguments:
 * this project's ids share long structured prefixes (see the M11 task-id
 * incident that rule was written for), so an 8-character short form of a
 * gate_item id is not safely resolvable by prefix — it must be rejected
 * rather than silently prefix-matched, which would just reintroduce the same
 * ambiguity under a different id space.
 */
/**
 * Thrown at apply time when a staged notion.pageEdit intent targets a
 * project whose task_source isn't Notion — e.g. a Docs task's body declared
 * a Notion-page Target surface for a yaml-backed project (a human-authoring
 * mistake docsLoad.ts doesn't itself validate). Refuses before instantiating
 * NotionClient, rather than attempting a live write against a backend that
 * doesn't hold this project's tasks/pages.
 */
class NotionPageEditWrongBackendError extends Error {
  constructor(projectId: string, taskSource: string | undefined) {
    super(
      `[stagedIntents] notion.pageEdit apply rejected: project "${projectId}" ` +
        `is not Notion-backed (task_source=${taskSource ?? 'unknown'}). ` +
        'A Notion-page Target surface cannot be applied against a non-Notion project.',
    );
    this.name = 'NotionPageEditWrongBackendError';
  }
}

class GateVerifyPayloadValidationError extends Error {
  constructor(gateItemId: unknown) {
    super(
      `[stagedIntents] gate.verify rejected: gateItemId ${JSON.stringify(gateItemId)} ` +
        'is not a full gate item id. Pass the complete uuid (e.g. ' +
        '"3b022f91-52f3-8173-b9b2-ada4fdb54c82"), not a short/truncated form.',
    );
    this.name = 'GateVerifyPayloadValidationError';
  }
}

class GateVerifyProposedFixError extends Error {
  constructor(message: string) {
    super(`[stagedIntents] gate.verify rejected: ${message}`);
    this.name = 'GateVerifyProposedFixError';
  }
}

const NEW_PATH_SUFFIX_RE = /\s*\*\(new\)\*\s*$/;

/**
 * Whether `relativePath` resolves to a real, existing file inside
 * `repoRoot` — a synchronous, subprocess-free stand-in for "tracked in the
 * project's repo" at stage time (no `stageIntent` caller can be made async
 * without a much larger blast radius; this check only needs to catch a
 * fabricated/hallucinated path, not distinguish a real-but-gitignored one).
 * Rejects any path that escapes `repoRoot` (e.g. `../../etc/passwd`).
 */
function existsInRepoCheckout(repoRoot: string, relativePath: string): boolean {
  const abs = path.resolve(repoRoot, relativePath);
  const rel = path.relative(repoRoot, abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  try {
    return fs.statSync(abs).isFile();
  } catch {
    return false;
  }
}

/**
 * Whether `dir` is a real git checkout — a direct `.git` entry (directory
 * for a normal clone, file for a worktree), not one found by upward
 * discovery from some ancestor. A project's configured `projectDir` that
 * doesn't actually exist on this host (common in tests, which register a
 * project against a path nothing ever creates) must not be mistaken for an
 * empty-but-real checkout — and a `projectDir` that happens to exist as a
 * bare directory (e.g. stray leftover state on a long-lived host) must not
 * be mistaken for a real one either. Both cases skip the tracked-file
 * check rather than rejecting a path that would be valid in the real repo.
 */
function isGitCheckoutSync(dir: string): boolean {
  try {
    fs.statSync(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

function isOpenBoardTaskStatus(status: string): boolean {
  return !['Done', 'Deferred'].some((token) => status.includes(token));
}

/** A fail's proposedFix must name tracked files, or an open task on the item's milestone board by full id. */
function validateGateVerifyProposedFix(
  proposedFix: GateVerifyProposedFix,
  gateItemId: string,
  projectId: string,
): void {
  if ('existingTaskId' in proposedFix) {
    const item = getGateItem(gateItemId);
    if (!item) return;
    const wanted = normalizeTaskId(proposedFix.existingTaskId);
    let boardTasks: Array<{ id?: unknown; status?: unknown }> = [];
    try {
      const milestone = resolveMilestoneRowForProject(
        item.project,
        item.milestone,
      );
      const raw = getTaskCache(`board:${milestone.id}`)?.raw_json;
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) boardTasks = parsed;
    } catch {
      boardTasks = [];
    }
    const found = boardTasks.some(
      (t) =>
        typeof t.id === 'string' &&
        normalizeTaskId(t.id) === wanted &&
        typeof t.status === 'string' &&
        isOpenBoardTaskStatus(t.status),
    );
    if (!found) {
      throw new GateVerifyProposedFixError(
        `existingTaskId ${JSON.stringify(proposedFix.existingTaskId)} is not the full id of an open task on milestone ${item.milestone}'s board. ` +
          'Pass the complete task id of an open task found via task_queryTasks, or drop existingTaskId and supply the structured cause/input/fix.',
      );
    }
    return;
  }

  const repoRoot = getProjectById(projectId)?.projectDir;
  if (!repoRoot) return;
  let offending: string[];
  try {
    if (!isGitCheckoutSync(repoRoot)) return;
    offending = [];
    if (!existsInRepoCheckout(repoRoot, proposedFix.cause.file.trim())) {
      offending.push(proposedFix.cause.file);
    }
    for (const entry of proposedFix.filesAffected) {
      if (NEW_PATH_SUFFIX_RE.test(entry)) continue;
      const token = extractPathToken(entry);
      if (!token || !existsInRepoCheckout(repoRoot, token)) {
        offending.push(entry);
      }
    }
  } catch (err) {
    // A filesystem read is never grounds to reject a stage it didn't set
    // out to validate — any unexpected failure here (permissions, a race
    // on a long-lived host, anything this function didn't anticipate)
    // falls back to skipping the check, same as an unresolvable repoRoot.
    logger.warn(
      `[stagedIntents] gate.verify proposedFix tracked-file check failed for project "${projectId}", skipping: ${err instanceof Error ? err.message : err}`,
    );
    return;
  }
  if (offending.length > 0) {
    throw new GateVerifyProposedFixError(
      `proposedFix names path(s) that are not tracked files in the project repo: ${offending
        .map((p) => JSON.stringify(p))
        .join(
          ', ',
        )}. Locate the real file (git ls-files / git grep) and correct cause.file or filesAffected; ` +
        'mark a file the fix will create with a trailing " *(new)*" in filesAffected.',
    );
  }
}

function validateGateVerifyPayload(
  payload: unknown,
  projectId: string,
): asserts payload is GateVerifyIntentPayload {
  const p = payload as Partial<GateVerifyIntentPayload> | null;
  if (p?.origin === 'long-excused') {
    if (typeof p.testId !== 'string' || p.testId === '') {
      throw new Error(
        '[stagedIntents] gate.verify rejected: a long-excused intent requires a testId',
      );
    }
    return;
  }
  const gateItemId = p?.gateItemId;
  if (typeof gateItemId !== 'string' || !GATE_ITEM_UUID_RE.test(gateItemId)) {
    throw new GateVerifyPayloadValidationError(gateItemId);
  }
  if (p?.disposition === 'fail' && p.proposedFix && !p.origin) {
    validateGateVerifyProposedFix(p.proposedFix, gateItemId, projectId);
  }
}

/**
 * Thrown at stage time when an ops.prIntent payload doesn't carry a
 * substantive taskId/title/scope/reason — deliberately not shaped like
 * isToolShapedCapability (session.requestCapability's Bash-prefix/MCP-verb
 * validation): this is a free-form change-and-reason declaration, not a
 * tool/command grant (see OpsPrIntentPayload in db/types.ts, and the
 * Design task's locked OQ2 answer rejecting requestCapability as this
 * mechanism's vehicle).
 */
class OpsPrIntentValidationError extends Error {
  constructor(reason: string) {
    super(`[stagedIntents] ops.prIntent rejected: ${reason}`);
    this.name = 'OpsPrIntentValidationError';
  }
}

/**
 * A session.requestCapability twin of validateCapabilityRequestDoesNotCarryGroup:
 * ops.prIntent applies via a direct approve-terminal transition (see the
 * approve route's ops.prIntent branch below), never via applyIntent/a group
 * commit, so it must not belong to a group either.
 */
function validateOpsPrIntentPayload(
  payload: unknown,
  groupId: string | null | undefined,
): asserts payload is OpsPrIntentPayload {
  if (groupId) {
    throw new OpsPrIntentValidationError(
      'an ops.prIntent cannot belong to a group — it applies via a direct ' +
        'operator approval, not a group commit',
    );
  }
  const p = payload as Partial<OpsPrIntentPayload> | null;
  if (!p || typeof p.taskId !== 'string' || !p.taskId.trim()) {
    throw new OpsPrIntentValidationError('payload.taskId is required');
  }
  if (typeof p.title !== 'string' || !p.title.trim()) {
    throw new OpsPrIntentValidationError('payload.title is required');
  }
  if (typeof p.scope !== 'string' || !p.scope.trim()) {
    throw new OpsPrIntentValidationError(
      'payload.scope (the declared diff scope — files/areas expected to change, and why) is required',
    );
  }
  if (typeof p.reason !== 'string' || !p.reason.trim()) {
    throw new OpsPrIntentValidationError(
      'payload.reason (why this PR is being opened now) is required',
    );
  }
}

/**
 * A session.requestCapability twin of DecisionPickOneValidationError: a
 * capability request applies via SessionManager.grantCapability + a
 * session respawn (see resumeCapabilityRequester), never via applyIntent —
 * it cannot share atomicity with a set of task-store writes, so it must not
 * belong to a group. Refusing this at stage time is what keeps
 * commitGroupIntents/applyIntent from ever seeing the kind at all (the
 * `default:` unknown-kind throw there stays reserved for a genuinely
 * unrecognised kind). A sibling of CapabilityRequestValidationError (the
 * capability-shape guard above) rather than a reuse of it, since this
 * guards a structural property (groupId) rather than the payload shape.
 */
class CapabilityRequestGroupValidationError extends Error {
  constructor(reason: string) {
    super(`[stagedIntents] session.requestCapability rejected: ${reason}`);
    this.name = 'CapabilityRequestGroupValidationError';
  }
}

function validateCapabilityRequestDoesNotCarryGroup(
  groupId: string | null | undefined,
): void {
  if (groupId) {
    throw new CapabilityRequestGroupValidationError(
      'a session.requestCapability cannot belong to a group — it applies via ' +
        'SessionManager.grantCapability + a session respawn, not via a group commit',
    );
  }
}

/** Verdicts a review.dispute may be staged against — every blocking outcome a re-review would otherwise sit behind. */
const DISPUTABLE_PR_VERDICTS: ReadonlySet<string> = new Set([
  'needs_changes',
  'incomplete',
  'verify_failed',
  'autofix_failed',
]);

function parsePRVerdict(reviewResultJson: string | null): string | null {
  if (!reviewResultJson) return null;
  try {
    const parsed = JSON.parse(reviewResultJson) as Partial<PRReviewResult>;
    return typeof parsed.verdict === 'string' ? parsed.verdict : null;
  } catch {
    return null;
  }
}

class TestRequestValidationError extends Error {
  constructor(reason: string) {
    super(`[stagedIntents] test.request rejected: ${reason}`);
    this.name = 'TestRequestValidationError';
  }
}

/**
 * A code session's request to run the project's `test:` commands. Refuses
 * at stage time — before the row ever reaches `staged` — the cases that
 * would otherwise strand it: staging inside a group, and staging against a
 * project with no `test:` commands configured (the auto-grant can never
 * succeed, so refusing here keeps the correction loop inside the requesting
 * session's own turn instead of parking an intent that can never take
 * effect). Like review.dispute, this applies via a direct mechanical
 * auto-grant + execution, never a group commit.
 */
function validateTestRequestPayload(
  payload: unknown,
  groupId: string | null | undefined,
  projectId: string,
): asserts payload is TestRequestPayload {
  if (groupId) {
    throw new TestRequestValidationError(
      'a test.request cannot belong to a group — it applies via a direct ' +
        'mechanical auto-grant, not a group commit',
    );
  }
  const p = payload as Partial<TestRequestPayload> | null;
  if (!p || typeof p.taskId !== 'string' || !p.taskId.trim()) {
    throw new TestRequestValidationError('payload.taskId is required');
  }
  if (typeof p.reason !== 'string' || !p.reason.trim()) {
    throw new TestRequestValidationError('payload.reason is required');
  }
  const project = getProjectById(projectId);
  if (project) {
    const config = loadOrchestratorConfig(project.projectDir);
    if (!config.test?.length) {
      throw new TestRequestValidationError(
        `project "${projectId}" has no test: commands configured — a ` +
          'test.request can never auto-grant here',
      );
    }
  }
}

const WHOLE_RUN_FAILURE_REASONS: ReadonlySet<string> = new Set([
  'timeout',
  'oom_killed',
  'worker_crash',
]);

class TestOverrideValidationError extends Error {
  constructor(reason: string) {
    super(`[stagedIntents] test.override rejected: ${reason}`);
    this.name = 'TestOverrideValidationError';
  }
}

/**
 * A code session's claim that failing tests are not its own. Task-scoped:
 * the payload's taskId must be the filing session's own task, so an override
 * can never be filed against another task's runs.
 */
function validateTestOverridePayload(
  payload: unknown,
  groupId: string | null | undefined,
  sessionId: string | null | undefined,
): asserts payload is TestOverridePayload {
  if (groupId) {
    throw new TestOverrideValidationError(
      'a test.override cannot belong to a group — it applies via a direct ' +
        'approve-terminal transition, not a group commit',
    );
  }
  const p = payload as Partial<TestOverridePayload> | null;
  if (!p || typeof p.taskId !== 'string' || !p.taskId.trim()) {
    throw new TestOverrideValidationError('payload.taskId is required');
  }
  if (
    !Array.isArray(p.testIds) ||
    p.testIds.length === 0 ||
    p.testIds.some((t) => typeof t !== 'string' || !t.trim())
  ) {
    throw new TestOverrideValidationError(
      'payload.testIds must be a non-empty array of test ids',
    );
  }
  const e = p.evidence;
  if (
    !e ||
    typeof e.traceReads !== 'string' ||
    !e.traceReads.trim() ||
    !Array.isArray(e.targetedRunIds) ||
    e.targetedRunIds.length === 0 ||
    typeof e.investigationNote !== 'string' ||
    !e.investigationNote.trim()
  ) {
    throw new TestOverrideValidationError(
      'payload.evidence requires traceReads, a non-empty targetedRunIds, and investigationNote',
    );
  }
  if (p.linkedFixTaskId !== undefined && !p.linkedFixTaskId.trim()) {
    throw new TestOverrideValidationError(
      'payload.linkedFixTaskId, when given, must be non-empty',
    );
  }
  const session = sessionId ? getSession(sessionId) : undefined;
  if (
    !session?.task_id ||
    normalizeBoardId(session.task_id) !== normalizeBoardId(p.taskId)
  ) {
    throw new TestOverrideValidationError(
      "payload.taskId must be the filing session's own task",
    );
  }
  const wholeRunFailures = e.targetedRunIds.map((runId) => {
    const run = getTestRequestRunById(runId);
    return {
      runId,
      reason: run?.failure_reason ?? null,
      hasFailingRows: run ? getFailingTestIdsForRun(runId).length > 0 : true,
    };
  });
  if (
    wholeRunFailures.every(
      (r) =>
        !r.hasFailingRows &&
        r.reason !== null &&
        WHOLE_RUN_FAILURE_REASONS.has(r.reason),
    )
  ) {
    throw new TestOverrideValidationError(
      `every run in evidence.targetedRunIds ended without a per-test verdict (${wholeRunFailures
        .map((r) => `${r.runId}: failure_reason=${r.reason}`)
        .join(', ')}). ` +
        'A whole-run timeout, OOM or worker crash leaves no failing test rows, so no override can excuse it ' +
        'and the PR gate will still require a passing run. Find and fix the test that does not finish ' +
        '(or the crash), then request a new run.',
    );
  }
  const { matched, example } = matchFailingTestIdsForOverride(
    p.testIds,
    e.targetedRunIds,
    session.task_id,
  );
  const unmatched = p.testIds.filter((t) => !matched.has(t));
  if (unmatched.length > 0) {
    throw new TestOverrideValidationError(
      `payload.testIds must be exact per-test ids (not module or file names) that failed in one of ` +
        `evidence.targetedRunIds or a run of this task; no failing test with these ids: ${unmatched.join(', ')}. ` +
        (example
          ? `Example of a valid id: ${example}`
          : 'No failing tests were recorded for the referenced runs.'),
    );
  }
}

class ReviewDisputeValidationError extends Error {
  constructor(reason: string) {
    super(`[stagedIntents] review.dispute rejected: ${reason}`);
    this.name = 'ReviewDisputeValidationError';
  }
}

/**
 * A code session's route out of a verdict it concludes is wrong (see
 * README §review.dispute). Refuses at stage time — before the row ever
 * reaches `staged` — the two cases that would otherwise strand the intent:
 * no PR to point at, and no outstanding blocking verdict to dispute (the
 * verdict already cleared, or was never blocking in the first place).
 */
function validateReviewDisputePayload(
  payload: unknown,
  groupId: string | null | undefined,
  decisionProposal: string | null | undefined,
): asserts payload is ReviewDisputePayload {
  if (groupId) {
    throw new ReviewDisputeValidationError(
      'a review.dispute cannot belong to a group — it applies via a direct verdict ' +
        'override, not a group commit',
    );
  }
  if (!decisionProposal?.trim()) {
    throw new ReviewDisputeValidationError(
      'a substantive decisionProposal (the evidence for why the verdict is wrong) is required',
    );
  }
  const p = payload as Partial<ReviewDisputePayload> | null;
  if (!p || typeof p.taskId !== 'string' || !p.taskId.trim()) {
    throw new ReviewDisputeValidationError('payload.taskId is required');
  }
  if (typeof p.prNumber !== 'number' || !Number.isFinite(p.prNumber)) {
    throw new ReviewDisputeValidationError('payload.prNumber is required');
  }
  if (typeof p.repo !== 'string' || !p.repo.trim()) {
    throw new ReviewDisputeValidationError('payload.repo is required');
  }
  if (typeof p.rationale !== 'string' || !p.rationale.trim()) {
    throw new ReviewDisputeValidationError(
      'payload.rationale (the evidence the verdict is wrong) is required',
    );
  }
  const pr = getPRByNumber(p.prNumber, p.repo);
  if (!pr) {
    throw new ReviewDisputeValidationError(
      `PR #${p.prNumber} in ${p.repo} was not found`,
    );
  }
  const verdict = parsePRVerdict(pr.review_result);
  if (!verdict || !DISPUTABLE_PR_VERDICTS.has(verdict)) {
    throw new ReviewDisputeValidationError(
      `PR #${p.prNumber} has no outstanding blocking verdict to dispute ` +
        `(current verdict: ${verdict ?? 'none'})`,
    );
  }
}

/**
 * Thrown by validateAndNormalizeTaskReferences when a staged intent's task
 * reference (taskId or a dependsOn entry) is malformed or does not resolve
 * to an existing task — surfaced at stage time so a corrupted or unprefixed
 * id never reaches apply, where it would otherwise fail as a raw provider
 * 404 or a parser exception (see taskId.ts's parseTaskId) days later, after
 * an operator has already spent the staged/apply review window on it.
 */
/**
 * Prefix marking a `task.setDependsOn` `dependsOn` entry as a group-local
 * symbolic reference to a sibling `task.create` intent staged in the same
 * group, rather than a literal task id — the create-then-wire affordance: a
 * session that stages a `task.create` for a just-discovered prerequisite can
 * stage the dependency edge onto it in the same breath, instead of handing
 * the operator a manual "apply the create, then point Depends On at the
 * resulting id" follow-up. The reference names the sibling intent by its own
 * staged-intent id (already unique, no new alias namespace needed) and is
 * resolved to the real created task id by the commit loop
 * (`commitGroupIntents`) — it is never written to the backend as-is.
 */
const SYMBOLIC_CREATE_REF_PREFIX = 'staged-intent:';

export function parseSymbolicCreateRef(value: string): string | null {
  if (!value.startsWith(SYMBOLIC_CREATE_REF_PREFIX)) return null;
  const intentId = value.slice(SYMBOLIC_CREATE_REF_PREFIX.length).trim();
  return intentId || null;
}

/**
 * Builds a symbolic reference to a staged (not-yet-applied) `task.create`
 * intent's eventual real task id — see `parseSymbolicCreateRef` above.
 * Exported for splitSession.ts, whose sibling-depends-on-sibling case needs
 * this both as a `task.setDependsOn` subject `taskId` and as a `dependsOn`
 * entry; `commitGroupIntents` resolves either.
 */
export function symbolicCreateRef(intentId: string): string {
  return `${SYMBOLIC_CREATE_REF_PREFIX}${intentId}`;
}

/**
 * Stage-time validation for a symbolic `dependsOn` entry: it must resolve to
 * a live `task.create` intent staged in the *same* group. Never resolves
 * across groups — that would open a second route to the cross-task write
 * already tracked by 3ab22f91-52f3-81d8-a55b-f4a23b4ec80a — and never
 * resolves to a non-`task.create` intent or one that has been withdrawn/
 * rejected/superseded.
 */
function assertSymbolicCreateRefResolves(
  intentId: string,
  groupId: string | null | undefined,
  fieldLabel: string,
): void {
  const ACTIVE: StagedIntentState[] = ['staged', 'approved', 'committed'];
  const referenced = groupId ? getStagedIntentRow(intentId) : null;
  if (
    !groupId ||
    !referenced ||
    referenced.kind !== 'task.create' ||
    referenced.group_id !== groupId ||
    !ACTIVE.includes(referenced.state)
  ) {
    throw new TaskReferenceValidationError(
      `${fieldLabel} "${SYMBOLIC_CREATE_REF_PREFIX}${intentId}" does not resolve to a live ` +
        'task.create intent in this same staged-intent group',
    );
  }
}

/**
 * Thrown when a gate.accrete's resolved source task, or a
 * task.patchBodySection remove targeting the Manual verification section, is
 * a 🔎 Investigation. An Investigation self-verifies in-session — its
 * acceptance criteria belong in its own "👁️ Manual verification" body
 * section, never relocated to the milestone gate — so neither write is
 * accepted at all, rather than silently dropped, which would let the
 * criteria go missing with no visible trace. 🔧 Operational is unaffected:
 * it legitimately accretes, per the operator's 2026-07-27 decision.
 */
class InvestigationAccretionRejectedError extends Error {
  constructor(kind: string, taskId: string) {
    super(
      `[stagedIntents] ${kind} rejected for task "${taskId}": its Type is 🔎 Investigation, ` +
        'which self-verifies in-session and must never accrete to the Manual Verification Gate ' +
        'or have its "👁️ Manual verification" section stripped.',
    );
    this.name = 'InvestigationAccretionRejectedError';
  }
}

/**
 * The state a new journal.setState intent for `taskId` should be validated
 * against at stage time — the applied row's state, folded forward through
 * any journal.setState intents this task already has live-staged (in
 * created_at order) via foldOpsTransitionChain. This is what lets a session
 * stage pending -> candidate and then candidate -> resolved in the same
 * turn/group: the second stage call reads the first's staged (not yet
 * applied) target as its effective "current" state, rather than only ever
 * reading the still-`pending` applied row. Falls back to the applied state
 * unchanged if the chain itself is somehow invalid (each prior link was
 * already validated when it was staged, so this is defense-in-depth, not the
 * expected path).
 */
function effectiveOpsStateForStaging(
  projectId: string,
  taskId: string,
  appliedState: OpsState,
  grouped?: { groupId: string; sessionId: string | null },
  taskType?: string | null,
): OpsState {
  // A grouped intent folds only what its commit will apply: the group's own
  // members plus the same session's loose ones (see collectJournalChains).
  const priorTargets = listActiveOpsSetStateIntentsForTask(projectId, taskId)
    .filter(
      (row) =>
        !grouped ||
        row.group_id === grouped.groupId ||
        (row.group_id === null &&
          row.session_id !== null &&
          row.session_id === grouped.sessionId),
    )
    .map((row) => (JSON.parse(row.payload) as { state?: OpsState }).state);
  const chain = priorTargets.filter((s): s is OpsState => s !== undefined);
  try {
    return foldOpsTransitionChain(appliedState, chain, taskType);
  } catch {
    return appliedState;
  }
}

/**
 * The dedup slot for a journal.setState intent — unlike
 * findActiveStagedIntentForTask's generic (project, kind, taskId) key, this
 * also matches on the target state. journal.setState is the one kind whose
 * live staged rows for the same task are meant to form a chain (pending ->
 * candidate staged alongside candidate -> resolved in the same closing
 * group), not a single standing decision superseded by whatever is staged
 * next — so only a re-stage of the *same* target state should supersede the
 * prior one; a different target state is a new link in the chain and must
 * coexist as its own live row for commitGroupIntents to apply in order.
 */
function findActiveStagedOpsTransitionForState(
  projectId: string,
  taskId: string,
  targetState: string,
): StagedIntentRow | undefined {
  return listActiveOpsSetStateIntentsForTask(projectId, taskId).find(
    (row) =>
      (JSON.parse(row.payload) as { state?: string }).state === targetState,
  );
}

/**
 * Thrown when a journal.setState intent's transition is illegal from the
 * journal's *effective* state at stage time — the applied state folded
 * forward through this task's already-staged journal.setState chain (see
 * effectiveOpsStateForStaging) — the same authority (`isValidOpsTransition`,
 * reading `ALLOWED_TRANSITIONS`) apply time already enforces, run here so the
 * session (or the operator reviewing the decision surface) sees the
 * rejection immediately rather than after an operator disposition has been
 * spent staging/approving an intent that can never apply. This never
 * replaces the apply-time check in setEntryState — the journal's state can
 * still change between stage and apply (e.g. a sibling intent applies
 * first), so apply time remains the sole hard authority.
 */
class OpsJournalTransitionRejectedError extends Error {
  constructor(
    taskId: string,
    from: OpsState,
    to: OpsState,
    taskType?: string | null,
  );
  constructor(taskId: string, reason: 'blocked-without-capability-request');
  constructor(
    taskId: string,
    fromOrReason: OpsState | 'blocked-without-capability-request',
    to?: OpsState,
    taskType?: string | null,
  ) {
    if (to !== undefined) {
      const from = fromOrReason as OpsState;
      const legalTargets = legalOpsTargets(from, taskType);
      const legalTargetsText = legalTargets.length
        ? legalTargets.map((s) => `"${s}"`).join(', ')
        : `(none — "${from}" is terminal)`;
      super(
        `[stagedIntents] journal.setState rejected for task "${taskId}": "${from}" -> "${to}" ` +
          `is not a legal ops_journal transition. Current state is "${from}"; legal targets are: ` +
          `${legalTargetsText}.`,
      );
    } else {
      super(
        `[stagedIntents] journal.setState rejected for task "${taskId}": a transition to ` +
          '"blocked" staged by an ops session that has never staged a session.requestCapability ' +
          'intent this session is refused — the sandbox is never the boundary of what a ' +
          'capability can reach, so an unmet read/write always routes to ' +
          'session.requestCapability first. Stage session.requestCapability with ' +
          '`{"payload":{"capability":"<the exact tool or capability>","plan":"<what you will do ' +
          'once granted>","evidence":"<why this write is needed>"}}` and wait for the grant, or, ' +
          'if no capability could unblock this task (a design decision, a change ops must not ' +
          'make itself, a genuine external blocker), stage this journal.setState again with a ' +
          'non-empty "standDownReason" naming why.',
      );
    }
    this.name = 'OpsJournalTransitionRejectedError';
  }
}

/**
 * Thrown when an Operational completing intent (journal.setState ->
 * "applied-pending-confirm") is staged with no reconciliation assertion —
 * locked at grooming 2026-08-10: resolving with an unverified marker would
 * auto-close the task without ever checking the thing reconciliation exists
 * to check, defeating its purpose. Rejected at stage time, mirroring
 * OpsJournalTransitionRejectedError, rather than only at apply time, so a
 * session (or the operator reviewing the decision surface) sees the missing
 * assertion immediately.
 */
class OpsReconciliationAssertionMissingError extends Error {
  constructor(taskId: string) {
    super(
      `[stagedIntents] journal.setState rejected for task "${taskId}": a transition to ` +
        '"applied-pending-confirm" is the Operational completing intent and must carry a ' +
        'reconciliation assertion ("reconciliation": {"description": "<what must be true>", ' +
        '"passed": <boolean>}) — a declaration of what must be true once the change applies, ' +
        'evaluated automatically once this intent applies.',
    );
    this.name = 'OpsReconciliationAssertionMissingError';
  }
}

class OpsResolveReasonMissingError extends Error {
  constructor(taskId: string, from: OpsState) {
    super(
      `[stagedIntents] journal.setState rejected for task "${taskId}": a non-Investigation ` +
        `"${from}" -> "resolved" must carry either a reconciliation assertion ` +
        '("reconciliation": {"description": "<what must be true>", "passed": <boolean>}) or a ' +
        'non-empty "noChangeReason" naming why no change was needed.',
    );
    this.name = 'OpsResolveReasonMissingError';
  }
}

/**
 * Stage-time gate for the Operational completing intent: `reconciliation`
 * must be present with a non-empty `description` and a boolean `passed` —
 * see OpsReconciliationAssertionMissingError.
 */
function assertReconciliationAssertionPresent(
  taskId: string,
  reconciliation: OpsReconciliationAssertion | undefined,
): void {
  if (
    !reconciliation ||
    typeof reconciliation.description !== 'string' ||
    !reconciliation.description.trim() ||
    typeof reconciliation.passed !== 'boolean'
  ) {
    throw new OpsReconciliationAssertionMissingError(taskId);
  }
}

/**
 * Stage-time enforcement of the ask-permission-not-speculative rule
 * (procedureCore.ts's "ask-permission-not-speculative" principle) against an
 * ops session's own conduct, not just the injected guidance text
 * (findRecordAccessStandDownViolations lints that input; this lints the
 * behaviour it governs). An ops session staging journal.setState -> "blocked"
 * that has never staged a single session.requestCapability intent — in any
 * state; the ask itself satisfies this, not its disposition — is refused
 * unless the intent carries a substantive `standDownReason` naming why no
 * capability request could have unblocked it. Scoped to `blocked` only:
 * `candidate` and `staged-proposal` are non-terminal waypoints where more
 * work is expected, so a session parking at one has not yet claimed it is
 * stuck. Non-ops sessions, and journal.setState with no session_id, are
 * untouched. Deliberately placed in stageIntent (which already receives
 * sessionId) rather than validateAndNormalizeTaskReferences (which does
 * not) — see OpsJournalTransitionRejectedError's second constructor form,
 * reused here rather than a parallel error class so the existing
 * `err instanceof OpsJournalTransitionRejectedError` handling in the route
 * catch block picks up this case with no route change.
 */
function assertOpsBlockedClosureRequestedCapability(
  kind: string,
  payload: unknown,
  sessionId: string | null | undefined,
): void {
  if (kind !== 'journal.setState' || !sessionId) return;
  const p = payload as Partial<JournalSetStatePayload> | null;
  if (p?.state !== 'blocked' || typeof p.taskId !== 'string') return;
  const session = getSession(sessionId);
  if (session?.session_type !== 'ops') return;

  const requestedCapability = listStagedIntentsBySession(sessionId).some(
    (row) => row.kind === 'session.requestCapability',
  );
  if (requestedCapability) return;

  const standDownReason = p.standDownReason;
  if (typeof standDownReason === 'string' && standDownReason.trim()) return;

  throw new OpsJournalTransitionRejectedError(
    p.taskId,
    'blocked-without-capability-request',
  );
}

const FROZEN_OPS_STATES: readonly OpsState[] = ['blocked', 'incident-frozen'];

class OpsNoOpOverBlockedJournalError extends Error {
  constructor(taskId: string, state: OpsState) {
    super(
      `[stagedIntents] planning.noOp rejected: task ${taskId}'s ops journal is "${state}", so a no-op ` +
        'would close it as already satisfied. Stage journal.setState instead — it keeps the journal at ' +
        '"blocked" with the waiting reason.',
    );
    this.name = 'OpsNoOpOverBlockedJournalError';
  }
}

function assertOpsNoOpNotOverBlockedJournal(
  payload: unknown,
  projectId: string,
  sessionId: string | null | undefined,
): void {
  const taskId = (payload as { taskId?: unknown } | null)?.taskId;
  if (typeof taskId !== 'string' || !sessionId) return;
  const session = getSession(sessionId);
  if (
    session?.session_type !== 'ops' ||
    isInvestigateSession(session.task_id)
  ) {
    return;
  }
  const entry = getOpsJournalEntry(taskId);
  if (!entry) return;
  const effective = effectiveOpsStateForStaging(projectId, taskId, entry.state);
  const frozen = [entry.state, effective].find((s) =>
    FROZEN_OPS_STATES.includes(s),
  );
  if (frozen) throw new OpsNoOpOverBlockedJournalError(taskId, frozen);
}

/**
 * Parses/normalizes one raw task-reference id to the single canonical form
 * every staged-intent write path persists (staged_intent.task_id,
 * audit_log.task_id, dependsOn entries) — this is the write-boundary
 * chokepoint the id-format fan-out (hyphenated uuid / hyphenless 32-hex /
 * notion:-prefixed variant, all observed live) converges through, so a
 * downstream reader is never handed two formats of the same id. A bare id
 * (no `source:` prefix) is unambiguous — every unprefixed id surfacing in
 * this system originates from Notion (board rows, groom-context bundles) —
 * so it is normalized to `notion:<id>` rather than rejected. A prefixed id
 * must parse cleanly via taskId.ts's parseTaskId or is rejected outright:
 * guessing at a malformed prefixed id risks resolving a near-miss uuid to a
 * real but wrong task, the exact failure class the full-id matching rule
 * exists to prevent. Either way, the result is run through
 * taskId.ts's normalizeTaskId, which canonicalizes the external id's
 * hyphenation while preserving whatever source prefix (or its absence)
 * denotes — the source discriminator, not decoration, is never erased.
 */
function normalizeOrRejectTaskId(raw: unknown, fieldLabel: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new TaskReferenceValidationError(
      `${fieldLabel} must be a non-empty task id string, got ${JSON.stringify(raw)}`,
    );
  }
  if (raw.includes(':')) {
    try {
      parseTaskId(raw);
    } catch (err) {
      throw new TaskReferenceValidationError(
        `${fieldLabel} "${raw}" is not a recognized task id — expected ` +
          `"source:externalId" (source one of notion/yaml/jira/github): ${(err as Error).message}`,
      );
    }
  }
  return normalizeTaskId(raw);
}

/** Kinds whose payload.taskId is a subject reference that must resolve to an existing task. */
const SUBJECT_TASK_ID_KINDS: ReadonlySet<string> = new Set([
  'task.setStatus',
  'task.updateBody',
  'task.patchBodySection',
  'task.setProperties',
  'task.setType',
  'task.setDependsOn',
  'planning.noOp',
]);

/**
 * Stage-time validation + normalization of every task reference a staged
 * intent's payload carries: the taskId subject (skipped for task.create,
 * which names no pre-existing task) and every dependsOn entry
 * (task.setDependsOn's subject dependencies, task.create's proposed
 * dependencies). Mirrors the existing-source-task check gate/seed
 * accretion already run before accepting a contribution — a mis-keyed or
 * unprefixed id is caught here, before the intent is ever staged, instead
 * of surfacing as an apply-time provider error after an operator's review
 * window has already been spent. A dependsOn entry may instead be a
 * `SYMBOLIC_CREATE_REF_PREFIX`-prefixed group-local reference to a sibling
 * task.create intent (by that intent's own staged-intent id) — validated
 * against `groupId` and left as-is (never normalized to a real task id;
 * there isn't one yet) for the commit loop to resolve. Returns the payload
 * with every literal dependsOn entry normalized to prefixed form — the
 * shape apply time requires, since
 * NotionClient.setDependsOn parses each entry with no bare-id fallback
 * (taskId.ts's toExternalId, unlike normalizeTaskId, throws on a bare id).
 * The taskId subject is likewise rewritten to its canonical
 * (normalizeOrRejectTaskId) form — this is the write-path chokepoint that
 * keeps staged_intent.task_id (and, via recordEvent, audit_log.task_id) from
 * ever persisting whichever of the hyphenated/hyphenless/notion:-prefixed
 * formats a caller happened to pass; every backend already tolerates the
 * canonical form internally (see NotionTaskBackend), so rewriting it here
 * costs nothing downstream. Throws
 * TaskReferenceValidationError on anything unparseable or unresolvable. A
 * no-op for kinds that carry no task reference in scope (seed.stage keys off
 * sourceTask, arch.* off unitId — neither is a board task reference), except
 * gate.accrete and a Manual-verification-removing task.patchBodySection,
 * which this also checks — before any other validation — for a resolved 🔎
 * Investigation source/subject task, throwing
 * InvestigationAccretionRejectedError if so (see that class).
 */
export async function validateAndNormalizeTaskReferences(
  kind: string,
  payload: unknown,
  projectId: string,
  groupId?: string | null,
  /**
   * The staging session's own bound-task milestone (StageProposalToolContext's
   * ctx.milestone) — the server-known fallback for a task.create payload
   * that supplies neither `databaseId` nor `milestone`. Null/undefined for
   * a session bound to a non-milestone task, or a human/loopback caller
   * with no session context — in that case the payload passes through
   * unchanged, and createTask's own "requires either databaseId or
   * milestone" error fires unchanged at apply time.
   */
  sessionMilestone?: string | null,
  sessionId?: string | null,
): Promise<unknown> {
  // gate.accrete/seed.stage key off `sourceTask.id` rather than a top-level
  // `taskId` — normalized here on the same rule as SUBJECT_TASK_ID_KINDS
  // below so it converges with a sibling task.setStatus's now-normalized
  // taskId in the same group (the strip<->accrete content-match precheck
  // correlates the two by exact string equality — see
  // getGroupGateAccreteRow/getGroupSeedStageRow).
  if (
    (kind === 'gate.accrete' || kind === 'seed.stage') &&
    payload &&
    typeof payload === 'object' &&
    'sourceTask' in payload
  ) {
    const p = payload as { sourceTask?: { id?: unknown } };
    if (typeof p.sourceTask?.id === 'string') {
      const normalized = normalizeOrRejectTaskId(
        p.sourceTask.id,
        'sourceTask.id',
      );
      p.sourceTask = { ...p.sourceTask, id: normalized };
    }
  }

  if (kind === 'gate.accrete') {
    const sourceTaskId = (payload as { sourceTask?: { id?: unknown } } | null)
      ?.sourceTask?.id;
    if (typeof sourceTaskId === 'string') {
      if (getCachedType(sourceTaskId) === '🔎 Investigation') {
        throw new InvestigationAccretionRejectedError(kind, sourceTaskId);
      }
    }
  }

  if (kind === 'task.patchBodySection') {
    const p = payload as {
      taskId?: unknown;
      section?: unknown;
      operation?: unknown;
    } | null;
    if (
      typeof p?.taskId === 'string' &&
      typeof p?.section === 'string' &&
      p.operation === 'remove' &&
      isManualVerificationSection(p.section) &&
      getCachedType(p.taskId) === '🔎 Investigation'
    ) {
      throw new InvestigationAccretionRejectedError(kind, p.taskId);
    }
  }

  if (kind === 'journal.setState') {
    const p = payload as Partial<JournalSetStatePayload> | null;
    if (typeof p?.taskId === 'string' && typeof p?.state === 'string') {
      const entry = getOpsJournalEntry(p.taskId);
      const targetState = p.state as OpsState;
      const taskType = getCachedType(p.taskId);
      if (entry) {
        const effectiveFrom = effectiveOpsStateForStaging(
          projectId,
          p.taskId,
          entry.state,
          groupId ? { groupId, sessionId: sessionId ?? null } : undefined,
          taskType,
        );
        if (!isValidOpsTransition(effectiveFrom, targetState, taskType)) {
          throw new OpsJournalTransitionRejectedError(
            p.taskId,
            effectiveFrom,
            targetState,
            taskType,
          );
        }
        if (
          opsResolveRequiresReconciliationOrReason(
            effectiveFrom,
            targetState,
            taskType,
          ) &&
          !hasReconciliationOrNoChangeReason(p)
        ) {
          throw new OpsResolveReasonMissingError(p.taskId, effectiveFrom);
        }
      }
      if (
        targetState === 'applied-pending-confirm' &&
        opsCompletionRequiresReconciliation(taskType)
      ) {
        assertReconciliationAssertionPresent(p.taskId, p.reconciliation);
      }
    }
  }

  if (!SUBJECT_TASK_ID_KINDS.has(kind) && kind !== 'task.create') {
    return payload;
  }
  const p = { ...(payload as Record<string, unknown>) };

  let symbolicSubject = false;
  if (SUBJECT_TASK_ID_KINDS.has(kind)) {
    const subjectIntentId =
      kind === 'task.setDependsOn' && typeof p.taskId === 'string'
        ? parseSymbolicCreateRef(p.taskId)
        : null;
    if (subjectIntentId) {
      assertSymbolicCreateRefResolves(subjectIntentId, groupId, 'taskId');
      symbolicSubject = true;
    } else {
      const normalized = normalizeOrRejectTaskId(p.taskId, 'taskId');
      await assertTaskIdResolves(normalized, projectId);
      p.taskId = normalized;
    }
  }

  if (
    kind === 'task.create' &&
    p.databaseId === undefined &&
    p.milestone === undefined &&
    sessionMilestone
  ) {
    p.milestone = sessionMilestone;
  }

  if (kind === 'task.setDependsOn' || kind === 'task.create') {
    const rawDependsOn = p.dependsOn;
    if (rawDependsOn !== undefined) {
      if (!Array.isArray(rawDependsOn)) {
        throw new TaskReferenceValidationError(
          'dependsOn must be an array of task ids',
        );
      }
      const normalizedDependsOn: string[] = [];
      const literalDependsOn: string[] = [];
      for (const [i, dep] of rawDependsOn.entries()) {
        // Symbolic references are accepted only for task.setDependsOn.
        // task.create.dependsOn stays literal-only: the commit loop does not
        // resolve placeholders there.
        if (
          kind === 'task.create' &&
          typeof dep === 'string' &&
          parseSymbolicCreateRef(dep)
        ) {
          throw new TaskReferenceValidationError(
            `dependsOn[${i}] "${dep}" is a staged-intent placeholder, which task.create.dependsOn does not accept. ` +
              'To depend on a task staged in this pass, stage a separate task.setDependsOn with ' +
              "taskId: staged-intent:<this create's intent id> and dependsOn naming the other task (a real id or staged-intent:<id>).",
          );
        }
        const symbolicIntentId =
          kind === 'task.setDependsOn' && typeof dep === 'string'
            ? parseSymbolicCreateRef(dep)
            : null;
        if (symbolicIntentId) {
          assertSymbolicCreateRefResolves(
            symbolicIntentId,
            groupId,
            `dependsOn[${i}]`,
          );
          normalizedDependsOn.push(dep as string);
          continue;
        }
        const normalized = normalizeOrRejectTaskId(dep, `dependsOn[${i}]`);
        await assertTaskIdResolves(normalized, projectId);
        normalizedDependsOn.push(normalized);
        literalDependsOn.push(normalized);
      }
      assertNoLaterMilestoneDependency(
        projectId,
        kind === 'task.setDependsOn' && !symbolicSubject
          ? { taskId: p.taskId as string }
          : kind === 'task.create' &&
              p.databaseId === undefined &&
              typeof p.milestone === 'string'
            ? { milestone: p.milestone }
            : null,
        literalDependsOn,
      );
      assertNoDependencyCycle(
        projectId,
        kind === 'task.setDependsOn' && !symbolicSubject
          ? (p.taskId as string)
          : null,
        literalDependsOn,
      );
      p.dependsOn = normalizedDependsOn;
    }
  }

  return p;
}

/**
 * Refuses a literal dependency that sits on a later milestone (strictly
 * greater display_order, same project) than the subject. Fails open — no
 * refusal — when the subject has no milestone or either side's board is
 * uncached/unresolved.
 */
function assertNoLaterMilestoneDependency(
  projectId: string,
  subject: { taskId: string } | { milestone: string } | null,
  literalDeps: string[],
): void {
  if (!subject || literalDeps.length === 0) return;
  const milestones = listMilestonesByProject(projectId);
  let subjectMilestone: MilestoneRow | undefined;
  if ('taskId' in subject) {
    const r = resolveProjectDepStatus(projectId, subject.taskId);
    if (r.status === 'found' && r.milestoneId) {
      subjectMilestone = milestones.find((m) => m.id === r.milestoneId);
    }
  } else {
    const ref = subject.milestone.toLowerCase();
    subjectMilestone = milestones.find(
      (m) =>
        m.id === subject.milestone ||
        m.name === subject.milestone ||
        canonicalMilestoneKey({
          name: m.name,
          canonicalShortId: m.canonical_short_id,
        }).toLowerCase() === ref,
    );
  }
  if (!subjectMilestone) return;
  const label = (m: MilestoneRow): string =>
    canonicalMilestoneKey({
      name: m.name,
      canonicalShortId: m.canonical_short_id,
    });
  for (const depId of literalDeps) {
    const r = resolveProjectDepStatus(projectId, depId);
    if (r.status !== 'found' || !r.milestoneId) continue;
    const depMilestone = milestones.find((m) => m.id === r.milestoneId);
    if (depMilestone && isLaterMilestone(depMilestone, subjectMilestone)) {
      throw new TaskReferenceValidationError(
        `dependency "${r.task.title}" (${depId}) is on later milestone ${label(depMilestone)}, ` +
          `but the task is on milestone ${label(subjectMilestone)}. A task can never depend on a task ` +
          'from a later milestone — depend on a same- or earlier-milestone task, or move the task to the later milestone.',
      );
    }
  }
}

/**
 * Intent kinds accepted by POST /staged-intents. `intent.withdraw` is not
 * actually staged through this route — it acts immediately on an existing
 * intent (see withdrawIntent below) — but it is a real member of the kind
 * registry so it can be advertised in a dispatched session's injected
 * procedure (renderIntentKindInvocations) and satisfy the
 * planningIntentKindsParity guard (every PLANNING_INTENT_KINDS entry must be
 * a KNOWN_INTENT_KINDS member).
 */
export const KNOWN_INTENT_KINDS: ReadonlySet<string> = new Set([
  'task.create',
  'task.setStatus',
  'task.setDependsOn',
  'task.updateBody',
  'task.patchBodySection',
  'task.setProperties',
  'task.setType',
  'task.archive',
  'task.move',
  'gate.accrete',
  'seed.stage',
  'decision.pickOne',
  'journal.setState',
  'arch.createUnit',
  'arch.updateUnit',
  'arch.supersedeUnit',
  'session.requestCapability',
  'completeness.disposition',
  'intent.withdraw',
  'planning.noOp',
  'notion.pageEdit',
  'gate.verify',
  'review.dispute',
  'ops.prIntent',
  'test.request',
  'test.override',
  'report.file',
]);

/**
 * Stage a task-write intent into the durable store — the single chokepoint
 * both the human-facing POST /staged-intents route and the loopback session
 * stage endpoint (POST /api/task-intents) write through. Never touches the
 * task backend; staging is purely bookkeeping until a human applies (or
 * rejects) the intent.
 *
 * Content-idempotent banked approval: for kinds that carry a taskId (every
 * kind except task.create), a re-emission that exactly matches the standing
 * staged/approved intent for the same (projectId, kind, taskId) is a no-op —
 * the existing row (and its approval, if any) is returned untouched, except
 * that a groupId carried by the re-emission which the existing row lacks (or
 * differs from) is applied to the existing row in place — groupId is settable
 * grouping metadata, not part of the content-idempotent identity. A
 * re-emission that differs on payload supersedes the standing intent
 * (tombstoning it) and re-enters `staged`, requiring fresh approval.
 * decision.pickOne carries no taskId (it is a question, not a task write),
 * so it dedups instead on (sessionId, normalized prompt) — see
 * extractPromptKey / findActiveDecisionPickOneForSession — the same shape as
 * task.create/arch.createUnit below, so several independent questions can
 * stay live in one session while a re-staged one still retires its own
 * prior draft. task.create/arch.createUnit carry no taskId either (nothing
 * exists yet to key on), so they dedup on (sessionId, normalized title)
 * instead — see extractTitleKey / findActiveStagedIntentByTitleForSession. A caller can
 * also pass `explicitSupersedes` to retire a specific prior intent by id —
 * the only way to supersede a draft whose title is also changing, since
 * title-keying alone can't identify it. Superseding (either path) is a
 * bookkeeping tombstone, not an operator decision: it never emits a
 * staged_intent_disposition audit event and never calls
 * PlanningOrchestrator.handleDisposition.
 */
const GROOM_PROPOSAL_FIELDS = [
  'achieves',
  'openQuestions',
  'automatedTests',
  'manualVerification',
  'operationalSeed',
] as const;

/** Validates the /groom skill's structured proposal shape — every field must be present and a string. */
function parseGroomProposal(value: unknown): GroomProposalFields | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  for (const field of GROOM_PROPOSAL_FIELDS) {
    if (typeof record[field] !== 'string') return null;
  }
  return {
    achieves: record.achieves as string,
    openQuestions: record.openQuestions as string,
    automatedTests: record.automatedTests as string,
    manualVerification: record.manualVerification as string,
    operationalSeed: record.operationalSeed as string,
  };
}

/**
 * States an explicit `explicitSupersedes` pointer may target — wider than
 * ACTIVE_STATES (staged/approved) because a needs_revision intent is exactly
 * the thing a caller's explicit pointer most needs to retire: it's the state
 * a stage-time validation block leaves behind, and the state machine
 * (STAGED_INTENT_TRANSITIONS in db/queries.ts) already permits
 * needs_revision -> superseded. The implicit (payload-hash/title/prompt)
 * lookup paths below intentionally keep the narrower ACTIVE_STATES filter —
 * a blocked intent must not be silently resurrected as an implicit target,
 * only a caller that names it explicitly may retire it.
 */
const EXPLICIT_SUPERSEDES_ALLOWED_STATES: StagedIntentState[] = [
  'staged',
  'approved',
  'needs_revision',
];

/**
 * Names the supported alternative for a refused explicit-supersede target, so
 * the error tells the caller what to do instead of only what it cannot do.
 * - committed: the change already applied — history must not be rewritten by
 *   a supersede; stage a new corrective intent instead.
 * - rejected: an operator explicitly declined this intent (decline); staging
 *   a variant is precisely what should not happen — raise it with the
 *   operator instead of re-staging.
 * - withdrawn: the staging session itself already withdrew this intent;
 *   stage a fresh intent instead of superseding a row that's already gone.
 * - superseded: already retired by another supersede; target the newer
 *   intent, or stage fresh.
 */
function explicitSupersedesAlternative(state: StagedIntentState): string {
  switch (state) {
    case 'committed':
      return 'a committed intent cannot be superseded — stage a new corrective intent instead';
    case 'rejected':
      return 'this intent was declined by the operator — stage a new intent (or raise it with the operator) instead of superseding it';
    case 'withdrawn':
      return 'this intent was already withdrawn — stage a fresh intent instead of superseding it';
    case 'superseded':
      return 'this intent was already superseded — target its replacement, or stage a fresh intent';
    default:
      return 'stage a new intent instead';
  }
}

/**
 * The unblocked-target warning: an explicit `supersedes` pointer is meant to
 * retire a genuinely blocked intent (see isBlockedStagedIntentRow) — a
 * `staged`/`approved` sibling that never failed validation and is not itself
 * being corrected in place (see the reasoning-only-correction path, which
 * legitimately re-supersedes an unblocked intent to fix its
 * groomProposal/decisionProposal without changing the payload) should
 * normally be left alone rather than retired and re-staged. This does not
 * reject the supersede — a same-task reasoning correction is a real use case
 * this must not break — it only warns so the redundant-resupersede pattern
 * (superseding every unblocked sibling in a group to clear one blocked
 * member) is visible in logs instead of silently costing a full re-stage.
 */
const EXPLICIT_SUPERSEDES_UNBLOCKED_TARGET_MESSAGE =
  'is not blocked (no failed stage-time validation, no ' +
  'needs_revision/pending_verification state) — an unblocked sibling should ' +
  'normally be left in place rather than retired and re-staged; only a ' +
  'blocked intent needs an explicit supersedes to retire it';

/** An explicit `explicitSupersedes` pointer that cannot be honoured — never silently dropped. */
export class ExplicitSupersedesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExplicitSupersedesError';
  }
}

/**
 * The design terminal-artifacts kinds DESIGN_TERMINAL_ARTIFACTS_ORDERING
 * (procedureCore.ts) requires the completeness critic's findings be accepted
 * before: the three arch.* writes, task.updateBody — which in a design
 * session is staged exactly once, as the closing synthesis (see
 * "design-closing-synthesis" in procedureCore.ts), so this never conflicts
 * with a groom/ops session's unrelated task.updateBody use — and task.create,
 * the follow-on-task set DESIGN_TERMINAL_ARTIFACTS_ORDERING also names as a
 * terminal artifact. task.create carries no bound taskId of its own to check
 * against (extractTaskId returns null for it — see assertCompletenessApproval,
 * which checks the *session's* bound task instead), so gating it here closes
 * task …3012260f's ordering hole: a follow-on task could otherwise be staged
 * (and, in a group, committed) minutes before the disposition that was
 * supposed to gate it was even approved.
 */
const COMPLETENESS_GATED_KINDS: ReadonlySet<string> = new Set([
  'arch.createUnit',
  'arch.updateUnit',
  'arch.supersedeUnit',
  'task.updateBody',
  'task.create',
]);

/**
 * Thrown at stage time when a design session attempts one of
 * COMPLETENESS_GATED_KINDS before its bound task's completeness.disposition
 * intent has been approved — tightens DESIGN_TERMINAL_ARTIFACTS_ORDERING
 * from "the critic has run" to "the critic's findings were accepted".
 *
 * `mismatchedTaskId`, when set, means the session has at least one
 * committed completeness.disposition, but none of them are keyed to the
 * session's own bound task — the stranded-session case a mis-keyed
 * disposition produces (see SessionTaskBindingError, which now prevents new
 * ones, but a legacy stranded row can still leave a session in this state).
 * That case needs a different remedy than "none staged yet": re-running the
 * critic to get a freshly, correctly-keyed disposition approved, not staging
 * a first one — so the message must not point back at a remedy already
 * completed.
 */
class CompletenessApprovalRequiredError extends Error {
  constructor(kind: string, taskId: string, mismatchedTaskId?: string) {
    super(
      mismatchedTaskId
        ? `[stagedIntents] "${kind}" for design task "${taskId}" is blocked: this session has a ` +
            `committed completeness.disposition, but it is keyed to task "${mismatchedTaskId}", not ` +
            `this session's bound task "${taskId}" — re-run the completeness critic to stage a fresh, ` +
            'correctly-keyed completeness.disposition intent and get operator approval before staging ' +
            'architecture or closing-synthesis writes.'
        : `[stagedIntents] "${kind}" for design task "${taskId}" is blocked: the completeness critic's ` +
            'dispositions for this task have not been approved yet. Stage a completeness.disposition ' +
            'intent (if one is not already staged) and get operator approval before staging architecture ' +
            'or closing-synthesis writes.',
    );
    this.name = 'CompletenessApprovalRequiredError';
  }
}

/**
 * Stage-time enforcement of the completeness-critic approval gate: for a
 * COMPLETENESS_GATED_KINDS write from a dispatched design session, at least
 * one of that session's completeness.disposition intents for its own bound
 * task must be `committed` (approve is terminal for this kind — see the
 * POST /staged-intents/:id/approve completeness.disposition branch). Scoped
 * to a session bound to a task (`sessions.task_id`) whose session_type is
 * `design` — a human-staged intent with no originating session, or any
 * non-design session, is not checked here, mirroring
 * assertSessionTaskBinding's own scoping. A rejected completeness.disposition
 * intent does not strand the session: re-running the critic stages a fresh
 * intent (the prior one is terminal, so it is never matched by the dedup
 * lookup in stageIntent), which this then re-checks the same way — no second
 * critic run is required, only a fresh disposition + approval.
 */
function assertCompletenessApproval(
  kind: string,
  sessionId: string | null | undefined,
): void {
  if (!COMPLETENESS_GATED_KINDS.has(kind) || !sessionId) return;
  const session = getSession(sessionId);
  if (!session?.task_id || session.session_type !== 'design') return;
  const taskId = normalizeTaskId(session.task_id);

  let mismatchedTaskId: string | undefined;
  const approved = listStagedIntentsBySession(sessionId).some((row) => {
    if (row.kind !== 'completeness.disposition' || row.state !== 'committed') {
      return false;
    }
    const payload = JSON.parse(
      row.payload,
    ) as CompletenessDispositionIntentPayload;
    const payloadTaskId = normalizeTaskId(payload.taskId);
    if (payloadTaskId === taskId) return true;
    mismatchedTaskId = mismatchedTaskId ?? payloadTaskId;
    return false;
  });
  if (!approved) {
    throw new CompletenessApprovalRequiredError(kind, taskId, mismatchedTaskId);
  }
}

/**
 * Thrown at stage time when a gate-verify session stages a `gate.verify`
 * disposition while it still has an outstanding `session.requestCapability`
 * intent of its own (state `staged` or `approved`) — the same predicate
 * `onBudgetFire` already uses to suspend the verification budget rather than
 * time the session out (see GateItemVerifier). That precedent covers the
 * timeout path; this covers the disposition path: a session should never
 * spend its one `gate.verify` verdict while the read it asked for to reach
 * that verdict is still pending. Unlike the budget suspension (which
 * silently retries on a timer), this rejects in-band at stage time so the
 * session sees the feedback immediately and knows to end its turn and wait
 * for the grant, rather than believing it already reported.
 */
class GateVerifyCapabilityRequestOutstandingError extends Error {
  constructor(capability: string | undefined) {
    super(
      `[stagedIntents] "gate.verify" is blocked: this session has an outstanding ` +
        `session.requestCapability request${capability ? ` for "${capability}"` : ''} ` +
        'that has not yet been granted or refused. End the turn and wait for the ' +
        'operator grant to resume — do not stage gate.verify until that request clears.',
    );
    this.name = 'GateVerifyCapabilityRequestOutstandingError';
  }
}

/**
 * Stage-time twin of `onBudgetFire`'s capability-request check: reuses
 * `hasActiveCapabilityRequestForSession` (never a second predicate) to
 * refuse a `gate.verify` staged while that same session has an unresolved
 * `session.requestCapability` intent. Scoped to sessions only — a
 * human-staged gate.verify with no session_id is never checked here.
 */
function assertNoOutstandingCapabilityRequest(
  kind: string,
  sessionId: string | null | undefined,
): void {
  if (kind !== 'gate.verify' || !sessionId) return;
  if (!hasActiveCapabilityRequestForSession(sessionId)) return;
  const pending = listStagedIntentsBySession(sessionId).find(
    (row) =>
      row.kind === 'session.requestCapability' &&
      (row.state === 'staged' || row.state === 'approved'),
  );
  const capability = pending
    ? (JSON.parse(pending.payload) as { capability?: string }).capability
    : undefined;
  throw new GateVerifyCapabilityRequestOutstandingError(capability);
}

/**
 * Thrown at stage time when a design session attempts to stage
 * completeness.disposition before its bound task has a single decision.pickOne
 * to run the critic against — the open half of the …3012260f ordering
 * invariant (see COMPLETENESS_GATED_KINDS's own doc comment for the other,
 * already-enforced half). Names the precondition and tells the session what
 * to do instead, mirroring CompletenessApprovalRequiredError's phrasing.
 */
class CompletenessRequiresDecisionError extends Error {
  constructor(taskId: string) {
    super(
      `[stagedIntents] "completeness.disposition" for design task "${taskId}" is blocked: no ` +
        'decision.pickOne has been staged for this task yet — surface the open questions to the ' +
        'operator as decision.pickOne intents first, then run the completeness critic against the ' +
        'locked decisions.',
    );
    this.name = 'CompletenessRequiresDecisionError';
  }
}

/**
 * Stage-time enforcement of the other half of the ordering invariant
 * assertCompletenessApproval enforces: a dispatched design session cannot
 * stage completeness.disposition for its own bound task until at least one
 * decision.pickOne exists for that task, in any state but withdrawn or
 * superseded (see hasDecisionPickOneForTask). Scoped by *task*, not by the
 * staging session's own id, so a design session resumed or re-dispatched onto
 * a task whose decisions were locked by an earlier session is not blocked —
 * only a task with zero decisions ever staged against it, by anyone, trips
 * this. Scoped the same way assertCompletenessApproval scopes itself: a
 * dispatched session bound to a task (`sessions.task_id`) whose session_type
 * is `design`; a human-staged intent with no originating session, or any
 * non-design session, is not checked here.
 */
function assertCompletenessRequiresDecision(
  kind: string,
  sessionId: string | null | undefined,
): void {
  if (kind !== 'completeness.disposition' || !sessionId) return;
  const session = getSession(sessionId);
  if (!session?.task_id || session.session_type !== 'design') return;
  // Raw, not normalizeTaskId'd — hasDecisionPickOneForTask joins against
  // other sessions' own raw sessions.task_id column and hyphen-strips both
  // sides (getTerminalSessionsForTask's pattern), so the lookup side must
  // stay in that same raw form for the comparison to line up.
  if (!hasDecisionPickOneForTask(session.task_id)) {
    throw new CompletenessRequiresDecisionError(
      normalizeTaskId(session.task_id),
    );
  }
}

/**
 * Thrown at stage time when a design session stages a `task.create` whose
 * payload carries no `priority` — the cause behind every design-filed
 * follow-on Code task sampled off the M14 board landing with a blank
 * Priority property (6 of 6, across 5 different design tasks): the
 * instruction to set one was never enforced, only asked for in prose. Named
 * so the staging session can self-correct in-turn, mirroring
 * CompletenessRequiresDecisionError's phrasing.
 */
class DesignTaskCreatePriorityRequiredError extends Error {
  constructor() {
    super(
      '[stagedIntents] "task.create" staged by a design session must carry a "priority" in its ' +
        'payload (e.g. "🔴 High", "🟡 Medium", "🟢 Low") — a follow-on Code task filed without one ' +
        'lands on the board with a blank Priority property. Re-stage with a priority set.',
    );
    this.name = 'DesignTaskCreatePriorityRequiredError';
  }
}

/**
 * Stage-time enforcement that a design session's follow-on `task.create`
 * always carries a Priority, mirroring assertCompletenessApproval /
 * assertCompletenessRequiresDecision's own session_type-scoped guard shape:
 * scoped to a `design` session only (see isReadyPathKind-adjacent guards
 * above) — a non-design session (groom, ops, split) or a human-staged intent
 * with no originating session is not checked here, since those workflows
 * either already set priority through their own path or are not the source
 * of the blank-Priority gap this closes.
 */
function assertDesignTaskCreateHasPriority(
  kind: string,
  payload: unknown,
  sessionId: string | null | undefined,
): void {
  if (kind !== 'task.create' || !sessionId) return;
  const session = getSession(sessionId);
  if (session?.session_type !== 'design') return;
  const priority = (payload as { priority?: unknown } | null)?.priority;
  if (typeof priority !== 'string' || priority.trim() === '') {
    throw new DesignTaskCreatePriorityRequiredError();
  }
}

/**
 * The two terminal-artifact kinds a design session's completeness approval
 * unblocks — deliberately excludes `task.create` from COMPLETENESS_GATED_KINDS:
 * a follow-on task set can already exist before the disposition that gates it
 * (see COMPLETENESS_GATED_KINDS's own doc comment on the …3012260f ordering
 * hole), so its presence or absence is not a reliable "still owed" signal the
 * way an architecture write or the closing-synthesis body update is.
 */
const DESIGN_OWED_ARTIFACT_KINDS: ReadonlySet<string> = new Set([
  'arch.createUnit',
  'arch.updateUnit',
  'arch.supersedeUnit',
  'task.updateBody',
]);

/**
 * True when a design session has an operator-approved completeness.disposition
 * for its own bound task but has not yet staged either of the artifact kinds
 * that approval exists to unblock (an architecture-unit write, or the
 * closing-synthesis `task.updateBody`) — i.e. the session still owes work an
 * approval-driven terminal transition must not foreclose. See
 * PlanningOrchestrator.handleApproveDisposition and .checkTerminal, which
 * both consult this before marking a session terminal on an approval: a
 * session refused a gated write (assertCompletenessApproval, above) leaves no
 * other trace that it still owes one, so this is that signal, derived fresh
 * from the session's own staged-intent history rather than tracked
 * separately.
 */
export function sessionOwesGatedDesignArtifacts(sessionId: string): boolean {
  const session = getSession(sessionId);
  if (!session?.task_id || session.session_type !== 'design') return false;
  const taskId = normalizeTaskId(session.task_id);
  const intents = listStagedIntentsBySession(sessionId);

  const approved = intents.some((row) => {
    if (row.kind !== 'completeness.disposition' || row.state !== 'committed') {
      return false;
    }
    const payload = JSON.parse(
      row.payload,
    ) as CompletenessDispositionIntentPayload;
    return normalizeTaskId(payload.taskId) === taskId;
  });
  if (!approved) return false;

  return !intents.some((row) => DESIGN_OWED_ARTIFACT_KINDS.has(row.kind));
}

/**
 * One expected terminal deliverable a workflow's closing-synthesis write
 * requires — satisfied either by ≥1 staged intent of a `matches` kind, or by
 * a `planning.noOp` naming `key` as its `skippedKind` (see
 * assertExpectedTerminalKinds below). `label` is the phrase used in the
 * stage-time refusal message so the operator/session sees which deliverable
 * is unaccounted for, not just a bare kind string.
 */
interface ExpectedTerminalKindGroup {
  key: string;
  label: string;
  matches: ReadonlySet<string>;
}

/**
 * design-architecture-and-followon-required (procedureCore.ts) names two
 * required deliverables beyond the locked decisions themselves — this is
 * that list made machine-readable. Keyed per workflow (session_type) rather
 * than hard-coded so a future workflow can adopt the same mechanism (see the
 * task's locked decision "build this so other kinds can adopt it later") —
 * gate.accrete/seed.stage's own none-forms are NOT migrated onto this table.
 */
const DESIGN_EXPECTED_TERMINAL_KINDS: readonly ExpectedTerminalKindGroup[] = [
  {
    key: 'task.create',
    label: 'follow-on Code tasks (task.create)',
    matches: new Set(['task.create']),
  },
  {
    key: 'architecture',
    label:
      'architecture-unit writes (arch.createUnit / arch.updateUnit / arch.supersedeUnit)',
    matches: new Set([
      'arch.createUnit',
      'arch.updateUnit',
      'arch.supersedeUnit',
    ]),
  },
];

const EXPECTED_TERMINAL_KINDS_BY_WORKFLOW: Readonly<
  Record<string, readonly ExpectedTerminalKindGroup[]>
> = {
  design: DESIGN_EXPECTED_TERMINAL_KINDS,
};

/**
 * Thrown at stage time when a workflow's closing-synthesis `task.updateBody`
 * arrives before every expected terminal kind (EXPECTED_TERMINAL_KINDS_BY_
 * WORKFLOW) is accounted for — by a staged artifact of that kind, or a
 * `planning.noOp` naming it. Names the specific unaccounted-for deliverable
 * so the session (or operator) knows exactly what is missing.
 */
class ExpectedTerminalKindMissingError extends Error {
  constructor(label: string) {
    super(
      `[stagedIntents] closing-synthesis "task.updateBody" is blocked: no ${label} ` +
        'staged for this pass, and no planning.noOp naming this kind — stage the ' +
        'deliverable, or a planning.noOp ({taskId, reason, skippedKind}) explaining ' +
        'why there is none, before staging the closing synthesis.',
    );
    this.name = 'ExpectedTerminalKindMissingError';
  }
}

/**
 * Per-expected-kind XOR (see the task's locked decision 3): for a workflow
 * with an EXPECTED_TERMINAL_KINDS_BY_WORKFLOW entry, its closing-synthesis
 * `task.updateBody` — scoped the same way assertCompletenessApproval scopes
 * COMPLETENESS_GATED_KINDS, to a session bound to the task the write targets
 * — cannot stage until every expected kind is satisfied. This gates on the
 * *presence* of a statement (an artifact or a noOp naming the kind), never on
 * its count or content — design-architecture-and-followon-required's "no
 * minimum count of architecture units or follow-on tasks" still holds; this
 * does not reintroduce a numeric gate, only a mandatory disposition.
 */
function assertExpectedTerminalKinds(
  kind: string,
  payload: unknown,
  sessionId: string | null | undefined,
): void {
  if (kind !== 'task.updateBody' || !sessionId) return;
  const session = getSession(sessionId);
  if (!session?.task_id) return;
  const groups = EXPECTED_TERMINAL_KINDS_BY_WORKFLOW[session.session_type];
  if (!groups) return;

  const boundTaskId = normalizeTaskId(session.task_id);
  const payloadTaskId = extractTaskId(kind, payload);
  if (!payloadTaskId || normalizeTaskId(payloadTaskId) !== boundTaskId) {
    return;
  }

  const intents = listStagedIntentsBySession(sessionId).filter((row) =>
    ACTIVE_STATES.includes(row.state),
  );
  const noOpSkippedKinds = new Set(
    intents
      .filter((row) => row.kind === 'planning.noOp')
      .map((row) => (JSON.parse(row.payload) as NoOpPayload).skippedKind)
      .filter((skippedKind): skippedKind is string => Boolean(skippedKind)),
  );

  for (const group of groups) {
    const satisfiedByArtifact = intents.some((row) =>
      group.matches.has(row.kind),
    );
    if (satisfiedByArtifact) continue;
    if (noOpSkippedKinds.has(group.key)) continue;
    throw new ExpectedTerminalKindMissingError(group.label);
  }
}

/**
 * True once a design session's closing set has actually been *applied* —
 * not merely staged. This is the gate PlanningOrchestrator.completeDesignTask
 * must pass before promoting the bound task to Done: a session that has
 * answered Open Questions (decision.pickOne) and nothing else, or one that
 * parked with only a withdrawn planning.noOp, must not read as complete just
 * because it reached a terminal session reason (see hasStagedDecision's
 * NO_OP_INTENT_KIND inclusion, which admits a withdrawn noOp on its own).
 *
 * Requires both:
 *  1. a *committed* completeness.disposition intent keyed to this session's
 *     own bound task (the same check sessionOwesGatedDesignArtifacts makes),
 *     and
 *  2. every DESIGN_EXPECTED_TERMINAL_KINDS group accounted for by a
 *     *committed* artifact of a matching kind, or a *committed* planning.noOp
 *     naming that group's key as skippedKind — the same predicate
 *     assertExpectedTerminalKinds enforces at stage time, tightened from
 *     ACTIVE_STATES to 'committed' because this check runs at close time,
 *     after the closing set should have been applied, not while it is still
 *     staged.
 */
export function sessionHasAppliedDesignClosingSet(sessionId: string): boolean {
  const session = getSession(sessionId);
  if (!session?.task_id || session.session_type !== 'design') return false;
  const taskId = normalizeTaskId(session.task_id);
  const intents = listStagedIntentsBySession(sessionId);

  const hasCommittedCompleteness = intents.some((row) => {
    if (row.kind !== 'completeness.disposition' || row.state !== 'committed') {
      return false;
    }
    const payload = JSON.parse(
      row.payload,
    ) as CompletenessDispositionIntentPayload;
    return normalizeTaskId(payload.taskId) === taskId;
  });
  if (!hasCommittedCompleteness) return false;

  const committedNoOpSkippedKinds = new Set(
    intents
      .filter(
        (row) => row.kind === 'planning.noOp' && row.state === 'committed',
      )
      .map((row) => (JSON.parse(row.payload) as NoOpPayload).skippedKind)
      .filter((skippedKind): skippedKind is string => Boolean(skippedKind)),
  );

  return DESIGN_EXPECTED_TERMINAL_KINDS.every((group) => {
    const satisfiedByArtifact = intents.some(
      (row) => group.matches.has(row.kind) && row.state === 'committed',
    );
    return satisfiedByArtifact || committedNoOpSkippedKinds.has(group.key);
  });
}

/**
 * Describes one staged terminal artifact for the generated closing-synthesis
 * account below — the title a human reads, independent of the intent kind's
 * payload shape.
 */
function describeStagedArtifactTitle(row: StagedIntentRow): string {
  const payload = JSON.parse(row.payload) as {
    title?: unknown;
    replacement?: { title?: unknown };
  };
  const title =
    row.kind === 'arch.supersedeUnit'
      ? payload.replacement?.title
      : payload.title;
  return typeof title === 'string' && title.trim() ? title.trim() : row.kind;
}

/**
 * Generates parts 4 and 5 of the design closing synthesis — "Architecture
 * pages updated" and "Follow-on Code tasks filed" — from the already-staged
 * terminal-artifact set (plus any noOp markers), at the moment the closing
 * synthesis itself stages. Per the task's design intent: the operator then
 * approves exactly the content they were shown (no payload mutating after
 * approval), and there is a single source of truth rather than a
 * hand-authored duplicate of what staging already recorded.
 */
function generateDesignClosingSynthesisAccount(sessionId: string): {
  architectureLine: string;
  followOnLine: string;
} {
  const intents = listStagedIntentsBySession(sessionId).filter((row) =>
    ACTIVE_STATES.includes(row.state),
  );

  const findNoOpReason = (skippedKind: string): string | undefined =>
    intents
      .filter((row) => row.kind === 'planning.noOp')
      .map((row) => JSON.parse(row.payload) as NoOpPayload)
      .find((p) => p.skippedKind === skippedKind)?.reason;

  const architectureGroup = DESIGN_EXPECTED_TERMINAL_KINDS.find(
    (group) => group.key === 'architecture',
  )!;
  const archRows = intents.filter((row) =>
    architectureGroup.matches.has(row.kind),
  );
  const architectureLine = archRows.length
    ? `(4) Architecture pages updated — ${archRows
        .map((row) => describeStagedArtifactTitle(row))
        .join('; ')}`
    : `(4) Architecture pages updated — none — these decisions change no ` +
      `architecture page${
        findNoOpReason('architecture')
          ? ` (${findNoOpReason('architecture')})`
          : ''
      }`;

  const taskRows = intents.filter((row) => row.kind === 'task.create');
  const followOnLine = taskRows.length
    ? `(5) Follow-on Code tasks filed — ${taskRows
        .map((row) => describeStagedArtifactTitle(row))
        .join('; ')}`
    : `(5) Follow-on Code tasks filed — none — no implementation work beyond ` +
      `the locked decisions${
        findNoOpReason('task.create')
          ? ` (${findNoOpReason('task.create')})`
          : ''
      }`;

  return { architectureLine, followOnLine };
}

/**
 * Injects the generated parts 4/5 account into a design closing-synthesis
 * `task.updateBody` at stage time — appended to `decisionProposal` (so the
 * operator approves exactly the content they were shown — no payload
 * mutating after approval) and into `sections.implementationNotes` (so the
 * generated account survives on the durable task page even though the
 * authored synthesis no longer carries it twice — the task's "the durable
 * record must survive" constraint). A no-op for any other kind, or for a
 * task.updateBody not scoped to a design session's own bound task (e.g. a
 * groom/ops session's unrelated task.updateBody use).
 */
/**
 * Thrown at stage time when a session-originated `task.setStatus` targets
 * Done — Done is set by the orchestrator on the session's natural terminal,
 * never proposed by a session (groom, design, or ops alike). Refusing here,
 * before the row is ever inserted, keeps a session's own illegitimate
 * proposal from leaving a permanent `rejected` row that the planning-session
 * closure guard (`intents.some((i) => i.state === 'rejected')`) would then
 * treat as a blocker forever.
 */
export class SessionStagedDoneError extends Error {
  constructor(taskId: string) {
    super(
      `[stagedIntents] "task.setStatus" -> Done for task "${taskId}" is refused: Done is set by the ` +
        "orchestrator on the session's natural terminal, and is never a session's to propose — this " +
        'applies to every planning session (groom, design, or ops).',
    );
    this.name = 'SessionStagedDoneError';
  }
}

/**
 * Stage-time twin of TaskWriteCommands's apply-time transition guard
 * (VALID_TRANSITIONS['In Progress'] has no Done): rejects a session-staged
 * `task.setStatus` -> Done before it ever becomes a `staged` row, so it
 * cannot later be refused-and-rejected and poison the closure guard. Gated on
 * the staging intent carrying a sessionId (a session-originated write) — a
 * human-staged task.setStatus (no sessionId) is unaffected.
 */
function assertNotSessionStagedDone(
  kind: string,
  payload: unknown,
  sessionId: string | null | undefined,
): void {
  if (kind !== 'task.setStatus' || !sessionId) return;
  const p = payload as Partial<SetStatusPayload> | null;
  if (p?.status !== 'Done') return;
  throw new SessionStagedDoneError(p.taskId ?? 'unknown');
}

/**
 * Thrown at stage time when a `task.setStatus` targets the task's own
 * current (cached) status — never a legal transition (isValidTransition has
 * no self-loops; see statusCanonical.ts), so it would only ever fail later
 * at commit time and land in `needs_revision` as an "invalid status
 * transition ... X -> X" the staging session has no legal way to retire
 * (intent.withdraw refuses needs_revision, and the only "corrected" retry is
 * the exact same self-transition). Refusing here, before the row is ever
 * inserted, means the caller gets an actionable error synchronously instead
 * of an orphaned stuck intent.
 */
class SameStatusSelfTransitionError extends Error {
  constructor(taskId: string, status: string) {
    super(
      `[stagedIntents] "task.setStatus" -> ${status} for task "${taskId}" is a no-op: the task is ` +
        `already at "${status}" — this would only fail later as an invalid ${status} -> ${status} ` +
        'transition. Do not stage this intent; the task already reflects the desired status.',
    );
    this.name = 'SameStatusSelfTransitionError';
  }
}

/**
 * Stage-time twin of TaskWriteCommands.setStatus's apply-time transition
 * guard, scoped to the same-status case specifically (isValidTransition
 * already rejects every other illegal transition at commit time, but a
 * same-status self-transition is common enough — e.g. a corrective
 * task.setStatus proposed against a stale cached view of the task's status —
 * to warrant catching it before it becomes a permanently stuck
 * needs_revision row). Compares against the cached status (the same source
 * of truth TaskWriteCommands.setStatus itself reads), so it is a no-op when
 * the cache has no row yet (a brand-new task) rather than blocking staging
 * on a cache miss.
 */
function assertNotSameStatusSelfTransition(
  kind: string,
  payload: unknown,
): void {
  if (kind !== 'task.setStatus') return;
  const p = payload as Partial<SetStatusPayload> | null;
  if (!p?.taskId || !p?.status) return;
  const current = getCachedStatus(p.taskId);
  if (current && current === p.status) {
    throw new SameStatusSelfTransitionError(p.taskId, p.status);
  }
}

function applyDesignClosingSynthesisGeneration(
  kind: string,
  payload: unknown,
  sessionId: string | null | undefined,
  decisionProposal: string | null | undefined,
): { payload: unknown; decisionProposal: string | null | undefined } {
  if (kind !== 'task.updateBody' || !sessionId) {
    return { payload, decisionProposal };
  }
  const session = getSession(sessionId);
  if (!session?.task_id || session.session_type !== 'design') {
    return { payload, decisionProposal };
  }
  const boundTaskId = normalizeTaskId(session.task_id);
  const payloadTaskId = extractTaskId(kind, payload);
  if (!payloadTaskId || normalizeTaskId(payloadTaskId) !== boundTaskId) {
    return { payload, decisionProposal };
  }

  const { architectureLine, followOnLine } =
    generateDesignClosingSynthesisAccount(sessionId);
  const generatedAccount = `${architectureLine}\n${followOnLine}`;

  const p = payload as UpdateBodyPayload;
  const nextPayload: UpdateBodyPayload = {
    ...p,
    sections: {
      ...p.sections,
      implementationNotes: p.sections.implementationNotes
        ? `${p.sections.implementationNotes}\n\n${generatedAccount}`
        : generatedAccount,
    },
  };
  const nextDecisionProposal = decisionProposal?.trim()
    ? `${decisionProposal.trim()}\n\n${generatedAccount}`
    : generatedAccount;

  return { payload: nextPayload, decisionProposal: nextDecisionProposal };
}

export function stageIntent(
  kind: string,
  payload: unknown,
  projectId: string,
  groupId?: string | null,
  sessionId?: string | null,
  decisionProposal?: string | null,
  groomProposal?: GroomProposalFields | null,
  explicitSupersedes?: string | null,
  milestone?: string | null,
  investigation?: string | null,
): StagedIntent {
  // Normalize a caller-supplied milestone (DB UUID, display name, or already
  // the canonical short id) to the canonical short id before it ever reaches
  // the row — resolveMilestoneForProject is a no-op on an already-canonical
  // value, so the server-derived ctx.milestone path is unaffected. An
  // unresolvable value rejects at stage time rather than silently spawning a
  // shadow key nothing queries.
  const resolvedMilestone =
    milestone != null ? resolveMilestoneForProject(projectId, milestone) : null;

  if (kind === 'decision.pickOne') {
    validateDecisionPickOnePayload(
      payload,
      groupId,
      decisionProposal,
      investigation,
    );
    const pickOne = payload as DecisionPickOnePayload;
    const verified = verifyStateClaims({
      sessionId,
      projectId,
      texts: [
        pickOne.prompt,
        ...pickOne.options.flatMap((o) => [o.label, o.description]),
      ],
      claims: pickOne.stateClaims,
    });
    if (verified.length > 0) pickOne.stateClaims = verified;
    else delete pickOne.stateClaims;
    assertNoMeasurementHandoff(payload, projectId, sessionId);
  }
  if (kind === 'session.requestCapability') {
    validateCapabilityRequestPayload(payload, projectId, sessionId);
    validateCapabilityRequestDoesNotCarryGroup(groupId);
  }
  if (kind === 'planning.noOp') {
    validateNoOpPayload(payload);
    assertOpsNoOpNotOverBlockedJournal(payload, projectId, sessionId);
  }
  if (kind === 'review.dispute') {
    validateReviewDisputePayload(payload, groupId, decisionProposal);
  }
  if (kind === 'test.request') {
    validateTestRequestPayload(payload, groupId, projectId);
  }
  if (kind === 'test.override') {
    validateTestOverridePayload(payload, groupId, sessionId);
  }
  if (kind === 'gate.verify') {
    validateGateVerifyPayload(payload, projectId);
  }
  if (kind === 'ops.prIntent') {
    validateOpsPrIntentPayload(payload, groupId);
  }
  assertArchStoreAdopted(kind, projectId, sessionId);
  if (kind === 'arch.updateUnit') {
    validateArchUpdateUnitPayload(payload);
  }
  if (kind === 'arch.supersedeUnit') {
    validateArchSupersedeUnitPayload(payload);
  }

  assertNoMigrationNumberOwnership(kind, payload, sessionId, projectId);
  assertSessionTaskBinding(kind, payload, sessionId, groupId);
  assertNotSessionStagedDone(kind, payload, sessionId);
  assertNotSameStatusSelfTransition(kind, payload);
  assertCompletenessApproval(kind, sessionId);
  assertCompletenessRequiresDecision(kind, sessionId);
  assertDesignTaskCreateHasPriority(kind, payload, sessionId);
  assertNoOutstandingCapabilityRequest(kind, sessionId);
  assertOpsBlockedClosureRequestedCapability(kind, payload, sessionId);
  assertExpectedTerminalKinds(kind, payload, sessionId);
  assertTaskCreateGrouped(kind, sessionId, groupId);
  assertGroomTaskCreateNotDesignFollowOn(kind, sessionId);
  assertGroomBodyEditGrouped(kind, sessionId, groupId);
  assertTaskGroupConsistency(payload, groupId, sessionId, explicitSupersedes);
  assertDependencyDispositions(kind, payload, groupId, sessionId, projectId);
  sweepGroomBodyEditsIntoGroup(sessionId, groupId);

  ({ payload, decisionProposal } = applyDesignClosingSynthesisGeneration(
    kind,
    payload,
    sessionId,
    decisionProposal,
  ));

  const taskId = extractTaskId(kind, payload);
  const titleKey = extractTitleKey(kind, payload);
  const promptKey = extractPromptKey(kind, payload);
  const payloadHash = hashIntentPayload(payload);
  const now = Date.now();
  const groomProposalJson = groomProposal
    ? JSON.stringify(groomProposal)
    : null;

  let explicitValid: StagedIntentRow | undefined;
  if (explicitSupersedes && sessionId) {
    const explicit = getStagedIntentRow(explicitSupersedes);
    if (!explicit) {
      throw new ExplicitSupersedesError(
        `explicit supersedes target "${explicitSupersedes}" was not found`,
      );
    }
    if (explicit.kind !== kind) {
      throw new ExplicitSupersedesError(
        `explicit supersedes target "${explicitSupersedes}" has kind "${explicit.kind}", expected "${kind}"`,
      );
    }
    if (explicit.project_id !== projectId) {
      throw new ExplicitSupersedesError(
        `explicit supersedes target "${explicitSupersedes}" belongs to a different project`,
      );
    }
    if (explicit.session_id !== sessionId) {
      throw new ExplicitSupersedesError(
        `explicit supersedes target "${explicitSupersedes}" belongs to a different session`,
      );
    }
    if (!EXPLICIT_SUPERSEDES_ALLOWED_STATES.includes(explicit.state)) {
      throw new ExplicitSupersedesError(
        `explicit supersedes target "${explicitSupersedes}" is in state "${explicit.state}" and cannot be ` +
          `superseded; ${explicitSupersedesAlternative(explicit.state)}`,
      );
    }
    if (!isBlockedStagedIntentRow(explicit)) {
      logger.warn(
        `[stagedIntents] explicit supersedes target "${explicitSupersedes}" ` +
          EXPLICIT_SUPERSEDES_UNBLOCKED_TARGET_MESSAGE,
      );
    }
    explicitValid = explicit;
  }

  const existing = explicitValid
    ? explicitValid
    : taskId
      ? kind === 'journal.setState' &&
        typeof (payload as { state?: unknown } | null)?.state === 'string'
        ? findActiveStagedOpsTransitionForState(
            projectId,
            taskId,
            (payload as { state: string }).state,
          )
        : findActiveStagedIntentForTask(projectId, kind, taskId)
      : promptKey && sessionId
        ? findActiveDecisionPickOneForSession(sessionId, promptKey)
        : titleKey && sessionId
          ? findActiveStagedIntentByTitleForSession(
              projectId,
              kind,
              sessionId,
              titleKey,
            )
          : undefined;

  if (existing) {
    if (existing !== explicitValid && existing.payload_hash === payloadHash) {
      if (groupId && groupId !== existing.group_id) {
        const grouped = setStagedIntentGroup(existing.id, groupId);
        broadcastIntentChange(rowToApi(grouped));
        return rowToApi(grouped);
      }
      return rowToApi(existing);
    }
    assertReadyPathGrouped(kind, payload, groupId);
    assertOpsTerminalGrouped(kind, payload, groupId, sessionId);
    assertGroomBodySectionAllowed(kind, payload, sessionId);
    const newRow: StagedIntentRow = {
      id: randomUUID(),
      kind,
      payload: JSON.stringify(payload ?? null),
      payload_hash: payloadHash,
      task_id: taskId,
      project_id: projectId,
      session_id: sessionId ?? null,
      group_id: groupId ?? null,
      milestone: resolvedMilestone ?? existing.milestone ?? null,
      state: 'staged',
      supersedes: null,
      annotation: null,
      decision_proposal: decisionProposal ?? null,
      investigation: investigation ?? null,
      groom_proposal: groomProposalJson,
      advisory: null,
      disposition_reason: null,
      answer: null,
      applied_task_id: null,
      created_at: now,
      updated_at: now,
    };
    const supersededRow = supersedeStagedIntent(existing.id, newRow);
    const superseded = rowToApi(supersededRow);
    broadcastIntentChange(superseded);
    attemptGateVerifyAutoCommitOnStage(supersededRow);
    return superseded;
  }

  assertReadyPathGrouped(kind, payload, groupId);
  assertOpsTerminalGrouped(kind, payload, groupId, sessionId);
  assertGroomBodySectionAllowed(kind, payload, sessionId);
  const row: StagedIntentRow = {
    id: randomUUID(),
    kind,
    payload: JSON.stringify(payload ?? null),
    payload_hash: payloadHash,
    task_id: taskId,
    project_id: projectId,
    session_id: sessionId ?? null,
    group_id: groupId ?? null,
    milestone: resolvedMilestone,
    state: 'staged',
    supersedes: null,
    annotation: null,
    decision_proposal: decisionProposal ?? null,
    investigation: investigation ?? null,
    groom_proposal: groomProposalJson,
    advisory: null,
    disposition_reason: null,
    answer: null,
    applied_task_id: null,
    created_at: now,
    updated_at: now,
  };
  insertStagedIntent(row);
  const staged = rowToApi(row);
  broadcastIntentChange(staged);
  attemptGateVerifyAutoCommitOnStage(row);
  return staged;
}

/**
 * Fire-and-forget auto-commit attempt for a just-(re)staged `gate.verify`
 * row, using the module-level SessionManager/PlanningOrchestrator instances
 * createStagedIntentsRouter wires in. Never awaited by stageIntent — stays
 * synchronous for every caller (notably AgentSession.recordGateVerifyDisposition,
 * which stages mid-turn and returns the row synchronously to the MCP tool
 * caller). If the staging session's turn is still in flight,
 * autoCommitGateVerifyIntent's SessionIncompleteError catch defers to the
 * sessionManager 'message' listener's turn-boundary retry instead of
 * failing here.
 */
function attemptGateVerifyAutoCommitOnStage(row: StagedIntentRow): void {
  if (row.kind !== 'gate.verify') return;
  void autoCommitGateVerifyIntent(
    row,
    stagedIntentSessionManager,
    stagedIntentPlanningOrchestrator,
  ).catch((err) => {
    logger.error(
      `[stagedIntents] gate.verify auto-commit failed for ${row.id}: ${err instanceof Error ? err.message : err}`,
    );
  });
}

/** The state at which an ops_journal entry becomes an operator-reviewable
 *  decision — the point both the HTTP route and the staged-intent apply path
 *  mirror it into a staged_intent so it renders on the decision surface
 *  (DecisionPanel reads staged_intent, not ops_journal). */
export const STAGED_PROPOSAL_STATE: OpsState = 'staged-proposal';

/** Best-effort short human-readable summary of a journal entry's finding for
 *  the staged intent's `decisionProposal` — the payload itself carries the
 *  full structured finding, this is just the panel headline. */
function summarizeJournalDecision(entry: OpsJournalEntry): string {
  const finding = entry.findingOrProposal;
  if (typeof finding === 'string' && finding.trim()) return finding.trim();
  if (finding && typeof finding === 'object') {
    const candidate =
      (finding as Record<string, unknown>).summary ??
      (finding as Record<string, unknown>).proposal;
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return `ops_journal proposal for ${entry.taskId} — awaiting sign-off`;
}

/**
 * Stage (or re-stage) the journal.setState decision for this entry so it
 * shows up on the decision surface. Shared by both paths that can drive an
 * ops_journal entry to staged-proposal — the direct HTTP write
 * (routes/opsJournal.ts) and a dispatched session's staged journal.setState
 * intent (applyIntent's 'journal.setState' case below) — so a staged-proposal
 * reached either way produces exactly one operator-dispositionable decision.
 * Idempotent: stageIntent keys journal.setState on taskId
 * (findActiveStagedIntentForTask), so a second call for the same entry either
 * no-ops (unchanged payload hash) or supersedes the prior mirror, never
 * producing a second competing decision card.
 */
export function stageJournalDecision(
  entry: OpsJournalEntry,
  sessionId: string | null,
): void {
  stageIntent(
    'journal.setState',
    {
      taskId: entry.taskId,
      state: entry.state,
      fields: {
        disposition: entry.disposition,
        findingOrProposal: entry.findingOrProposal,
        evidence: entry.evidence,
        resolution: entry.resolution,
      },
    },
    entry.project,
    null,
    sessionId,
    summarizeJournalDecision(entry),
    null,
    null,
    entry.milestone,
  );
}

/**
 * Mirrors a committed journal.setState intent onto the decision surface when
 * its apply *transitioned* the entry into staged-proposal — the staged-intent
 * apply path's counterpart to the mirror in routes/opsJournal.ts's POST
 * /api/ops-journal/:taskId/state handler. Must run only after `intent` has
 * already transitioned out of 'staged'/'approved' (i.e. after
 * transitionStagedIntent(intent.id, 'committed', ...) has returned):
 * stageJournalDecision's dedup (findActiveStagedIntentForTask) matches on
 * (project, kind, taskId) among *active* rows only, and this very intent — if
 * still active — would otherwise be the row it collides with.
 *
 * `previousState` is the entry's state immediately before this intent's
 * apply (applyIntent's 'journal.setState' case returns it from
 * setEntryState). Mirroring only fires when that prior state was NOT already
 * staged-proposal — otherwise a self-transition (staged-proposal ->
 * staged-proposal, legal per isValidOpsTransition's from === to case) would
 * re-stage a byte-identical journal.setState intent on every commit, forever,
 * since the entry never actually left staged-proposal for this to be a real
 * decision update.
 */
function mirrorJournalDecisionIfStagedProposal(
  intent: StagedIntent,
  previousState: OpsState | undefined,
): void {
  if (intent.kind !== 'journal.setState') return;
  if (previousState === STAGED_PROPOSAL_STATE) return;
  const payload = intent.payload as JournalSetStatePayload;
  const updated = getOpsJournalEntry(payload.taskId);
  if (updated && updated.state === STAGED_PROPOSAL_STATE) {
    stageJournalDecision(updated, intent.sessionId ?? null);
  }
}

/**
 * Automatic reconciliation for an Operational completing intent, run once
 * its journal.setState -> "applied-pending-confirm" transition has applied
 * (applyIntent's 'journal.setState' case, above). This is the replacement
 * for the manual applied-pending-confirm -> resolved confirmation that has
 * never been taken in practice (task 3b822f91-52f3-8180): a pass drives the
 * journal straight to "resolved" and closes the task, with no operator
 * involvement; a failure stages an interrupting journal.setState -> "blocked"
 * intent naming the mismatch, so only a failed reconciliation ever reaches
 * the operator.
 */
async function reconcileOpsCompletion(
  projectId: string,
  taskId: string,
  assertion: OpsReconciliationAssertion,
): Promise<void> {
  if (assertion.passed) {
    setEntryState(taskId, 'resolved', {
      resolution: { assertion: assertion.description, passed: true },
    });
    const opsSession = getLatestOpsSessionByTaskId(taskId);
    if (opsSession) {
      try {
        await closeDeferredOpsTask(opsSession);
      } catch (err) {
        logger.error(
          `[stagedIntents] deferred close failed for task ${taskId}: ${err}`,
        );
      }
    }
    return;
  }

  const entry = getOpsJournalEntry(taskId);
  if (!entry) return;
  stageIntent(
    'journal.setState',
    {
      taskId,
      state: 'blocked',
      fields: {
        resolution: {
          assertion: assertion.description,
          passed: false,
          mismatch: assertion.mismatch,
        },
      },
    },
    projectId,
    null,
    null,
    `Reconciliation failed for ${taskId}: ${assertion.mismatch ?? assertion.description}`,
    null,
    null,
    entry.milestone,
  );
}

/**
 * States the owning session may withdraw from — ACTIVE_STATES (declared later
 * in this file) plus needs_revision, so a session whose correct revision is
 * "no decision now" can retire its own blocked intents.
 */
const WITHDRAWABLE_STATES: StagedIntentState[] = [
  'staged',
  'approved',
  'needs_revision',
];

/** The window withdrawGateVerifyMirror retires from — a reconciler-retired mirror is never needs_revision. */
const GATE_VERIFY_MIRROR_WITHDRAWABLE_STATES: StagedIntentState[] = [
  'staged',
  'approved',
];

/**
 * Thrown by withdrawIntent when the withdrawal cannot be honoured — never
 * silently dropped, mirroring ExplicitSupersedesError's shape above.
 */
export class IntentWithdrawError extends Error {
  constructor(message: string) {
    super(`[stagedIntents] ${message}`);
    this.name = 'IntentWithdrawError';
  }
}

/**
 * A session's self-caught-mistake escape hatch (the confirmed-bug fix): a
 * dispatched planning session can withdraw an intent it staged itself,
 * before an operator has disposed of it, instead of the only channel being
 * prose in its closing message that carries no weight in the apply path.
 * Unlike a reject disposition, this is not an operator action — it requires
 * no operator involvement and never resumes the session (there is nothing
 * for the session to be told; it already knows why, since it asked for
 * this). Authorised only against the calling session's own intents, reusing
 * the same ownership-check shape as explicitSupersedes (stageIntent above:
 * `explicit.session_id !== sessionId`). Moves the intent straight to the
 * terminal `withdrawn` state with the supplied reason recorded as its
 * `dispositionReason`, so the decision surface shows why the intent
 * disappeared rather than it silently vanishing.
 */
export function withdrawIntent(
  intentId: string,
  reason: string,
  sessionId: string,
): StagedIntent {
  const trimmedReason = reason.trim();
  if (!trimmedReason) {
    throw new IntentWithdrawError(
      'a non-empty reason is required to withdraw an intent',
    );
  }

  const row = getStagedIntentRow(intentId);
  if (!row) {
    throw new IntentWithdrawError(`staged intent "${intentId}" was not found`);
  }
  if (row.session_id !== sessionId) {
    throw new IntentWithdrawError(
      `staged intent "${intentId}" was not staged by this session and cannot be withdrawn by it`,
    );
  }
  if (!WITHDRAWABLE_STATES.includes(row.state)) {
    throw new IntentWithdrawError(
      `staged intent "${intentId}" is in state "${row.state}" and cannot be withdrawn`,
    );
  }

  const withdrawn = transitionStagedIntent(intentId, 'withdrawn', {
    dispositionReason: trimmedReason,
  });
  const withdrawnIntent = rowToApi(withdrawn);
  broadcastIntentChange(withdrawnIntent);

  recordEvent({
    event_type: 'staged_intent_disposition',
    actor_type: 'ai',
    actor_id: sessionId,
    project_id: withdrawnIntent.projectId,
    task_id: row.task_id,
    payload: { intentId, disposition: 'withdrawn', reason: trimmedReason },
  });

  return withdrawnIntent;
}

/**
 * Thrown by dispositionStrandedIntent when the disposition cannot be
 * honoured — never silently dropped, mirroring IntentWithdrawError above.
 */
export class StrandedIntentDispositionError extends Error {
  constructor(message: string) {
    super(`[stagedIntents] ${message}`);
    this.name = 'StrandedIntentDispositionError';
  }
}

/** States a stranded intent may still be dispositioned from — the withdrawable states plus the two dispatched-group-verify transients (see StagedIntentState's doc comment). */
const STRANDED_DISPOSITIONABLE_STATES: StagedIntentState[] = [
  'staged',
  'approved',
  'pending_verification',
  'needs_revision',
];

/**
 * An ops session's disposition of an intent left stranded by a *different*
 * session that has since terminated — the gap withdrawIntent doesn't cover
 * (that one only ever reaches the calling session's own intents). This is
 * the opposite authorization shape: it is authorized *because* the owning
 * session is no longer live, not because the caller staged the row itself,
 * so it deliberately does not reuse withdrawIntent's `row.session_id !==
 * sessionId` ownership predicate — copying that check would reject every
 * intent this verb exists to handle, since a stranded intent's owner is by
 * definition someone other than the (live) caller.
 *
 * A session's termination no longer auto-reaps its `staged`/`approved`
 * rows (see reapStagedIntentsForNeverStagedSession, db/queries.ts) — those
 * are findings awaiting operator disposition, not invalidated by the
 * session's own death. This verb is the operator-driven disposition path
 * for exactly that case, plus the residual reaping never covered: a row
 * wedged in the transient `pending_verification` / `needs_revision` states
 * (a dispatched group's verify pass never resolved before its session
 * died). Moves the intent to the terminal `superseded` state (not
 * `withdrawn` — that state is reserved for a session's own self-correction)
 * with the supplied reason recorded as its `dispositionReason`.
 */
export function dispositionStrandedIntent(
  intentId: string,
  reason: string,
  callerSessionId: string,
): StagedIntent {
  const trimmedReason = reason.trim();
  if (!trimmedReason) {
    throw new StrandedIntentDispositionError(
      'a non-empty reason is required to disposition a stranded intent',
    );
  }

  const row = getStagedIntentRow(intentId);
  if (!row) {
    throw new StrandedIntentDispositionError(
      `staged intent "${intentId}" was not found`,
    );
  }
  if (!row.session_id) {
    throw new StrandedIntentDispositionError(
      `staged intent "${intentId}" has no owning session and is not a stranded intent`,
    );
  }
  const owningSession = getSession(row.session_id);
  if (!owningSession || !TERMINAL_SESSION_STATUSES.has(owningSession.status)) {
    throw new StrandedIntentDispositionError(
      `staged intent "${intentId}" is owned by session "${row.session_id}", which is still live — only an intent stranded by a terminated session can be dispositioned this way`,
    );
  }
  if (!STRANDED_DISPOSITIONABLE_STATES.includes(row.state)) {
    throw new StrandedIntentDispositionError(
      `staged intent "${intentId}" is in state "${row.state}" and cannot be dispositioned`,
    );
  }

  // pending_verification has no direct edge to `superseded` (only to
  // `staged` or `needs_revision`) — hop through needs_revision first, same
  // precedent as transitionRejectedIntent's pending_verification -> rejected hop.
  const current =
    row.state === 'pending_verification'
      ? transitionStagedIntent(intentId, 'needs_revision')
      : row;
  const dispositioned = transitionStagedIntent(current.id, 'superseded', {
    dispositionReason: trimmedReason,
  });
  const dispositionedIntent = rowToApi(dispositioned);
  broadcastIntentChange(dispositionedIntent);

  recordEvent({
    event_type: 'staged_intent_disposition',
    actor_type: 'ai',
    actor_id: callerSessionId,
    project_id: dispositionedIntent.projectId,
    task_id: row.task_id,
    payload: {
      intentId,
      disposition: 'superseded',
      reason: trimmedReason,
      owningSessionId: row.session_id,
      dispositionedBy: callerSessionId,
    },
  });

  return dispositionedIntent;
}

/**
 * System-initiated retirement of a live Human-Observation mirror intent —
 * called from gateReconciler's level-triggered mirror scan
 * (reconcileHumanObservationMirrors, via the GateItemMirrorSink wired in
 * server.ts) once the backing gate_item has resolved via
 * GateReadinessPanel's direct path or been reclassified away from
 * Human-Observation, so the Decision Inbox never shows a stale card. Unlike
 * withdrawIntent, this carries no session-ownership check — it is not a
 * session's self-correction, it is the reconciler retiring its own mirror.
 * A no-op if the intent already left the withdrawable staged/approved
 * window (e.g. the operator applied it in the same tick this ran).
 */
export function withdrawGateVerifyMirror(
  intentId: string,
  reason: string,
): void {
  if (gateVerifyIntentsBeingApplied.has(intentId)) return;
  const row = getStagedIntentRow(intentId);
  if (!row || !GATE_VERIFY_MIRROR_WITHDRAWABLE_STATES.includes(row.state))
    return;

  const withdrawn = transitionStagedIntent(intentId, 'withdrawn', {
    dispositionReason: reason,
  });
  const withdrawnIntent = rowToApi(withdrawn);
  broadcastIntentChange(withdrawnIntent);

  recordEvent({
    event_type: 'staged_intent_disposition',
    actor_type: 'system',
    actor_id: 'gate-reconciler',
    project_id: withdrawnIntent.projectId,
    task_id: row.task_id,
    payload: { intentId, disposition: 'withdrawn', reason },
  });
}

function withdrawJournalMirrorRow(row: StagedIntentRow, reason: string): void {
  if (gateVerifyIntentsBeingApplied.has(row.id)) return;
  const current = getStagedIntentRow(row.id);
  if (!current || !WITHDRAWABLE_STATES.includes(current.state)) return;
  const withdrawn = rowToApi(
    transitionStagedIntent(row.id, 'withdrawn', { dispositionReason: reason }),
  );
  broadcastIntentChange(withdrawn);
  recordEvent({
    event_type: 'staged_intent_disposition',
    actor_type: 'system',
    actor_id: 'ops-journal',
    project_id: withdrawn.projectId,
    task_id: row.task_id,
    payload: { intentId: row.id, disposition: 'withdrawn', reason },
  });
}

function activeStagedProposalMirrors(): StagedIntentRow[] {
  return listAllActiveJournalSetStateIntents().filter((row) => {
    const payload = rowToApi(row).payload as JournalSetStatePayload;
    return payload.state === STAGED_PROPOSAL_STATE;
  });
}

/**
 * Retires the staged-proposal journal.setState mirror(s) for a task whose
 * ops_journal entry just left staged-proposal (the sink wired in server.ts).
 */
export function retireJournalMirrorsOnExit(
  entry: { taskId: string; project: string },
  newState: OpsState,
): void {
  const wanted = normalizeTaskId(entry.taskId);
  for (const row of activeStagedProposalMirrors()) {
    if (row.project_id !== entry.project) continue;
    if (!row.task_id || normalizeTaskId(row.task_id) !== wanted) continue;
    withdrawJournalMirrorRow(
      row,
      `ops_journal entry left staged-proposal (now ${newState})`,
    );
  }
}

/** Level-triggered: withdraws staged-proposal mirrors whose entry is gone or no longer at staged-proposal. */
export function sweepOrphanedJournalMirrors(): void {
  for (const row of activeStagedProposalMirrors()) {
    const payload = rowToApi(row).payload as JournalSetStatePayload;
    const entry = getOpsJournalEntry(payload.taskId);
    if (entry && entry.state === STAGED_PROPOSAL_STATE) continue;
    withdrawJournalMirrorRow(
      row,
      entry
        ? `ops_journal entry is no longer at staged-proposal (now ${entry.state})`
        : 'ops_journal entry no longer exists',
    );
  }
}

/**
 * Archive and the structural intents (body/property rewrites) are
 * human-apply-only — applied through the device-auth apply path, never a
 * session credential. See Technical Architecture § Authority-vs-drift.
 */
const HUMAN_APPLY_ONLY_KINDS: ReadonlySet<string> = new Set([
  'task.updateBody',
  'task.patchBodySection',
  'task.setProperties',
  'task.setType',
  'task.archive',
  'task.move',
  'gate.accrete',
  'seed.stage',
  'journal.setState',
  'arch.createUnit',
  'arch.updateUnit',
  'arch.supersedeUnit',
  'gate.verify',
]);

type ApplyActorType = 'human' | 'session' | 'system';

interface AutoApproveEvidence {
  standard: 'code-auto-approve' | 'triage-clean';
  standardVersion: string;
  tripwireVersion?: string;
  conditions: Array<{ id: string; passed: boolean; value?: unknown }>;
  tripwireMatches?: unknown[];
  verdict?: string;
}

class HumanApplyOnlyError extends Error {
  constructor(kind: string) {
    super(
      `[stagedIntents] "${kind}" is human-apply-only and cannot be applied by a session credential`,
    );
    this.name = 'HumanApplyOnlyError';
  }
}

/**
 * Defence-in-depth for a kind whose own validator refuses grouping (and so
 * should never reach applyIntent's switch via a group commit) — names the
 * failure instead of falling through to the generic unknown-kind throw, so
 * a stranded row from any future path is at least dispositionable with a
 * legible reason rather than wedging the whole group.
 */
class NotOperatorAppliableError extends Error {
  constructor(kind: string) {
    super(
      `[stagedIntents] "${kind}" is not operator-appliable — it applies only via its own ` +
        'mechanical auto-grant, never an operator apply or group commit',
    );
    this.name = 'NotOperatorAppliableError';
  }
}

/** The operator's pick for a Human-Observation mirror intent's disposition — see GateVerifyIntentPayload.origin. */
interface GateVerifyMirrorDisposition {
  disposition:
    | 'pass'
    | 'fail'
    | 'needs-setup'
    | 'deferred'
    | 'not-yet-triggerable';
  evidence?: unknown;
}

/**
 * Thrown from applyIntent when a task.create/arch.createUnit's `supersedes`
 * target already applied — its `applied_task_id` is set — so re-running the
 * create would mint a duplicate. This is the apply-time twin of
 * ExplicitSupersedesError's stage-time refusal of a `committed` target: that
 * check only sees the target's `state`, which can lag reality. A supersede
 * staged while the target was still staged/approved (the explicit path
 * allows both; the implicit title-dedup path only ever matches those two)
 * can pass cleanly, and then the target's own apply can go on to succeed
 * (creating the real task) while its own staged/approved -> committed
 * transition loses a race against that very supersede and never lands —
 * see StagedIntentRow.applied_task_id's doc comment for the full mechanics.
 * `state` alone would miss that target entirely; `applied_task_id` doesn't.
 */
class AlreadyAppliedCreateSupersedeError extends Error {
  constructor(
    public readonly supersedingIntentId: string,
    public readonly supersededIntentId: string,
    public readonly resultId: string,
  ) {
    super(
      `[stagedIntents] refusing to apply "${supersedingIntentId}" — the intent it supersedes ` +
        `("${supersededIntentId}") already applied and produced "${resultId}"; applying this would ` +
        'create a duplicate. Stage a task.setProperties/task.updateBody against the existing result ' +
        'instead of re-creating it.',
    );
    this.name = 'AlreadyAppliedCreateSupersedeError';
  }
}

/**
 * Records the apply-time refusal above to the audit trail, naming both
 * intent ids (and the entity id the target already produced) so the
 * situation is diagnosable from the audit log alone rather than only from
 * the pushback text a session sees.
 */
function recordAlreadyAppliedCreateSupersedeRefusal(
  intent: StagedIntent,
  supersededIntentId: string,
  resultId: string,
): void {
  recordEvent({
    event_type: 'staged_intent_create_supersede_noop',
    actor_type: 'system',
    actor_id: intent.sessionId ?? null,
    project_id: intent.projectId,
    task_id: null,
    payload: {
      supersedingIntentId: intent.id,
      supersededIntentId,
      resultId,
      kind: intent.kind,
    },
  });
}

/**
 * Apply-time idempotency survey for every kind applyIntent's switch handles —
 * the "cascade" this task's audit calls for: task.create's exposure (a
 * duplicate-mint on re-application) is not unique to that one kind, so every
 * kind here is either guarded against it or documented as safe by
 * construction.
 *
 * - task.create, arch.createUnit: NOT idempotent — each apply mints a new
 *   entity. Guarded above via `applied_task_id` (see
 *   AlreadyAppliedCreateSupersedeError).
 * - arch.updateUnit, arch.supersedeUnit: NOT naturally idempotent (each
 *   apply advances a version), but self-guarding: both take an explicit
 *   `baseVersion` and reject a stale one (StaleArchUnitVersionError /
 *   ArchUnitAlreadySupersededError) — a re-application against an
 *   already-advanced unit fails closed rather than silently repeating.
 * - task.move: NOT idempotent (creates a task at the target + archives the
 *   source each apply) but shares none of task.create's exposure: it is
 *   HUMAN_APPLY_ONLY, dedups on the *source* task id (not a title a session
 *   might re-emit), and is never staged by the redrive/design-session flow
 *   that produced this task's incident — a second manual move of an
 *   already-archived source fails at the backend (source no longer live),
 *   not silently.
 * - task.setStatus, task.setDependsOn, task.updateBody, task.patchBodySection,
 *   task.setProperties, task.setType, task.archive, journal.setState: each
 *   apply overwrites a field (or, for archive, sets a terminal one-way
 *   status) to the payload's stated value — re-applying the same payload
 *   twice converges on the same end state. Idempotent by construction.
 * - gate.verify: routes to the same disposition-recording path a direct
 *   operator verify uses, which itself dedups/reclassifies rather than
 *   blindly appending — idempotent in effect.
 * - notion.pageEdit: applies one page-content edit whose target/anchor is
 *   part of the payload itself; re-applying targets the same anchor again
 *   rather than minting a new one.
 * - gate.accrete, seed.stage: each apply inserts new gate_item/seed_item
 *   rows — NOT idempotent under raw re-application, but out of scope here:
 *   both dedup-key on the *source task's* existing id (never a session-owned
 *   title a redrive can re-emit) via the same taskId-scoped active-intent
 *   lookup every other taskId-keyed kind uses, so they don't share
 *   task.create's specific exposure (an untracked, unrelated duplicate
 *   silently minted). Left undisturbed to keep this change scoped to the
 *   create-shaped kinds the incident actually implicates.
 */
/**
 * A task.move never hard-blocks on the readiness gate (re-parenting copies
 * already-groomed content verbatim, it doesn't re-author it — see
 * MoveTaskResult.readinessAdvisory), but a violation against today's gate is
 * still worth surfacing. Both commit sites (single apply + group commit)
 * otherwise unconditionally null the annotation on a successful apply, which
 * would silently drop it — so they route the commit-time annotation through
 * this helper instead of a bare `null`.
 */
function readinessAdvisoryAnnotation(
  intent: StagedIntent,
  result: unknown,
): string | null {
  if (intent.kind !== 'task.move') return null;
  const advisory = (result as { readinessAdvisory?: ReadinessViolation[] })
    ?.readinessAdvisory;
  if (!advisory || advisory.length === 0) return null;
  return JSON.stringify({ advisory: true, violations: advisory });
}

/** Dispatch origin recorded on a gate-verify session at spawn; false when absent or unparseable. */
function readGateVerifyUnattended(sessionId: string): boolean {
  const metadata = getSession(sessionId)?.metadata;
  if (!metadata) return false;
  try {
    return (
      (JSON.parse(metadata) as { gateVerifyUnattended?: unknown })
        .gateVerifyUnattended === true
    );
  } catch {
    return false;
  }
}

async function applyIntent(
  intent: StagedIntent,
  override?: { reason: string },
  actorType: ApplyActorType = 'human',
  triageMilestoneLabel?: string,
  sessionManager?: SessionManager,
  mirrorDisposition?: GateVerifyMirrorDisposition,
  trackedFileSetCache?: TrackedFileSetCache,
  codeAutoApprove = false,
): Promise<unknown> {
  const systemMayApply =
    codeAutoApprove &&
    actorType === 'system' &&
    ALLOWED_MEMBER_KINDS.has(intent.kind);
  if (
    HUMAN_APPLY_ONLY_KINDS.has(intent.kind) &&
    actorType !== 'human' &&
    !systemMayApply
  ) {
    throw new HumanApplyOnlyError(intent.kind);
  }
  assertOwningSessionComplete(intent.sessionId, sessionManager, intent.groupId);

  const backend = getTaskBackend(intent.projectId);
  const commands = new BackendTaskWriteCommands(backend, intent.projectId);
  const archCommands = new BackendArchWriteCommands();

  switch (intent.kind) {
    case 'task.create': {
      if (intent.supersedes) {
        const supersededRow = getStagedIntentRow(intent.supersedes);
        if (supersededRow?.applied_task_id) {
          recordAlreadyAppliedCreateSupersedeRefusal(
            intent,
            supersededRow.id,
            supersededRow.applied_task_id,
          );
          throw new AlreadyAppliedCreateSupersedeError(
            intent.id,
            supersededRow.id,
            supersededRow.applied_task_id,
          );
        }
      }
      const payload = intent.payload as CreateTaskPayload;
      if (payload.dependsOn?.length) {
        assertNoDependencyCycle(intent.projectId, null, payload.dependsOn);
      }
      const id = await commands.createTask(payload, { source: 'human' });
      setStagedIntentAppliedTaskId(intent.id, id);
      return { id };
    }
    case 'task.setStatus': {
      const payload = intent.payload as SetStatusPayload;
      if (
        isReadyPathKind('task.setStatus', payload) &&
        (!intent.groupId || !hasGroupDependsOn(intent.groupId, payload.taskId))
      ) {
        throw new DependsOnCompletenessError(payload.taskId);
      }
      if (
        isReadyPathKind('task.setStatus', payload) &&
        payload.groomingGate?.hasManualVerificationSection &&
        (!intent.groupId ||
          !hasGroupManualVerificationStrip(intent.groupId, payload.taskId))
      ) {
        throw new ManualVerificationStripCompletenessError(payload.taskId);
      }
      let deferralAutoRepoints: Array<{
        rawDependentId: string;
        dependentId: string;
        dependsOn: string[];
      }> = [];
      if (payload.status === 'Deferred') {
        deferralAutoRepoints = computeDeferralAutoRepoints(
          intent.groupId,
          payload.taskId,
        );
        if (deferralAutoRepoints.length > 0 && !backend.setDependsOn) {
          throw new DeferralOrphansDependentsError(
            payload.taskId,
            deferralAutoRepoints.map((r) => r.rawDependentId),
          );
        }
      }
      // approve-by-standard (planning/triage.ts): a task.setStatus intent
      // carrying a recorded triage verdict is eligible for the standard
      // readiness_override reason instead of an operator-authored one — see
      // resolveReadinessOverride in TaskWriteCommands.ts, which only honors
      // this when no explicit `override` is also supplied.
      const triageCleanDesign =
        payload.groomingGate?.triage && triageMilestoneLabel
          ? { milestoneLabel: triageMilestoneLabel }
          : undefined;
      await commands.setStatus(payload.taskId, payload.status, {
        source: 'human',
        readinessOverride: override,
        groomingGate: payload.groomingGate,
        triageCleanDesign,
        authoritativeType: resolveEffectiveType(
          intent.groupId,
          payload.taskId,
          payload.groomingGate?.type,
        ),
        trackedFileSetCache,
      });
      for (const repoint of deferralAutoRepoints) {
        await commands.setDependsOn(repoint.dependentId, repoint.dependsOn, {
          source: 'human',
        });
      }
      return { ok: true };
    }
    case 'task.setDependsOn': {
      const payload = intent.payload as SetDependsOnPayload;
      assertNoDependencyCycle(
        intent.projectId,
        payload.taskId,
        payload.dependsOn,
      );
      await commands.setDependsOn(payload.taskId, payload.dependsOn, {
        source: 'human',
      });
      return { ok: true };
    }
    case 'task.updateBody': {
      const payload = intent.payload as UpdateBodyPayload;
      await commands.updateBody(payload.taskId, payload.sections, {
        source: 'human',
      });
      return { ok: true };
    }
    case 'task.patchBodySection': {
      const payload = intent.payload as PatchBodySectionPayload;
      await commands.patchBodySection(
        payload.taskId,
        payload.section,
        payload,
        {
          source: 'human',
        },
      );
      return { ok: true };
    }
    case 'task.setProperties': {
      const payload = intent.payload as SetPropertiesPayload;
      await commands.setProperties(payload.taskId, payload.patch, {
        source: 'human',
      });
      return { ok: true };
    }
    case 'task.setType': {
      const payload = intent.payload as SetTypePayload;
      await commands.setType(payload.taskId, payload.type, {
        source: 'human',
      });
      return { ok: true };
    }
    case 'task.archive': {
      const payload = intent.payload as ArchivePayload;
      await commands.archive(payload.taskId, { source: 'human' });
      return { ok: true };
    }
    case 'task.move': {
      const payload = intent.payload as MoveTaskPayload;
      const result = await commands.moveTask(
        {
          taskId: payload.taskId,
          content: payload.content,
          sourceMilestone: payload.sourceMilestone,
          targetMilestone: payload.targetMilestone,
          originalDisposition: payload.originalDisposition,
        },
        { source: 'human', readinessOverride: override },
      );
      return result;
    }
    case 'gate.accrete': {
      const payload = intent.payload as GateAccretePayload;
      return commands.accreteGateContribution(
        payload.sourceTask,
        payload.items,
        payload.classification,
        payload.reason,
      );
    }
    case 'seed.stage': {
      const payload = intent.payload as SeedStagePayload;
      return commands.stageSeedContribution(
        payload.sourceTask,
        payload.seeds,
        payload.decision,
      );
    }
    case 'journal.setState': {
      const payload = intent.payload as JournalSetStatePayload;
      const previousState = setEntryState(
        payload.taskId,
        payload.state,
        payload.fields,
        getCachedType(payload.taskId),
      );
      if (
        payload.state === 'applied-pending-confirm' &&
        payload.reconciliation
      ) {
        await reconcileOpsCompletion(
          intent.projectId,
          payload.taskId,
          payload.reconciliation,
        );
      }
      return { ok: true, previousState };
    }
    case 'gate.verify': {
      const payload = intent.payload as GateVerifyIntentPayload;
      if (payload.origin === 'long-excused') {
        // Acknowledge-only: routes to no gate item.
        return { ok: true, acknowledged: true };
      }
      if (payload.origin === 'consent') {
        throw new Error(
          `[stagedIntents] gate.verify apply: a consent mirror for "${payload.gateItemId}" is dispositioned via the gate approve/reject endpoints, not intent apply`,
        );
      }
      const item = getGateItem(payload.gateItemId);
      if (!item) {
        throw new Error(
          `[stagedIntents] gate.verify apply: gate item "${payload.gateItemId}" was not found`,
        );
      }
      if (payload.origin === 'reclassify') {
        // The needs-setup was already committed when this was staged; approval
        // only applies the classification change. No verdict is routed.
        if (!payload.reclassify) {
          throw new Error(
            `[stagedIntents] gate.verify apply: reclassify intent for "${payload.gateItemId}" carries no reclassify proposal`,
          );
        }
        const outcome = proposeGateItemReclassification(
          item.id,
          payload.reclassify.to,
          payload.reclassify.reason,
        );
        return { ok: true, reclassified: outcome.applied };
      }
      // A mirror intent (Human-Observation, or an 'unresolved-source'
      // merge-commit escalation — neither has a verifier report behind it)
      // carries no pre-set disposition — the operator supplies pass/fail/
      // deferred/needs-setup/not-yet-triggerable at apply time instead, via
      // the same Pass/Fail/Defer/Park vocabulary GateReadinessPanel's direct
      // path offers. `not-yet-triggerable` parks the item at `pending`
      // (see nextStateForDisposition) rather than resolving it — the
      // operator's "not now, try again later" choice, distinct from
      // `deferred`'s permanent resolution.
      const isOperatorSuppliedOrigin =
        payload.origin === 'mirror' || payload.origin === 'unresolved-source';
      const disposition = isOperatorSuppliedOrigin
        ? mirrorDisposition?.disposition
        : payload.disposition;
      if (!disposition) {
        throw new Error(
          isOperatorSuppliedOrigin
            ? `[stagedIntents] gate.verify apply: a mirror for "${payload.gateItemId}" requires an operator-supplied disposition (pass/fail/deferred/needs-setup/not-yet-triggerable)`
            : `[stagedIntents] gate.verify apply: intent carries no disposition`,
        );
      }
      const evidence = isOperatorSuppliedOrigin
        ? (mirrorDisposition?.evidence ?? payload.evidence)
        : payload.evidence;
      const result: GateVerificationResult = {
        disposition,
        evidence,
        reclassify: payload.reclassify,
        proposedFix: isOperatorSuppliedOrigin ? undefined : payload.proposedFix,
      };
      // The operator's approval is the verdict itself — reuse the exact
      // routing gateReconciler already applies to an operator-triggered
      // manual verify dispatch (fail-followup filing/dedup, reclassify,
      // appendGateItemEvent), rather than a second bespoke write path. A
      // mirror's operator-supplied disposition routes through this exact
      // same call, so the resulting gate_item state is identical to a
      // direct GateReadinessPanel disposition for the same input — which
      // requires passing `undefined` (not the 'gate-verifier' default) for
      // passOperator on a mirror: no verifier ever ran here, so tagging the
      // pass as the verifier's own would trip isVerifierBlockedFromPassing
      // and strand the item as advisory-only forever.
      const unattended =
        !isOperatorSuppliedOrigin && intent.sessionId
          ? readGateVerifyUnattended(intent.sessionId)
          : false;
      return routeVerificationResult(
        item,
        result,
        defaultFollowupFiler,
        null,
        {},
        unattended,
        isOperatorSuppliedOrigin ? undefined : 'gate-verifier',
      );
    }
    case 'notion.pageEdit': {
      const project = getProjectById(intent.projectId);
      if (project?.taskSource !== 'notion') {
        throw new NotionPageEditWrongBackendError(
          intent.projectId,
          project?.taskSource,
        );
      }
      const payload = intent.payload as NotionPageEditPayload;
      const notionCommands = new NotionWriteCommands(new NotionClient());
      await notionCommands.applyPageEdit(payload);
      return { ok: true };
    }
    case 'arch.createUnit': {
      assertArchStoreAdopted(intent.kind, intent.projectId, intent.sessionId);
      if (intent.supersedes) {
        const supersededRow = getStagedIntentRow(intent.supersedes);
        if (supersededRow?.applied_task_id) {
          recordAlreadyAppliedCreateSupersedeRefusal(
            intent,
            supersededRow.id,
            supersededRow.applied_task_id,
          );
          throw new AlreadyAppliedCreateSupersedeError(
            intent.id,
            supersededRow.id,
            supersededRow.applied_task_id,
          );
        }
      }
      const payload = intent.payload as ArchCreateUnitPayload;
      const unit = await archCommands.createUnit(
        toNewArchUnitFields(payload, intent.projectId),
      );
      setStagedIntentAppliedTaskId(intent.id, unit.id);
      return { id: unit.id, version: unit.version };
    }
    case 'arch.updateUnit': {
      assertArchStoreAdopted(intent.kind, intent.projectId, intent.sessionId);
      const payload = intent.payload as ArchUpdateUnitPayload;
      const unit = await archCommands.updateUnit(
        payload.unitId,
        payload.baseVersion,
        toArchUnitUpdateFields(payload),
      );
      return { id: unit.id, version: unit.version };
    }
    case 'arch.supersedeUnit': {
      assertArchStoreAdopted(intent.kind, intent.projectId, intent.sessionId);
      const payload = intent.payload as ArchSupersedeUnitPayload;
      const result = await archCommands.supersedeUnit(
        payload.unitId,
        payload.baseVersion,
        toNewArchUnitFields(payload.replacement, intent.projectId),
      );
      return {
        previousId: result.previous.id,
        nextId: result.next.id,
        nextVersion: result.next.version,
      };
    }
    case 'planning.noOp':
      // Nothing to apply: the payload IS the decision not to produce an
      // artifact. Committing it is the whole disposition. A noOp is a normal
      // member of a design closing-synthesis group (see
      // assertExpectedTerminalKinds, which counts one as satisfying an
      // expected terminal kind), so it must commit through the group path;
      // the /acknowledge route remains the disposition for a standalone
      // noOp.
      return {};
    case 'report.file': {
      const payload = intent.payload as ReportFilePayload;
      if (!intent.milestone) {
        throw new Error(
          `[stagedIntents] report.file apply: intent ${intent.id} has no milestone attribution`,
        );
      }
      const milestoneRow = resolveMilestoneRowForProject(
        intent.projectId,
        intent.milestone,
      );
      const session = intent.sessionId ? getSession(intent.sessionId) : null;
      const headSha = resolveReportFileHeadSha(session?.worktree_path ?? null);

      const evidenceText = [
        `HEAD: ${headSha ?? 'unknown'}`,
        payload.evidence_text,
      ]
        .filter((part): part is string => Boolean(part))
        .join('\n\n');
      const now = new Date().toISOString();
      const report = insertReport({
        projectId: intent.projectId,
        milestoneId: milestoneRow.id,
        title: payload.title,
        symptomText: payload.symptom_text,
        evidenceText,
        source: 'session',
        originSessionId: intent.sessionId ?? undefined,
        originTaskId: session?.task_id ?? undefined,
        createdAt: now,
      });
      const committed = updateReportState(report.id, 'committed', now);
      return { id: committed.id, state: committed.state };
    }
    case 'test.request':
    case 'test.override':
    case 'ops.prIntent':
      throw new NotOperatorAppliableError(intent.kind);
    default:
      throw new Error(`[stagedIntents] unknown intent kind "${intent.kind}"`);
  }
}

/**
 * The four verifier-report disposition classes an auto-commit policy can be
 * armed for — the same set GateVerifyDisposition.disposition allows
 * (AgentSession.ts). `deferred` is deliberately excluded: it is only ever an
 * operator-supplied mirror disposition, and mirrors are never auto-commit
 * eligible (see isGateVerifyAutoCommitEligible below).
 */
export const GATE_VERIFY_AUTO_COMMIT_DISPOSITION_CLASSES = [
  'pass',
  'fail',
  'needs-setup',
  'not-yet-triggerable',
] as const;

export type GateVerifyAutoCommitDispositionClass =
  (typeof GATE_VERIFY_AUTO_COMMIT_DISPOSITION_CLASSES)[number];

export function isGateVerifyAutoCommitDispositionClass(
  value: string,
): value is GateVerifyAutoCommitDispositionClass {
  return (
    GATE_VERIFY_AUTO_COMMIT_DISPOSITION_CLASSES as readonly string[]
  ).includes(value);
}

/**
 * True when this staged/approved `gate.verify` row is eligible for
 * policy-driven auto-commit: a genuine verifier report (never a mirror —
 * `payload.origin` set means a Human-Observation/consent mirror, which
 * carries no pre-set disposition until an operator supplies one at apply
 * time), attributed to a milestone, whose disposition matches an armed
 * policy for that milestone. A `reclassify` proposal (a structural
 * self-correction that always requires operator review — decision 3) keeps a
 * row out of auto-commit unless it is a needs-setup verdict: that half
 * commits now and the reclassify is split into a session-free decision.
 */
function isGateVerifyAutoCommitEligible(row: StagedIntentRow): boolean {
  if (row.kind !== 'gate.verify') return false;
  if (row.state !== 'staged' && row.state !== 'approved') return false;
  if (!row.milestone) return false;
  let payload: GateVerifyIntentPayload;
  try {
    payload = JSON.parse(row.payload) as GateVerifyIntentPayload;
  } catch {
    return false;
  }
  if (payload.origin) return false;
  if (payload.reclassify && payload.disposition !== 'needs-setup') return false;
  if (
    !payload.disposition ||
    !isGateVerifyAutoCommitDispositionClass(payload.disposition)
  ) {
    return false;
  }
  return getGateVerifyAutoCommitPolicy(row.milestone, payload.disposition);
}

/**
 * Commits an eligible `gate.verify` row through the exact same write path an
 * operator's manual apply/commit uses (applyIntent -> routeVerificationResult
 * -> appendGateItemEvent), never a bespoke write. Tags the row
 * `annotation: {autoCommitted: true}` (mirroring the `{autoApproved: true}`/
 * `auto_committed` provenance vocabulary already established for
 * autoApproveAccretionRow) and, critically, calls
 * planningOrchestrator.handleDisposition with `disposition: 'approve'` —
 * the same call the operator apply route makes — so the originating parked
 * verify session is released (markTerminal) exactly as it would be for a
 * manual commit, freeing its `max_concurrent_verify_sessions` slot. Silently
 * no-ops (returns false) if the row raced out of eligibility (superseded,
 * already disposed) or its owning session's turn is still in flight
 * (SessionIncompleteError) — the latter is retried at the session's next
 * park via the sessionManager 'message' listener wired in
 * createStagedIntentsRouter below.
 */
const gateVerifyAutoCommitInFlight = new Map<string, Promise<boolean>>();

export async function autoCommitGateVerifyIntent(
  row: StagedIntentRow,
  sessionManager: SessionManager | undefined,
  planningOrchestrator: PlanningOrchestrator | undefined,
): Promise<boolean> {
  const fresh = getStagedIntentRow(row.id);
  if (!fresh || !isGateVerifyAutoCommitEligible(fresh)) return false;
  // The staging-time attempt (stageIntent) and the turn-boundary retry (the
  // sessionManager 'message' listener) can both reach here for the same row
  // in close succession — this synchronous check-and-set (no await between
  // the eligibility re-check above and here) makes only one of them actually
  // apply/commit. A racing caller awaits the SAME in-flight promise rather
  // than getting a stale `false` back while the first caller's commit is
  // still running, so routeVerificationResult's gate_item_event write and
  // the session-release call each happen exactly once, and every caller
  // still observes the real outcome.
  const existing = gateVerifyAutoCommitInFlight.get(fresh.id);
  if (existing) return existing;
  const promise = commitGateVerifyAutoCommit(
    fresh,
    sessionManager,
    planningOrchestrator,
  ).finally(() => {
    gateVerifyAutoCommitInFlight.delete(fresh.id);
  });
  gateVerifyAutoCommitInFlight.set(fresh.id, promise);
  return promise;
}

const codeAutoCommitInFlight = new Map<string, Promise<boolean>>();

function readCachedDependsOn(taskId: string): string[] | null {
  const row = getTaskCache(normalizeTaskId(taskId));
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.raw_json) as { dependsOn?: unknown };
    return Array.isArray(parsed.dependsOn) &&
      parsed.dependsOn.every((d) => typeof d === 'string')
      ? (parsed.dependsOn as string[])
      : null;
  } catch {
    return null;
  }
}

interface AutoApproveSkipInput {
  groupId: string;
  projectId: string;
  taskId: string;
  standard: 'code-auto-approve' | 'triage-clean';
  tripwireVersion?: string;
  conditions: Array<{ id: string; passed: boolean; value?: unknown }>;
  outcome: 'ineligible' | 'commit_failed';
  status?: number;
  error?: string;
}

interface AutoApproveVerdictApi {
  standard: 'code-auto-approve' | 'triage-clean';
  outcome: 'ineligible' | 'commit_failed';
  failed: Array<{ id: string; value: unknown }>;
  status: number | null;
  error: string | null;
  at: number;
  thresholds: { maxLoc: number; maxFiles: number };
}

function commitResultError(result: { body: unknown }): string {
  const err = (result.body as { error?: unknown } | null)?.error;
  return typeof err === 'string' ? err : 'commit failed';
}

function latestAutoApproveSkip(
  projectId: string,
  groupId: string,
): {
  at: number;
  payload: {
    standard?: unknown;
    outcome?: unknown;
    conditions?: unknown;
    status?: unknown;
    error?: unknown;
  };
} | null {
  const { entries } = queryAuditLogByProject(projectId, {
    eventType: 'auto_approve_skipped',
  });
  for (let i = entries.length - 1; i >= 0; i--) {
    const p = entries[i].payload as { group_id?: unknown } | null;
    if (p && p.group_id === groupId) {
      return {
        at: entries[i].ts,
        payload: entries[i].payload as Record<string, unknown>,
      };
    }
  }
  return null;
}

function failedOf(conditions: unknown): Array<{ id: string; value: unknown }> {
  if (!Array.isArray(conditions)) return [];
  return (conditions as Array<{ id: string; passed: boolean; value?: unknown }>)
    .filter((c) => c && c.passed === false)
    .map((c) => ({ id: c.id, value: c.value ?? null }));
}

/** Persists a non-committing auto-approve evaluation, deduped against the group's latest skip row. */
function recordAutoApproveSkip(input: AutoApproveSkipInput): void {
  try {
    const failed = failedOf(input.conditions);
    const signature = JSON.stringify({
      outcome: input.outcome,
      failed,
      status: input.status ?? null,
      error: input.error ?? null,
    });
    const latest = latestAutoApproveSkip(input.projectId, input.groupId);
    if (latest) {
      const prior = JSON.stringify({
        outcome: latest.payload.outcome,
        failed: failedOf(latest.payload.conditions),
        status: latest.payload.status ?? null,
        error: latest.payload.error ?? null,
      });
      if (prior === signature) return;
    }
    recordEvent({
      event_type: 'auto_approve_skipped',
      actor_type: 'system',
      project_id: input.projectId,
      task_id: input.taskId,
      payload: {
        group_id: input.groupId,
        task_id: input.taskId,
        standard: input.standard,
        standardVersion: CODE_AUTO_APPROVE_STANDARD_VERSION,
        ...(input.tripwireVersion
          ? { tripwireVersion: input.tripwireVersion }
          : {}),
        conditions: input.conditions,
        outcome: input.outcome,
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.error !== undefined ? { error: input.error } : {}),
      },
    });
  } catch (err) {
    logger.warn(
      `[stagedIntents] failed to record auto_approve_skipped for group ${input.groupId}: ${err instanceof Error ? err.message : err}`,
    );
  }
}

function autoApproveVerdictForRow(
  row: StagedIntentRow,
  cache: RowToApiCache,
): AutoApproveVerdictApi | null {
  if (!row.group_id || !ACTIVE_STATES.includes(row.state)) return null;
  const cached = cache.autoApproveVerdict.get(row.group_id);
  if (cached !== undefined) return cached;
  let result: AutoApproveVerdictApi | null = null;
  try {
    const latest = latestAutoApproveSkip(row.project_id, row.group_id);
    if (latest) {
      const p = latest.payload;
      result = {
        standard:
          p.standard === 'triage-clean' ? 'triage-clean' : 'code-auto-approve',
        outcome: p.outcome === 'commit_failed' ? 'commit_failed' : 'ineligible',
        failed: failedOf(p.conditions),
        status: typeof p.status === 'number' ? p.status : null,
        error: typeof p.error === 'string' ? p.error : null,
        at: latest.at,
        thresholds: sizeBackstop(),
      };
    }
  } catch {
    result = null;
  }
  cache.autoApproveVerdict.set(row.group_id, result);
  return result;
}

/**
 * Evaluates one group against the Code auto-approval standard and, when fully
 * eligible, commits it as the system through commitGroupIntents. Returns
 * false (group left staged for the manual click) on any ineligibility or
 * failure; a non-Code or non-Ready-flip group is never evaluated.
 */
async function commitCodeAutoApproveGroup(
  groupId: string,
  sessionManager: SessionManager | undefined,
  planningOrchestrator: PlanningOrchestrator | undefined,
): Promise<boolean> {
  const live = listStagedIntentsByGroup(groupId).filter((r) =>
    ACTIVE_STATES.includes(r.state),
  );
  const arming = live.filter((r) => isArmingReadyIntent(r));
  if (arming.length !== 1) return false;
  const armingRow = arming[0];
  const payload = JSON.parse(armingRow.payload) as SetStatusPayload;
  const type =
    resolveEffectiveType(groupId, payload.taskId, payload.groomingGate?.type) ??
    getCachedType(payload.taskId);
  if (type !== CODE_AUTO_APPROVE_TYPE) return false;
  if ((commitsInFlight.get(groupId) ?? 0) > 0) return false;

  const members = live.map((r) => {
    let taskId: string | null = null;
    try {
      taskId = memberTaskId(r.kind, JSON.parse(r.payload));
    } catch {
      // unparseable member payload stays null -> fails the member condition
    }
    return { kind: r.kind, taskId };
  });
  const depsRows = live
    .filter((r) => r.kind === 'task.setDependsOn')
    .sort((a, b) => b.created_at - a.created_at);
  const proposedDependsOn = depsRows.length
    ? (JSON.parse(depsRows[0].payload) as SetDependsOnPayload).dependsOn
    : null;

  let body = '';
  let readinessAndGatePass: boolean | null;
  try {
    const backend = getTaskBackend(armingRow.project_id);
    ({ body } = await computeProposedBody(backend, groupId, payload.taskId));
    const { failure } = await checkGroupArmingIntentCompleteness(
      groupId,
      armingRow,
      payload,
    );
    readinessAndGatePass =
      failure === null && checkReadiness(body, type).length === 0;
  } catch {
    readinessAndGatePass = null;
  }

  const touchedPaths = extractDeclaredPaths(body, extractPathToken);
  const projectRow = getProjectRowById(armingRow.project_id);
  const tripwire =
    projectRow && touchedPaths && touchedPaths.length > 0
      ? evaluateTripwire({
          paths: touchedPaths,
          body,
          extra: loadOrchestratorConfig(projectRow.project_dir).codeAutoApprove
            ?.tripwireExtra,
        })
      : null;

  const openPickOneIds = armingRow.session_id
    ? listOpenDecisionPickOneIdsForStagingSession(armingRow.session_id)
    : null;
  const verdict = evaluateCodeAutoApprove({
    taskId: payload.taskId,
    groomingGate: payload.groomingGate,
    readinessAndGatePass,
    sessionStagedPickOne: openPickOneIds ? openPickOneIds.length > 0 : null,
    openPickOneIds,
    members,
    touchedPaths,
    proposedDependsOn,
    currentDependsOn: readCachedDependsOn(payload.taskId),
    tripwire,
  });
  const skipBase = {
    groupId,
    projectId: armingRow.project_id,
    taskId: payload.taskId,
    standard: 'code-auto-approve' as const,
    tripwireVersion: String(TRIPWIRE_VERSION),
  };
  if (!verdict.eligible) {
    logger.debug(
      `[stagedIntents] code auto-commit skipped for group ${groupId}: failed ${verdict.conditions
        .filter((c) => !c.passed)
        .map((c) => c.id)
        .join(', ')}`,
    );
    recordAutoApproveSkip({
      ...skipBase,
      conditions: verdict.conditions,
      outcome: 'ineligible',
    });
    return false;
  }

  const result = await commitGroupIntents(
    groupId,
    {
      override: false,
      reason: 'code auto-approve',
      actorType: 'system',
      autoApprove: true,
      evidence: {
        standard: 'code-auto-approve',
        standardVersion: CODE_AUTO_APPROVE_STANDARD_VERSION,
        tripwireVersion: String(TRIPWIRE_VERSION),
        conditions: verdict.conditions,
        tripwireMatches: tripwire?.matches ?? [],
      },
    },
    planningOrchestrator,
    sessionManager,
  );
  if (result.status !== 200) {
    recordAutoApproveSkip({
      ...skipBase,
      conditions: verdict.conditions,
      outcome: 'commit_failed',
      status: result.status,
      error: commitResultError(result),
    });
  }
  return result.status === 200;
}

function resolveGroupArmingType(groupId: string): string | undefined {
  const arming = listStagedIntentsByGroup(groupId).filter(
    (r) => ACTIVE_STATES.includes(r.state) && isArmingReadyIntent(r),
  );
  if (arming.length !== 1) return undefined;
  const payload = JSON.parse(arming[0].payload) as SetStatusPayload;
  return (
    resolveEffectiveType(groupId, payload.taskId, payload.groomingGate?.type) ??
    getCachedType(payload.taskId) ??
    undefined
  );
}

/**
 * Commits a triage-eligible (Design/Planning/Operational/Investigation)
 * Ready-flip group as the system when its triage floors to clean — the
 * server-side floor is enforced by checkGroomingPromotionGate inside
 * checkGroupArmingIntentCompleteness. Fail-closed: any unknown leaves the
 * group staged.
 */
async function commitTriageCleanGroup(
  groupId: string,
  sessionManager: SessionManager | undefined,
  planningOrchestrator: PlanningOrchestrator | undefined,
): Promise<boolean> {
  const live = listStagedIntentsByGroup(groupId).filter((r) =>
    ACTIVE_STATES.includes(r.state),
  );
  const arming = live.filter((r) => isArmingReadyIntent(r));
  if (arming.length !== 1) return false;
  const armingRow = arming[0];
  const payload = JSON.parse(armingRow.payload) as SetStatusPayload;
  const type =
    resolveEffectiveType(groupId, payload.taskId, payload.groomingGate?.type) ??
    getCachedType(payload.taskId);
  if (!isTriageEligibleType(type ?? undefined)) return false;
  if ((commitsInFlight.get(groupId) ?? 0) > 0) return false;

  const milestoneLabel = armingRow.milestone;
  if (!milestoneLabel) return false;

  const members = live.map((r) => {
    let taskId: string | null = null;
    try {
      taskId = memberTaskId(r.kind, JSON.parse(r.payload));
    } catch {
      // unparseable member payload stays null -> fails the member condition
    }
    return { kind: r.kind, taskId };
  });
  const depsRows = live
    .filter((r) => r.kind === 'task.setDependsOn')
    .sort((a, b) => b.created_at - a.created_at);
  const proposedDependsOn = depsRows.length
    ? (JSON.parse(depsRows[0].payload) as SetDependsOnPayload).dependsOn
    : null;

  let completenessAndGatePass: boolean | null;
  try {
    const { failure } = await checkGroupArmingIntentCompleteness(
      groupId,
      armingRow,
      payload,
    );
    completenessAndGatePass =
      failure === null &&
      payload.groomingGate?.triage?.proposedVerdict === 'clean';
  } catch {
    completenessAndGatePass = null;
  }

  const openPickOneIds = armingRow.session_id
    ? listOpenDecisionPickOneIdsForStagingSession(armingRow.session_id)
    : null;
  const verdict = evaluateTriageCleanAutoApprove({
    taskId: payload.taskId,
    completenessAndGatePass,
    sessionStagedPickOne: openPickOneIds ? openPickOneIds.length > 0 : null,
    openPickOneIds,
    members,
    proposedDependsOn,
    currentDependsOn: readCachedDependsOn(payload.taskId),
  });
  const skipBase = {
    groupId,
    projectId: armingRow.project_id,
    taskId: payload.taskId,
    standard: 'triage-clean' as const,
  };
  if (!verdict.eligible) {
    logger.debug(
      `[stagedIntents] triage-clean auto-commit skipped for group ${groupId}: failed ${verdict.conditions
        .filter((c) => !c.passed)
        .map((c) => c.id)
        .join(', ')}`,
    );
    recordAutoApproveSkip({
      ...skipBase,
      conditions: verdict.conditions,
      outcome: 'ineligible',
    });
    return false;
  }

  const result = await commitGroupIntents(
    groupId,
    {
      override: false,
      reason: 'triage-clean auto-approve',
      actorType: 'system',
      autoApprove: true,
      triageMilestoneLabel: milestoneLabel,
      evidence: {
        standard: 'triage-clean',
        standardVersion: CODE_AUTO_APPROVE_STANDARD_VERSION,
        verdict: 'clean',
        conditions: verdict.conditions,
      },
    },
    planningOrchestrator,
    sessionManager,
  );
  if (result.status !== 200) {
    recordAutoApproveSkip({
      ...skipBase,
      conditions: verdict.conditions,
      outcome: 'commit_failed',
      status: result.status,
      error: commitResultError(result),
    });
  }
  return result.status === 200;
}

/**
 * Session-completion entry point: attempts to auto-commit each of the
 * session's staged Code and triage-clean Ready-flip groups when the per-project switch is on.
 * Single-flight per group; a group still in flight
 * for a turn is retried at the session's next park. Never throws.
 */
export async function autoCommitCodeReadyGroupsForSession(
  sessionId: string,
  sessionManager: SessionManager | undefined,
  planningOrchestrator: PlanningOrchestrator | undefined,
): Promise<void> {
  const rows = listStagedIntentsBySession(sessionId).filter(
    (r) => r.group_id && ACTIVE_STATES.includes(r.state),
  );
  const groupIds = [...new Set(rows.map((r) => r.group_id as string))];
  for (const groupId of groupIds) {
    const projectId = rows.find((r) => r.group_id === groupId)!.project_id;
    if (getProjectRowById(projectId)?.code_auto_approve_enabled !== 1) continue;
    const existing = codeAutoCommitInFlight.get(groupId);
    if (existing) {
      await existing;
      continue;
    }
    const commit = isTriageEligibleType(resolveGroupArmingType(groupId))
      ? commitTriageCleanGroup
      : commitCodeAutoApproveGroup;
    const promise = commit(groupId, sessionManager, planningOrchestrator)
      .catch((err) => {
        logger.error(
          `[stagedIntents] code auto-commit failed for group ${groupId}: ${err instanceof Error ? err.message : err}`,
        );
        return false;
      })
      .finally(() => {
        codeAutoCommitInFlight.delete(groupId);
      });
    codeAutoCommitInFlight.set(groupId, promise);
    await promise;
  }
}

export interface CodeAutoApprovedFeedEntry {
  auditId: number;
  committedAt: number;
  groupId: string;
  taskId: string | null;
  taskName: string | null;
  evidence: unknown;
  standardVersion: string | null;
  tripwireVersion: string | null;
  /** Tier-3 advisory status on the Ready flip ('flagged' | 'clean' | ...), or null when never classified. */
  advisoryStatus: string | null;
  advisoryFlagged: boolean;
  /** True only while the task is still Ready — the sole state in which revert is offered. */
  revertible: boolean;
  revertedAt: number | null;
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** System-committed Code groups (audit: staged_intent_group_committed, actor 'system', provenance 'auto') for a project, newest first. */
export function listCodeAutoApprovedFeed(
  projectId: string,
  since?: number,
): CodeAutoApprovedFeedEntry[] {
  const committedEvents = queryAuditLogByProject(projectId, {
    eventType: 'staged_intent_group_committed',
    ...(since !== undefined ? { since } : {}),
  }).entries.filter((e) => {
    const p = e.payload as Record<string, unknown> | null;
    return e.actorType === 'system' && p?.provenance === 'auto';
  });
  const reverts = queryAuditLogByProject(projectId, {
    eventType: 'code_auto_approve_reverted',
  }).entries;

  const entries: CodeAutoApprovedFeedEntry[] = [];
  for (const e of committedEvents) {
    const p = e.payload as {
      group_id?: string;
      committed?: unknown;
      evidence?: Record<string, unknown>;
    };
    const committedIds = Array.isArray(p.committed)
      ? (p.committed as unknown[]).filter(
          (x): x is string => typeof x === 'string',
        )
      : [];
    let taskId: string | null = null;
    let advisoryStatus: string | null = null;
    for (const id of committedIds) {
      const row = getStagedIntentRow(id);
      if (!row || !isArmingReadyIntent(row)) continue;
      const rowTaskId = parseJsonObject(row.payload)?.taskId;
      taskId = typeof rowTaskId === 'string' ? rowTaskId : null;
      const advisory = parseJsonObject(row.advisory);
      advisoryStatus =
        typeof advisory?.status === 'string' ? advisory.status : null;
      break;
    }
    const revert = reverts.find(
      (r) =>
        r.ts >= e.ts &&
        (r.payload as { group_id?: string } | null)?.group_id === p.group_id,
    );
    entries.push({
      auditId: e.id,
      committedAt: e.ts,
      groupId: String(p.group_id ?? ''),
      taskId,
      taskName: taskId
        ? ((parseJsonObject(
            getTaskCache(normalizeTaskId(taskId))?.raw_json ?? null,
          )?.title as string | undefined) ?? null)
        : null,
      evidence: p.evidence ?? null,
      standardVersion:
        typeof p.evidence?.standardVersion === 'string'
          ? p.evidence.standardVersion
          : null,
      tripwireVersion:
        typeof p.evidence?.tripwireVersion === 'string'
          ? p.evidence.tripwireVersion
          : null,
      advisoryStatus,
      advisoryFlagged: advisoryStatus === 'flagged',
      revertible: taskId !== null && getCachedStatus(taskId) === 'Ready',
      revertedAt: revert?.ts ?? null,
    });
  }
  return entries.reverse();
}

export type CodeAutoApproveRevertResult =
  | { status: 200; body: { ok: true } }
  | { status: 400 | 404 | 409; body: { error: string } };

const codeRevertsInFlight = new Set<string>();

/** Reverts an auto-approved Ready flip to Backlog while the task is still Ready, recording the human-disagreement audit event. */
export async function revertCodeAutoApproval(
  projectId: string,
  requestedTaskId: string,
  groupId: string | null,
): Promise<CodeAutoApproveRevertResult> {
  const normalizedTaskId = normalizeTaskId(requestedTaskId);
  if (codeRevertsInFlight.has(normalizedTaskId)) {
    return {
      status: 409,
      body: { error: 'A revert for this task is already in progress' },
    };
  }
  codeRevertsInFlight.add(normalizedTaskId);
  try {
    // The feed lookup and reverted check run under the lock so a revert that
    // completed after this request arrived is always observed.
    const approved = listCodeAutoApprovedFeed(projectId).find(
      (e) =>
        e.taskId !== null &&
        normalizeTaskId(e.taskId) === normalizedTaskId &&
        (groupId === null || e.groupId === groupId),
    );
    if (!approved || approved.taskId === null) {
      return {
        status: 404,
        body: { error: 'No auto-approved group found for this task' },
      };
    }
    if (approved.revertedAt !== null) {
      return {
        status: 409,
        body: { error: 'This auto-approval was already reverted' },
      };
    }
    // Use the id as committed (not the request's spelling) for the status
    // read and write, so both address the same cache/backend key.
    const taskId = approved.taskId;
    if (getCachedStatus(taskId) !== 'Ready') {
      return {
        status: 409,
        body: { error: 'Task is no longer Ready; revert is not available' },
      };
    }
    await getTaskBackend(projectId).updateStatus(taskId, 'Backlog', {
      source: 'human',
    });
    recordEvent({
      event_type: 'code_auto_approve_reverted',
      actor_type: 'human',
      actor_id: null,
      project_id: projectId,
      task_id: normalizedTaskId,
      payload: {
        group_id: approved.groupId,
        disposition: 'human_disagreed_with_auto_approval',
        standardVersion: approved.standardVersion,
        tripwireVersion: approved.tripwireVersion,
        advisoryStatus: approved.advisoryStatus,
      },
    });
    return { status: 200, body: { ok: true } };
  } finally {
    codeRevertsInFlight.delete(normalizedTaskId);
  }
}

/** gate.verify / journal.setState intents currently inside applyIntent; the retire sinks must not withdraw the intent that is itself being applied. */
const gateVerifyIntentsBeingApplied = new Set<string>();

async function applyIntentShielded(
  ...args: Parameters<typeof applyIntent>
): ReturnType<typeof applyIntent> {
  const intent = args[0];
  if (intent.kind !== 'gate.verify' && intent.kind !== 'journal.setState') {
    return applyIntent(...args);
  }
  gateVerifyIntentsBeingApplied.add(intent.id);
  try {
    return await applyIntent(...args);
  } finally {
    gateVerifyIntentsBeingApplied.delete(intent.id);
  }
}

async function commitGateVerifyAutoCommit(
  fresh: StagedIntentRow,
  sessionManager: SessionManager | undefined,
  planningOrchestrator: PlanningOrchestrator | undefined,
): Promise<boolean> {
  const apiIntent = rowToApi(fresh);
  const originalPayload = apiIntent.payload as GateVerifyIntentPayload;
  const splitReclassify = originalPayload.reclassify;
  if (splitReclassify) {
    const { reclassify: _dropped, ...rest } = originalPayload;
    const priorEvidence = originalPayload.evidence;
    apiIntent.payload = {
      ...rest,
      evidence: {
        ...(priorEvidence && typeof priorEvidence === 'object'
          ? (priorEvidence as Record<string, unknown>)
          : priorEvidence !== undefined
            ? { verifierEvidence: priorEvidence }
            : {}),
        proposedReclassify: splitReclassify,
      },
    };
  }
  try {
    await applyIntentShielded(
      apiIntent,
      undefined,
      'human',
      undefined,
      sessionManager,
    );
  } catch (err) {
    if (err instanceof SessionIncompleteError) return false;
    logger.error(
      `[stagedIntents] gate.verify auto-commit failed for ${fresh.id}: ${err instanceof Error ? err.message : err}`,
    );
    return false;
  }

  const committed = transitionStagedIntent(fresh.id, 'committed', {
    annotation: JSON.stringify({ autoCommitted: true }),
  });
  broadcastIntentChange(rowToApi(committed));

  recordEvent({
    event_type: 'staged_intent_disposition',
    actor_type: 'system',
    actor_id: null,
    project_id: committed.project_id,
    task_id: committed.task_id,
    payload: { intentId: committed.id, disposition: 'auto_committed' },
  });

  await planningOrchestrator?.handleDisposition({
    intent: committed,
    disposition: 'approve',
  });

  if (splitReclassify) {
    const item = getGateItem(originalPayload.gateItemId);
    try {
      stageIntent(
        'gate.verify',
        {
          gateItemId: originalPayload.gateItemId,
          origin: 'reclassify',
          reclassify: splitReclassify,
          evidence: originalPayload.evidence,
        },
        committed.project_id,
        null,
        null,
        `Reclassify ${item?.classification ?? '?'} → ${splitReclassify.to}: ${splitReclassify.reason}`,
        null,
        null,
        committed.milestone,
        null,
      );
    } catch (err) {
      logger.error(
        `[stagedIntents] failed to stage reclassify decision for ${originalPayload.gateItemId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  return true;
}

/**
 * Sweeps every live gate.verify row for (milestoneId, dispositionClass) and
 * auto-commits each that is still eligible — run when an operator arms or
 * updates the policy for a class, so an already-staged backlog is relieved
 * immediately rather than only intents staged afterward (decision 3's
 * "sweep the backlog on arm/update" requirement). Sequential, not
 * parallel — each commit resumes/releases a live session, and doing that
 * concurrently across a large backlog would contend for the same
 * planning-concurrency bookkeeping for no benefit (this is an infrequent,
 * operator-triggered action, not a hot path).
 */
async function sweepGateVerifyAutoCommitBacklog(
  milestoneId: string,
  dispositionClass: GateVerifyAutoCommitDispositionClass,
  sessionManager: SessionManager | undefined,
  planningOrchestrator: PlanningOrchestrator | undefined,
): Promise<{ committedIds: string[] }> {
  const candidates = listLiveGateVerifyIntentsForMilestoneAndDisposition(
    milestoneId,
    dispositionClass,
  );
  const committedIds: string[] = [];
  for (const row of candidates) {
    const committed = await autoCommitGateVerifyIntent(
      row,
      sessionManager,
      planningOrchestrator,
    );
    if (committed) committedIds.push(row.id);
  }
  return { committedIds };
}

/**
 * milestones.ts's PUT /api/milestones/:milestoneId/auto-commit-policy/:class
 * route has no PlanningOrchestrator/SessionManager of its own to pass —
 * routes it through the module-level instances createStagedIntentsRouter
 * wires in, the same instances the sessionManager 'message' listener below
 * uses for the staging-time auto-commit attempt.
 */
export async function sweepGateVerifyAutoCommitBacklogForMilestone(
  milestoneId: string,
  dispositionClass: GateVerifyAutoCommitDispositionClass,
): Promise<{ committedIds: string[] }> {
  return sweepGateVerifyAutoCommitBacklog(
    milestoneId,
    dispositionClass,
    stagedIntentSessionManager,
    stagedIntentPlanningOrchestrator,
  );
}

/**
 * Approval -> grant -> re-dispatch for a session.requestCapability intent:
 * durably grants exactly the requested capability (never broader, never a
 * resolved/apply scope) to the requesting session and resumes it via the
 * existing feedback-inbox -> re-turn wiring, the approval noted in the
 * resume input. No-ops (grants nothing) if the intent has no originating
 * session or no sessionManager was wired in.
 */
/**
 * Rejects one staged intent row — pushback | decline, with a durable reason —
 * and notifies the originating session/orchestrator. Shared by the per-item
 * `/:id/reject` route (the reject-form / decision.pickOne surface, unchanged
 * per the grooming decision) and the group-level `/group/:groupId/reject`
 * route (the new atomic group-disposition surface), so both dispose through
 * the exact same transition + audit + notify path.
 */
/**
 * Transitions one staged intent row to `rejected` and records the audit
 * trail — the state-mutation half of a reject, with no session notification.
 * Split out so the group-reject route can apply this per row while sending a
 * single coalesced notification for the whole group, instead of one per row.
 */
function transitionRejectedIntent(
  row: StagedIntentRow,
  outcome: StagedIntentRejectOutcome,
  reason: string,
  provenance: 'auto' | 'operator' = 'operator',
  cache?: RowToApiCache,
): { intent: StagedIntent; row: StagedIntentRow } {
  // pushback (including an apply-time failure, which is always pushback) is
  // revisable — it lands in needs_revision, the same state the stage-time
  // verification block leaves behind, so the staging session can supersede
  // it. decline is terminal: the operator outright rejected the intent, and
  // a session re-staging a variant is precisely what should not happen, so
  // it stays in rejected, which EXPLICIT_SUPERSEDES_ALLOWED_STATES excludes.
  const targetState: StagedIntentState =
    outcome === 'pushback' ? 'needs_revision' : 'rejected';
  // pending_verification has no direct edge to `rejected` (only to `staged`
  // or `needs_revision` — see STAGED_INTENT_TRANSITIONS) — hop through
  // needs_revision first so a member blocked in pending_verification can
  // still be declined via the same per-member exit as a needs_revision one.
  const current =
    row.state === 'pending_verification' && targetState === 'rejected'
      ? transitionStagedIntent(row.id, 'needs_revision')
      : row;
  // Auto (validator-driven) rejections are tagged on the row itself, via the
  // same annotation channel a stage-time block already uses, so the
  // decision-surface visibility rule (see isVisibleOnDecisionSurface) can
  // tell an auto-rejection apart from an operator pushback landing in the
  // same needs_revision state — the operator path leaves annotation
  // untouched (whatever it already was).
  const rejected = transitionStagedIntent(current.id, targetState, {
    dispositionReason: reason,
    ...(provenance === 'auto'
      ? { annotation: JSON.stringify({ autoRejected: true }) }
      : {}),
  });
  const rejectedIntent = rowToApi(rejected, cache);
  broadcastIntentChange(rejectedIntent);

  recordEvent({
    event_type: 'staged_intent_disposition',
    actor_type: provenance === 'auto' ? 'system' : 'human',
    actor_id: null,
    project_id: rejectedIntent.projectId,
    task_id: row.task_id,
    payload: { intentId: row.id, disposition: outcome, reason, provenance },
  });

  return { intent: rejectedIntent, row: rejected };
}

function isNonPlanningSession(sessionId: string | null | undefined): boolean {
  if (!sessionId) return true;
  const s = getSession(sessionId);
  return !s || !isPlanningSession(s.session_type);
}

async function rejectStagedIntentRow(
  row: StagedIntentRow,
  outcome: StagedIntentRejectOutcome,
  reason: string,
  sessionManager: SessionManager | undefined,
  planningOrchestrator: PlanningOrchestrator | undefined,
  provenance: 'auto' | 'operator' = 'operator',
): Promise<StagedIntent> {
  const { intent: rejectedIntent, row: rejected } = transitionRejectedIntent(
    row,
    outcome,
    reason,
    provenance,
  );

  // Removes the underlying completeness_disposition row outright — not just
  // the intent — so the store never carries a row the operator explicitly
  // declined (task …3012260f, defect 5: the row is durably written before
  // the intent that gates it, so rejecting the intent must not leave that
  // row behind as an orphan). A session left in `needs_revision` (pushback)
  // or terminal `rejected` (decline) can, either way, re-run
  // completeness.disposition to stage a fresh intent with a fresh row — no
  // second critic pass required.
  if (rejectedIntent.kind === 'completeness.disposition') {
    const payload =
      rejectedIntent.payload as CompletenessDispositionIntentPayload;
    deleteCompletenessDisposition(payload.rowId);
  }

  if (rejectedIntent.kind === 'session.requestCapability') {
    await resumeCapabilityRequester(
      sessionManager,
      rejectedIntent,
      outcome,
      reason,
    );
  } else if (rejectedIntent.kind === 'review.dispute') {
    await resumeReviewDisputeAuthor(
      sessionManager,
      rejectedIntent,
      outcome,
      reason,
    );
  } else if (rejectedIntent.kind === 'test.request') {
    if (rejectedIntent.sessionId && sessionManager) {
      try {
        await sessionManager.enqueueFeedback(
          rejectedIntent.sessionId,
          'test_request',
          JSON.stringify({
            intentId: rejectedIntent.id,
            passed: false,
            output: `test.request ${outcome}: ${reason}`,
          }),
        );
      } catch (err) {
        logger.error(
          `[stagedIntents] resume failed for session ${rejectedIntent.sessionId.slice(0, 8)} after test.request ${outcome}: ${err}`,
        );
      }
    }
  } else if (
    rejectedIntent.kind === 'planning.noOp' &&
    isOperatorNoOpCandidate(rejectedIntent)
  ) {
    // The staging session is a standard/ops session, not a planning session —
    // planningOrchestrator.handleDisposition (the `else` branch below) would
    // just no-op for it (isPlanningSession check). The operator's reason is
    // the actionable feedback: enqueue it directly so the session — left
    // non-terminal by this reject, per the operator ruling — resumes and
    // continues toward a real artifact or a corrected no-op.
    if (rejectedIntent.sessionId && sessionManager) {
      try {
        await sessionManager.enqueueFeedback(
          rejectedIntent.sessionId,
          'no_op_rejected',
          `Your no-op declaration was rejected by the operator: ${reason}`,
        );
      } catch (err) {
        logger.error(
          `[stagedIntents] resume failed for session ${rejectedIntent.sessionId.slice(0, 8)} after planning.noOp ${outcome}: ${err}`,
        );
      }
    }
  } else if (
    (rejectedIntent.kind === 'test.override' ||
      rejectedIntent.kind === 'report.file') &&
    isNonPlanningSession(rejectedIntent.sessionId)
  ) {
    // handleDisposition no-ops for non-planning sessions, so the operator's
    // reason would never reach the session waiting on this decision.
    if (rejectedIntent.sessionId && sessionManager) {
      const revisable =
        outcome === 'pushback'
          ? 'The intent is revisable (state needs_revision): stage a corrected one that supersedes it.'
          : 'This decision is terminal: the intent is declined and will not be revisited.';
      try {
        await sessionManager.enqueueFeedback(
          rejectedIntent.sessionId,
          'operator-disposition',
          `Your ${rejectedIntent.kind} intent ${rejectedIntent.id} was rejected by the operator (outcome: ${outcome}). Reason: ${reason}\n${revisable}`,
        );
      } catch (err) {
        logger.error(
          `[stagedIntents] resume failed for session ${rejectedIntent.sessionId.slice(0, 8)} after ${rejectedIntent.kind} ${outcome}: ${err}`,
        );
      }
    }
  } else {
    await planningOrchestrator?.handleDisposition({
      intent: rejected,
      disposition: outcome,
      reason,
    });
  }
  return rejectedIntent;
}

/**
 * Every capability request's terminal disposition, one of the four buckets
 * the audit trail distinguishes (see recordEvent call below): an auto-
 * approved grant never reaches an operator; the other three are the
 * existing operator-approve/pushback/decline outcomes, unchanged.
 */
function capabilityRequestDisposition(
  outcome: 'approved' | StagedIntentRejectOutcome,
  provenance: 'auto' | 'operator',
): 'auto_approved' | 'operator_approved' | 'operator_denied' | 'declined' {
  if (outcome === 'approved') {
    return provenance === 'auto' ? 'auto_approved' : 'operator_approved';
  }
  return outcome === 'pushback' ? 'operator_denied' : 'declined';
}

async function resumeCapabilityRequester(
  sessionManager: SessionManager | undefined,
  intent: StagedIntent,
  outcome: 'approved' | StagedIntentRejectOutcome,
  reason?: string | null,
  provenance: 'auto' | 'operator' = 'operator',
): Promise<void> {
  if (!intent.sessionId) return;
  const payload = intent.payload as CapabilityRequestPayload;

  recordEvent({
    event_type: 'capability_request_disposition',
    actor_type: provenance === 'auto' ? 'system' : 'human',
    actor_id: intent.sessionId,
    project_id: intent.projectId,
    // The requesting session's own task, when it has one — the
    // capability-disposition-trail miner (audit/capabilityDispositionMining.ts)
    // reads this column to count distinct originating tasks behind a
    // repeated-denial pattern, ruling out a single malformed task inflating
    // the count. A groom/design/ops session with no bound task leaves this
    // null, same as before.
    task_id: getSession(intent.sessionId)?.task_id ?? null,
    payload: {
      intentId: intent.id,
      capability: payload.capability,
      disposition: capabilityRequestDisposition(outcome, provenance),
      provenance,
    },
  });

  if (outcome === 'approved' && !isGrantable(payload.capability)) {
    recordCapabilityRequestRefusal(
      payload.capability,
      intent.projectId,
      intent.sessionId,
      'denylist',
    );
  }

  if (!sessionManager) return;

  if (outcome === 'approved') {
    await sessionManager.grantCapability(intent.sessionId, payload.capability);
  }

  // Whether a respawn actually ran (grantCapability's respawnApplied) is not
  // the session's problem: by the time this message is composed the grant is
  // already durably persisted, and a live session that missed an in-place
  // respawn still picks it up on its very next spawn (getSessionAllowedTools
  // reads getGrantedCapabilities fresh every time). A respawn that was
  // attempted and failed (e.g. worktree missing) is an operator concern,
  // already logged by respawnForCapabilityGrant — not something to tell the
  // session to sit and wait for, since the session has no way to act on
  // "wait for a resume" and no way to know one happened.
  const message =
    outcome === 'approved'
      ? `Capability request approved: "${payload.capability}" has been granted — you can use it now.`
      : outcome === 'pushback'
        ? `Capability request "${payload.capability}" was sent back for revision. Feedback: ${reason ?? ''}`
        : `Capability request "${payload.capability}" was declined. Reason: ${reason ?? ''}`;

  try {
    await sessionManager.enqueueFeedback(
      intent.sessionId,
      'operator-disposition',
      message,
      { attemptTerminalResume: false },
    );
  } catch (err) {
    logger.error(
      `[stagedIntents] resume failed for session ${intent.sessionId.slice(0, 8)} after capability-request ${outcome}: ${err}`,
    );
  }
}

/**
 * A review.dispute's disposition twin of resumeCapabilityRequester: records
 * the operator's call on the dispute, then — for a pushback/decline — resumes
 * the authoring session for a normal revision turn, carrying the operator's
 * reason so the session knows the original review feedback still stands. An
 * approved dispute needs no revision turn (the verdict-clear + PR-proceed
 * side effects are handled by the caller via PRReviewService), so it only
 * sends an informational note.
 */
async function resumeReviewDisputeAuthor(
  sessionManager: SessionManager | undefined,
  intent: StagedIntent,
  outcome: 'approved' | StagedIntentRejectOutcome,
  reason?: string | null,
): Promise<void> {
  if (!intent.sessionId) return;
  const payload = intent.payload as ReviewDisputePayload;

  recordEvent({
    event_type: 'review_dispute_disposition',
    actor_type: 'human',
    actor_id: null,
    project_id: intent.projectId,
    task_id: payload.taskId,
    payload: {
      intentId: intent.id,
      prNumber: payload.prNumber,
      repo: payload.repo,
      disposition: outcome,
      reason: reason ?? null,
    },
  });

  if (!sessionManager) return;

  const message =
    outcome === 'approved'
      ? `Review dispute approved: the operator agreed the prior review verdict on PR #${payload.prNumber} was ` +
        `wrong. It has been cleared without a new commit and the PR can proceed — no revision needed.`
      : `Review dispute for PR #${payload.prNumber} was not upheld — sent back for revision. ` +
        `${reason ? `Operator reason: ${reason}` : ''}\n\n` +
        `The original review feedback still applies; please address it and push.`;

  try {
    await sessionManager.enqueueFeedback(
      intent.sessionId,
      'operator-disposition',
      message,
      { attemptTerminalResume: false },
    );
  } catch (err) {
    logger.error(
      `[stagedIntents] resume failed for session ${intent.sessionId.slice(0, 8)} after review.dispute ${outcome}: ${err}`,
    );
  }
}

/**
 * Stage-time auto-approve for `session.requestCapability`: when the
 * requested capability exactly matches the curated sanctioned read-only
 * allowlist (`isSanctionedAutoApproveCapability` — the requesting session's
 * own-record reader, or the audit-log reader for the requesting session's
 * own dispatched project), the request is granted and the
 * session re-dispatched immediately through the same
 * grant -> resume path an operator approval takes (`resumeCapabilityRequester`
 * with provenance `'auto'`), never parking for the operator. Every other
 * request — a write, a raw Bash/mcp-verb grant, another session's
 * own-record capability — is left in `staged` for the existing
 * grant-on-re-dispatch operator surface, unchanged. Gated entirely off by
 * `runtimeSettings.capability_auto_approve_enabled`: when disabled, every
 * request parks as before, regardless of the allowlist. Called once, at
 * stage time, by `routeStageTimeBlock` — the sole path a dispatched
 * session's `session.requestCapability` MCP call reaches (see
 * mcp/tools/stageProposalTools.ts's `stage`).
 *
 * A second, additive auto-approve path sits alongside the sanctioned
 * read-only allowlist above: a write-shaped request from an ops session
 * auto-approves when it exact-matches a capability the task declared (and
 * got approved for) at grooming/Ready time, and that declared entry is not
 * tagged Prod-Mutating (see the architecture unit "A task-settled write
 * auto-approves a capability request only when declared, exact-matched, and
 * not Prod-Mutating" and orchestrator-config.ts#isDeclaredWriteAutoApprove).
 * The declared-writes set was captured once onto the session's row at spawn
 * (SessionManager.start), never re-read live from the task body here — a
 * mid-session task-body edit cannot retroactively widen an already-dispatched
 * session's eligibility. `isGrantable(capability)` is checked first and
 * strictly gates this path: the hard denylist (GRANT_DENYLIST_PATTERNS)
 * always wins, even for a capability that (malformed or otherwise) appears
 * in the task's declared-writes section — declaration only ever narrows an
 * already-grantable request down to auto-approved, it never widens what's
 * grantable.
 *
 * Checked before either auto-approve path: a request for a capability the
 * session already holds (config-pre-granted or previously approved) is an
 * immediate no-op — transitioned straight to `withdrawn`, never staged as a
 * fresh `pending`/`approved` intent and never re-run through
 * `resumeCapabilityRequester` (no redundant grant, respawn, or
 * capability_request_disposition audit entry).
 */
async function maybeAutoApproveCapabilityRequest(
  intent: StagedIntent,
  sessionManager: SessionManager | undefined,
): Promise<StagedIntent> {
  if (
    intent.kind !== 'session.requestCapability' ||
    !intent.sessionId ||
    !runtimeSettings.capability_auto_approve_enabled
  ) {
    return intent;
  }

  const payload = intent.payload as CapabilityRequestPayload;
  const requestingSession = getSession(intent.sessionId);

  if (getGrantedCapabilities(intent.sessionId).includes(payload.capability)) {
    const withdrawn = transitionStagedIntent(intent.id, 'withdrawn', {
      dispositionReason: `"${payload.capability}" is already granted to this session — no request needed.`,
    });
    const withdrawnIntent = rowToApi(withdrawn);
    broadcastIntentChange(withdrawnIntent);
    return withdrawnIntent;
  }

  const sanctioned = isSanctionedAutoApproveCapability(
    payload.capability,
    intent.sessionId,
    intent.projectId,
    requestingSession?.session_type,
    requestingSession?.task_id,
    getReadonlyQueryPrefix(intent.projectId),
  );

  const declaredWriteEligible =
    !sanctioned &&
    requestingSession?.session_type === 'ops' &&
    isGrantable(payload.capability) &&
    isDeclaredWriteAutoApprove(
      payload.capability,
      getSessionDeclaredWrites(intent.sessionId),
    );

  if (!sanctioned && !declaredWriteEligible) {
    return intent;
  }

  const committed = transitionStagedIntent(intent.id, 'committed', {
    annotation: null,
  });
  const committedIntent = rowToApi(committed);
  broadcastIntentChange(committedIntent);
  await resumeCapabilityRequester(
    sessionManager,
    committedIntent,
    'approved',
    null,
    'auto',
  );
  return committedIntent;
}

/**
 * Stage-time auto-grant for `gate.accrete`: when the intent's own payload
 * content-matches the task's currently-stored "### 👁️ Manual verification"
 * body items, transitions staged -> approved immediately at stage time —
 * before the intent's group is ever verified or surfaced to the operator —
 * via autoApproveAccretionRow, the same idempotent transition/annotation/
 * audit-log helper the turn-end group-verify auto-grant path
 * (verifyGroup -> checkGroupArmingIntentCompleteness) uses. Unlike that
 * path, this reads directly off the gate.accrete intent's own payload and a
 * live task-body fetch — it has no dependency on a sibling task.setStatus
 * intent's groomingGate payload having been staged yet. A bare 'none'/'n/a'
 * classification never runs the content-match check (mirrors
 * checkGroupArmingIntentCompleteness) and falls back to ordinary staged
 * state, as does a failed match or a task-body fetch failure/timeout — this
 * never blocks or errors the stage call. Gated entirely off by
 * runtimeSettings.gate_seed_auto_approve_enabled; off by default.
 */
async function maybeAutoApproveGateAccrete(
  intent: StagedIntent,
): Promise<StagedIntent> {
  if (!runtimeSettings.gate_seed_auto_approve_enabled) return intent;

  const payload = intent.payload as GateAccretePayload;
  if (payload.classification === 'none' || payload.classification === 'n/a') {
    return intent;
  }

  let storedBody: string;
  try {
    const backend = getTaskBackend(intent.projectId);
    storedBody = (await backend.fetchTaskPage(payload.sourceTask.id)) ?? '';
  } catch (err) {
    logger.error(
      `[stagedIntents] task-body fetch failed for gate.accrete auto-grant on ${intent.id}: ${err}`,
    );
    return intent;
  }

  const strippedItems = parseManualVerificationItems(storedBody);
  const accretedItems = payload.items.map((item) => item.text);
  const match = checkAccretionContentMatch(
    'gate_contribution',
    strippedItems,
    accretedItems,
  );
  if (!match.ok) return intent;

  const row = getStagedIntentRow(intent.id);
  if (!row) return intent;
  autoApproveAccretionRow(row);

  const approved = getStagedIntentRow(intent.id);
  return approved ? rowToApi(approved) : intent;
}

/**
 * The seed.stage twin of maybeAutoApproveGateAccrete: when the intent's own
 * payload content-matches the task's currently-stored "## Operational seed"
 * body items, transitions staged -> approved immediately at stage time, via
 * the same autoApproveAccretionRow helper. A bare 'none'/'n/a' decision never
 * runs the content-match check and falls back to ordinary staged state, as
 * does a failed match or a task-body fetch failure/timeout — this never
 * blocks or errors the stage call. Gated off the same
 * runtimeSettings.gate_seed_auto_approve_enabled flag gate.accrete already
 * uses; off by default.
 */
async function maybeAutoApproveSeedStage(
  intent: StagedIntent,
): Promise<StagedIntent> {
  if (!runtimeSettings.gate_seed_auto_approve_enabled) return intent;

  const payload = intent.payload as SeedStagePayload;
  if (payload.decision === 'none' || payload.decision === 'n/a') {
    return intent;
  }

  let storedBody: string;
  try {
    const backend = getTaskBackend(intent.projectId);
    storedBody = (await backend.fetchTaskPage(payload.sourceTask.id)) ?? '';
  } catch (err) {
    logger.error(
      `[stagedIntents] task-body fetch failed for seed.stage auto-grant on ${intent.id}: ${err}`,
    );
    return intent;
  }

  const strippedItems = parseOperationalSeedItems(storedBody);
  const accretedItems = payload.seeds.map((seed) => seed.spec);
  const match = checkAccretionContentMatch(
    'seed_contribution',
    strippedItems,
    accretedItems,
  );
  if (!match.ok) return intent;

  const row = getStagedIntentRow(intent.id);
  if (!row) return intent;
  autoApproveAccretionRow(row);

  const approved = getStagedIntentRow(intent.id);
  return approved ? rowToApi(approved) : intent;
}

/**
 * Best-effort HEAD sha for the worktree a report.file intent's owning
 * session ran in — resolved from the session's own DB row's worktree_path,
 * the same pattern resolveTestRequestExecutionInputs uses for test.request's
 * execution inputs (AgentSession.currentHeadSha is private and unreachable
 * from this apply path). Null (never throws) when there's no worktree path
 * or git is unavailable — the caller folds that into evidence_text as
 * "HEAD: unknown" rather than blocking the report from filing.
 */
function resolveReportFileHeadSha(worktreePath: string | null): string | null {
  if (!worktreePath) return null;
  try {
    return execSync('git rev-parse HEAD', { cwd: worktreePath })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

/** Hard per-session ceiling on report.file stages — see routeStageTimeBlock's report.file branch. */
const REPORT_FILE_SESSION_CAP = 5;

/**
 * Stage-time checks for report.file, run from routeStageTimeBlock: (1) a
 * hard per-session cap — a session that has already staged
 * REPORT_FILE_SESSION_CAP live report.file intents has this one declined
 * outright, the same auto-reject path declineTestRequestAutoGrant uses; (2)
 * a server-side duplicate check — the payload's session-supplied fingerprint
 * compared against every other staged/approved report.file intent in the
 * same project. A match is tagged via the annotation column
 * (`{duplicateOf}`, mirroring the `{autoApproved}`/`{autoRejected}`
 * pattern) for triage-surfaced grouping only — it is never rejected or
 * suppressed on a fingerprint match.
 */
async function routeReportFileStageTimeChecks(
  intent: StagedIntent,
  sessionManager: SessionManager | undefined,
): Promise<StagedIntent> {
  if (!intent.sessionId) return intent;

  const liveForSession = listStagedIntentsBySession(intent.sessionId).filter(
    (row) =>
      row.kind === 'report.file' &&
      (row.state === 'staged' || row.state === 'approved'),
  );
  if (liveForSession.length > REPORT_FILE_SESSION_CAP) {
    const row = getStagedIntentRow(intent.id);
    if (!row) return intent;
    return rejectStagedIntentRow(
      row,
      'decline',
      `report.file per-session cap (${REPORT_FILE_SESSION_CAP}) exceeded`,
      sessionManager,
      undefined,
      'auto',
    );
  }

  const payload = intent.payload as ReportFilePayload;
  const duplicate = listStagedIntentsByProject(intent.projectId).find((row) => {
    if (row.kind !== 'report.file' || row.id === intent.id) return false;
    try {
      return (
        (JSON.parse(row.payload) as ReportFilePayload).fingerprint ===
        payload.fingerprint
      );
    } catch {
      return false;
    }
  });
  if (duplicate) {
    setStagedIntentAnnotation(
      intent.id,
      JSON.stringify({ duplicateOf: duplicate.id }),
    );
    const row = getStagedIntentRow(intent.id);
    return row ? rowToApi(row) : intent;
  }

  return intent;
}

/** Cap on the test.request result delivered into a session's feedback inbox — the durable record in test_request_runs keeps the untruncated output. */
const TEST_REQUEST_DELIVERY_OUTPUT_CAP = 8_000;

/**
 * Resolves the project's `test:` command config and the requesting
 * session's live worktree path for a test.request intent — the two things
 * both the auto-grant check and the actual execution need. Returns a typed
 * failure (naming the reason) on any missing piece — no project, no
 * configured test commands, or the session has no worktree — so a caller
 * that must strand the intent structurally (see maybeAutoApproveTestRequest)
 * can report exactly why instead of returning silently.
 */
async function resolveTestRequestExecutionInputs(intent: StagedIntent): Promise<
  | {
      ok: true;
      worktreePath: string;
      commands: string[];
      commandTemplateIdx?: number[];
      runKind: 'scoped' | 'full';
      changedFiles: string[];
      timeoutSec: number;
      maxRssMb: number;
    }
  | { ok: false; reason: string }
> {
  if (!intent.sessionId) {
    return { ok: false, reason: 'no originating session' };
  }
  const project = getProjectById(intent.projectId);
  if (!project) {
    return { ok: false, reason: `unknown project "${intent.projectId}"` };
  }
  const config = loadOrchestratorConfig(project.projectDir);
  if (!config.test?.length) {
    return {
      ok: false,
      reason: 'project has no test: commands configured',
    };
  }
  const session = getSession(intent.sessionId);
  const worktreePath = session?.worktree_path;
  if (!worktreePath) {
    return {
      ok: false,
      reason: 'originating session has no resolvable worktree',
    };
  }
  const pr = getPRBySessionId(intent.sessionId);
  let resolved: Awaited<ReturnType<typeof resolveTestCommandsForDiff>>;
  try {
    resolved = await resolveTestCommandsForDiff(
      config,
      worktreePath,
      pr?.base_branch ?? project.baseBranch,
    );
  } catch (err) {
    return {
      ok: false,
      reason: `could not resolve the session's changed files: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const { commands, commandTemplateIdx, runKind, changedFiles } = resolved;
  return {
    ok: true,
    worktreePath,
    commands,
    commandTemplateIdx,
    runKind,
    changedFiles,
    timeoutSec: config.test_timeout_sec,
    maxRssMb: config.test_max_rss_mb,
  };
}

/**
 * Picks between `test:` and `test_scoped` for one test.request execution:
 * `test_scoped` unconfigured means the full `test:` command always runs
 * (today's behavior, unchanged). Otherwise the session's diff against the
 * project's base branch is checked against `test_full_run_paths` — a match
 * forces the full `test:` command since a scoped run can't safely skip
 * changes to shared config/infra files; no match expands `{{changed_files}}`
 * (same templating autofix commands use) in each `test_scoped` command
 * against that diff. Falls back to the full `test:` commands if that
 * expansion leaves nothing to run (e.g. a deletion-only diff whose paths
 * getChangedFiles filters out as no-longer-existing) — an empty commands
 * array reads to runTestCommands as a no-op pass, which would turn a
 * genuine test.request into a false-green signal instead of running tests.
 */
async function resolveTestCommandsForDiff(
  config: OrchestratorConfig,
  worktreePath: string,
  baseBranch: string,
): Promise<{
  commands: string[];
  commandTemplateIdx?: number[];
  runKind: 'scoped' | 'full';
  changedFiles: string[];
}> {
  if (!config.test_scoped?.length)
    return { commands: config.test, runKind: 'full', changedFiles: [] };
  const diffPaths = await getChangedFiles(worktreePath, baseBranch);
  if (matchesPathDiff(config.test_full_run_paths, diffPaths)) {
    return { commands: config.test, runKind: 'full', changedFiles: diffPaths };
  }
  const scoped: string[] = [];
  const commandTemplateIdx: number[] = [];
  config.test_scoped.forEach((tmpl, idx) => {
    const expanded = expandAutofixCommand(tmpl, diffPaths);
    if (expanded === null) return;
    scoped.push(expanded);
    commandTemplateIdx.push(idx);
  });
  return scoped.length > 0
    ? {
        commands: scoped,
        commandTemplateIdx,
        runKind: 'scoped',
        changedFiles: diffPaths,
      }
    : { commands: config.test, runKind: 'full', changedFiles: diffPaths };
}

/**
 * Runs (or joins, via admitTestRequest's coalescing) the test.request lane
 * execution for an already-approved intent, then finalizes it: commits the
 * staged intent (test.request has no separate apply step — mirrors
 * review.dispute/completeness.disposition) and delivers the (truncated)
 * result to the requesting session's feedback inbox so it wakes with the
 * outcome instead of polling for it.
 *
 * `precomputedAdmission` lets the auto-grant path (maybeAutoApproveTestRequest)
 * pass through the exact admission it already made — and already reported to
 * the session synchronously — so this never admits a second, independent
 * lane request for the same intent. The operator manual-approve path has no
 * such precomputed admission (it never calls maybeAutoApproveTestRequest) and
 * falls back to computing its own, exactly as this function always did before
 * admission reporting existed.
 */
export async function triggerTestRequestExecution(
  intent: StagedIntent,
  sessionManager: SessionManager | undefined,
  precomputedAdmission?: TestRequestAdmission,
): Promise<void> {
  const inputs = await resolveTestRequestExecutionInputs(intent);
  let result: TestCommandResult;
  let joined: boolean | null = null;
  let unchangedReplay = false;
  let runId: string | null = null;
  if (!inputs.ok) {
    result = {
      passed: false,
      output: `[test.request] ${inputs.reason}`,
    };
  } else {
    let admission = precomputedAdmission ?? null;
    if (!admission) {
      let contentHash: string | null = null;
      try {
        contentHash = await computeWholeTreeContentHash(inputs.worktreePath);
      } catch (err) {
        logger.error(
          `[stagedIntents] worktree hash failed for test.request ${intent.id}: ${err}`,
        );
      }
      if (contentHash) {
        admission = admitTestRequest({
          projectId: intent.projectId,
          contentHash,
          worktreePath: inputs.worktreePath,
          commands: inputs.commands,
          commandTemplateIdx: inputs.commandTemplateIdx,
          runKind: inputs.runKind,
          changedFiles: inputs.changedFiles,
          baseSha: null,
          timeoutSec: inputs.timeoutSec,
          maxRssMb: inputs.maxRssMb,
          sessionId: intent.sessionId ?? null,
          taskId: intent.sessionId
            ? (getSession(intent.sessionId)?.task_id ?? null)
            : null,
          runOrigin: null,
          producer: 'session_request',
        });
      }
    }
    if (!admission) {
      result = {
        passed: false,
        output: '[test.request] worktree content hash unavailable',
      };
    } else {
      try {
        const runResult = await admission.result;
        result = runResult;
        joined = runResult.joined;
        unchangedReplay = runResult.unchangedReplay;
        runId = runResult.runId;
      } catch (err) {
        result = {
          passed: false,
          output: `[test.request] execution error: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }

  // An execution failure (spawn ENOENT/EAGAIN/fork failure — the runner
  // never started) is an infrastructure outcome, not a test verdict: no
  // command ran, so base-attributable filtering (which reasons about
  // whether *the tests that ran* are attributable to this diff) does not
  // apply, and this must never be charged against the session's retry
  // budget.
  const executionFailed = !!result.spawnFailed;
  // A withdrawn run never executed at all — same non-informative shape as
  // executionFailed (no verdict about this tree exists), so it must not be
  // charged against the session's test_request_cycle budget either. See
  // testRequestLane.ts's same-worktree/PR-driven supersession.
  const superseded = !!(result as TestRequestRunResult).superseded;
  // An operator-cancelled run is no verdict either, but unlike the cases
  // above it is not refunded against the session's cycle budget.
  const cancelled = !!(result as TestRequestRunResult).cancelled;

  // Filter a raw failure against the cross-SHA failure-breadth corpus
  // before anything downstream (commit annotation, audit event, session
  // feedback) sees `result.passed` — a failing test flagged across multiple
  // distinct trees must never charge the session or read to it as its own
  // fault. Routed through the same unified entry point every other stage
  // uses (filterBaseAttributableFailuresForF2Gate). See
  // orchestration/baseAttributableFilter.ts.
  let filterResult: BaseAttributableFilterResult | null = null;
  let guardBlocked: FailingTest[] = [];
  const killed = !!(result.timedOut || result.oomKilled);
  if (runId && !result.passed && !executionFailed && !cancelled && !killed) {
    const project = getProjectById(intent.projectId);
    const run = getTestRequestRunById(runId);
    if (project && run && inputs.ok) {
      try {
        const gated = await filterBaseAttributableFailuresForF2Gate(
          project,
          run,
          (intent.payload as TestRequestPayload).taskId ?? null,
        );
        filterResult = gated.result;
        guardBlocked = gated.guardBlocked;
      } catch (err) {
        logger.error(
          `[stagedIntents] base-attributable filter failed for test.request ${intent.id}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  }
  if (filterResult && filterResult.outcome !== 'unfiltered') {
    result = { ...result, passed: filterResult.passed };
  }
  let awaitingDisposition = false;
  if (filterResult && runId && !result.passed) {
    const unexcusedFailureCount =
      filterResult.outcome === 'unfiltered'
        ? (await getRunTestOutcomes(runId)).failingTests.length
        : filterResult.remainingTests.length;
    const summary = getTestRunSummary(runId);
    awaitingDisposition = shouldMarkAwaitingDisposition({
      unexcusedFailureCount,
      reportComplete: !!summary && !summary.incomplete,
    });
    if (awaitingDisposition) markTestRequestRunAwaitingDisposition(runId);
  }
  if ((executionFailed || superseded) && intent.sessionId) {
    decrementSessionTestRequestCycleCount(intent.sessionId);
  }
  // A fully-excused failure must also flip the stored run's state — the
  // test_request_gate PR check reads test_request_runs.state directly, and
  // it was written 'failed' from the raw result before this filter ran.
  if (filterResult?.outcome === 'filtered_pass' && runId) {
    updateTestRequestRunState(runId, 'passed');
  }

  const row = getStagedIntentRow(intent.id);
  if (row && (row.state === 'staged' || row.state === 'approved')) {
    const committed = transitionStagedIntent(intent.id, 'committed', {
      annotation: JSON.stringify({ testRequest: { passed: result.passed } }),
    });
    broadcastIntentChange(rowToApi(committed));
  }

  recordEvent({
    event_type: 'staged_intent_disposition',
    actor_type: 'system',
    actor_id: intent.sessionId ?? null,
    project_id: intent.projectId,
    task_id: (intent.payload as TestRequestPayload).taskId ?? null,
    payload: {
      intentId: intent.id,
      disposition: superseded
        ? 'test_request_superseded'
        : cancelled
          ? 'test_request_cancelled'
          : 'test_request_completed',
      passed: result.passed,
      joined,
      unchangedReplay,
      superseded,
      cancelled,
      provenance: 'auto',
      ...(filterResult && filterResult.outcome !== 'unfiltered'
        ? { baseAttributableFilterOutcome: filterResult.outcome }
        : {}),
      ...(filterResult
        ? {
            excludedTestCount: filterResult.excludedTests.length,
            excludedTestIds: filterResult.excludedTests.map((t) => t.test_id),
            flakyExcludedTestCount: filterResult.flakyExcludedTests.length,
            flakyExcludedTestIds: filterResult.flakyExcludedTests.map(
              (t) => t.test_id,
            ),
          }
        : {}),
      ...(guardBlocked.length > 0
        ? {
            guardBlockedTestCount: guardBlocked.length,
            guardBlockedTestIds: guardBlocked.map((t) => t.test_id),
          }
        : {}),
    },
  });

  if (!intent.sessionId || !sessionManager) return;
  const runOutcomes = runId ? await getRunTestOutcomes(runId) : null;
  const partialFilter =
    filterResult && filterResult.outcome === 'filtered_partial'
      ? filterResult
      : null;
  const unattributedFailing = partialFilter
    ? partialFilter.remainingTests
    : (runOutcomes?.failingTests ?? []);
  const unattributedView: UnattributedView | undefined =
    runId && !result.passed && unattributedFailing.length > 0
      ? buildUnattributedView(runId, intent.projectId, unattributedFailing)
      : undefined;
  const failureKind: 'timeout' | 'oom' | null = result.passed
    ? null
    : result.timedOut
      ? 'timeout'
      : result.oomKilled
        ? 'oom'
        : null;
  let failureDurationMs: number | null = null;
  if (failureKind && runId) {
    const stats =
      result.commandStats ??
      (parseCommandStats(getTestRequestRunById(runId)?.command_stats) as
        | { command?: string; durationMs?: number }[]
        | null);
    const hit =
      stats?.find((s) => s.command === result.failedCommand) ??
      stats?.[stats.length - 1];
    failureDurationMs =
      typeof hit?.durationMs === 'number' ? hit.durationMs : null;
  }
  let hangMessage: string | undefined;
  if (failureKind === 'timeout' && runId && inputs.ok) {
    const hangRun = getTestRequestRunById(runId);
    const facts = resolveSuspectedHang({
      projectId: intent.projectId,
      command: result.failedCommand,
      durationMs: failureDurationMs,
      limitSec: inputs.timeoutSec,
      concurrentRunCount: hangRun?.concurrent_run_count,
      foreignConcurrentRunCount: hangRun?.foreign_concurrent_run_count,
    });
    if (facts) hangMessage = buildSuspectedHangMessage(facts);
  }
  const outcomesDigest =
    runId && runOutcomes
      ? buildTestResultDigestFromOutcomes(runOutcomes, {
          runId,
          ...(unattributedView
            ? { unattributed: { view: unattributedView, knownCount: 0 } }
            : {}),
          ...(result.passed
            ? {}
            : {
                runFailure: {
                  failedCommand: result.failedCommand ?? null,
                  outputTail: truncateForDelivery(
                    result.output,
                    TEST_REQUEST_DELIVERY_OUTPUT_CAP,
                  ),
                  ...(failureKind && inputs.ok
                    ? {
                        kind: failureKind,
                        durationMs: failureDurationMs,
                        limit:
                          failureKind === 'timeout'
                            ? inputs.timeoutSec
                            : inputs.maxRssMb,
                        ...(hangMessage
                          ? { suspectedHangMessage: hangMessage }
                          : {}),
                      }
                    : {}),
                },
              }),
        })
      : null;
  const baseOutput = superseded
    ? `[test.request] This run was withdrawn before it executed — a newer request (or a PR merge/close/push) superseded it. Nothing to act on here; the tree this ran against is no longer current.`
    : cancelled
      ? `[test.request] An operator cancelled this test run, so it produced no result. This is not a test failure. Do not re-request it without a new reason (for example, a new commit).`
      : executionFailed
        ? `[test.request] The test run could not be executed — the test runner process failed to start, so no test result exists. This is an infrastructure failure, not a test failure; it does not indicate your changes are broken. A further request against this same tree will be held for operator approval rather than auto-run again — re-staging will not change that.\n\n${truncateForDelivery(result.output, TEST_REQUEST_DELIVERY_OUTPUT_CAP)}`
        : (filterResult &&
            filterResult.outcome !== 'unfiltered' &&
            renderBaseAttributableFilterDigest(
              filterResult,
              guardBlocked,
              unattributedView,
              runId,
            )) ||
          outcomesDigest ||
          truncateForDelivery(result.output, TEST_REQUEST_DELIVERY_OUTPUT_CAP);
  let output = appendAwaitingDispositionInstruction(
    baseOutput,
    awaitingDisposition,
  );
  if (runId && inputs.ok && !superseded && !cancelled && !executionFailed) {
    try {
      const slowCfg = loadSlowTestConfig(intent.projectId);
      if (slowCfg) {
        output = appendSlowTestNotice(
          output,
          evaluateSlowTestVerdict(
            runId,
            intent.sessionId,
            inputs.changedFiles,
            slowCfg,
          ),
          slowCfg.slow_test_ceiling_sec,
        );
      }
    } catch (err) {
      logger.warn(
        `[stagedIntents] slow-test check failed for test.request ${intent.id}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
  try {
    const liveSession = sessionManager.getLiveSession?.(intent.sessionId);
    if (liveSession) {
      const passedHash =
        runId && result.passed && !superseded && !cancelled && !executionFailed
          ? (getTestRequestRunById(runId)?.content_hash ?? null)
          : null;
      await liveSession.openHeldPullRequest(passedHash);
    }
  } catch (err) {
    logger.error(
      `[stagedIntents] held PR open failed for session ${intent.sessionId.slice(0, 8)}: ${err}`,
    );
  }
  try {
    await sessionManager.enqueueFeedback(
      intent.sessionId,
      'test_request',
      JSON.stringify({
        intentId: intent.id,
        passed: result.passed,
        output,
        ...(unchangedReplay ? { unchangedReplay: true } : {}),
        ...(executionFailed ? { executionFailed: true } : {}),
        ...(superseded ? { superseded: true } : {}),
      }),
    );
  } catch (err) {
    logger.error(
      `[stagedIntents] resume failed for session ${intent.sessionId.slice(0, 8)} after test.request ${intent.id}: ${err}`,
    );
  }
}

function buildUnattributedView(
  runId: string,
  projectId: string,
  failing: { test_id: string }[],
): UnattributedView {
  const breadthN = typedGetSetting('flip_rate_breadth_n');
  const breadthWindowHours = typedGetSetting('flip_rate_breadth_window_hours');
  const flipWindowW = typedGetSetting('flip_rate_window_n');
  const flipK = typedGetSetting('flip_rate_threshold_k');
  const massBreakageThreshold = typedGetSetting('mass_breakage_threshold');
  const indicators: UnattributedView['indicators'] = new Map();
  // Grouped rendering needs no per-test numbers, so skip the lookups above X.
  if (failing.length <= massBreakageThreshold) {
    const run = getTestRequestRunById(runId);
    const ownTree = resolveBreadthOwnTree(projectId, {
      sessionId: run?.session_id ?? null,
      worktreePath: run?.worktree_path ?? null,
    });
    const asOfMs = Date.now();
    for (const t of failing) {
      indicators.set(t.test_id, {
        breadth: computeTestFailureBreadthFlag(
          t.test_id,
          breadthWindowHours,
          breadthN,
          asOfMs,
          ownTree,
        ).distinctContentHashCount,
        flips: computeTestFlipRateFlag(t.test_id, flipWindowW, flipK)
          .transitionCount,
      });
    }
  }
  return { runId, breadthN, flipWindowW, massBreakageThreshold, indicators };
}

/**
 * Stage-time auto-grant for `test.request`: unlike gate.accrete/seed.stage's
 * own-payload content match, this never trusts a session-asserted claim —
 * it recomputes a project-scoped whole-tree content hash directly off the
 * requesting session's live worktree (see computeWholeTreeContentHash) and
 * auto-approves whenever the project has `test:` commands configured and a
 * hash could be computed. Tracked by a per-session cycle counter
 * (session_test_request_cycles, mirroring flake_recovery_max_retries): once
 * a session's staged test.request count reaches
 * runtimeSettings.test_request_cycle_limit, the crossing is recorded via a
 * durable `test_request_cycle_limit_crossed` audit event (queryable signal,
 * not a decision-surface prompt) and the request still auto-approves —
 * declining never helped here, since it only withheld the pass/fail signal
 * a session needs to know whether its own change is correct.
 */
/**
 * Declines a test.request's auto-grant for a structural reason (no
 * originating session, no configured test: commands, no resolvable
 * worktree, no content hash) rather than leaving it stranded at `staged` —
 * the surface it can never be dispositioned from (see the module-level
 * comment on validateTestRequestPayload). Logs the reason against the
 * intent id and reuses the existing reject-and-report path so the
 * originating session learns immediately via the feedback inbox, exactly as
 * an operator decline would.
 */
async function declineTestRequestAutoGrant(
  intent: StagedIntent,
  reason: string,
  sessionManager: SessionManager | undefined,
): Promise<StagedIntent> {
  logger.warn(
    `[stagedIntents] test.request auto-grant declined for ${intent.id}: ${reason}`,
  );
  const row = getStagedIntentRow(intent.id);
  if (!row) return intent;
  return rejectStagedIntentRow(
    row,
    'decline',
    reason,
    sessionManager,
    undefined,
    'auto',
  );
}

/** Human-readable clause for a held test.request's annotation/tool-response text — see maybeAutoApproveTestRequest's hold branch. */
export function describeTestRequestFailure(
  reason: TestRequestFailureReason | null,
  state?: string,
): string {
  if (state === 'passed') {
    return 'passed but its report was not recognised as usable';
  }
  switch (reason) {
    case 'timeout':
      return 'timed out';
    case 'oom_killed':
      return 'was OOM-killed';
    case 'teardown_failed':
      return 'failed during teardown';
    case 'tool_infra_failure':
      return 'failed due to a toolchain/infrastructure mismatch';
    case 'execution_failed':
      return 'failed to execute — the test runner process never started';
    case 'runner_unreachable':
      return 'failed because the remote test runner never returned a result';
    case 'interrupted_running':
    case 'interrupted_queued':
      return 'was interrupted by a backend restart';
    case 'cancelled':
      return 'was cancelled by an operator';
    default:
      return 'crashed';
  }
}

/**
 * Finds an already-held test.request staged intent (state `staged`, carrying
 * a `testRequestHeld` annotation) for this same session/project against the
 * identical lane key — used to withdraw a further request against the same
 * broken tree instead of stacking a second pending decision. `excludeId`
 * omits the intent being staged right now from its own search.
 */
function findHeldTestRequestForLaneKey(
  sessionId: string,
  projectId: string,
  contentHash: string,
  runKind: 'scoped' | 'full',
  baseSha: string | null,
  excludeId: string,
): StagedIntentRow | undefined {
  return listStagedIntentsBySession(sessionId).find((row) => {
    if (row.id === excludeId) return false;
    if (row.kind !== 'test.request') return false;
    if (row.state !== 'staged') return false;
    if (row.project_id !== projectId) return false;
    if (!row.annotation) return false;
    let parsed: { testRequestHeld?: Record<string, unknown> };
    try {
      parsed = JSON.parse(row.annotation);
    } catch {
      return false;
    }
    const held = parsed.testRequestHeld;
    return (
      !!held &&
      held.contentHash === contentHash &&
      held.runKind === runKind &&
      held.baseSha === baseSha
    );
  });
}

async function maybeAutoApproveTestRequest(
  intent: StagedIntent,
  sessionManager: SessionManager | undefined,
): Promise<StagedIntent> {
  if (!intent.sessionId) {
    return declineTestRequestAutoGrant(
      intent,
      'no originating session',
      sessionManager,
    );
  }

  const inputs = await resolveTestRequestExecutionInputs(intent);
  if (!inputs.ok) {
    return declineTestRequestAutoGrant(intent, inputs.reason, sessionManager);
  }

  let contentHash: string | null;
  try {
    contentHash = await computeWholeTreeContentHash(inputs.worktreePath);
  } catch (err) {
    return declineTestRequestAutoGrant(
      intent,
      `worktree content hash failed: ${err instanceof Error ? err.message : String(err)}`,
      sessionManager,
    );
  }
  if (!contentHash) {
    return declineTestRequestAutoGrant(
      intent,
      'worktree content hash unavailable',
      sessionManager,
    );
  }

  const laneBaseSha: string | null = null;

  // One held request per tree per session: a further test.request from this
  // session against the identical lane key while one is already held stays
  // withdrawn against that held intent rather than stacking a second pending
  // decision — mirrors the `reused` withdraw below, but for a hold instead of
  // an in-flight join.
  const existingHeld = findHeldTestRequestForLaneKey(
    intent.sessionId,
    intent.projectId,
    contentHash,
    inputs.runKind,
    laneBaseSha,
    intent.id,
  );
  if (existingHeld) {
    return withdrawIntent(
      intent.id,
      `duplicate of held test.request ${existingHeld.id} — awaiting operator approval`,
      intent.sessionId,
    );
  }

  // Decided before admission: a broken prior run on this exact tree (timeout,
  // crash, OOM, spawn failure — anything the lane's settled-run guard refuses
  // to replay) must not silently trigger another blind full-suite execution.
  // Re-running is legitimate, but spending it belongs to the operator, not an
  // unattended auto-grant loop — see checkTestRequestHold's own doc comment.
  const holdCheck = checkTestRequestHold({
    projectId: intent.projectId,
    sessionId: intent.sessionId,
    contentHash,
    runKind: inputs.runKind,
    baseSha: laneBaseSha,
  });
  if (holdCheck.held) {
    const row = getStagedIntentRow(intent.id);
    if (!row) return intent;
    const message =
      `test.request held for operator approval — the prior run (${holdCheck.priorRunId}) ` +
      `on this tree ${describeTestRequestFailure(holdCheck.failureReason, holdCheck.priorState)} and left no ` +
      `usable report, so it cannot be replayed. Re-staging will not change that; only an ` +
      `operator approving or declining this request will.`;
    setStagedIntentAnnotation(
      intent.id,
      JSON.stringify({
        testRequestHeld: {
          priorRunId: holdCheck.priorRunId,
          failureReason: holdCheck.failureReason,
          contentHash,
          runKind: inputs.runKind,
          baseSha: laneBaseSha,
          message,
        },
      }),
    );
    const held = getStagedIntentRow(intent.id);
    const heldIntent = held ? rowToApi(held) : intent;
    broadcastIntentChange(heldIntent);
    return heldIntent;
  }

  // Admitted synchronously, before this intent is even approved — reports
  // this session's live lane standing (running, or queued at a position/
  // depth) right in the response, instead of a bare "queued" the caller has
  // to take on faith. When this session already has one pending request
  // against this exact tree, `reused` is true and no new lane admission
  // happened — see admitTestRequest's doc comment.
  const admission = admitTestRequest({
    projectId: intent.projectId,
    contentHash,
    worktreePath: inputs.worktreePath,
    commands: inputs.commands,
    commandTemplateIdx: inputs.commandTemplateIdx,
    runKind: inputs.runKind,
    changedFiles: inputs.changedFiles,
    baseSha: null,
    timeoutSec: inputs.timeoutSec,
    maxRssMb: inputs.maxRssMb,
    sessionId: intent.sessionId,
    taskId: getSession(intent.sessionId)?.task_id ?? null,
    runOrigin: null,
    producer: 'session_request',
  });

  const priorCount = getSessionTestRequestCycleCount(intent.sessionId);
  if (!admission.reused && !admission.unchangedReplay) {
    // Skip the charge when the run that prompted this cycle failed for a
    // reason that's breadth-attributable — flagged across
    // flip_rate_breadth_n distinct content hashes within the lookback
    // window (see db/queries.ts's isRunFailureBreadthAttributable) — the
    // session's own change isn't what's failing, so an iterate-on-red loop
    // forced entirely by a widely-failing test must not burn this budget.
    // Unlike stalled_pr_retry_count/flake_recovery_attempts, no reset
    // primitive exists for this counter — an already-exhausted session always
    // requires a fresh dispatch, per the locked design. A reused (already
    // pending) request, or one answered from a settled prior run for an
    // unchanged tree (unchangedReplay), never reaches here — neither
    // advances this budget a second time for the same underlying cycle.
    const project = getProjectById(intent.projectId);
    const priorRun = project
      ? getLatestTestRequestRunForSession(project.id, intent.sessionId)
      : undefined;
    const priorFailureBaseAttributable =
      project && priorRun?.state === 'failed'
        ? isRunFailureBreadthAttributable(
            priorRun.id,
            typedGetSetting('flip_rate_breadth_n'),
            typedGetSetting('flip_rate_breadth_window_hours'),
            Date.now(),
            resolveBreadthOwnTree(project.id, {
              sessionId: intent.sessionId,
              worktreePath: priorRun.worktree_path,
            }),
          )
        : false;
    if (!priorFailureBaseAttributable) {
      incrementSessionTestRequestCycleCount(intent.sessionId);
    }
    const currentCycleCount = getSessionTestRequestCycleCount(intent.sessionId);
    const cycleLimit = typedGetSetting('test_request_cycle_limit');
    if (priorCount >= cycleLimit) {
      // Past the limit the request still auto-approves — see the module
      // comment above maybeAutoApproveTestRequest. The crossing is recorded
      // durably as a signal rather than blocking the session, since the
      // pause this used to trigger interrupted legitimate iteration far more
      // often than it caught a runaway loop.
      recordEvent({
        event_type: 'test_request_cycle_limit_crossed',
        actor_type: 'system',
        actor_id: intent.sessionId,
        project_id: intent.projectId,
        payload: {
          session_id: intent.sessionId,
          cycle_count: currentCycleCount,
          cycle_limit: cycleLimit,
        },
      });
    }
  }

  const row = getStagedIntentRow(intent.id);
  if (!row) return intent;

  const queueAnnotation = JSON.stringify({
    testRequestQueue: {
      runId: admission.runId,
      status: admission.status,
      position: admission.position,
      queueDepth: admission.queueDepth,
      reused: admission.reused,
      unchangedReplay: admission.unchangedReplay,
    },
  });

  if (admission.reused) {
    // This session already has one pending request against this exact
    // tree — admitTestRequest folded this call into it rather than
    // admitting a new lane run, and per the locked design this intent must
    // not stage as a second live one either: withdraw it immediately
    // (never approved, never executed a second time) with its annotation
    // pointing at the request it was folded into, so the caller's
    // synchronous response still carries that request's identity/position.
    // The original intent's own triggerTestRequestExecution call — already
    // in flight — is what delivers the eventual result to this session's
    // feedback inbox; this row has nothing further to do.
    setStagedIntentAnnotation(intent.id, queueAnnotation);
    return withdrawIntent(
      intent.id,
      `duplicate of pending test.request ${admission.runId}`,
      intent.sessionId,
    );
  }

  autoApproveAccretionRow(row);
  setStagedIntentAnnotation(intent.id, queueAnnotation);

  const approved = getStagedIntentRow(intent.id);
  const approvedIntent = approved ? rowToApi(approved) : intent;

  void triggerTestRequestExecution(
    approvedIntent,
    sessionManager,
    admission,
  ).catch((err) =>
    logger.error(
      `[stagedIntents] test.request execution failed for ${intent.id}: ${err}`,
    ),
  );

  return approvedIntent;
}

/**
 * Notion's object_not_found message ("Could not find page with ID: X. Make
 * sure the relevant pages and databases are shared with your integration.")
 * is accurate for a genuine sharing gap but is the far more common apply-time
 * fault: a staged intent referencing a task id that was mistyped or never
 * existed. Recognizes that specific shape and renames the fault to what a
 * session can actually act on — the unresolvable id — instead of sending it
 * off chasing a sharing setting that was never the problem.
 */
export function translateApplyError(
  err: unknown,
  intent: StagedIntent,
): string {
  const raw = err instanceof Error ? err.message : String(err);

  const patchMismatchKey = patchBodySectionMismatchKey(raw, intent);
  if (patchMismatchKey) {
    const priorFailures =
      patchBodySectionMismatchStreaks.get(patchMismatchKey) ?? 0;
    patchBodySectionMismatchStreaks.set(patchMismatchKey, priorFailures + 1);
    if (priorFailures >= 1) {
      return (
        `${raw} This is the same "text to replace not found" mismatch as the previous attempt — ` +
        "do not retry the identical find text again. Re-fetch the section's current content from " +
        "Notion first: its stored text rarely matches Notion's own serialization verbatim " +
        '(auto-linkified URLs, curly quotes, table formatting). Anchor the edit on stable plain ' +
        'prose or a heading instead of a table row, using text copied from the fresh fetch.'
      );
    }
    return raw;
  }

  const notFoundMatch = raw.match(
    /Could not find (?:page|database) with ID:\s*([0-9a-fA-F-]+)/,
  );
  const isNotFound =
    (err instanceof NotionApiError && err.statusCode === 404) ||
    notFoundMatch !== null;
  if (!isNotFound) return raw;

  const taskId =
    extractTaskId(intent.kind, intent.payload) ?? notFoundMatch?.[1] ?? null;
  return taskId
    ? `Could not apply "${intent.kind}": task id "${taskId}" does not resolve to an ` +
        'existing task. Re-stage this intent against the correct task id.'
    : `Could not apply "${intent.kind}": the referenced task id does not resolve to ` +
        'an existing task. Re-stage this intent against the correct task id.';
}

/**
 * Consecutive-identical-mismatch counter for task.patchBodySection apply
 * failures, keyed by (sessionId, taskId, section, find) — the same shape of
 * in-memory bookkeeping as groupRevisionRounds above, just scoped to a single
 * session's repeated retries of one section-and-find combination rather than
 * a group's verification rounds. Reset is unnecessary: a differing find,
 * section, task, or session produces a different key, and a successful apply
 * never revisits this map for that key again.
 */
const patchBodySectionMismatchStreaks = new Map<string, number>();

/**
 * Recognizes NotionClient.patchBodySection's "text to replace not found in
 * section" error (NotionClient.ts:976-979) and, when the failing intent is
 * itself a task.patchBodySection replace, returns the streak key for that
 * exact (sessionId, taskId, section, find) combination — or null for any
 * other error/kind, so callers can distinguish "not this failure mode" from
 * "first occurrence of this failure mode".
 */
function patchBodySectionMismatchKey(
  rawMessage: string,
  intent: StagedIntent,
): string | null {
  if (intent.kind !== 'task.patchBodySection') return null;
  if (!rawMessage.includes('text to replace not found in section')) {
    return null;
  }
  const payload = intent.payload as Partial<PatchBodySectionPayload> | null;
  if (!payload || payload.operation !== 'replace') return null;
  return JSON.stringify([
    intent.sessionId ?? null,
    payload.taskId ?? null,
    payload.section ?? null,
    payload.find ?? null,
  ]);
}

/**
 * Apply-time twin of routeStageTimeBlock's redrive: an unexpected exception
 * from applyIntent — most commonly a TaskWriteCommands payload-validation
 * failure the stage-time gates didn't catch, occasionally a genuine provider
 * failure — used to reach the operator as a raw exception with the intent
 * left dangling — no route back to the session that staged it. This rejects
 * the intent (so it can never be silently re-applied — a corrected intent
 * must be freshly staged and freshly disposed, never auto-retried here) with
 * `provenance: 'auto'` — this is the session's mistake to fix, not an
 * operator judgement call, so it is recorded and routed back as a system
 * rejection rather than one attributed to the operator — and routes the
 * translated failure to the originating session through the same pushback
 * path PlanningOrchestrator.handleDisposition already uses for an operator
 * pushback — reusing its enqueue-and-resume mechanics rather than adding a
 * parallel one. handleDisposition itself no-ops (logs only) when the intent
 * has no originating session or that session no longer exists; in either
 * case `redriven` comes back false so the caller still surfaces the
 * translated error to the operator instead of treating the failure as
 * silently handled.
 */
export async function routeApplyTimeFailure(
  row: StagedIntentRow,
  err: unknown,
  planningOrchestrator: PlanningOrchestrator | undefined,
): Promise<{ reason: string; redriven: boolean }> {
  const intent = rowToApi(row);
  const reason = translateApplyError(err, intent);

  // No originating session — nothing to redrive; leave the human-staged
  // surface's existing behavior (intent stays approved/staged, retryable)
  // untouched, mirroring routeStageTimeBlock's own no-session bail-out.
  if (!row.session_id) return { reason, redriven: false };

  // Concurrent commitGroupIntents invocations can both reach this point off
  // the same stale pre-commit snapshot (commitGroupIntents' blocked-member
  // guard only checks state at entry, before either invocation writes): by
  // the time a losing invocation gets here, a winner may have already parked
  // the row in its target blocked state, and re-issuing the same transition
  // would throw IllegalStagedIntentTransitionError out of this unguarded
  // async handler — destroying the structured commit report the throw
  // bypasses (see this function's doc comment). Re-read live state and skip
  // the no-op transition when that's already happened; the pushback is still
  // redelivered below, since the losing caller cannot know the winner's
  // delivery succeeded, and handleDisposition already no-ops when the
  // session is gone.
  const live = getStagedIntentRow(row.id) ?? row;
  const alreadyBlocked = BLOCKED_STATES.includes(live.state);
  const rejected = alreadyBlocked
    ? live
    : transitionRejectedIntent(row, 'pushback', reason, 'auto').row;
  if (!alreadyBlocked) broadcastIntentChange(rowToApi(rejected));

  const redriven = Boolean(getSession(row.session_id));
  if (planningOrchestrator) {
    await planningOrchestrator.handleDisposition({
      intent: rejected,
      disposition: 'pushback',
      reason,
      provenance: 'auto',
    });
  }
  return { reason, redriven };
}

/** Active surface = staged | approved. Terminal states (committed/rejected) and the superseded tombstone are hidden, matching the old delete-on-resolve Map semantics. */
const ACTIVE_STATES: StagedIntentState[] = ['staged', 'approved'];

/** Blocked = stuck off the active surface pending operator recovery — the state the commit guard refuses on and the one this task adds a resolvable exit for. */
const BLOCKED_STATES: StagedIntentState[] = [
  'needs_revision',
  'pending_verification',
];

/**
 * Auto-pushes a staged-intent group's live members back to their originating
 * session, through the same transition + feedback-inbox mechanism the
 * operator-initiated group pushback (`/group/:groupId/reject`) uses — reused
 * by the Tier-3 'flagged' semantic-advisory auto-route-back
 * (deferralClassifier.ts) rather than a second side-channel. Only ever
 * meaningful pre-commit, while the group's members are still live
 * (staged/approved): a `committed` row has no legal outgoing transition
 * (STAGED_INTENT_TRANSITIONS' `committed: []`), so a post-commit caller must
 * never reach this — that gate lives in the caller (classifyReadyProposal),
 * not here.
 */
export async function pushBackGroupToOriginatingSession(
  groupId: string,
  reason: string,
  planningOrchestrator: PlanningOrchestrator | undefined,
  sessionManager: SessionManager | undefined,
): Promise<void> {
  const live = listStagedIntentsByGroup(groupId).filter((r) =>
    ACTIVE_STATES.includes(r.state),
  );
  if (live.length === 0) return;

  const cache = createRowToApiCache();
  const forGroupDisposition: StagedIntentRow[] = [];
  for (const row of live) {
    const { intent: rejectedIntent, row: rejectedRow } =
      transitionRejectedIntent(row, 'pushback', reason, 'auto', cache);
    if (rejectedIntent.kind === 'session.requestCapability') {
      await resumeCapabilityRequester(
        sessionManager,
        rejectedIntent,
        'pushback',
        reason,
        'auto',
      );
    } else {
      forGroupDisposition.push(rejectedRow);
    }
  }
  if (forGroupDisposition.length > 0) {
    await planningOrchestrator?.handleGroupDisposition({
      intents: forGroupDisposition,
      disposition: 'pushback',
      reason,
      groupId,
    });
  }
}

/** Active + blocked — the decision-inbox visibility surface: a blocked member must stay visible so the operator can decline it, not vanish the instant it falls out of ACTIVE_STATES. */
const ALL_STAGED_INTENT_STATES: StagedIntentState[] = [
  'staged',
  'pending_verification',
  'needs_revision',
  'approved',
  'committed',
  'rejected',
  'superseded',
  'withdrawn',
];

const VISIBLE_STATES: StagedIntentState[] = [
  ...ACTIVE_STATES,
  ...BLOCKED_STATES,
];

function getActiveStagedIntent(id: string): StagedIntentRow | undefined {
  const row = getStagedIntentRow(id);
  return row && ACTIVE_STATES.includes(row.state) ? row : undefined;
}

/**
 * True when `row` is actually blocked — either parked in one of
 * BLOCKED_STATES (needs_revision/pending_verification, the
 * routeStageTimeBlock path), or still sitting in `staged` but carrying a
 * `{blocked: true}` annotation (the readiness-gate path, which "never blocks
 * the stage itself" per computeGateReadyIntent's doc comment above — see
 * ReadyPathMissingGroupError's neighbourhood). Used by the explicit-supersedes
 * guard in stageIntent: only a genuinely blocked intent may be named as a
 * `supersedes` target — an unblocked sibling that merely sits at `staged`
 * clean must be left in place rather than retired and re-staged, which is
 * pure cost with no correctness benefit (a superseded row never blocks a
 * group commit either way).
 */
function isBlockedStagedIntentRow(row: StagedIntentRow): boolean {
  if (BLOCKED_STATES.includes(row.state)) return true;
  if (!row.annotation) return false;
  try {
    const parsed = JSON.parse(row.annotation) as { blocked?: unknown };
    return parsed.blocked === true;
  } catch {
    return false;
  }
}

/** The operator-resolvable-exit surface: a member stuck in needs_revision/pending_verification, reachable so it can be individually declined off the commit guard's predicate. */
function getBlockedStagedIntent(id: string): StagedIntentRow | undefined {
  const row = getStagedIntentRow(id);
  return row && BLOCKED_STATES.includes(row.state) ? row : undefined;
}

/**
 * Substrings unique to this module's own auto-generated commit/precheck
 * refusal messages (commitGroupIntents' blocked-member guard, its
 * no-live-intents 404, precheckGroupCommit's completeness/readiness 409s).
 * Guards the reject routes against the exact failure mode that wedged the
 * existing population: an operator (or a script) copying a failed commit's
 * `error` text back in as the `reason` for a pushback/decline, which
 * destroys the record of why the member was actually blocked. A refusal is
 * never a disposition reason, so it is refused here rather than persisted.
 */
const SYSTEM_REFUSAL_REASON_MARKERS = [
  'it must be recovered or resolved before this group can commit',
  'no live staged intents found for group',
];

function looksLikeSystemRefusalReason(reason: string): boolean {
  return SYSTEM_REFUSAL_REASON_MARKERS.some((marker) =>
    reason.includes(marker),
  );
}

/** A task.setStatus -> Ready intent — the single arming write that must commit LAST within a group. */
function isArmingReadyIntent(row: StagedIntentRow): boolean {
  if (row.kind !== 'task.setStatus') return false;
  const payload = JSON.parse(row.payload) as SetStatusPayload;
  return payload.status === 'Ready';
}

/**
 * Result of composePatchBodySectionPreview: `applied: false` replaces the old
 * silent-identity-return — the composer could not simulate the patch (target
 * section missing, or find-text absent from it), so `body` is the input
 * unchanged and `reason` names why, for the caller to surface rather than
 * discard. `applied: true` means `body` is the spliced result exactly as
 * before.
 */
export type PatchComposeResult = SplicePatchResult;

/**
 * Staging-time preview of a task.patchBodySection apply: splices the
 * patch's result into the stored body at the target heading's boundaries,
 * without ever touching Notion. Best-effort — when the patch can't be
 * simulated (section/find text absent for replace, section absent for
 * remove) `applied: false` is reported alongside the unchanged body, since
 * apply time remains the sole authority that fails explicitly (and does so
 * loudly — see NotionClient.patchBodySection's identical-condition throw).
 * Delegates to the shared splicer (bodySections.ts) — apply-time writers
 * (LocalTaskBackend.patchBodySection) call the same function.
 */
export function composePatchBodySectionPreview(
  storedBody: string,
  section: string,
  patch: PatchBodySectionOperation,
): PatchComposeResult {
  return splicePatchBodySection(storedBody, section, patch);
}

/**
 * Composes the proposed body a Ready readiness check should see: the stored
 * page body with any live (staged/approved) task.updateBody for this task
 * applied over it, or else every live task.patchBodySection for this task
 * spliced in at their target headings — used by both the eager approve-time
 * check and (implicitly, via commit ordering) authoritative at commit time.
 * Sourced from the group (listStagedIntentsByGroup) *and* from any active
 * same-task body-patch intent staged with no group at all
 * (listActiveBodyPatchIntentsForTask, filtered to group_id IS NULL) — a body
 * fix staged ungrouped is otherwise invisible to a grouped Ready-flip's
 * preview, so the gate keeps failing against the stale stored body with no
 * signal that the fix exists but wasn't folded in. The two sources are
 * merged and re-sorted by created_at so cross-source patches still apply in
 * staging order.
 */
/** A staged task.patchBodySection intent whose patch did not compose against the current preview body — named so the gate can report it rather than silently validating a stale body. */
interface UnappliedBodyPatch {
  intentId: string;
  reason: string;
}

interface ProposedBodyResult {
  body: string;
  /** Every staged patch folded into this preview that could not actually be composed — see composePatchBodySectionPreview's `applied: false`. Always empty when a task.updateBody row wins instead (updateBody replaces sections wholesale; it cannot fail to compose). */
  unapplied: UnappliedBodyPatch[];
}

// verifyGroup moves every member to pending_verification before the preview is built; committed is excluded because a committed edit is already in the stored body.
const PREVIEW_BODY_EDIT_STATES: StagedIntentState[] = [
  ...ACTIVE_STATES,
  'pending_verification',
];

export async function computeProposedBody(
  backend: ReturnType<typeof getTaskBackend>,
  groupId: string | null | undefined,
  taskId: string,
): Promise<ProposedBodyResult> {
  const stored = (await backend.fetchTaskPage(taskId)) ?? '';
  const groupIntents = groupId ? listStagedIntentsByGroup(groupId) : [];
  const ungroupedIntents = listActiveBodyPatchIntentsForTask(taskId).filter(
    (row) => !row.group_id,
  );
  const intents = [...groupIntents, ...ungroupedIntents].sort(
    (a, b) => a.created_at - b.created_at,
  );
  const updateBodyRow = intents.find(
    (row) =>
      row.kind === 'task.updateBody' &&
      PREVIEW_BODY_EDIT_STATES.includes(row.state) &&
      (JSON.parse(row.payload) as UpdateBodyPayload).taskId === taskId,
  );
  // A task.updateBody replaces the whole body wholesale, so it's the base a
  // sibling task.patchBodySection composes on top of — but both can be live
  // in the same group at once (e.g. an updateBody fixing Context alongside a
  // patchBodySection appending a type-specific section updateBody's fixed
  // TaskBodySections schema has no field for, like 🔎 Investigation's
  // "## Deliverables"). Picking only one and ignoring the other silently
  // drops the ignored one's content from the preview the readiness gate
  // evaluates, which is exactly the failure mode that let a groom session's
  // staged Deliverables fix never register against the gate.
  const base = updateBodyRow
    ? composeProposedBody(
        stored,
        (JSON.parse(updateBodyRow.payload) as UpdateBodyPayload).sections,
      )
    : stored;
  const patchRows = intents.filter(
    (row) =>
      row.kind === 'task.patchBodySection' &&
      PREVIEW_BODY_EDIT_STATES.includes(row.state) &&
      (JSON.parse(row.payload) as PatchBodySectionPayload).taskId === taskId,
  );
  const unapplied: UnappliedBodyPatch[] = [];
  const body = patchRows.reduce((body, row) => {
    const payload = JSON.parse(row.payload) as PatchBodySectionPayload;
    const result = composePatchBodySectionPreview(
      body,
      payload.section,
      payload,
    );
    if (!result.applied) {
      unapplied.push({
        intentId: row.id,
        reason: result.reason ?? 'patch did not compose',
      });
    }
    return result.body;
  }, base);
  return { body, unapplied };
}

/** Renders each unapplied patch (see computeProposedBody's ProposedBodyResult) into a human-readable blocked-reason line naming the intent id — mirrors describeUnappliedCrossGroupBodyPatches's phrasing so the two "your fix isn't reflected here" cases read the same way regardless of which one triggered. */
function describeUnappliedBodyPatches(
  unapplied: UnappliedBodyPatch[],
): string[] {
  return unapplied.map(
    (u) =>
      `Staged patch ${u.intentId} did not compose against the current body (${u.reason}) and was not applied to this preview — ` +
      'fix or re-target the patch, since committing this flip would validate a body you will not actually get.',
  );
}

/**
 * Diagnoses the residual case computeProposedBody's fold-in (above) cannot
 * safely resolve: an active same-task task.updateBody/task.patchBodySection
 * intent staged into a *different* group than this Ready-flip's own
 * (group_id set, but not this groupId). That patch is never folded into the
 * preview — doing so would leak another decision's pending content into this
 * one's gate check — so when the gate still blocks, name it explicitly
 * rather than let the session read a repeat of the same body-content error
 * with no signal that grouping, not the body, is the actual problem. A
 * fully ungrouped patch (group_id NULL) is excluded here since
 * computeProposedBody already folds those in — it was applied, not ignored.
 */
function describeUnappliedCrossGroupBodyPatches(
  groupId: string | null | undefined,
  taskId: string,
): string[] {
  return listActiveBodyPatchIntentsForTask(taskId)
    .filter((row) => row.group_id && row.group_id !== groupId)
    .map(
      (row) =>
        `An active ${row.kind} intent (${row.id}) for this task exists in a different group ` +
        `(${row.group_id}) and was not applied to this preview — regroup it into this decision, ` +
        'or commit that group first, rather than re-staging this flip unchanged.',
    );
}

/**
 * Resolves the Type a Ready-flip gate should validate against: a
 * task.setType staged into the same group, if one is present, else the
 * committed board cache — mirroring how computeProposedBody already resolves
 * the effective body from the group's pending patches rather than only the
 * stored one. Without this, a groom session cannot retype a mis-typed task
 * and promote it to Ready in the same pass, since the gate would validate
 * the old, about-to-be-superseded type. Falls back to `fallbackType` (the
 * caller's payload.groomingGate?.type) only when neither a pending setType
 * nor a cached type is available.
 */
export function resolveEffectiveType(
  groupId: string | null | undefined,
  taskId: string,
  fallbackType: string | undefined,
): string | undefined {
  // Exact string equality — safe because validateAndNormalizeTaskReferences
  // normalizes task.setType's payload.taskId the same way it normalizes
  // task.setStatus's, the same convergence rule gate.accrete's sourceTask.id
  // already relies on to correlate with a sibling task.setStatus by string
  // equality (see that block's comment).
  //
  // Deliberately checks 'committed' alongside ACTIVE_STATES (staged/
  // approved): commitGroupIntents applies a group's non-arming members
  // (setDependsOn, setType, updateBody, ...) before its arming
  // task.setStatus->Ready, transitioning each to 'committed' as it lands —
  // so by the time the Ready flip itself applies (this function's 4th call
  // site, TaskWriteCommands.setStatus's authoritativeType), a same-group
  // task.setType has often already committed moments earlier in the very
  // same pass. Excluding 'committed' would make the Ready flip see its own
  // sibling's just-applied retype as if it had never happened. It also
  // covers the halted-then-retried case: a prior partial commit of this
  // same group that already landed the retype before failing elsewhere.
  //
  // Also includes 'needs_revision': that's a normal, non-abandoned state for
  // a same-group task.setType (see EXPLICIT_SUPERSEDES_ALLOWED_STATES's
  // comment above — it's "exactly the state a stage-time validation block
  // leaves behind," still the session's live, intended change). Without it,
  // a blocked mid-groom retype silently falls back to the stale cached type
  // here, reproducing the exact bug this function exists to prevent.
  const relevantSetTypeStates: readonly StagedIntentState[] = [
    ...ACTIVE_STATES,
    'pending_verification',
    'committed',
    'needs_revision',
  ];
  const setTypeRow = groupId
    ? listStagedIntentsByGroup(groupId).find(
        (row) =>
          row.kind === 'task.setType' &&
          relevantSetTypeStates.includes(row.state) &&
          (JSON.parse(row.payload) as SetTypePayload).taskId === taskId,
      )
    : undefined;
  if (setTypeRow) {
    return (JSON.parse(setTypeRow.payload) as SetTypePayload).type;
  }
  return getCachedType(taskId) ?? fallbackType;
}

/**
 * Consecutive identical-violations rejections a (session, task) pair may
 * accumulate before the stage route stops accepting the re-stage outright —
 * see evaluateReadinessRetryCap. Three strikes: the first rejection tells the
 * session what's wrong, the second confirms the session's correction attempt
 * didn't land, and a third identical rejection means the session is looping
 * rather than converging — cut it off there instead of letting it re-stage
 * the same rejected flip indefinitely (the failure mode observed in groom
 * session 27841dfd: 57 identical task.setStatus rejections in one turn).
 */
const READINESS_RETRY_CAP_LIMIT = 3;

/**
 * Bounds how many times a single groom session may re-stage a task.setStatus
 * -> Ready that the readiness gate (checkReadiness's structural/lexical
 * tiers) rejects for the exact same violation set. Keyed by (sessionId,
 * taskId) in readiness_retry_counts — persisted, not in-memory, so it
 * survives across the many separate HTTP/MCP calls one groom turn makes.
 * Unrelated to (and independent of) routeStageTimeBlock's groupRevisionRounds
 * budget: that one is keyed by groupId and a session re-staging into a fresh
 * group each attempt (e.g. because each rejected group's task.setStatus gets
 * superseded rather than revised in place) never accumulates rounds against
 * it — this cap is the backstop that still catches that case, since it keys
 * on the (session, task) pair and the violation content itself, not the
 * group. Returns null when the attempt is not (yet) capped; the caller is
 * responsible for actually terminating the stage when it is.
 */
function evaluateReadinessRetryCap(
  sessionId: string | null | undefined,
  taskId: string,
  projectId: string | null | undefined,
  violations: ReadinessViolation[],
): {
  violationsHash: string;
  attempts: number;
  message: string;
} | null {
  if (!sessionId) return null;
  const violationsHash = hashReadinessViolations(violations);
  const attempts = recordReadinessRetryAttempt(
    sessionId,
    taskId,
    violationsHash,
    Date.now(),
  );
  if (attempts < READINESS_RETRY_CAP_LIMIT) return null;
  recordEvent({
    event_type: 'groom_readiness_retry_capped',
    actor_type: 'system',
    actor_id: null,
    project_id: projectId ?? null,
    task_id: taskId,
    payload: { taskId, sessionId, violationsHash, attempts },
  });
  const message =
    `readiness_retry_cap: task.setStatus -> Ready for task "${taskId}" has now been rejected ` +
    `${attempts} times in a row for the exact same readiness violations — stop re-staging this ` +
    'flip and end your turn instead. Violations: ' +
    violations.map((v) => v.detail).join('; ');
  return { violationsHash, attempts, message };
}

/**
 * Clears a task's readiness-retry cap counters (see evaluateReadinessRetryCap)
 * whenever a task.updateBody or task.patchBodySection intent for it commits —
 * a real, landed body edit is progress on the task regardless of whether its
 * content happens to produce the exact same violations_hash on the very next
 * task.setStatus retry, so the counter shouldn't carry a strike count earned
 * against the pre-edit body into the post-edit one. A no-op for any other
 * intent kind.
 */
function resetReadinessRetryCapOnBodyCommit(intent: StagedIntent): void {
  if (
    intent.kind !== 'task.updateBody' &&
    intent.kind !== 'task.patchBodySection'
  ) {
    return;
  }
  const taskId = (intent.payload as { taskId?: string })?.taskId;
  if (taskId) resetReadinessRetryCount(taskId);
}

/**
 * Stage-time eager validation for a task.setStatus -> Ready intent: runs the
 * same grooming-promotion-gate and readiness-gate checks the commit-time path
 * (applyIntent's task.setStatus case) enforces, but only to annotate the
 * intent — never to block the stage itself, EXCEPT for the readiness-retry
 * cap (evaluateReadinessRetryCap): a session that has re-staged the same
 * rejected violation set READINESS_RETRY_CAP_LIMIT times in a row gets that
 * stage outright rejected rather than annotated-and-left-staged, since
 * leaving it staged is exactly what let the session re-stage it again.
 * Surfacing the gap here, in the response to the session's own stage call,
 * lets a session that mis-filled a field self-correct in-turn (re-stage a
 * corrected intent) instead of the gap only being discovered later by the
 * operator reviewing the decision surface. checkGroomingPromotionGate + checkReadiness at commit time remain
 * the sole hard authority — this never replaces that check, only precedes
 * it. Shared by both stage-time surfaces (POST /staged-intents and the
 * session loopback POST /task-intents), since both stage through the same
 * `stageIntent` chokepoint.
 */
export async function runStageTimeReadyChecks(
  intent: StagedIntent,
): Promise<StagedIntent> {
  if (intent.kind !== 'task.setStatus') return intent;
  const payload = intent.payload as SetStatusPayload;
  if (payload.status !== 'Ready') return intent;

  const resolvedType = resolveEffectiveType(
    intent.groupId,
    payload.taskId,
    payload.groomingGate?.type,
  );

  // A missing/unresolvable project surfaces as its own dedicated block
  // reason inside checkGroomingPromotionGate (via resolveFilesPathsEntriesServerSide)
  // rather than here — fall back to an empty body so a payload that would
  // fail the gate for other reasons anyway (e.g. missing size_check) isn't
  // instead masked by an unrelated crash fetching the body.
  let body = '';
  let unappliedPatches: UnappliedBodyPatch[] = [];
  try {
    const backend = getTaskBackend(intent.projectId);
    const proposed = await computeProposedBody(
      backend,
      intent.groupId,
      payload.taskId,
    );
    body = proposed.body;
    unappliedPatches = proposed.unapplied;
  } catch {
    // handled by the empty-body fallback above
  }
  const unappliedReasons = describeUnappliedBodyPatches(unappliedPatches);

  const gateResult = await checkGroomingPromotionGate(
    payload.groomingGate ?? {},
    payload.taskId,
    resolvedType,
    // A grouped Ready-flip defers gate/seed contribution enforcement to the
    // commit-time precheck (precheckGroupCommit) and turn-end group
    // re-verify: at stage time the group's gate.accrete/seed.stage intents
    // may not have been staged yet (a setStatus-first ordering), so checking
    // applied markers here would spuriously block a flip whose accretions
    // are about to land in the same group. Only an ungrouped flip is checked
    // strictly at stage time.
    intent.groupId
      ? { skipGateContributionCheck: true, skipSeedContributionCheck: true }
      : undefined,
    intent.projectId,
    body,
  );
  if (!gateResult.allowed) {
    const crossGroupReasons = describeUnappliedCrossGroupBodyPatches(
      intent.groupId,
      payload.taskId,
    );
    setStagedIntentAnnotation(
      intent.id,
      JSON.stringify({
        blocked: true,
        reasons: [
          ...gateResult.reasons,
          ...crossGroupReasons,
          ...unappliedReasons,
        ],
      }),
    );
    const annotated = getStagedIntentRow(intent.id);
    return annotated ? rowToApi(annotated) : intent;
  }

  if (unappliedReasons.length > 0) {
    setStagedIntentAnnotation(
      intent.id,
      JSON.stringify({ blocked: true, reasons: unappliedReasons }),
    );
    const annotated = getStagedIntentRow(intent.id);
    return annotated ? rowToApi(annotated) : intent;
  }

  const violations = checkReadiness(body, resolvedType);
  if (violations.length > 0) {
    const cap = evaluateReadinessRetryCap(
      intent.sessionId,
      payload.taskId,
      intent.projectId,
      violations,
    );
    if (cap) {
      // 'pending_verification' has no direct edge to 'rejected' (only to
      // 'staged'/'needs_revision' — see STAGED_INTENT_TRANSITIONS) — hop
      // through 'needs_revision' first, mirroring transitionRejectedIntent's
      // identical hop, so this cap can terminate a row regardless of which
      // stage-time caller (initial stage, or verifyGroup's turn-park
      // re-verify, which already moved it to pending_verification) it fires
      // from.
      const current = getStagedIntentRow(intent.id);
      if (current?.state === 'pending_verification') {
        transitionStagedIntent(intent.id, 'needs_revision');
      }
      const rejected = transitionStagedIntent(intent.id, 'rejected', {
        dispositionReason: cap.message,
        annotation: JSON.stringify({
          blocked: true,
          violations,
          terminalReason: 'readiness_retry_cap',
          violationsHash: cap.violationsHash,
          attempts: cap.attempts,
        }),
      });
      const rejectedIntent = rowToApi(rejected);
      broadcastIntentChange(rejectedIntent);
      return rejectedIntent;
    }
    setStagedIntentAnnotation(
      intent.id,
      JSON.stringify({ blocked: true, violations }),
    );
    const annotated = getStagedIntentRow(intent.id);
    return annotated ? rowToApi(annotated) : intent;
  }

  return intent;
}

/** Bounded auto-revise: the 2nd consecutive verification failure for a group escalates to the operator instead of looping forever. */
const MAX_AUTO_REVISE_ROUNDS = 2;

/** Consecutive verification-failure count per group — in-memory only (mirrors PlanningOrchestrator's own turn bookkeeping), reset on a pass or an escalation. */
const groupRevisionRounds = new Map<string, number>();

export interface GroupVerificationOutcome {
  groupId: string;
  sessionId: string | null;
  passed: boolean;
  /** True once MAX_AUTO_REVISE_ROUNDS was hit — the group surfaced to the operator despite failing, rather than being fed back to the session again. */
  escalated: boolean;
  errors: string[];
}

function describeBlockedAnnotation(
  annotation: StagedIntent['annotation'],
): string | null {
  if (!annotation || !('blocked' in annotation) || !annotation.blocked) {
    return null;
  }
  return 'violations' in annotation
    ? annotation.violations.map((v) => v.detail).join('; ')
    : annotation.reasons.join('; ');
}

/** True when this row was auto-rejected (a validator-driven pushback, tagged by transitionRejectedIntent's `provenance: 'auto'`) and is still sitting in needs_revision awaiting a session-side correction — as opposed to an operator pushback, which lands in the same state but carries no such tag. */
function isAutoRejectedNeedsRevision(row: StagedIntentRow): boolean {
  if (row.state !== 'needs_revision' || !row.annotation) return false;
  try {
    const annotation = JSON.parse(row.annotation) as { autoRejected?: unknown };
    return annotation.autoRejected === true;
  } catch {
    return false;
  }
}

export function formatStageTimeBlockFeedback(
  intent: StagedIntent,
  detail: string,
): string {
  return (
    `Staged intent ${intent.id} (${intent.kind}) failed stage-time validation ` +
    `and was sent back for revision:\n- ${detail}\n` +
    `To fix this, stage the corrected intent with supersedes set to "${intent.id}" ` +
    `(the id of this blocked intent) so it retires the blocked one instead of leaving it ` +
    "in place — staging an unlinked correction does not retire it and will wedge this intent's group. " +
    'Supersede ONLY this blocked intent — its unblocked group siblings (sitting cleanly at ' +
    'staged/approved) must be left in place, not retired and re-staged; a superseded member ' +
    'never blocks a group commit, so re-staging an unblocked sibling fixes nothing and only ' +
    'multiplies the cost of this correction.'
  );
}

/**
 * Stage-time twin of verifyGroup's hide-and-route: runs
 * runStageTimeReadyChecks and, on a block, immediately routes the reasons to
 * the intent's originating session via enqueueFeedback (rather than waiting
 * for turn-park) and hides the intent from the operator's staged/approved
 * list by moving it to `needs_revision` — bounded by the same
 * MAX_AUTO_REVISE_ROUNDS budget verifyGroup enforces, keyed by the intent's
 * group (or its own id, when ungrouped, since there is nothing to correlate
 * rounds against). Once the cap is hit the intent is left in `staged` (and
 * no further feedback is sent) so it surfaces to the operator instead of
 * looping forever, mirroring PlanningOrchestrator.verifyAndRoutePendingGroups
 * only feeding back non-escalated outcomes.
 */
/**
 * The distinct terminal_completion_reason a standard/ops session's
 * operator-approved planning.noOp leaves on its session row — deliberately
 * not 'idle' (the silent-stop shape this task exists to close off) and
 * deliberately not shared with any PR-driven completing reason, so a later
 * query can tell "closed because its own no-op resolved the task" apart from
 * every other terminal path.
 */
const NO_OP_RESOLVED_REASON = 'no_op_resolved';

/**
 * True for a standalone (ungrouped) planning.noOp staged by a standard or
 * ops session declaring the dispatched task's work is already satisfied
 * elsewhere — the case the 2026-09-27 operator ruling requires an explicit
 * operator Approve/Reject for (see the POST /staged-intents/:id/approve and
 * /reject branches below), rather than the session's own say-so committing
 * it. Deliberately narrower than the general planning.noOp path: a groom/
 * design/split/docs no-op declares "nothing to change this turn", not "this
 * task is already done" — those stay on the operator's Acknowledge (see
 * StagedIntentPanel.tsx's isNoOp branch and the /staged-intents/:id/acknowledge
 * route), unchanged. Gated on the staging session's session_type rather than
 * on the intent's kind-eligibility list, since groom/design/ops all list
 * `planning.noOp` as an allowed kind but only standard/ops sessions get this
 * operator-approval semantics. A grouped planning.noOp (part of a design
 * closing-synthesis pass) is excluded — it commits only through the
 * group-commit path (see applyIntent's 'planning.noOp' case). Also excludes
 * investigate-batch and gate-item-verification sub-flavors of 'ops', which
 * have their own sanctioned completion semantics untouched by this task.
 */
function isOperatorNoOpCandidate(intent: {
  kind: string;
  groupId?: string | null;
  sessionId?: string | null;
}): boolean {
  if (intent.kind !== 'planning.noOp' || intent.groupId || !intent.sessionId) {
    return false;
  }
  const session = getSession(intent.sessionId);
  if (!session) return false;
  return isOperatorConcludedSession(session.session_type, session.task_id);
}

function unresolvedOpsJournalStateForNoOp(
  intent: StagedIntent,
  taskId: string,
): OpsState | undefined {
  if (!intent.sessionId) return undefined;
  if (getSession(intent.sessionId)?.session_type !== 'ops') return undefined;
  const journal = getOpsJournalEntry(taskId);
  return journal && journal.state !== 'resolved' ? journal.state : undefined;
}

/**
 * Records the approved noOp's outcome on every unfilled gate_item_source row
 * for the task: the satisfying commit when the session named one, else a
 * closed-without-merge marker.
 */
function recordNoOpClosureOnGateSources(
  taskId: string,
  satisfiedByCommit: string | undefined,
): void {
  const normalized = normalizeTaskId(taskId);
  const now = new Date().toISOString();
  for (const itemId of gateStore.itemIdsBySourceTask(normalized)) {
    const source = gateStore
      .getItem(itemId)
      ?.sources.find((s) => s.sourceTaskId === normalized);
    if (!source || source.mergeCommit) continue;
    if (satisfiedByCommit) {
      gateStore.setSourceMergeCommit(itemId, normalized, satisfiedByCommit);
      gateStore.recomputeMinDeployedCommit(itemId, now);
    } else {
      gateStore.markSourceClosedWithoutMerge(itemId, normalized, now);
    }
  }
}

/**
 * Applies an operator-approved standalone planning.noOp: commits the intent,
 * writes the bound task Done with the staging session's evidence, and
 * terminalizes the staging session — the one write path left for a
 * standard/ops session's own no-op declaration, gated on an explicit
 * operator Approve (see the /approve route branch) rather than reached
 * automatically at stage time.
 */
async function applyOperatorApprovedNoOp(
  intent: StagedIntent,
  taskId: string,
  reason: string,
): Promise<StagedIntent> {
  const unresolved = unresolvedOpsJournalStateForNoOp(intent, taskId);
  if (unresolved) throw new OpsNoOpOverBlockedJournalError(taskId, unresolved);

  const committed = transitionStagedIntent(intent.id, 'committed', {
    annotation: null,
  });
  const committedIntent = rowToApi(committed);
  broadcastIntentChange(committedIntent);

  recordEvent({
    event_type: 'staged_intent_disposition',
    actor_type: 'human',
    actor_id: null,
    project_id: committedIntent.projectId,
    task_id: taskId,
    payload: {
      intentId: committedIntent.id,
      disposition: 'operator_approved_no_op',
    },
  });

  await applyResolvedNoOp(
    getTaskBackend(intent.projectId),
    taskId,
    `Approved via planning.noOp — this task's work was already satisfied: ${reason}`,
  );

  recordNoOpClosureOnGateSources(
    taskId,
    (intent.payload as Partial<NoOpPayload> | null)?.satisfiedByCommit,
  );

  if (intent.sessionId) {
    markSessionDone(intent.sessionId, Date.now(), null, NO_OP_RESOLVED_REASON);
    setSessionTerminalCompletionReason(intent.sessionId, NO_OP_RESOLVED_REASON);
  }

  return committedIntent;
}

/**
 * Auto-resolves a standalone planning.noOp staged by an investigate-batch
 * session (task_id `report-batch:<batchId>`, see isInvestigateSession)
 * declaring one of its own dispatched reports has no actionable finding —
 * the investigate analog of applyOperatorApprovedNoOp, but resolving
 * through updateReportState against the named report rather than
 * applyResolvedNoOp against a real task, since an investigate session's
 * task_id is the synthetic batch id, not a task the TaskBackend knows
 * about. assertSessionTaskBinding (see its planning.noOp/isInvestigateSession
 * branch) already guarantees payload.taskId names a report in this
 * session's own dispatched batch by the time an intent reaches here.
 */
async function maybeAutoResolveInvestigateNoOp(
  intent: StagedIntent,
): Promise<StagedIntent> {
  if (
    intent.kind !== 'planning.noOp' ||
    intent.groupId ||
    !intent.sessionId ||
    intent.state !== 'staged'
  ) {
    return intent;
  }
  const session = getSession(intent.sessionId);
  if (!session || !isInvestigateSession(session.task_id)) {
    return intent;
  }
  const payload = intent.payload as { taskId?: string; reason?: string };
  if (!payload?.taskId || !payload.reason) return intent;

  // Resolve the report — the step most likely to throw (missing report row,
  // DB error) — before transitioning the intent to 'committed' or recording
  // its disposition, so a throw here leaves the intent untouched in
  // 'staged' rather than permanently 'committed' with the report never
  // resolved and the session never terminated.
  updateReportState(
    payload.taskId,
    'resolved',
    new Date().toISOString(),
    payload.reason,
  );

  const committed = transitionStagedIntent(intent.id, 'committed');
  const committedIntent = rowToApi(committed);
  broadcastIntentChange(committedIntent);

  recordEvent({
    event_type: 'staged_intent_disposition',
    actor_type: 'system',
    actor_id: null,
    project_id: committedIntent.projectId,
    task_id: payload.taskId,
    payload: { intentId: committedIntent.id, disposition: 'auto_committed' },
  });

  markSessionDone(intent.sessionId, Date.now(), null, NO_OP_RESOLVED_REASON);
  setSessionTerminalCompletionReason(intent.sessionId, NO_OP_RESOLVED_REASON);

  return committedIntent;
}

export async function routeStageTimeBlock(
  intent: StagedIntent,
  sessionManager: SessionManager | undefined,
): Promise<StagedIntent> {
  if (intent.kind === 'planning.noOp') {
    // A standard/ops session's standalone no-op no longer auto-commits at
    // stage time — it stays staged for an explicit operator Approve/Reject
    // (see isOperatorNoOpCandidate and the /approve, /reject route
    // branches). Investigate-batch no-ops are unaffected — out of scope for
    // this ruling; see maybeAutoResolveInvestigateNoOp's own doc comment.
    const investigateResolved = await maybeAutoResolveInvestigateNoOp(intent);
    if (investigateResolved.state === 'committed') return investigateResolved;
    intent = investigateResolved;
  }
  if (intent.kind === 'session.requestCapability') {
    return maybeAutoApproveCapabilityRequest(intent, sessionManager);
  }
  if (intent.kind === 'gate.accrete') {
    intent = await maybeAutoApproveGateAccrete(intent);
  }
  if (intent.kind === 'seed.stage') {
    intent = await maybeAutoApproveSeedStage(intent);
  }
  if (intent.kind === 'test.request') {
    intent = await maybeAutoApproveTestRequest(intent, sessionManager);
  }
  if (intent.kind === 'report.file') {
    intent = await routeReportFileStageTimeChecks(intent, sessionManager);
  }

  const checked = await runStageTimeReadyChecks(intent);
  // Already terminal — evaluateReadinessRetryCap rejected this stage outright
  // rather than leaving it staged/blocked, so there is nothing left to hide
  // or re-verify (and 'rejected' has no further transitions to hop through).
  if (checked.state === 'rejected') return checked;
  const detail = describeBlockedAnnotation(checked.annotation);
  // No originating session — nothing to auto-correct and re-verify this via
  // a later turn-park, so hiding it would strand it in needs_revision
  // forever. Leave the human-staged surface's existing behavior untouched.
  if (!detail || !checked.sessionId) return checked;

  const key = checked.groupId ?? checked.id;
  const round = (groupRevisionRounds.get(key) ?? 0) + 1;
  const escalated = round >= MAX_AUTO_REVISE_ROUNDS;
  if (escalated) {
    groupRevisionRounds.delete(key);
    return checked;
  }
  groupRevisionRounds.set(key, round);

  // 'staged' -> 'needs_revision' isn't a direct transition (mirrors
  // verifyGroup's own pending_verification hop at turn-park).
  transitionStagedIntent(checked.id, 'pending_verification');
  const hidden = transitionStagedIntent(checked.id, 'needs_revision');
  const hiddenIntent = rowToApi(hidden);
  broadcastIntentChange(hiddenIntent);

  if (checked.sessionId && sessionManager) {
    try {
      await sessionManager.enqueueFeedback(
        checked.sessionId,
        'verification-error',
        formatStageTimeBlockFeedback(hiddenIntent, detail),
      );
    } catch (err) {
      logger.error(
        `[stagedIntents] resume failed for session ${checked.sessionId.slice(0, 8)} after stage-time block: ${err}`,
      );
    }
  }

  return hiddenIntent;
}

async function verifyGroup(
  groupId: string,
  sessionId: string | null,
  planningOrchestrator?: PlanningOrchestrator,
  sessionManager?: SessionManager,
): Promise<GroupVerificationOutcome> {
  const members = listStagedIntentsByGroup(groupId).filter(
    (row) => row.state === 'staged',
  );
  for (const row of members) {
    transitionStagedIntent(row.id, 'pending_verification');
  }

  const errors: string[] = [];
  const matchedAccretionRowIds: string[] = [];
  // Members the readiness-retry cap already terminated outright (see
  // evaluateReadinessRetryCap) — already sitting in `rejected` with no
  // further transitions available, so the group-level revert loops below
  // must skip them rather than try to move a terminal row back to
  // staged/needs_revision.
  const cappedRowIds = new Set<string>();
  for (const row of members) {
    const checked = await runStageTimeReadyChecks(rowToApi(row));
    const detail = describeBlockedAnnotation(checked.annotation);
    if (detail) {
      errors.push(`${row.kind} (${row.task_id ?? row.id}): ${detail}`);
    }
    if (checked.state === 'rejected') {
      cappedRowIds.add(row.id);
    }

    if (isArmingReadyIntent(row)) {
      const payload = JSON.parse(row.payload) as SetStatusPayload;
      const { failure, matchedAccretionRowIds: matched } =
        await checkGroupArmingIntentCompleteness(groupId, row, payload);
      if (failure) {
        errors.push(
          `${row.kind} (${row.task_id ?? row.id}): ${describeGroupCompletenessFailure(failure)}`,
        );
      } else {
        matchedAccretionRowIds.push(...matched);
      }
    }
  }

  if (errors.length === 0) {
    for (const row of members) {
      broadcastIntentChange(rowToApi(transitionStagedIntent(row.id, 'staged')));
    }
    // Auto-grant: a gate.accrete/seed.stage sibling whose content-match just
    // verified clean is approved now, before the group is ever surfaced to
    // the operator — see autoApproveAccretionRow. Run only once the whole
    // group is known clean (errors.length === 0) and after every member has
    // already landed back in `staged`, so a group that fails elsewhere never
    // leaves one member auto-approved ahead of its still-blocked siblings.
    for (const rowId of matchedAccretionRowIds) {
      const accretionRow = getStagedIntentRow(rowId);
      if (accretionRow) autoApproveAccretionRow(accretionRow);
    }
    groupRevisionRounds.delete(groupId);
    // Advisory-only: never awaited into the gate. classifyReadyProposal
    // fails open internally, but the `.catch` guards against an unhandled
    // rejection (e.g. a body-fetch error) crashing the process — either way
    // this can never block or delay group surfacing. preCommit: true — group
    // members are still live (staged) here, so a 'flagged' verdict's
    // auto-route-back can legally transition them.
    void classifyReadyProposal(groupId, {
      preCommit: true,
      planningOrchestrator,
      sessionManager,
    }).catch(() => {});
    return { groupId, sessionId, passed: true, escalated: false, errors };
  }

  const round = (groupRevisionRounds.get(groupId) ?? 0) + 1;
  const escalated = round >= MAX_AUTO_REVISE_ROUNDS;
  if (escalated) {
    groupRevisionRounds.delete(groupId);
  } else {
    groupRevisionRounds.set(groupId, round);
  }
  for (const row of members) {
    if (cappedRowIds.has(row.id)) continue;
    broadcastIntentChange(
      rowToApi(
        transitionStagedIntent(row.id, escalated ? 'staged' : 'needs_revision'),
      ),
    );
  }
  return { groupId, sessionId, passed: false, escalated, errors };
}

/**
 * Group-level verify gate run at turn-end (see
 * PlanningOrchestrator.onSessionParked, the "group submitted" signal): for
 * every proposal group the session staged something into this turn, re-runs
 * runStageTimeReadyChecks across the group's live members and, for every
 * arming task.setStatus -> Ready member, also re-runs
 * checkGroupArmingIntentCompleteness (the same mandatory-member check
 * precheckGroupCommit enforces at commit time) — so a group missing its
 * setDependsOn write, a required manual-verification strip, or a required
 * gate/seed accretion is caught here, before it ever surfaces to the
 * operator, rather than only 409ing at commit time. Both checks feed the
 * same errors array and gate the whole group on the result — a clean group
 * is (re)surfaced to the operator, a blocked one is hidden (moved to
 * `needs_revision`) so its errors can be routed back to the session instead,
 * bounded to MAX_AUTO_REVISE_ROUNDS consecutive failures per group before
 * escalating to the operator anyway.
 */
export async function verifyDispatchedGroupsForSession(
  sessionId: string,
  planningOrchestrator?: PlanningOrchestrator,
  sessionManager?: SessionManager,
): Promise<GroupVerificationOutcome[]> {
  const groupIds = [
    ...new Set(
      listStagedIntentsBySession(sessionId)
        .filter((row) => row.state === 'staged')
        .map((row) => row.group_id)
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  const outcomes: GroupVerificationOutcome[] = [];
  for (const groupId of groupIds) {
    outcomes.push(
      await verifyGroup(
        groupId,
        sessionId,
        planningOrchestrator,
        sessionManager,
      ),
    );
  }
  return outcomes;
}

export interface GroupCommitOptions {
  override: boolean;
  reason: string;
  actorType: ApplyActorType;
  /**
   * Skip the "every live intent already approved" precondition. Used by the
   * approve-by-standard batch commit path — a clean interactive-type row has
   * no per-item human approval step to satisfy, by design.
   */
  autoApprove?: boolean;
  /** Eligibility evidence recorded on the group-commit event when actorType is 'system'. */
  evidence?: AutoApproveEvidence;
  /** Threaded to applyIntent's task.setStatus case — see approve-by-standard. */
  triageMilestoneLabel?: string;
}

interface GroupCommitResult {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Mirrors `resolveReadinessOverride` in TaskWriteCommands.ts (not imported —
 * that module's override resolution is private to `setStatus`): true when
 * the real apply would bypass the readiness gate, either because the caller
 * passed an explicit operator override, or because this is an
 * approve-by-standard batch commit (`triageMilestoneLabel` set) for a task
 * carrying a recorded triage verdict on an interactive (📐 Design) type. The
 * precheck must recognize both paths — otherwise a legitimate
 * approve-by-standard commit would be wrongly 409'd before ever reaching
 * `applyIntent`.
 */
function readinessOverrideWouldApply(
  payload: SetStatusPayload,
  opts: GroupCommitOptions,
): boolean {
  if (opts.override) return true;
  if (payload.groomingGate?.triage && opts.triageMilestoneLabel) {
    return getCachedType(payload.taskId) === '📐 Design';
  }
  return false;
}

/**
 * Result of checkGroupArmingIntentCompleteness: which mandatory-member check
 * failed for a given arming task.setStatus -> Ready intent, carrying enough
 * detail for each caller to build its own error/annotation shape.
 */
type GroupCompletenessFailure =
  | { kind: 'dependsOn'; taskId: string }
  | { kind: 'manualVerificationStrip'; taskId: string }
  | { kind: 'gateContribution'; taskId: string; reasons: string[] }
  | { kind: 'seedContribution'; taskId: string; reasons: string[] }
  | { kind: 'groomingGate'; taskId: string; reasons: string[] }
  | { kind: 'unappliedBodyPatch'; taskId: string; reasons: string[] };

function describeGroupCompletenessFailure(
  failure: GroupCompletenessFailure,
): string {
  switch (failure.kind) {
    case 'dependsOn':
      return new DependsOnCompletenessError(failure.taskId).message;
    case 'unappliedBodyPatch':
      return new GroomingGateError(failure.reasons).message;
    case 'manualVerificationStrip':
      return new ManualVerificationStripCompletenessError(failure.taskId)
        .message;
    case 'gateContribution':
    case 'seedContribution':
    case 'groomingGate':
      return new GroomingGateError(failure.reasons).message;
  }
}

/**
 * Result of checkGroupArmingIntentCompleteness: `failure` is unchanged (null
 * on a complete group), `matchedAccretionRowIds` additionally names every
 * gate.accrete/seed.stage sibling row whose strip⇔accrete content-match
 * verified clean this pass — architecture unit "Mechanical intent kinds may
 * auto-grant on a verified content-match, never on kind name alone" — for
 * the caller to auto-grant once it knows the whole group is otherwise clean
 * (see autoApproveAccretionRow). Always empty when `failure` is non-null:
 * a match is only ever recorded once its own check has already passed.
 */
interface GroupArmingCompletenessResult {
  failure: GroupCompletenessFailure | null;
  matchedAccretionRowIds: string[];
}

/**
 * Per-arming-intent group-completeness check: re-derives, for a single
 * task.setStatus -> Ready intent in a group, whether every mandatory sibling
 * member it depends on has actually been staged — the setDependsOn write
 * (hasGroupDependsOn), the manual-verification-strip (when the body carries
 * one), the gate.accrete/seed.stage accretion content-match (when the body
 * requires it), and finally the grooming promotion gate itself. Shared by
 * precheckGroupCommit (commit time, the final authority) and verifyGroup
 * (turn-end, so an incomplete group is caught before it ever surfaces to the
 * operator). Otherwise a pure read — the one side effect is reporting a
 * verified content-match via `matchedAccretionRowIds`; actually transitioning
 * those rows is left to the caller (see GroupArmingCompletenessResult), which
 * controls its own annotation/broadcast/response shape.
 */
async function checkGroupArmingIntentCompleteness(
  groupId: string,
  row: StagedIntentRow,
  payload: SetStatusPayload,
  trackedFileSetCache?: TrackedFileSetCache,
): Promise<GroupArmingCompletenessResult> {
  const matchedAccretionRowIds: string[] = [];
  const fail = (
    failure: GroupCompletenessFailure,
  ): GroupArmingCompletenessResult => ({ failure, matchedAccretionRowIds });

  if (!hasGroupDependsOn(groupId, payload.taskId)) {
    return fail({ kind: 'dependsOn', taskId: payload.taskId });
  }

  if (
    payload.groomingGate?.hasManualVerificationSection &&
    !hasGroupManualVerificationStrip(groupId, payload.taskId)
  ) {
    return fail({ kind: 'manualVerificationStrip', taskId: payload.taskId });
  }

  if (payload.groomingGate?.hasManualVerificationSection) {
    const gateRow = getGroupGateAccreteRow(groupId, payload.taskId);
    const gatePayload = gateRow
      ? (JSON.parse(gateRow.payload) as GateAccretePayload)
      : undefined;
    if (
      gateRow &&
      gatePayload &&
      gatePayload.classification !== 'none' &&
      gatePayload.classification !== 'n/a'
    ) {
      const backend = getTaskBackend(row.project_id);
      const storedBody = (await backend.fetchTaskPage(payload.taskId)) ?? '';
      const strippedItems = parseManualVerificationItems(storedBody);
      const accretedItems = gatePayload.items.map((item) => item.text);
      const match = checkAccretionContentMatch(
        'gate_contribution',
        strippedItems,
        accretedItems,
      );
      if (!match.ok) {
        return fail({
          kind: 'gateContribution',
          taskId: payload.taskId,
          reasons: match.reasons,
        });
      }
      matchedAccretionRowIds.push(gateRow.id);
    }
  }

  if (payload.groomingGate?.seedContributionCandidates?.length) {
    const seedRow = getGroupSeedStageRow(groupId, payload.taskId);
    const seedPayload = seedRow
      ? (JSON.parse(seedRow.payload) as SeedStagePayload)
      : undefined;
    if (seedRow && seedPayload && seedPayload.decision === 'seeds') {
      const backend = getTaskBackend(row.project_id);
      const storedBody = (await backend.fetchTaskPage(payload.taskId)) ?? '';
      const strippedItems = parseOperationalSeedItems(storedBody);
      const accretedItems = seedPayload.seeds.map((s) => s.spec);
      const match = checkAccretionContentMatch(
        'seed_contribution',
        strippedItems,
        accretedItems,
      );
      if (!match.ok) {
        return fail({
          kind: 'seedContribution',
          taskId: payload.taskId,
          reasons: match.reasons,
        });
      }
      matchedAccretionRowIds.push(seedRow.id);
    }
  }

  // See runStageTimeReadyChecks's identical fallback: an unresolvable
  // project surfaces its own dedicated block reason inside
  // checkGroomingPromotionGate rather than crashing this check outright.
  let groomingGateBody = '';
  let groomingGateUnapplied: UnappliedBodyPatch[] = [];
  try {
    const groomingGateBackend = getTaskBackend(row.project_id);
    const proposed = await computeProposedBody(
      groomingGateBackend,
      groupId,
      payload.taskId,
    );
    groomingGateBody = proposed.body;
    groomingGateUnapplied = proposed.unapplied;
  } catch {
    // handled by the empty-body fallback above
  }
  if (groomingGateUnapplied.length > 0) {
    return fail({
      kind: 'unappliedBodyPatch',
      taskId: payload.taskId,
      reasons: describeUnappliedBodyPatches(groomingGateUnapplied),
    });
  }
  const gateResult = await checkGroomingPromotionGate(
    payload.groomingGate ?? {},
    payload.taskId,
    resolveEffectiveType(groupId, payload.taskId, payload.groomingGate?.type),
    {
      skipGateContributionCheck: hasGroupAccretionIntent(
        groupId,
        payload.taskId,
        'gate.accrete',
      ),
      skipSeedContributionCheck: hasGroupAccretionIntent(
        groupId,
        payload.taskId,
        'seed.stage',
      ),
    },
    row.project_id,
    groomingGateBody,
    trackedFileSetCache,
  );
  if (!gateResult.allowed) {
    return fail({
      kind: 'groomingGate',
      taskId: payload.taskId,
      reasons: gateResult.reasons,
    });
  }

  return { failure: null, matchedAccretionRowIds };
}

/**
 * Grants a gate.accrete/seed.stage row the "Mechanical intent kinds may
 * auto-grant on a verified content-match, never on kind name alone"
 * transition — staged/pending_verification -> approved — the moment
 * checkGroupArmingIntentCompleteness has verified its content-match clean.
 * Tags the row `annotation: {autoApproved: true}` (mirroring the existing
 * `{autoRejected: true}` reject-path shape — see transitionRejectedIntent)
 * and records a staged_intent_disposition audit event with the same
 * `provenance: 'auto'` vocabulary capabilityRequestDisposition already
 * defines for the session.requestCapability auto-approve path. Idempotent —
 * a row already `approved` (or anywhere else) is left untouched, so a caller
 * can call this defensively without checking state first. Never bypasses
 * group commit: the row lands in the same `approved` state an operator's
 * approve leaves it in, still waiting on the rest of its group to commit
 * atomically.
 */
function autoApproveAccretionRow(row: StagedIntentRow): void {
  let current = row;
  if (current.state === 'pending_verification') {
    current = transitionStagedIntent(current.id, 'staged');
  }
  if (current.state !== 'staged') return;

  const approved = transitionStagedIntent(current.id, 'approved', {
    annotation: JSON.stringify({ autoApproved: true }),
  });
  broadcastIntentChange(rowToApi(approved));

  recordEvent({
    event_type: 'staged_intent_disposition',
    actor_type: 'system',
    actor_id: null,
    project_id: approved.project_id,
    task_id: approved.task_id,
    payload: {
      intentId: approved.id,
      disposition: 'auto_approved',
      provenance: 'auto',
    },
  });
}

/**
 * Commit-time twin of routeStageTimeBlock: precheckGroupCommit is the one
 * gate evaluation that runs after a group has already been reviewed and
 * approved, so a block discovered here is the one an operator actually has
 * to relay to the session by hand today (the stage-time and turn-park
 * evaluations already route their blocks — see routeStageTimeBlock and
 * verifyGroup). Routes the block to the arming intent's originating session
 * using the same enqueueFeedback mechanics and formatStageTimeBlockFeedback
 * message shape those paths already use, sharing their groupRevisionRounds
 * budget (keyed by groupId) so an operator repeatedly clicking commit on a
 * still-blocked group cannot turn into an unbounded feedback loop into the
 * session. No-ops — without affecting the precheck's own 409 — when the
 * arming intent has no originating session, mirroring routeStageTimeBlock's
 * own no-session bail-out.
 */
async function routePrecheckBlock(
  groupId: string,
  row: StagedIntentRow,
  detail: string,
  sessionManager: SessionManager | undefined,
): Promise<void> {
  if (!row.session_id || !sessionManager) return;

  const round = (groupRevisionRounds.get(groupId) ?? 0) + 1;
  const escalated = round >= MAX_AUTO_REVISE_ROUNDS;
  if (escalated) {
    groupRevisionRounds.delete(groupId);
    return;
  }
  groupRevisionRounds.set(groupId, round);

  try {
    await sessionManager.enqueueFeedback(
      row.session_id,
      'verification-error',
      formatStageTimeBlockFeedback(rowToApi(row), detail),
    );
  } catch (err) {
    logger.error(
      `[stagedIntents] resume failed for session ${row.session_id.slice(0, 8)} after commit-time precheck block: ${err}`,
    );
  }
}

/**
 * Whole-group pre-commit gate check: re-derives, for every arming
 * task.setStatus -> Ready intent in the group, the exact same gates
 * `applyIntent`'s task.setStatus case would hit (the DependsOn-completeness
 * invariant, the grooming promotion gate, and the readiness gate against the
 * composed proposed body) — but purely as a read, before any member intent
 * is applied. This is what makes group commit genuinely all-or-nothing: the
 * confirmed bug (setDependsOn committed, setStatus -> Ready blocked) came
 * from discovering the arming intent's gate failure only after a sibling had
 * already been applied and marked committed. Running the same check first
 * means a doomed commit never touches the task store at all.
 */
async function precheckGroupCommit(
  groupId: string,
  ordered: StagedIntentRow[],
  opts: GroupCommitOptions,
  sessionManager?: SessionManager,
  trackedFileSetCache?: TrackedFileSetCache,
): Promise<GroupCommitResult | null> {
  const opsTerminalFailure = checkOpsTerminalGroupCompleteness(groupId);
  if (opsTerminalFailure) {
    return {
      status: 409,
      body: { error: opsTerminalFailure.message, precheck: true },
    };
  }

  // markdownToBlocks (bodyRender.ts) renders a 4-hash markdown heading line
  // into a heading_4 RenderedBlock, but Notion's Blocks API has no heading_4
  // type — a PATCH containing one is rejected outright. Refuse the whole
  // group before any member applies rather than discover this mid-loop.
  const seenBodyWritingTaskIds = new Set<string>();
  for (const row of ordered) {
    if (
      (row.kind !== 'task.updateBody' &&
        row.kind !== 'task.patchBodySection') ||
      !ACTIVE_STATES.includes(row.state)
    ) {
      continue;
    }
    const { taskId } = JSON.parse(row.payload) as
      | UpdateBodyPayload
      | PatchBodySectionPayload;
    if (seenBodyWritingTaskIds.has(taskId)) continue;
    seenBodyWritingTaskIds.add(taskId);
    // See runStageTimeReadyChecks's identical fallback: a transient fetch
    // failure (unresolvable project, network/API error) must not crash this
    // check outright — treat it as an empty body so this precheck only ever
    // blocks on a heading it could actually confirm.
    let body = '';
    try {
      const backend = getTaskBackend(row.project_id);
      ({ body } = await computeProposedBody(backend, groupId, taskId));
    } catch {
      // handled by the empty-body fallback above
    }
    if (/^####\s+/m.test(body)) {
      return {
        status: 409,
        body: {
          error:
            `[stagedIntents] group "${groupId}" cannot commit: intent "${row.id}"'s ` +
            `rendered proposed body for task "${taskId}" contains a level-4 (####) ` +
            'markdown heading, which has no corresponding Notion block type — ' +
            'demote it to ### or shallower before committing',
          precheck: true,
        },
      };
    }
  }

  for (const row of ordered) {
    if (!isArmingReadyIntent(row)) continue;
    const payload = JSON.parse(row.payload) as SetStatusPayload;

    const { failure, matchedAccretionRowIds } =
      await checkGroupArmingIntentCompleteness(
        groupId,
        row,
        payload,
        trackedFileSetCache,
      );
    if (failure) {
      if (
        failure.kind === 'dependsOn' ||
        failure.kind === 'manualVerificationStrip'
      ) {
        return {
          status: 409,
          body: {
            error: describeGroupCompletenessFailure(failure),
            precheck: true,
          },
        };
      }
      setStagedIntentAnnotation(
        row.id,
        JSON.stringify({ blocked: true, reasons: failure.reasons }),
      );
      broadcastIntentById(row.id);
      await routePrecheckBlock(
        groupId,
        row,
        describeGroupCompletenessFailure(failure),
        sessionManager,
      );
      return {
        status: 409,
        body: {
          error: describeGroupCompletenessFailure(failure),
          reasons: failure.reasons,
          precheck: true,
        },
      };
    }
    // Defense-in-depth twin of verifyGroup's own auto-grant: covers the
    // opts.autoApprove (approve-by-standard) commit path, which never routes
    // through verifyGroup at all, so a gate.accrete/seed.stage sibling
    // reaching this precheck still `staged` gets the same auto-grant here.
    for (const rowId of matchedAccretionRowIds) {
      const accretionRow = getStagedIntentRow(rowId);
      if (accretionRow) autoApproveAccretionRow(accretionRow);
    }

    if (!readinessOverrideWouldApply(payload, opts)) {
      const backend = getTaskBackend(row.project_id);
      // checkGroupArmingIntentCompleteness above already re-derives this same
      // body and returns 409 on any unapplied patch, so `unapplied` here is
      // always empty by construction — only `body` is needed.
      const { body } = await computeProposedBody(
        backend,
        groupId,
        payload.taskId,
      );
      const violations = checkReadiness(
        body,
        resolveEffectiveType(
          groupId,
          payload.taskId,
          payload.groomingGate?.type,
        ),
      );
      if (violations.length > 0) {
        setStagedIntentAnnotation(
          row.id,
          JSON.stringify({ blocked: true, violations }),
        );
        broadcastIntentById(row.id);
        await routePrecheckBlock(
          groupId,
          row,
          new ReadinessGateError(violations).message,
          sessionManager,
        );
        return {
          status: 409,
          body: {
            error: new ReadinessGateError(violations).message,
            violations,
            precheck: true,
          },
        };
      }
    }
  }
  return null;
}

/**
 * A task.setDependsOn whose taskId or any dependsOn entry symbolically
 * references a task.create staged in the same group (see
 * SYMBOLIC_CREATE_REF_PREFIX) — the only genuine cross-member ordering
 * dependency commitGroupIntents' apply phase has to honor. Everything else
 * (including a task.setDependsOn pointed at an already-real taskId) has no
 * relationship to any other live member and is free to apply concurrently.
 */
function hasSymbolicCreateDependency(row: StagedIntentRow): boolean {
  if (row.kind !== 'task.setDependsOn') return false;
  const payload = JSON.parse(row.payload) as SetDependsOnPayload;
  return (
    parseSymbolicCreateRef(payload.taskId) !== null ||
    payload.dependsOn.some((dep) => parseSymbolicCreateRef(dep) !== null)
  );
}

type ApplyGroupMemberOutcome =
  | { ok: true; intent: StagedIntent; committedRow: StagedIntentRow }
  | { ok: false; row: StagedIntentRow; intent: StagedIntent; error: unknown };

/**
 * Applies one group member and folds in its post-apply bookkeeping
 * (transition to committed, broadcast, journal mirror, disposition
 * handoff) — the unit of work commitGroupIntents fans out across
 * runWithConcurrency for every phase, so a phase with several independent
 * members pays the max of their apply latencies rather than the sum.
 * Never throws: failures are captured in the returned outcome so a caller
 * driving several of these concurrently can let every in-flight member
 * settle before deciding how to report a failure, instead of an unhandled
 * rejection aborting its siblings mid-flight.
 */
/**
 * Detects a cycle among the placeholder-to-placeholder task.setDependsOn
 * edges of a group before anything applies: the per-intent cycle check at
 * apply time reads the board cache, which does not yet hold the group's
 * just-created tasks or its earlier edges, so it cannot see A->B + B->A.
 */
function findPlaceholderEdgeCycle(
  members: readonly StagedIntentRow[],
): string[] | null {
  const edges = new Map<string, string[]>();
  for (const row of members) {
    if (row.kind !== 'task.setDependsOn') continue;
    const payload = JSON.parse(row.payload) as SetDependsOnPayload;
    const subject = parseSymbolicCreateRef(payload.taskId);
    if (!subject) continue;
    const targets = payload.dependsOn
      .map(parseSymbolicCreateRef)
      .filter((t): t is string => t !== null);
    edges.set(subject, [...(edges.get(subject) ?? []), ...targets]);
  }
  const done = new Set<string>();
  const stack: string[] = [];
  const visit = (node: string): string[] | null => {
    const at = stack.indexOf(node);
    if (at !== -1) return stack.slice(at).map(symbolicCreateRef);
    if (done.has(node)) return null;
    stack.push(node);
    for (const next of edges.get(node) ?? []) {
      const cycle = visit(next);
      if (cycle) return cycle;
    }
    stack.pop();
    done.add(node);
    return null;
  };
  for (const node of edges.keys()) {
    const cycle = visit(node);
    if (cycle) return cycle;
  }
  return null;
}

async function applyGroupMember(
  row: StagedIntentRow,
  cache: RowToApiCache,
  trackedFileSetCache: TrackedFileSetCache,
  createdTaskIds: Map<string, string>,
  opts: GroupCommitOptions,
  sessionManager: SessionManager | undefined,
  planningOrchestrator: PlanningOrchestrator | undefined,
): Promise<ApplyGroupMemberOutcome> {
  const intent = rowToApi(row, cache);
  try {
    if (intent.kind === 'task.setDependsOn') {
      const payload = intent.payload as SetDependsOnPayload;
      const resolveSymbolic = (value: string): string => {
        const symbolicIntentId = parseSymbolicCreateRef(value);
        if (!symbolicIntentId) return value;
        const resolved = createdTaskIds.get(symbolicIntentId);
        if (!resolved) {
          throw new TaskReferenceValidationError(
            `"${value}" references a task.create intent that has not applied ` +
              'yet in this commit',
          );
        }
        return resolved;
      };
      intent.payload = {
        ...payload,
        taskId: resolveSymbolic(payload.taskId),
        dependsOn: payload.dependsOn.map(resolveSymbolic),
      };
    }
    const result = await applyIntentShielded(
      intent,
      opts.override ? { reason: opts.reason } : undefined,
      opts.actorType,
      opts.triageMilestoneLabel,
      sessionManager,
      undefined,
      trackedFileSetCache,
      opts.autoApprove === true &&
        (opts.evidence?.standard === 'code-auto-approve' ||
          opts.evidence?.standard === 'triage-clean'),
    );
    if (intent.kind === 'task.create') {
      createdTaskIds.set(intent.id, (result as { id: string }).id);
    }
    const committedRow = transitionStagedIntent(intent.id, 'committed', {
      annotation: readinessAdvisoryAnnotation(intent, result),
    });
    broadcastIntentChange(rowToApi(committedRow, cache));
    mirrorJournalDecisionIfStagedProposal(
      intent,
      (result as { previousState?: OpsState } | undefined)?.previousState,
    );
    resetReadinessRetryCapOnBodyCommit(intent);
    await planningOrchestrator?.handleDisposition({
      intent: committedRow,
      disposition: 'approve',
    });
    return { ok: true, intent, committedRow };
  } catch (error) {
    return { ok: false, row, intent, error };
  }
}

/**
 * Atomic, dependency-ordered commit of one task's intent group: applies
 * every live intent all-or-nothing, non-arming kinds first and
 * task.setStatus -> Ready last. Within each of those two stages, members
 * with no relationship to one another apply concurrently (bounded by
 * GROUP_COMMIT_APPLY_CONCURRENCY) rather than one at a time — the sole
 * exception is a task.setDependsOn that symbolically references a sibling
 * task.create, which is held to its own stage so every task.create in the
 * group has already resolved before any such reference is looked up.
 * Shared by the single-group commit route and the approve-by-standard batch
 * commit route (one call per group, each group's outcome independent of its
 * siblings) so both surfaces apply, annotate, and audit through the exact
 * same path.
 */
/**
 * Per task, the journal.setState rows this group commit applies in order:
 * the same session's earlier loose (ungrouped, active) journal.setState
 * intents for that task, then the group's own, by created_at.
 */
function collectJournalChains(
  live: readonly StagedIntentRow[],
): Map<string, StagedIntentRow[]> {
  const chains = new Map<string, StagedIntentRow[]>();
  const byTask = new Map<string, StagedIntentRow[]>();
  for (const row of live) {
    if (row.kind !== 'journal.setState' || !row.task_id) continue;
    byTask.set(row.task_id, [...(byTask.get(row.task_id) ?? []), row]);
  }
  for (const [taskId, own] of byTask) {
    own.sort((a, b) => a.created_at - b.created_at);
    const first = own[0];
    const loose = listActiveOpsSetStateIntentsForTask(
      first.project_id,
      taskId,
    ).filter(
      (r) =>
        r.group_id === null &&
        r.session_id !== null &&
        r.session_id === first.session_id &&
        r.created_at < first.created_at,
    );
    chains.set(taskId, [...loose, ...own]);
  }
  return chains;
}

function findIllegalJournalLink(
  chain: readonly StagedIntentRow[],
): { row: StagedIntentRow; error: OpsJournalTransitionRejectedError } | null {
  const taskId = chain[0]?.task_id;
  if (!taskId) return null;
  const entry = getOpsJournalEntry(taskId);
  if (!entry) return null;
  let current = entry.state;
  const taskType = getCachedType(taskId);
  for (const row of chain) {
    const target = (JSON.parse(row.payload) as { state?: OpsState }).state;
    if (target === undefined) continue;
    if (!isValidOpsTransition(current, target, taskType)) {
      return {
        row,
        error: new OpsJournalTransitionRejectedError(
          taskId,
          current,
          target,
          taskType,
        ),
      };
    }
    current = target;
  }
  return null;
}

const TRANSIENT_APPLY_STATUSES = new Set([409, 429, 502, 503, 504, 529]);
const TRANSIENT_RECOMMIT_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000];

const pendingTransientRetries = new Map<
  string,
  ReturnType<typeof setTimeout>
>();
const commitsInFlight = new Map<string, number>();
const retriesInFlight = new Set<string>();

/**
 * Serializes timer-driven re-commits against manual ones: a manual commit
 * cancels the group's pending retry timer (it owns any new chain), is refused
 * while a retry is mid-apply, and a retry never starts over a running commit —
 * so an approved member cannot be applied twice.
 */
export async function commitGroupIntents(
  groupId: string,
  opts: GroupCommitOptions,
  planningOrchestrator?: PlanningOrchestrator,
  sessionManager?: SessionManager,
  transientAttempt = 0,
): Promise<GroupCommitResult> {
  if (opts.actorType === 'system' && !opts.evidence) {
    return {
      status: 400,
      body: { error: 'a system group commit requires auto-approval evidence' },
    };
  }
  if (opts.actorType !== 'system') {
    const autoInFlight = codeAutoCommitInFlight.get(groupId);
    if (autoInFlight) await autoInFlight.catch(() => false);
  }
  const isRetry = transientAttempt > 0;
  if (isRetry) {
    if ((commitsInFlight.get(groupId) ?? 0) > 0) {
      return {
        status: 409,
        body: { error: `group "${groupId}" is already being committed` },
      };
    }
    retriesInFlight.add(groupId);
  } else {
    if (retriesInFlight.has(groupId)) {
      return {
        status: 409,
        body: {
          error: `group "${groupId}" has a server-side retry in progress`,
          retryable: true,
        },
      };
    }
    const pending = pendingTransientRetries.get(groupId);
    if (pending) {
      clearTimeout(pending);
      pendingTransientRetries.delete(groupId);
    }
  }
  commitsInFlight.set(groupId, (commitsInFlight.get(groupId) ?? 0) + 1);
  try {
    return await commitGroupIntentsUnguarded(
      groupId,
      opts,
      planningOrchestrator,
      sessionManager,
      transientAttempt,
    );
  } finally {
    const remaining = (commitsInFlight.get(groupId) ?? 1) - 1;
    if (remaining > 0) commitsInFlight.set(groupId, remaining);
    else commitsInFlight.delete(groupId);
    if (isRetry) retriesInFlight.delete(groupId);
  }
}

async function commitGroupIntentsUnguarded(
  groupId: string,
  opts: GroupCommitOptions,
  planningOrchestrator: PlanningOrchestrator | undefined,
  sessionManager: SessionManager | undefined,
  transientAttempt: number,
): Promise<GroupCommitResult> {
  const allMembers = listStagedIntentsByGroup(groupId);
  // A member stuck in pending_verification/needs_revision is not in
  // ACTIVE_STATES, so `live` below silently excludes it — without this
  // check the group would commit over the remaining members and strand the
  // blocked one behind, exactly the partial-commit bug this guards against.
  // Hold the whole group rather than dropping the blocked member from it.
  const blockedMembers = allMembers.filter(
    (r) => r.state === 'needs_revision' || r.state === 'pending_verification',
  );
  if (blockedMembers.length > 0) {
    const [blockedMember] = blockedMembers;
    const otherIds = blockedMembers
      .slice(1)
      .map((r) => r.id)
      .join(', ');
    return {
      status: 409,
      body: {
        error:
          `group "${groupId}" has a blocked member ("${blockedMember.id}", ` +
          `state "${blockedMember.state}") — it must be recovered or ` +
          'resolved before this group can commit' +
          (otherIds ? ` (also blocked: ${otherIds})` : ''),
        blockingId: blockedMember.id,
        blockedMembers: blockedMembers.map((r) => ({
          id: r.id,
          kind: r.kind,
          state: r.state,
          reason: r.disposition_reason,
        })),
      },
    };
  }

  const live = allMembers.filter((r) => ACTIVE_STATES.includes(r.state));
  if (live.length === 0) {
    return {
      status: 404,
      body: { error: `no live staged intents found for group "${groupId}"` },
    };
  }
  // Precheck every live member's owning session up front — a partial
  // commit that fails midway through `ordered` would leave the group in a
  // worse state than refusing outright before anything applies.
  const incompleteMember = live.find((r) => {
    if (!r.session_id) return false;
    const turnInFlight =
      sessionManager?.getLiveSession?.(r.session_id)?.hasActiveTurn() ?? false;
    return !isSessionComplete(r.session_id, turnInFlight, groupId);
  });
  if (incompleteMember) {
    return {
      status: 409,
      body: {
        error: new SessionIncompleteError(incompleteMember.session_id!).message,
      },
    };
  }
  // Defense-in-depth alongside the stage-time refusal in stageIntent: a
  // session.requestCapability applies via SessionManager.grantCapability + a
  // session respawn, never via applyIntent, so it must never reach the
  // apply loop below — where it would otherwise fall through applyIntent's
  // `default:` unknown-kind throw and wedge the whole group (every other
  // live member left uncommitted behind it in `ordered`).
  const strayCapabilityRequest = live.find(
    (r) => r.kind === 'session.requestCapability',
  );
  if (strayCapabilityRequest) {
    return {
      status: 409,
      body: {
        error:
          `[stagedIntents] group "${groupId}" contains a session.requestCapability ` +
          `intent ("${strayCapabilityRequest.id}") — it cannot be committed as part of a group; ` +
          'approve or reject it individually via POST /staged-intents/:id/approve or /:id/reject',
        precheck: true,
      },
    };
  }
  if (!opts.autoApprove) {
    const notApproved = live.filter((r) => r.state !== 'approved');
    if (notApproved.length > 0) {
      return {
        status: 409,
        body: {
          error: `group "${groupId}" has ${notApproved.length} intent(s) not yet approved`,
          pendingIds: notApproved.map((r) => r.id),
        },
      };
    }
  } else if (opts.triageMilestoneLabel) {
    // Multi-group /batch/commit approve-by-standard surface only: a
    // task.create riding in the group must never be created via this
    // unattended, many-groups-at-once disposition, regardless of its type
    // (findAutoApproveIneligibleTaskCreate). The single-group /approve route
    // (autoApprove: true, no triageMilestoneLabel) is a human explicitly
    // reviewing and approving one specific group — a deliberate per-task
    // disposition — and is deliberately exempt from this check.
    const liveWithTaskCreateType = live.map((r) => ({
      id: r.id,
      kind: r.kind,
      taskCreatePayloadType:
        r.kind === 'task.create'
          ? (JSON.parse(r.payload) as CreateTaskPayload).type
          : undefined,
    }));
    const ineligible = findAutoApproveIneligibleTaskCreate(
      liveWithTaskCreateType,
    );
    if (ineligible.blocked) {
      const blockingIds = liveWithTaskCreateType
        .filter((r) => r.kind === 'task.create')
        .map((r) => r.id);
      return {
        status: 409,
        body: {
          error:
            `group "${groupId}" cannot commit through approve-by-standard: member(s) ` +
            `${blockingIds.join(', ')} — ${ineligible.reasons.join('; ')}`,
          blockingIds,
        },
      };
    }
  }

  const journalChains = collectJournalChains(live);
  for (const chain of journalChains.values()) {
    const rejection = findIllegalJournalLink(chain);
    if (!rejection) continue;
    const { reason } = await routeApplyTimeFailure(
      rejection.row,
      rejection.error,
      planningOrchestrator,
    );
    return {
      status: 409,
      body: {
        error: reason,
        committed: [],
        failedId: rejection.row.id,
        remaining: live.map((r) => r.id),
      },
    };
  }
  const journalRowIds = new Set(
    [...journalChains.values()].flat().map((r) => r.id),
  );

  const ordered = [
    ...live.filter((r) => !isArmingReadyIntent(r)),
    ...live.filter((r) => isArmingReadyIntent(r)),
  ];

  // Shared across precheckGroupCommit's per-arming-row completeness check
  // and every member's task.setStatus->Ready apply below so the grooming-
  // gate's `git ls-files`-backed tracked-file-set resolution
  // (checkGroomingPromotionGate -> resolveFilesPathsEntriesServerSide ->
  // resolveTrackedFileSet) runs at most once for this whole commit instead
  // of once per 💻 Code member per call site — precheckGroupCommit already
  // runs checkGroomingPromotionGate once per arming row ahead of the apply
  // loop below, which runs it again per member as each applies.
  const trackedFileSetCache: TrackedFileSetCache = new Map();

  const precheckFailure = await precheckGroupCommit(
    groupId,
    ordered,
    opts,
    sessionManager,
    trackedFileSetCache,
  );
  if (precheckFailure) {
    return {
      status: precheckFailure.status,
      body: {
        ...precheckFailure.body,
        committed: [],
        remaining: ordered.map((r) => r.id),
      },
    };
  }

  const placeholderCycle = findPlaceholderEdgeCycle(ordered);
  if (placeholderCycle) {
    return {
      status: 409,
      body: {
        error: new DependencyCycleError(placeholderCycle).message,
        committed: [],
        remaining: ordered.map((r) => r.id),
      },
    };
  }

  const committed: string[] = [];
  // Populated as each task.create in this group applies — keyed by that
  // intent's own staged-intent id (the symbolic-reference token, see
  // SYMBOLIC_CREATE_REF_PREFIX), consumed below to resolve a later
  // task.setDependsOn's symbolic taskId *subject* (splitSession.ts's
  // sibling-depends-on-sibling case, where the dependency's subject is
  // itself a not-yet-created task.create in this same group — the harder
  // twin of the dependsOn-entry case already handled here) and its symbolic
  // dependsOn entries, to real created task ids before that intent is
  // applied. Every task.create applies in the first stage below, ahead of
  // any stage that could reference it (splitSession.ts always stages a
  // sibling's task.create before any task.setDependsOn naming that sibling
  // — see stageSplitIntents), so the id is always present by the time a
  // symbolic reference to it is resolved.
  const createdTaskIds = new Map<string, string>();
  // Shared across every member of this commit so rowToApi's
  // computeGroupBlockedSignals (and its listStagedIntentsByGroup re-read +
  // per-session completeness resolution) runs once per group per commit
  // instead of once per member — see 39423079, which fixed the same
  // quadratic pattern on the GET listing routes but never touched this
  // write-path loop.
  const cache = createRowToApiCache();

  // Three ordered stages, each run with bounded concurrency across its own
  // members: (1) every non-arming member with no cross-member dependency —
  // the bulk of a typical group, and the one this fan-out actually speeds
  // up; (2) non-arming task.setDependsOn members that symbolically
  // reference a sibling task.create, held back so every task.create from
  // stage 1 has already resolved into `createdTaskIds`; (3) the
  // task.setStatus -> Ready arming member(s), which must never apply ahead
  // of (or concurrently with) any other member's write. A failure in one
  // stage aborts before the next stage starts, mirroring the original
  // sequential loop's all-or-nothing short-circuit.
  const nonArming = ordered.filter((r) => !isArmingReadyIntent(r));
  const arming = ordered.filter((r) => isArmingReadyIntent(r));
  const journalStage = [...journalChains.values()].flat();
  const stages: Array<{ members: StagedIntentRow[]; concurrency: number }> = [
    { members: journalStage, concurrency: 1 },
    {
      members: nonArming.filter(
        (r) => !journalRowIds.has(r.id) && !hasSymbolicCreateDependency(r),
      ),
      concurrency: 6,
    },
    {
      members: nonArming.filter((r) => hasSymbolicCreateDependency(r)),
      concurrency: 6,
    },
    { members: arming, concurrency: 6 },
  ].filter((stage) => stage.members.length > 0);

  for (const { members: stageMembers, concurrency } of stages) {
    const outcomes = await runWithConcurrency(
      stageMembers,
      concurrency,
      (row) =>
        applyGroupMember(
          row,
          cache,
          trackedFileSetCache,
          createdTaskIds,
          opts,
          sessionManager,
          planningOrchestrator,
        ),
    );

    for (const outcome of outcomes) {
      if (outcome.ok) committed.push(outcome.intent.id);
    }

    const failure = outcomes.find(
      (o): o is ApplyGroupMemberOutcome & { ok: false } => !o.ok,
    );
    if (!failure) continue;

    const { row, intent, error: err } = failure;
    const remaining = ordered
      .map((r) => r.id)
      .filter((id) => id !== intent.id && !committed.includes(id));

    if (err instanceof ReadinessGateError) {
      setStagedIntentAnnotation(
        intent.id,
        JSON.stringify({ blocked: true, violations: err.violations }),
      );
      broadcastIntentById(intent.id);
      return {
        status: 409,
        body: {
          error: err.message,
          violations: err.violations,
          committed,
          failedId: intent.id,
          remaining,
        },
      };
    }
    if (err instanceof GroomingGateError) {
      setStagedIntentAnnotation(
        intent.id,
        JSON.stringify({ blocked: true, reasons: err.reasons }),
      );
      broadcastIntentById(intent.id);
      return {
        status: 409,
        body: {
          error: err.message,
          reasons: err.reasons,
          committed,
          failedId: intent.id,
          remaining,
        },
      };
    }
    if (err instanceof HumanApplyOnlyError) {
      return {
        status: 403,
        body: {
          error: err.message,
          committed,
          failedId: intent.id,
          remaining,
        },
      };
    }
    if (err instanceof NotOperatorAppliableError) {
      return {
        status: 409,
        body: {
          error: err.message,
          committed,
          failedId: intent.id,
          remaining,
        },
      };
    }
    if (
      err instanceof DependsOnCompletenessError ||
      err instanceof ManualVerificationStripCompletenessError
    ) {
      return {
        status: 409,
        body: {
          error: err.message,
          committed,
          failedId: intent.id,
          remaining,
        },
      };
    }
    if (err instanceof DeferralOrphansDependentsError) {
      return {
        status: 409,
        body: {
          error: err.message,
          dependentTaskIds: err.dependentTaskIds,
          committed,
          failedId: intent.id,
          remaining,
        },
      };
    }
    if (
      err instanceof StaleArchUnitVersionError ||
      err instanceof ArchUnitAlreadySupersededError
    ) {
      setStagedIntentAnnotation(
        intent.id,
        JSON.stringify({ blocked: true, reasons: [err.message] }),
      );
      return {
        status: 409,
        body: {
          error: err.message,
          committed,
          failedId: intent.id,
          remaining,
        },
      };
    }
    if (err instanceof ArchStoreNotAdoptedError) {
      return {
        status: 409,
        body: {
          error: err.message,
          committed,
          failedId: intent.id,
          remaining,
        },
      };
    }
    if (err instanceof ArchUnitNoChangeError) {
      return {
        status: 400,
        body: {
          error: err.message,
          committed,
          failedId: intent.id,
          remaining,
        },
      };
    }
    if (
      err instanceof NotionApiError &&
      TRANSIENT_APPLY_STATUSES.has(err.statusCode) &&
      transientAttempt < TRANSIENT_RECOMMIT_DELAYS_MS.length
    ) {
      let existingAnnotation: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(
          getStagedIntentRow(intent.id)?.annotation ?? 'null',
        );
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          existingAnnotation = parsed as Record<string, unknown>;
        }
      } catch {
        existingAnnotation = {};
      }
      setStagedIntentAnnotation(
        intent.id,
        JSON.stringify({
          ...existingAnnotation,
          transientApplyFailure: {
            status: err.statusCode,
            at: new Date().toISOString(),
            attempt: transientAttempt + 1,
          },
        }),
      );
      broadcastIntentById(intent.id);
      const previousTimer = pendingTransientRetries.get(groupId);
      if (previousTimer) clearTimeout(previousTimer);
      const timer = setTimeout(() => {
        pendingTransientRetries.delete(groupId);
        commitGroupIntents(
          groupId,
          opts,
          planningOrchestrator,
          sessionManager,
          transientAttempt + 1,
        ).catch((retryErr) => {
          logger.warn(
            { groupId, err: retryErr },
            '[stagedIntents] transient group re-commit threw',
          );
        });
      }, TRANSIENT_RECOMMIT_DELAYS_MS[transientAttempt]);
      timer.unref?.();
      pendingTransientRetries.set(groupId, timer);
      return {
        status: 503,
        body: {
          error: err.message,
          retryable: true,
          committed,
          failedId: intent.id,
          remaining,
        },
      };
    }
    const { reason, redriven } = await routeApplyTimeFailure(
      row,
      err,
      planningOrchestrator,
    );
    return {
      status: 500,
      body: {
        error: reason,
        committed,
        failedId: intent.id,
        remaining,
        redrivenToSession: redriven,
      },
    };
  }

  // Advisory-only, same contract as verifyGroup's call: never awaited into
  // the gate, and `.catch` guards against an unhandled rejection crashing
  // the process. This is the group-commit path — the one grooming actually
  // takes — so it must carry its own call rather than relying solely on
  // verifyGroup's idle-park-only invocation. classifyReadyProposal is
  // idempotent per intent id, so a group that also passed through
  // verifyGroup earlier in the same turn still classifies each intent once.
  // preCommit: false — members are already `committed` here (no legal
  // outgoing transition), so a 'flagged' verdict still counts against the
  // route-back cap but must never attempt the pushback transition.
  void classifyReadyProposal(groupId, {
    preCommit: false,
    planningOrchestrator,
    sessionManager,
  }).catch(() => {});

  recordEvent({
    event_type: 'staged_intent_group_committed',
    actor_type:
      opts.actorType === 'system'
        ? 'system'
        : opts.actorType === 'session'
          ? 'ai'
          : 'human',
    actor_id: null,
    project_id: allMembers[0]?.project_id ?? null,
    payload: {
      group_id: groupId,
      member_count: ordered.length,
      outcome: 'committed',
      committed,
      ...(opts.actorType === 'system'
        ? { provenance: 'auto', evidence: opts.evidence }
        : {}),
    },
  });
  if (opts.actorType === 'system') {
    for (const member of ordered) {
      recordEvent({
        event_type: 'staged_intent_disposition',
        actor_type: 'system',
        actor_id: null,
        project_id: member.project_id,
        task_id: member.task_id ?? null,
        payload: {
          intentId: member.id,
          disposition: 'auto_approved',
          provenance: 'auto',
          evidence: opts.evidence,
        },
      });
    }
  }
  return { status: 200, body: { ok: true, committed } };
}

export function createStagedIntentsRouter(
  planningOrchestrator?: PlanningOrchestrator,
  sessionManager?: SessionManager,
  prReviewService?: PRReviewService,
  reviewOrchestrator?: ReviewOrchestrator,
): Router {
  const router = Router();
  stagedIntentSessionManager = sessionManager;
  stagedIntentPlanningOrchestrator = planningOrchestrator;

  // A session's turn ending flips its already-staged intents' sessionComplete
  // from false to true (see isSessionComplete), but no staged_intent row
  // changes when that happens — so the milestone inbox's cached copies would
  // stay suppressed until a refetch with no notification otherwise. Ride the
  // existing session_event/'result' signal already on the SessionManager
  // 'message' stream (the same channel server.ts forwards to WS clients) and
  // re-broadcast each of that session's still-active staged intents via the
  // existing per-intent broadcastIntentById — recomputing sessionComplete
  // through rowToApi/isSessionComplete exactly as any other read, rather
  // than deriving it a second way.
  sessionManager?.on?.('message', (msg: ServerMessage) => {
    if (msg.type !== 'session_event' || msg.eventType !== 'result') return;
    const active = listStagedIntentsBySession(msg.sessionId).filter((row) =>
      (['staged', 'approved'] as StagedIntentState[]).includes(row.state),
    );
    for (const row of active) broadcastIntentById(row.id);
    broadcastSessionCompleteness(msg.sessionId, sessionManager);
  });

  // The clean turn-ending result above is not the only event that can flip
  // isSessionComplete: a session that's killed, crashes, or errors out mid-
  // turn never emits a 'result', but it also can never resume that turn —
  // so its completeness must still be corrected live rather than staying
  // suppressed until an unrelated remount refetches it. Neither
  // session_status (done/error/killed) nor session_ended carries a
  // staged_intent row change of its own, so there's nothing for the
  // per-intent broadcastIntentById above to key off; the dedicated
  // session-level signal is the only way this reaches connected clients.
  sessionManager?.on?.('message', (msg: ServerMessage) => {
    const isTerminalStatus =
      msg.type === 'session_status' &&
      (['done', 'error', 'killed'] as string[]).includes(msg.status);
    if (!isTerminalStatus && msg.type !== 'session_ended') return;
    broadcastSessionCompleteness(msg.sessionId, sessionManager);
  });

  // The same turn-boundary signal is the retry point for a gate.verify
  // auto-commit attempt deferred because the staging session's turn was
  // still in flight (see autoCommitGateVerifyIntent's SessionIncompleteError
  // catch) — by the time this 'result' event fires the turn has ended, so
  // the retry here is the first point at which applyIntent's
  // assertOwningSessionComplete guard can pass.
  sessionManager?.on?.('message', (msg: ServerMessage) => {
    if (msg.type !== 'session_event' || msg.eventType !== 'result') return;
    const gateVerifyRows = listStagedIntentsBySession(msg.sessionId).filter(
      (row) =>
        row.kind === 'gate.verify' &&
        (row.state === 'staged' || row.state === 'approved'),
    );
    for (const row of gateVerifyRows) {
      void autoCommitGateVerifyIntent(
        row,
        sessionManager,
        planningOrchestrator,
      ).catch((err) => {
        logger.error(
          `[stagedIntents] gate.verify auto-commit retry failed for ${row.id}: ${err instanceof Error ? err.message : err}`,
        );
      });
    }
  });

  sessionManager?.on?.('message', (msg: ServerMessage) => {
    if (msg.type !== 'session_event' || msg.eventType !== 'result') return;
    void autoCommitCodeReadyGroupsForSession(
      msg.sessionId,
      sessionManager,
      planningOrchestrator,
    );
  });

  // ── GET /api/staged-intents ─────────────────────────────────────────────
  // ?sessionId=<id> is the SessionPanel decision-panel lens: correlates
  // proposals back to the session that produced them, active states only.
  // ?milestone=<key> (with ?projectId=<id>) is the milestone decision-inbox
  // lens: scopes to one milestone's staged decisions (or the "unattributed"
  // bucket for legacy/unresolvable rows), ordered by unblock-impact via
  // rankDecisions — joined against that milestone's convergence read-surface
  // where resolvable, unranked-by-blocking (kind/direction + needs-attention
  // only) for the unattributed bucket or an unresolvable milestone.
  // ── GET /api/test-request-runs ────────────────────────────────────────────
  // On-load snapshot counterpart to testRequestLane.ts's
  // test_request_run_status WS broadcast — REST stays the fetch/apply source
  // of truth (mirrors task_updated / staged_intent_changed), the WS message
  // only tells a connected client a run transitioned. Deliberately not
  // gated by isVisibleOnDecisionSurface: a lane run's progress is not a
  // decision-surface concept, unlike the test.request staged intent itself.
  // Accepts either ?contentHash= (the original F2/reconnect lens, which a
  // server-internal caller can compute) or ?sessionId= (the
  // useTestLaneRunStatus lens — a frontend client knows its own session id
  // but has no visibility into the server-computed whole-tree content hash).
  router.get('/test-request-runs', (req: Request, res: Response) => {
    const projectId =
      typeof req.query.projectId === 'string' ? req.query.projectId : null;
    const contentHash =
      typeof req.query.contentHash === 'string' ? req.query.contentHash : null;
    const sessionId =
      typeof req.query.sessionId === 'string' ? req.query.sessionId : null;
    if (!projectId || (!contentHash && !sessionId)) {
      res.status(400).json({
        error: 'projectId and (contentHash or sessionId) are required',
      });
      return;
    }
    let row: TestRequestRunRow | undefined;
    if (contentHash) {
      const running = listRunningTestRequestRuns().find(
        (r) => r.project_id === projectId && r.content_hash === contentHash,
      );
      row = running ?? getLatestTestRequestRun(projectId, contentHash);
    } else if (sessionId) {
      row = getLatestTestRequestRunForSession(projectId, sessionId);
    }
    res.json({ run: row ? testRequestRunRowToApi(row) : null });
  });

  // ── POST /api/test-request-runs/:id/cancel ────────────────────────────────
  // Operator cancel: withdraws a queued run or aborts an executing one (see
  // cancelTestRequestRun). Device-authed, so a dispatched session cannot reach it.
  router.post(
    '/test-request-runs/:id/cancel',
    requireDeviceAuth,
    (req: Request, res: Response) => {
      const device = (req as Request & { device?: { id: string } }).device;
      if (!device) {
        res
          .status(401)
          .json({ error: 'unauthorized', code: 'device_not_enrolled' });
        return;
      }
      const outcome = cancelTestRequestRun(String(req.params.id), device.id);
      switch (outcome) {
        case 'not_found':
          res.status(404).json({ error: 'test request run not found' });
          return;
        case 'settled':
          res.status(409).json({ error: 'run already settled' });
          return;
        case 'noop':
          res.json({ action: 'noop' });
          return;
        default:
          res.json({ action: outcome });
      }
    },
  );

  // ── GET /api/test-request-runs/history ────────────────────────────────────
  // Run-history feed for the task detail panel's Tests tab: every
  // test_request_runs row for one (projectId, sessionId), classified with
  // the Tests-tab 6-value outcome taxonomy (classifyTestRunOutcome) and
  // annotated per-test with the flip-rate flag (computeTestFlipRateFlag,
  // scoped to test ids seen in this session's own runs) plus the session's
  // test.request cycle count/limit — all data that already exists server-side.
  // testResults per run is bounded by TEST_RUN_RESULTS_PER_RUN_CAP and
  // flip-rate lookups are bounded by FLIP_RATE_FLAG_TEST_ID_CAP, regardless
  // of how many rows/unique test ids exist across the runs in scope — see
  // listTestRunResultsForRun and getTaskTestFlipRateFlags in db/queries.ts.
  // testResultsTruncated/totalTestResultCount on each run tell the caller
  // when the per-run cap actually clipped results.
  router.get('/test-request-runs/history', (req: Request, res: Response) => {
    const projectId =
      typeof req.query.projectId === 'string' ? req.query.projectId : null;
    const sessionId =
      typeof req.query.sessionId === 'string' ? req.query.sessionId : null;
    const limit =
      typeof req.query.limit === 'string' ? Number(req.query.limit) : 50;
    if (!projectId || !sessionId) {
      res.status(400).json({ error: 'projectId and sessionId are required' });
      return;
    }

    const runs = listTestRequestRunsForPrSession(
      projectId,
      sessionId,
      getSession(sessionId)?.worktree_path ?? null,
      Number.isFinite(limit) && limit > 0 ? limit : 50,
    );

    const projectDir = getProjectRowById(projectId)?.project_dir;
    const crashSignatures = projectDir
      ? (loadOrchestratorConfig(projectDir).test_crash_signatures ?? [])
      : [];

    const windowN = typedGetSetting('flip_rate_window_n');
    const thresholdK = typedGetSetting('flip_rate_threshold_k');
    const seenTestIds = new Set<string>();
    const runsWithResults = runs.map((run) => {
      const testResults = listTestRunResultsForRun(run.id);
      const totalTestResultCount = countTestRunResultsForRun(run.id);
      testResults.forEach((t) => seenTestIds.add(t.test_id));
      return { run, testResults, totalTestResultCount };
    });
    const flipRateFlags = getTaskTestFlipRateFlags(
      [...seenTestIds],
      windowN,
      thresholdK,
    );
    const flipRateByTestId = new Map(flipRateFlags.map((f) => [f.testId, f]));

    res.json({
      cycleCount: getSessionTestRequestCycleCount(sessionId),
      cycleLimit: typedGetSetting('test_request_cycle_limit'),
      runs: runsWithResults.map(
        ({ run, testResults, totalTestResultCount }) => {
          const classification = classifyTestRunOutcome(run, crashSignatures);
          return {
            id: run.id,
            sessionId: run.session_id,
            runKind: run.run_kind,
            isPrPipelineRun: run.session_id === null,
            contentHash: run.content_hash,
            startedAt: run.started_at,
            finishedAt: run.finished_at,
            durationMs:
              run.finished_at != null ? run.finished_at - run.started_at : null,
            commandStats: parseCommandStats(run.command_stats),
            concurrentRunCount: run.concurrent_run_count,
            outcome: classification.outcome,
            nextAction: classification.nextAction,
            nothing_exercised: run.nothing_exercised === 1,
            unclaimed_paths: run.unclaimed_paths ?? null,
            testResults: testResults.map((t) => ({
              testId: t.test_id,
              name: t.name,
              outcome: t.outcome,
              durationMs: t.duration_ms,
              flipRate: flipRateByTestId.get(t.test_id) ?? null,
            })),
            testResultsTruncated: totalTestResultCount > testResults.length,
            totalTestResultCount,
          };
        },
      ),
    });
  });

  // ── GET /api/test-request-runs/project ────────────────────────────────────
  // Project-scope run-history feed for the 'tests' TopView destination
  // (frontend follow-on task): every test_request_runs row for a project —
  // running, queued, and finished alike — newest-first, each annotated with
  // its producer (which lane call site originated it) and outcome
  // classification/next-action, plus its per-outcome test-count breakdown
  // when extraction has already produced one. Unlike
  // /test-request-runs/history (session-scoped, Tests-tab detail), this is
  // project-wide — it is not gated to one session's own runs.
  router.get('/test-request-runs/project', (req: Request, res: Response) => {
    const projectId =
      typeof req.query.projectId === 'string' ? req.query.projectId : null;
    const limit =
      typeof req.query.limit === 'string' ? Number(req.query.limit) : 100;
    if (!projectId) {
      res.status(400).json({ error: 'projectId is required' });
      return;
    }

    const rows = listTestRequestRunsForProject(
      projectId,
      Number.isFinite(limit) && limit > 0 ? limit : 100,
    );

    const projectDir = getProjectRowById(projectId)?.project_dir;
    const crashSignatures = projectDir
      ? (loadOrchestratorConfig(projectDir).test_crash_signatures ?? [])
      : [];

    res.json({
      runs: rows.map(({ run, outcomeCounts }) => {
        const classification = classifyTestRunOutcome(run, crashSignatures);
        return {
          id: run.id,
          projectId: run.project_id,
          sessionId: run.session_id,
          contentHash: run.content_hash,
          state: run.state,
          producer: run.producer,
          runOrigin: run.run_origin,
          requestedAt: run.requested_at,
          startedAt: run.started_at,
          finishedAt: run.finished_at,
          durationMs:
            run.finished_at != null ? run.finished_at - run.started_at : null,
          commandStats: parseCommandStats(run.command_stats),
          outcome: classification.outcome,
          nextAction: classification.nextAction,
          outcomeCounts,
          mergedDevSha: run.merged_dev_sha ?? null,
          conflictOutcome: run.conflict_outcome ?? null,
          nothing_exercised: run.nothing_exercised === 1,
          unclaimed_paths: run.unclaimed_paths ?? null,
        };
      }),
    });
  });

  router.get('/code-auto-approved', (req: Request, res: Response) => {
    const projectId =
      typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) {
      res.status(400).json({ error: 'projectId is required' });
      return;
    }
    const sinceRaw = Number(req.query.since);
    const since =
      req.query.since !== undefined && Number.isFinite(sinceRaw)
        ? sinceRaw
        : undefined;
    res.json({ entries: listCodeAutoApprovedFeed(projectId, since) });
  });

  router.post(
    '/code-auto-approved/revert',
    asyncHandler(async (req: Request, res: Response) => {
      const body = req.body as {
        projectId?: unknown;
        taskId?: unknown;
        groupId?: unknown;
      };
      if (
        typeof body.projectId !== 'string' ||
        typeof body.taskId !== 'string'
      ) {
        res.status(400).json({ error: 'projectId and taskId are required' });
        return;
      }
      const result = await revertCodeAutoApproval(
        body.projectId,
        body.taskId,
        typeof body.groupId === 'string' ? body.groupId : null,
      );
      res.status(result.status).json(result.body);
    }),
  );

  router.get('/staged-intents', (req: Request, res: Response) => {
    const projectId =
      typeof req.query.projectId === 'string' ? req.query.projectId : null;
    const sessionId =
      typeof req.query.sessionId === 'string' ? req.query.sessionId : null;
    const milestone =
      typeof req.query.milestone === 'string' ? req.query.milestone : null;

    if (milestone) {
      if (!projectId) {
        res
          .status(400)
          .json({ error: 'projectId is required when milestone is set' });
        return;
      }
      // Canonicalize the caller-supplied milestone reference (DB UUID,
      // display name, or already-canonical short id) the same way stageIntent
      // does at write time — otherwise a UUID-holding caller silently misses
      // every row written under the display name (or short id) form and vice
      // versa. The sentinel bucket is not a real milestone and bypasses
      // resolution entirely.
      let canonicalMilestone = milestone;
      if (milestone !== UNATTRIBUTED_MILESTONE_BUCKET) {
        try {
          canonicalMilestone = resolveMilestoneForProject(projectId, milestone);
        } catch (err) {
          if (err instanceof UnknownMilestoneError) {
            res.status(400).json({ error: err.message });
            return;
          }
          throw err;
        }
      }
      const rows = listStagedIntentsByMilestone(
        projectId,
        canonicalMilestone,
      ).filter((r) => isVisibleOnDecisionSurface(r, sessionManager));
      let convergence = null;
      if (canonicalMilestone !== UNATTRIBUTED_MILESTONE_BUCKET) {
        try {
          convergence = getMilestoneConvergence(projectId, canonicalMilestone);
        } catch (err) {
          if (!(err instanceof UnknownMilestoneError)) throw err;
        }
      }
      const ranked = rankDecisions(rows, convergence);
      const cache = createRowToApiCache();
      res.json({ intents: ranked.map((r) => rowToApi(r, cache)) });
      return;
    }

    const kindFilter =
      typeof req.query.kind === 'string' ? req.query.kind : null;
    const stateFilter =
      typeof req.query.state === 'string' ? req.query.state : null;
    if (projectId && !sessionId && (kindFilter || stateFilter)) {
      const states = (stateFilter ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const invalid = states.find(
        (s) => !ALL_STAGED_INTENT_STATES.includes(s as StagedIntentState),
      );
      if (invalid) {
        res.status(400).json({ error: `unknown state "${invalid}"` });
        return;
      }
      const filtered = listStagedIntentsByProjectKindStates(
        projectId,
        kindFilter,
        states as StagedIntentState[],
      );
      const cache = createRowToApiCache();
      res.json({ intents: filtered.map((r) => rowToApi(r, cache)) });
      return;
    }

    const rows = (
      sessionId
        ? listStagedIntentsBySession(sessionId).filter((r) =>
            VISIBLE_STATES.includes(r.state),
          )
        : projectId
          ? listStagedIntentsByProject(projectId)
          : listAllActiveStagedIntents()
    ).filter((r) => isVisibleOnDecisionSurface(r, sessionManager));
    const cache = createRowToApiCache();
    res.json({ intents: rows.map((r) => rowToApi(r, cache)) });
  });

  // ── POST /api/staged-intents/decision-supersede ──────────────────────────
  // Device-authed direct write (no intent kind, so a dispatched stage-token
  // session cannot reach it): supersedes an already-committed decision.pickOne.
  router.post(
    '/staged-intents/decision-supersede',
    requireDeviceAuth,
    (req: Request, res: Response) => {
      const device = (req as Request & { device?: { id: string } }).device;
      if (!device) {
        res
          .status(401)
          .json({ error: 'unauthorized', code: 'device_not_enrolled' });
        return;
      }
      const body = (req.body ?? {}) as {
        projectId?: unknown;
        targetId?: unknown;
        successorId?: unknown;
        successor?: {
          payload?: unknown;
          decisionProposal?: unknown;
          investigation?: unknown;
          answer?: unknown;
          milestone?: unknown;
        } | null;
        decidingTaskId?: unknown;
        reason?: unknown;
      };
      const str = (v: unknown) =>
        typeof v === 'string' && v.trim() ? v.trim() : null;
      const projectId = str(body.projectId);
      const targetId = str(body.targetId);
      const successorId = str(body.successorId);
      const decidingTaskId = str(body.decidingTaskId);
      const reason = str(body.reason);
      if (!projectId || !targetId || !decidingTaskId) {
        res.status(400).json({
          error: 'projectId, targetId and decidingTaskId are required',
        });
        return;
      }
      if (Boolean(successorId) === Boolean(body.successor)) {
        res.status(400).json({
          error: 'exactly one of successorId or successor must be provided',
        });
        return;
      }

      let newSuccessor: StagedIntentRow | undefined;
      if (body.successor) {
        const s = body.successor;
        const decisionProposal = str(s.decisionProposal);
        const investigation = str(s.investigation);
        try {
          validateDecisionPickOnePayload(
            s.payload,
            null,
            decisionProposal,
            investigation,
          );
        } catch (err) {
          if (err instanceof DecisionPickOneValidationError) {
            res.status(400).json({ error: err.message });
            return;
          }
          throw err;
        }
        const ans = (s.answer ?? {}) as {
          chosenLabel?: unknown;
          freeForm?: unknown;
        };
        const answer: StagedIntentAnswer = {
          chosenLabel: str(ans.chosenLabel),
          freeForm: str(ans.freeForm),
        };
        if (!answer.chosenLabel && !answer.freeForm) {
          res.status(400).json({
            error: 'successor.answer needs a chosenLabel or freeForm',
          });
          return;
        }
        let milestone: string | null = null;
        const rawMilestone = str(s.milestone);
        if (rawMilestone) {
          try {
            milestone = resolveMilestoneForProject(projectId, rawMilestone);
          } catch (err) {
            if (err instanceof UnknownMilestoneError) {
              res.status(400).json({ error: err.message });
              return;
            }
            throw err;
          }
        }
        const now = Date.now();
        newSuccessor = {
          id: randomUUID(),
          kind: 'decision.pickOne',
          payload: JSON.stringify(s.payload),
          payload_hash: hashIntentPayload(s.payload),
          task_id: null,
          project_id: projectId,
          session_id: null,
          group_id: null,
          milestone,
          state: 'committed',
          supersedes: null,
          annotation: null,
          decision_proposal: decisionProposal,
          investigation,
          groom_proposal: null,
          advisory: null,
          disposition_reason: null,
          answer: JSON.stringify(answer),
          applied_task_id: null,
          created_at: now,
          updated_at: now,
        };
      }

      try {
        const result = supersedeCommittedDecision({
          targetId,
          projectId,
          successorId: successorId ?? undefined,
          newSuccessor,
          operatorId: device.id,
          decidingTaskId,
          reason,
        });
        const cache = createRowToApiCache();
        const superseded = rowToApi(result.target, cache);
        const successor = rowToApi(result.successor, cache);
        broadcastIntentChange(superseded);
        broadcastIntentChange(successor);
        res.status(200).json({ superseded, successor });
      } catch (err) {
        if (err instanceof DecisionSupersedeError) {
          res
            .status(err.code.endsWith('not_found') ? 404 : 409)
            .json({ error: err.message, code: err.code });
          return;
        }
        throw err;
      }
    },
  );

  // ── POST /api/staged-intents ─────────────────────────────────────────────
  router.post(
    '/staged-intents',
    asyncHandler(async (req: Request, res: Response) => {
      const body = req.body as {
        kind?: unknown;
        payload?: unknown;
        projectId?: unknown;
        groupId?: unknown;
        decisionProposal?: unknown;
        investigation?: unknown;
        groomProposal?: unknown;
        supersedes?: unknown;
        milestone?: unknown;
      };
      const kind = typeof body.kind === 'string' ? body.kind : null;
      const projectId =
        typeof body.projectId === 'string' ? body.projectId : null;
      const groupId = typeof body.groupId === 'string' ? body.groupId : null;
      const decisionProposal =
        typeof body.decisionProposal === 'string'
          ? body.decisionProposal
          : null;
      const investigation =
        typeof body.investigation === 'string' ? body.investigation : null;
      const groomProposal = parseGroomProposal(body.groomProposal);
      const supersedes =
        typeof body.supersedes === 'string' ? body.supersedes : null;
      const milestone =
        typeof body.milestone === 'string' ? body.milestone : null;

      if (!kind) {
        res.status(400).json({ error: 'kind is required' });
        return;
      }
      if (!KNOWN_INTENT_KINDS.has(kind)) {
        res.status(400).json({ error: `unknown intent kind "${kind}"` });
        return;
      }
      if (!projectId) {
        res.status(400).json({ error: 'projectId is required' });
        return;
      }

      let normalizedPayload: unknown;
      try {
        normalizedPayload = await validateAndNormalizeTaskReferences(
          kind,
          body.payload,
          projectId,
          groupId,
        );
      } catch (err) {
        if (
          err instanceof TaskReferenceValidationError ||
          err instanceof DependencyCycleError ||
          err instanceof InvestigationAccretionRejectedError ||
          err instanceof OpsJournalTransitionRejectedError ||
          err instanceof OpsReconciliationAssertionMissingError ||
          err instanceof OpsResolveReasonMissingError
        ) {
          res.status(400).json({ error: err.message });
          return;
        }
        throw err;
      }

      let intent: StagedIntent;
      try {
        intent = stageIntent(
          kind,
          normalizedPayload,
          projectId,
          groupId,
          null,
          decisionProposal,
          groomProposal,
          supersedes,
          milestone,
          investigation,
        );
      } catch (err) {
        if (
          err instanceof ReadyPathMissingGroupError ||
          err instanceof UnknownMilestoneError ||
          err instanceof GateVerifyPayloadValidationError ||
          err instanceof GateVerifyProposedFixError ||
          err instanceof StageGuardRejectionError ||
          err instanceof ArchUnitPayloadValidationError ||
          err instanceof ArchStoreNotAdoptedError ||
          err instanceof OpsJournalTransitionRejectedError
        ) {
          res.status(400).json({ error: err.message });
          return;
        }
        throw err;
      }

      const checked = await runStageTimeReadyChecks(intent);
      if (
        checked.state === 'rejected' &&
        checked.annotation &&
        'terminalReason' in checked.annotation &&
        checked.annotation.terminalReason === 'readiness_retry_cap'
      ) {
        res.status(409).json({
          error: 'readiness_retry_cap',
          violations: checked.annotation.violations,
          violationsHash: checked.annotation.violationsHash,
          attempts: checked.annotation.attempts,
          intent: checked,
        });
        return;
      }
      res.status(201).json(checked);
    }),
  );

  // ── POST /api/staged-intents/:id/apply ───────────────────────────────────
  // Human / device-authenticated surface only — the only place `override` is
  // accepted. Auto-dispatched, stage-only producers never call this route.
  // Approve->Commit unification: a grouped intent (group_id set) is only
  // ever written atomically via the group's commit route — apply is
  // standalone-intents-only, server-enforced below.
  router.post(
    '/staged-intents/:id/apply',
    asyncHandler(async (req: Request, res: Response) => {
      const row = getActiveStagedIntent(String(req.params.id));
      if (!row) {
        res.status(404).json({ error: 'staged intent not found' });
        return;
      }
      if (row.group_id) {
        res.status(409).json({
          error: `staged intent "${row.id}" belongs to group "${row.group_id}" — grouped intents must be committed atomically via POST /staged-intents/group/:groupId/commit`,
        });
        return;
      }
      if (row.kind === 'decision.pickOne') {
        res.status(409).json({
          error: `staged intent "${row.id}" is a decision.pickOne question — it writes no task store; resolve it via POST /staged-intents/:id/answer`,
        });
        return;
      }
      if (
        row.kind === 'planning.noOp' &&
        isOperatorNoOpCandidate({
          kind: row.kind,
          groupId: row.group_id,
          sessionId: row.session_id,
        })
      ) {
        res.status(409).json({
          error:
            `staged intent "${row.id}" is an operator-approvable planning.noOp — ` +
            'approval is terminal for it (no separate apply step); resolve it via ' +
            'POST /staged-intents/:id/approve or /reject',
        });
        return;
      }
      if (TERMINAL_ON_APPROVE_INTENT_KINDS.has(row.kind)) {
        const article = /^[aeiou]/i.test(row.kind) ? 'an' : 'a';
        res.status(409).json({
          error: `staged intent "${row.id}" is ${article} ${row.kind} — approval is terminal for it (no separate apply step); resolve it via POST /staged-intents/:id/approve or /reject`,
        });
        return;
      }
      const intent = rowToApi(row);

      const body = req.body as {
        override?: unknown;
        reason?: unknown;
        actorType?: unknown;
        mirrorDisposition?: unknown;
        mirrorEvidence?: unknown;
      };
      const override = body?.override === true;
      const reason = typeof body?.reason === 'string' ? body.reason : '';
      if (override && !reason.trim()) {
        res
          .status(400)
          .json({ error: 'reason is required when override is true' });
        return;
      }
      const actorType: ApplyActorType =
        body?.actorType === 'session' ? 'session' : 'human';

      const MIRROR_DISPOSITIONS = new Set([
        'pass',
        'fail',
        'needs-setup',
        'deferred',
        'not-yet-triggerable',
      ]);
      const mirrorDisposition =
        typeof body?.mirrorDisposition === 'string' &&
        MIRROR_DISPOSITIONS.has(body.mirrorDisposition)
          ? {
              disposition: body.mirrorDisposition as
                | 'pass'
                | 'fail'
                | 'needs-setup'
                | 'deferred'
                | 'not-yet-triggerable',
              evidence: body?.mirrorEvidence,
            }
          : undefined;

      try {
        const result = await applyIntentShielded(
          intent,
          override ? { reason } : undefined,
          actorType,
          undefined,
          sessionManager,
          mirrorDisposition,
        );
        const committed = transitionStagedIntent(intent.id, 'committed', {
          annotation: readinessAdvisoryAnnotation(intent, result),
        });
        broadcastIntentChange(rowToApi(committed));
        mirrorJournalDecisionIfStagedProposal(
          intent,
          (result as { previousState?: OpsState } | undefined)?.previousState,
        );
        resetReadinessRetryCapOnBodyCommit(intent);
        await planningOrchestrator?.handleDisposition({
          intent: committed,
          disposition: 'approve',
        });
        res.json({ ok: true, result });
      } catch (err) {
        if (
          intent.kind === 'journal.setState' &&
          err instanceof Error &&
          err.message.startsWith('ops_journal: invalid transition')
        ) {
          const row = getStagedIntentRow(intent.id);
          if (row) withdrawJournalMirrorRow(row, err.message);
          res.json({ ok: true, withdrawn: true, reason: err.message });
          return;
        }
        if (err instanceof ReadinessGateError) {
          setStagedIntentAnnotation(
            intent.id,
            JSON.stringify({ blocked: true, violations: err.violations }),
          );
          broadcastIntentById(intent.id);
          res.status(409).json({
            error: err.message,
            violations: err.violations,
          });
          return;
        }
        if (err instanceof GroomingGateError) {
          setStagedIntentAnnotation(
            intent.id,
            JSON.stringify({ blocked: true, reasons: err.reasons }),
          );
          broadcastIntentById(intent.id);
          res.status(409).json({
            error: err.message,
            reasons: err.reasons,
          });
          return;
        }
        if (err instanceof HumanApplyOnlyError) {
          res.status(403).json({ error: err.message });
          return;
        }
        if (err instanceof NotOperatorAppliableError) {
          res.status(409).json({ error: err.message });
          return;
        }
        if (
          err instanceof DependsOnCompletenessError ||
          err instanceof DependencyCycleError ||
          err instanceof ManualVerificationStripCompletenessError ||
          err instanceof SessionIncompleteError
        ) {
          res.status(409).json({ error: err.message });
          return;
        }
        if (err instanceof DeferralOrphansDependentsError) {
          res.status(409).json({
            error: err.message,
            dependentTaskIds: err.dependentTaskIds,
          });
          return;
        }
        if (
          err instanceof StaleArchUnitVersionError ||
          err instanceof ArchUnitAlreadySupersededError
        ) {
          setStagedIntentAnnotation(
            intent.id,
            JSON.stringify({ blocked: true, reasons: [err.message] }),
          );
          res.status(409).json({ error: err.message });
          return;
        }
        if (err instanceof ArchStoreNotAdoptedError) {
          res.status(409).json({ error: err.message });
          return;
        }
        if (err instanceof ArchUnitNoChangeError) {
          res.status(400).json({ error: err.message });
          return;
        }
        if (err instanceof NotionPageEditPartialApplyError) {
          setStagedIntentAnnotation(
            intent.id,
            JSON.stringify({
              blocked: true,
              partiallyApplied: true,
              writtenBlockIds: err.writtenBlockIds,
              failedBlockId: err.failedBlockId,
              reasons: [err.message],
            }),
          );
          broadcastIntentById(intent.id);
        }
        const { reason, redriven } = await routeApplyTimeFailure(
          row,
          err,
          planningOrchestrator,
        );
        res.status(500).json({ error: reason, redrivenToSession: redriven });
      }
    }),
  );

  // ── POST /api/staged-intents/:id/approve ─────────────────────────────────
  // Marks the intent approved — nothing is written to the task backend. For
  // a task.setStatus -> Ready intent, eagerly runs the readiness gate against
  // the composed proposed body (a live sibling task.updateBody in the same
  // group, if any) so blocks/advisories surface at review time rather than
  // as a surprise 409 on commit. This eager check never blocks the approve
  // itself — the commit-time check remains the sole authority.
  router.post(
    '/staged-intents/:id/approve',
    asyncHandler(async (req: Request, res: Response) => {
      const row = getActiveStagedIntent(String(req.params.id));
      if (!row) {
        res.status(404).json({ error: 'staged intent not found' });
        return;
      }
      const intent = rowToApi(row);

      // A standard/ops session's standalone planning.noOp has no separate
      // apply step either — approval is terminal, and it is the *only* write
      // path for it per the 2026-09-27 operator ruling: it commits the
      // intent, marks the bound task Done, and terminalizes the staging
      // session. A groom/design/split/docs informational no-op (isNoOp in
      // StagedIntentPanel.tsx) is not an operator-noOp candidate and falls
      // through unchanged to the generic approve below (though its real
      // disposition remains /acknowledge).
      if (intent.kind === 'planning.noOp' && isOperatorNoOpCandidate(intent)) {
        const payload = intent.payload as { taskId?: string; reason?: string };
        if (!payload?.taskId || !payload.reason) {
          res.status(409).json({
            error: `staged intent "${intent.id}" is missing taskId/reason and cannot be approved`,
          });
          return;
        }
        const unresolved = unresolvedOpsJournalStateForNoOp(
          intent,
          payload.taskId,
        );
        if (unresolved) {
          res.status(409).json({
            error: new OpsNoOpOverBlockedJournalError(
              payload.taskId,
              unresolved,
            ).message,
          });
          return;
        }
        const committedIntent = await applyOperatorApprovedNoOp(
          intent,
          payload.taskId,
          payload.reason,
        );
        res.json(committedIntent);
        return;
      }

      // A capability-request has no separate apply step — approval is the
      // terminal action: it grants exactly the requested capability and
      // re-dispatches the requesting session in one step.
      if (intent.kind === 'session.requestCapability') {
        const committed = transitionStagedIntent(intent.id, 'committed', {
          annotation: null,
        });
        const committedIntent = rowToApi(committed);
        broadcastIntentChange(committedIntent);
        await resumeCapabilityRequester(
          sessionManager,
          committedIntent,
          'approved',
        );
        res.json(committedIntent);
        return;
      }

      // A completeness.disposition run has no separate apply step either —
      // approval is terminal: it advances the underlying
      // completeness_disposition row(s) off `proposed` to `approved` and
      // unblocks the design session's gated arch.*/closing-synthesis writes
      // (see assertCompletenessApproval above).
      if (intent.kind === 'completeness.disposition') {
        const payload = intent.payload as CompletenessDispositionIntentPayload;
        updateCompletenessDispositionApproval(payload.rowId, 'approved');
        const committed = transitionStagedIntent(intent.id, 'committed', {
          annotation: null,
        });
        const committedIntent = rowToApi(committed);
        broadcastIntentChange(committedIntent);
        await planningOrchestrator?.handleDisposition({
          intent: committed,
          disposition: 'approve',
        });
        res.json(committedIntent);
        return;
      }

      // A test.request has no separate apply step either — an operator
      // manually approving one the auto-grant declined (e.g. a transient
      // hash-compute failure) just kicks off the same execution path the
      // auto-grant would have, out of band from the per-session cycle
      // counter (that budget only bounds the auto-run loop, not a deliberate
      // operator override).
      if (intent.kind === 'test.request') {
        const approvedRow =
          row.state === 'staged'
            ? transitionStagedIntent(intent.id, 'approved', {
                annotation: null,
              })
            : row;
        const approvedIntent = rowToApi(approvedRow);
        broadcastIntentChange(approvedIntent);
        void triggerTestRequestExecution(approvedIntent, sessionManager).catch(
          (err) =>
            logger.error(
              `[stagedIntents] test.request execution failed for ${intent.id}: ${err}`,
            ),
        );
        res.json(approvedIntent);
        return;
      }

      // A review.dispute has no separate apply step either — approval is
      // terminal: it clears the blocking verdict on the disputed PR (a
      // synthesized approved result carrying the dispute's provenance,
      // through the same setPRReviewResult write every other verdict uses),
      // runs the standard approved-verdict side effects (draft -> ready,
      // task -> In Review, mergeability check, auto-merge attempt), and
      // notifies the authoring session. No new head SHA is produced or
      // required — see PreReviewPipeline's SHA-keyed caches, which is
      // exactly why this route exists instead of asking for one.
      if (intent.kind === 'review.dispute') {
        const payload = intent.payload as ReviewDisputePayload;
        const pr = getPRByNumber(payload.prNumber, payload.repo);
        if (!pr) {
          res.status(404).json({
            error: `PR #${payload.prNumber} in ${payload.repo} was not found`,
          });
          return;
        }
        const priorVerdict = parsePRVerdict(pr.review_result);
        const priorResult = pr.review_result
          ? (JSON.parse(pr.review_result) as Partial<PRReviewResult>)
          : null;
        const clearedResult: PRReviewResult = {
          prNumber: payload.prNumber,
          repo: payload.repo,
          verdict: 'approved',
          dimensions: priorResult?.dimensions ?? [],
          summary:
            `Review dispute upheld by operator — prior verdict "${priorVerdict ?? 'unknown'}" ` +
            `cleared without a new commit. ${payload.rationale}`,
          reviewedAt: new Date().toISOString(),
        };
        setPRReviewResult(
          payload.prNumber,
          payload.repo,
          JSON.stringify(clearedResult),
        );
        const committed = transitionStagedIntent(intent.id, 'committed', {
          annotation: null,
        });
        const committedIntent = rowToApi(committed);
        broadcastIntentChange(committedIntent);
        await resumeReviewDisputeAuthor(
          sessionManager,
          committedIntent,
          'approved',
        );
        const depthSourced = priorResult?.source === 'depth';
        await prReviewService?.handleApprovedVerdict(
          payload.prNumber,
          payload.repo,
          payload.taskId,
          intent.projectId,
          undefined,
          depthSourced ? { armDepthHold: false } : undefined,
        );
        if (!depthSourced && reviewOrchestrator) {
          const project = getProjectByGithubRepo(payload.repo);
          const session = pr.session_id ? getSession(pr.session_id) : undefined;
          void reviewOrchestrator
            .runDepthReviewAfterPushApproval(
              {
                prNumber: payload.prNumber,
                repo: payload.repo,
                taskId: pr.task_id ?? '',
                taskUrl: session?.task_url ?? '',
                contextUrl: project?.contextUrl ?? '',
                headSha: pr.head_sha,
              },
              intent.projectId,
            )
            .catch((err) =>
              logger.warn(
                `[stagedIntents] post-dispute depth review failed for PR #${payload.prNumber}: ${err}`,
              ),
            );
        }
        res.json(committedIntent);
        return;
      }

      // An ops.prIntent has no separate apply step either — approval is
      // terminal: it is the operator's sanctioned go-ahead for the staging
      // Ops session to open the one PR this declaration authorizes (see
      // OpsPrIntentPayload in db/types.ts and linkPRToPRIntent in
      // db/queries.ts, which enforces the fire-once 1:1 at PR-open time).
      // Nothing is written to the task backend or GitHub here — committing
      // only records the operator's sign-off on the declared scope/reason
      // for PRReviewService's Ops rubric to resolve later.
      if (intent.kind === 'ops.prIntent' || intent.kind === 'test.override') {
        const committed = transitionStagedIntent(intent.id, 'committed', {
          annotation: null,
        });
        const committedIntent = rowToApi(committed);
        broadcastIntentChange(committedIntent);
        if (intent.kind === 'ops.prIntent' && intent.sessionId) {
          sessionManager
            ?.enqueueFeedback(
              intent.sessionId,
              'ops-pr-intent-approved',
              `Your ops.prIntent ${intent.id} was approved. Commit your changes and open the one PR it authorizes; it is linked to this intent when opened.`,
            )
            .catch((err) => {
              logger.error(
                `[stagedIntents] ops-pr-intent-approved feedback failed for session ${intent.sessionId?.slice(0, 8)}: ${err}`,
              );
            });
        }
        if (intent.kind === 'test.override') {
          const overridePayload = intent.payload as TestOverridePayload;
          recordEvent({
            event_type: 'test_override_committed',
            actor_type: 'human',
            actor_id: null,
            project_id: intent.projectId,
            task_id: overridePayload.taskId,
            payload: {
              intentId: intent.id,
              taskId: overridePayload.taskId,
              testIds: overridePayload.testIds,
            },
          });
          if (intent.sessionId) {
            sessionManager
              ?.enqueueFeedback(
                intent.sessionId,
                'test-override-committed',
                `Your test.override ${intent.id} was approved. It excuses only these per-test failures: ${overridePayload.testIds.join(', ')}. ` +
                  "The PR gate still requires the current tree's full run either to pass, or to fail only on excused tests; " +
                  'a run with no per-test failures (a whole-run timeout, OOM or crash) can only satisfy the gate by passing.',
              )
              .catch((err) => {
                logger.error(
                  `[stagedIntents] test-override-committed feedback failed for session ${intent.sessionId?.slice(0, 8)}: ${err}`,
                );
              });
          }
        }
        res.json(committedIntent);
        return;
      }

      // A decision.pickOne question has no approve step of its own — it is
      // resolved only by POST /staged-intents/:id/answer.
      if (intent.kind === 'decision.pickOne') {
        res.status(409).json({
          error: `staged intent "${intent.id}" is a decision.pickOne question — resolve it via POST /staged-intents/:id/answer`,
        });
        return;
      }

      let annotation: StagedIntent['annotation'] = null;
      if (intent.kind === 'task.setStatus') {
        const payload = intent.payload as SetStatusPayload;
        if (payload.status === 'Ready') {
          const backend = getTaskBackend(intent.projectId);
          const proposed = await computeProposedBody(
            backend,
            intent.groupId,
            payload.taskId,
          );
          const unappliedReasons = describeUnappliedBodyPatches(
            proposed.unapplied,
          );
          if (unappliedReasons.length > 0) {
            annotation = { blocked: true, reasons: unappliedReasons };
          } else {
            const violations = checkReadiness(
              proposed.body,
              getCachedType(payload.taskId),
            );
            if (violations.length > 0) {
              annotation = { blocked: true, violations };
            }
          }
        }
      }

      const updated = transitionStagedIntent(intent.id, 'approved', {
        annotation: annotation ? JSON.stringify(annotation) : null,
      });
      const updatedIntent = rowToApi(updated);
      broadcastIntentChange(updatedIntent);
      res.json(updatedIntent);
    }),
  );

  // ── POST /api/staged-intents/:id/acknowledge ──────────────────────────────
  // The disposition for a *standalone* planning.noOp (no groupId) — the kind
  // that arises outside a design closing-synthesis group, e.g. a session
  // deciding on its own, unprompted, that no artifact is warranted. A grouped
  // noOp instead commits through applyIntent's group-commit path (see the
  // 'planning.noOp' case there), since the group cannot partially commit.
  // Acknowledging transitions the row straight to `committed`, records the
  // same staged_intent_disposition audit event every other disposition uses,
  // and does not call planningOrchestrator.handleDisposition: a noOp's
  // session already reached terminal by staging it (checkTerminal's
  // `countable` filter excludes it), so there is no session left to resume
  // and no decision for it to act on.
  router.post(
    '/staged-intents/:id/acknowledge',
    (req: Request, res: Response) => {
      const row = getActiveStagedIntent(String(req.params.id));
      if (!row) {
        res.status(404).json({ error: 'staged intent not found' });
        return;
      }
      if (row.kind !== 'planning.noOp') {
        res.status(409).json({
          error: `staged intent "${row.id}" is not a planning.noOp — acknowledge only resolves a no-op marker`,
        });
        return;
      }

      const committed = transitionStagedIntent(row.id, 'committed', {
        annotation: null,
      });
      const committedIntent = rowToApi(committed);
      broadcastIntentChange(committedIntent);

      recordEvent({
        event_type: 'staged_intent_disposition',
        actor_type: 'human',
        actor_id: null,
        project_id: committedIntent.projectId,
        task_id: row.task_id,
        payload: { intentId: row.id, disposition: 'acknowledge' },
      });

      if (row.session_id && !row.group_id) {
        planningOrchestrator?.recheckTerminalAfterNoOpAcknowledge(
          row.session_id,
        );
      }

      res.json(committedIntent);
    },
  );

  // ── GET /api/staged-intents/group/:groupId ────────────────────────────────
  // Diagnostic surface: every intent ever staged for this group, regardless
  // of state — including needs_revision/pending_verification, which
  // /staged-intents (ACTIVE_STATES only) never surfaces. `wedged` flags the
  // exact failure mode this route exists for: a non-empty group whose every
  // member sits in needs_revision and/or pending_verification, reachable by
  // no commit (commitGroupIntents refuses outright while any member is
  // needs_revision/pending_verification) and no per-item apply/reject
  // (getActiveStagedIntent finds nothing live either).
  router.get(
    '/staged-intents/group/:groupId',
    (req: Request, res: Response) => {
      const groupId = String(req.params.groupId);
      const members = listStagedIntentsByGroup(groupId);
      const wedged =
        members.length > 0 &&
        members.every(
          (r) =>
            r.state === 'needs_revision' || r.state === 'pending_verification',
        );
      const cache = createRowToApiCache();
      res.json({
        groupId,
        intents: members.map((r) => rowToApi(r, cache)),
        wedged,
      });
    },
  );

  // ── POST /api/staged-intents/group/:groupId/recover ───────────────────────
  // Wedged-group recovery: re-surfaces every needs_revision/pending_verification
  // member of the group onto the normal staged/approved surface
  // (ACTIVE_STATES), so the usual commit or per-item disposition
  // (approve/reject) routes can act on it again — the state machine
  // (STAGED_INTENT_TRANSITIONS in db/queries.ts) permits needs_revision ->
  // staged and pending_verification -> staged only via this
  // operator-initiated route, never implicitly. Also strips group_id: a
  // session.requestCapability must never carry one (see
  // validateCapabilityRequestDoesNotCarryGroup), so a recovered instance of
  // the exact bug this guards against is freed to its individual
  // approve/reject surface instead of being re-wedged by the next group
  // commit. A non-capability-request member keeps its group_id — recovery
  // only clears what stage-time validation would have refused.
  router.post(
    '/staged-intents/group/:groupId/recover',
    (req: Request, res: Response) => {
      const groupId = String(req.params.groupId);
      const blocked = listStagedIntentsByGroup(groupId).filter(
        (r) =>
          r.state === 'needs_revision' || r.state === 'pending_verification',
      );
      if (blocked.length === 0) {
        res.status(404).json({
          error: `no needs_revision or pending_verification intents found for group "${groupId}"`,
        });
        return;
      }

      const recovered = blocked.map((row) => {
        const staged = transitionStagedIntent(row.id, 'staged', {
          annotation: null,
        });
        const cleared =
          staged.kind === 'session.requestCapability' && staged.group_id
            ? clearStagedIntentGroup(staged.id)
            : staged;
        const recoveredIntent = rowToApi(cleared);
        broadcastIntentChange(recoveredIntent);
        recordEvent({
          event_type: 'staged_intent_disposition',
          actor_type: 'human',
          actor_id: null,
          project_id: recoveredIntent.projectId,
          task_id: row.task_id,
          payload: { intentId: row.id, disposition: 'recover' },
        });
        return recoveredIntent;
      });

      res.json({ ok: true, recovered });
    },
  );

  // ── POST /api/staged-intents/group/:groupId/commit ───────────────────────
  // Atomic, dependency-ordered group commit: requires every live (staged |
  // approved) intent in the group to be approved, then applies them
  // all-or-nothing — updateBody / setDependsOn / setProperties (and other
  // non-arming kinds) first, task.setStatus -> Ready LAST. A failure halts
  // immediately, before the Ready flip, leaving the failed and not-yet-run
  // intents in `approved` state so the group can be retried; intents applied
  // before the failure stay `committed` (the task store is not
  // transactional, so their writes cannot be rolled back — halting before
  // Ready is what keeps a partial commit safe, since Ready is the only write
  // that arms auto-dispatch).
  router.post(
    '/staged-intents/group/:groupId/commit',
    asyncHandler(async (req: Request, res: Response) => {
      const groupId = String(req.params.groupId);
      const body = req.body as {
        override?: unknown;
        reason?: unknown;
        actorType?: unknown;
      };
      const override = body?.override === true;
      const reason = typeof body?.reason === 'string' ? body.reason : '';
      if (override && !reason.trim()) {
        res
          .status(400)
          .json({ error: 'reason is required when override is true' });
        return;
      }
      const actorType: ApplyActorType =
        body?.actorType === 'session' ? 'session' : 'human';

      const result = await commitGroupIntents(
        groupId,
        { override, reason, actorType },
        planningOrchestrator,
        sessionManager,
      );
      res.status(result.status).json(result.body);
    }),
  );

  // ── POST /api/staged-intents/group/:groupId/approve ──────────────────────
  // The single atomic-approval-unit surface: approves and commits every live
  // intent in the group in one operator action, without requiring each
  // member to be individually approved first (autoApprove skips that
  // precondition — the group itself, not its members, is what the operator
  // disposes). Goes through the exact same `commitGroupIntents` path as
  // `/group/:groupId/commit` — including the whole-group precheck — so
  // "approve the groom" can never partially commit.
  router.post(
    '/staged-intents/group/:groupId/approve',
    asyncHandler(async (req: Request, res: Response) => {
      const groupId = String(req.params.groupId);
      const body = req.body as {
        override?: unknown;
        reason?: unknown;
        actorType?: unknown;
      };
      const override = body?.override === true;
      const reason = typeof body?.reason === 'string' ? body.reason : '';
      if (override && !reason.trim()) {
        res
          .status(400)
          .json({ error: 'reason is required when override is true' });
        return;
      }
      const actorType: ApplyActorType =
        body?.actorType === 'session' ? 'session' : 'human';

      const result = await commitGroupIntents(
        groupId,
        { override, reason, actorType, autoApprove: true },
        planningOrchestrator,
        sessionManager,
      );
      res.status(result.status).json(result.body);
    }),
  );

  // ── POST /api/staged-intents/group/:groupId/reject ───────────────────────
  // The group-level twin of `/group/:groupId/approve`: pushback | decline the
  // whole grooming decision as one unit. This is the group-disposition layer
  // above the unchanged per-item reject-form surface (`/:id/reject`), which
  // stays available for standalone intents (e.g. a decision.pickOne) that
  // were never grouped in the first place.
  //
  // `decline` operates on live (staged/approved) AND blocked
  // (needs_revision/pending_verification) members alike — a group whose only
  // members are blocked (60 of the 64 wedged groups measured live had no
  // live member at all) used to 404 here with nothing else able to
  // disposition it. Declining a blocked member never touches a live sibling
  // (it is by definition not live), so this never disturbs in-flight work.
  //
  // `pushback` only ever touches live members — needs_revision ->
  // needs_revision isn't a legal transition — and is refused outright when
  // the group already has a blocked member: pushing back every live sibling
  // would leave zero live members and the group permanently uncommittable
  // (the exact amplifier that produced the wedged population), so the
  // operator is routed to decline the blocked member(s) first, or decline
  // the whole group instead.
  router.post(
    '/staged-intents/group/:groupId/reject',
    asyncHandler(async (req: Request, res: Response) => {
      const groupId = String(req.params.groupId);
      const body = req.body as { outcome?: unknown; reason?: unknown };
      const outcome: StagedIntentRejectOutcome | null =
        body?.outcome === 'pushback' || body?.outcome === 'decline'
          ? body.outcome
          : null;
      const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
      if (!outcome) {
        res
          .status(400)
          .json({ error: 'outcome must be "pushback" or "decline"' });
        return;
      }
      if (!reason) {
        res.status(400).json({ error: 'reason is required' });
        return;
      }
      if (looksLikeSystemRefusalReason(reason)) {
        res.status(400).json({
          error:
            'reason looks like a copied system refusal/error message, not an ' +
            'operator explanation — describe why this is being dispositioned instead',
        });
        return;
      }

      const members = listStagedIntentsByGroup(groupId);
      const live = members.filter((r) => ACTIVE_STATES.includes(r.state));
      const blocked = members.filter((r) => BLOCKED_STATES.includes(r.state));
      if (live.length === 0 && blocked.length === 0) {
        res.status(404).json({
          error: `no live or blocked staged intents found for group "${groupId}"`,
        });
        return;
      }

      let target: StagedIntentRow[];
      if (outcome === 'pushback') {
        if (blocked.length > 0) {
          res.status(409).json({
            error:
              `group "${groupId}" already has ${blocked.length} blocked member(s) — ` +
              'pushing back its live members would leave the group with no live ' +
              'members and permanently uncommittable; decline the blocked member(s) ' +
              'individually (POST /staged-intents/:id/reject) or decline the whole group instead',
            blockedIds: blocked.map((r) => r.id),
          });
          return;
        }
        if (live.length === 0) {
          res.status(404).json({
            error: `no live staged intents found for group "${groupId}"`,
          });
          return;
        }
        target = live;
      } else {
        target = [...live, ...blocked];
      }

      const rejected: string[] = [];
      const forGroupDisposition: StagedIntentRow[] = [];
      // Shared across every member of this group reject so rowToApi's
      // computeGroupBlockedSignals runs once per group instead of once per
      // member — mirrors the same fix applied to commitGroupIntents' apply
      // loop above (see 39423079 for the original read-path fix).
      const cache = createRowToApiCache();
      for (const row of target) {
        const { intent: rejectedIntent, row: rejectedRow } =
          transitionRejectedIntent(row, outcome, reason, 'operator', cache);
        rejected.push(rejectedIntent.id);

        if (rejectedIntent.kind === 'session.requestCapability') {
          await resumeCapabilityRequester(
            sessionManager,
            rejectedIntent,
            outcome,
            reason,
          );
        } else {
          forGroupDisposition.push(rejectedRow);
        }
      }
      if (forGroupDisposition.length > 0) {
        await planningOrchestrator?.handleGroupDisposition({
          intents: forGroupDisposition,
          disposition: outcome,
          reason,
          groupId,
        });
      }
      res.json({ ok: true, rejected });
    }),
  );

  // ── POST /api/staged-intents/batch/commit ─────────────────────────────────
  // The approve-by-standard decision surface (planning/triage.ts): commits a
  // default-approved clean set spanning MULTIPLE task groups from one
  // triaged interactive-type batch, on a single operator disposition. Each
  // named group is a whole task's group (setDependsOn/updateBody/setStatus),
  // so every Ready-flip still applies individually via commitGroupIntents'
  // ordinary per-group path — its own per-task readiness_override + audit
  // event, its own re-derived server-side gate (arch 383: the per-task
  // records and audited applies are never skipped or stood in for by a
  // batched apply). `autoApprove` skips the "every live intent already
  // approved" precondition — approve-by-standard is precisely the removal
  // of that per-item human approval step for a clean interactive-type row.
  // A group whose apply fails its gate is recorded as an exception and the
  // loop continues — one failing task never aborts the rest of the batch.
  // A vetoed row is simply never included in `groupIds` by the caller.
  router.post(
    '/staged-intents/batch/commit',
    asyncHandler(async (req: Request, res: Response) => {
      const body = req.body as {
        groupIds?: unknown;
        milestoneLabel?: unknown;
        actorType?: unknown;
      };
      const groupIds = Array.isArray(body?.groupIds)
        ? body.groupIds.filter((id): id is string => typeof id === 'string')
        : [];
      if (groupIds.length === 0) {
        res.status(400).json({ error: 'groupIds must be a non-empty array' });
        return;
      }
      const milestoneLabel =
        typeof body?.milestoneLabel === 'string'
          ? body.milestoneLabel
          : undefined;
      const actorType: ApplyActorType =
        body?.actorType === 'session' ? 'session' : 'human';

      const committed: string[] = [];
      const exceptions: Array<{
        groupId: string;
        status: number;
        error: string;
        committedIntentIds: string[];
      }> = [];

      for (const groupId of groupIds) {
        const result = await commitGroupIntents(
          groupId,
          {
            override: false,
            reason: '',
            actorType,
            autoApprove: true,
            triageMilestoneLabel: milestoneLabel,
          },
          planningOrchestrator,
          sessionManager,
        );
        if (result.status === 200) {
          committed.push(groupId);
        } else {
          exceptions.push({
            groupId,
            status: result.status,
            error:
              typeof result.body.error === 'string'
                ? result.body.error
                : 'commit failed',
            committedIntentIds: Array.isArray(result.body.committed)
              ? (result.body.committed as string[])
              : [],
          });
        }
      }

      res.json({ ok: true, committed, exceptions });
    }),
  );

  // ── POST /api/staged-intents/:id/reject ──────────────────────────────────
  // The reject disposition requires an explicit operator-chosen outcome and
  // a non-blank reason — no more empty-textbox inference of plain-reject vs
  // pushback. `pushback` re-turns the originating session to revise and
  // re-emit; `decline` is terminal — the session, when present, is informed
  // with the reason but not asked to re-emit. The reason is persisted on the
  // intent (disposition_reason) and recorded in audit_log regardless of
  // whether the originating session still exists — a disposition on an
  // intent whose session has already ended is still durably recorded.
  //
  // Also the operator-usable exit for a blocked member (needs_revision |
  // pending_verification): getActiveStagedIntent only finds staged/approved
  // rows, so a blocked row falls back to getBlockedStagedIntent. Only
  // `decline` is legal on a blocked row — needs_revision -> needs_revision
  // isn't a transition (STAGED_INTENT_TRANSITIONS), so a pushback would just
  // throw; the operator-facing recovery for "revise this" is the group
  // recover route instead, which re-surfaces it to staged first.
  router.post(
    '/staged-intents/:id/reject',
    asyncHandler(async (req: Request, res: Response) => {
      const id = String(req.params.id);
      const row = getActiveStagedIntent(id) ?? getBlockedStagedIntent(id);
      if (!row) {
        res.status(404).json({ error: 'staged intent not found' });
        return;
      }
      const isBlocked = BLOCKED_STATES.includes(row.state);
      const body = req.body as { outcome?: unknown; reason?: unknown };
      const outcome: StagedIntentRejectOutcome | null =
        body?.outcome === 'pushback' || body?.outcome === 'decline'
          ? body.outcome
          : null;
      const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
      if (!outcome) {
        res
          .status(400)
          .json({ error: 'outcome must be "pushback" or "decline"' });
        return;
      }
      if (isBlocked && outcome === 'pushback') {
        res.status(400).json({
          error:
            `staged intent "${id}" is already blocked (state "${row.state}") — ` +
            'it can only be declined, not pushed back; use POST ' +
            '/staged-intents/group/:groupId/recover to re-surface it for revision first',
        });
        return;
      }
      if (!reason) {
        res.status(400).json({ error: 'reason is required' });
        return;
      }
      if (looksLikeSystemRefusalReason(reason)) {
        res.status(400).json({
          error:
            'reason looks like a copied system refusal/error message, not an ' +
            'operator explanation — describe why this is being dispositioned instead',
        });
        return;
      }

      await rejectStagedIntentRow(
        row,
        outcome,
        reason,
        sessionManager,
        planningOrchestrator,
      );
      res.json({ ok: true });
    }),
  );

  // ── POST /api/staged-intents/:id/answer ──────────────────────────────────
  // Resolves a decision.pickOne question-intent: records the operator's
  // chosen option + free-form text, transitions the intent straight to the
  // terminal `committed` state (a second answer 404s — getActiveStagedIntent
  // only surfaces staged/approved rows), and re-turns the originating
  // session with the choice via PlanningOrchestrator. Never calls
  // TaskWriteCommands / writes the task store — the re-turned session is
  // responsible for staging the concrete writes for the chosen path as
  // ordinary intents.
  router.post(
    '/staged-intents/:id/answer',
    asyncHandler(async (req: Request, res: Response) => {
      const row = getActiveStagedIntent(String(req.params.id));
      if (!row) {
        res.status(404).json({ error: 'staged intent not found' });
        return;
      }
      if (row.kind !== 'decision.pickOne') {
        res.status(409).json({
          error: `staged intent "${row.id}" is not a decision.pickOne question`,
        });
        return;
      }

      const payload = JSON.parse(row.payload) as DecisionPickOnePayload;
      const body = req.body as { chosenLabel?: unknown; freeForm?: unknown };
      const chosenLabel =
        typeof body?.chosenLabel === 'string' ? body.chosenLabel : null;
      const freeForm =
        typeof body?.freeForm === 'string' && body.freeForm.trim()
          ? body.freeForm
          : null;

      if (
        chosenLabel &&
        !payload.options.some((o) => o.label === chosenLabel)
      ) {
        res
          .status(400)
          .json({ error: 'chosenLabel must match one of the staged options' });
        return;
      }
      if (!chosenLabel && !payload.allowFreeForm) {
        res
          .status(400)
          .json({ error: 'chosenLabel must match one of the staged options' });
        return;
      }
      if (!chosenLabel && !freeForm) {
        res
          .status(400)
          .json({ error: 'either chosenLabel or freeForm is required' });
        return;
      }

      const rawClass = (body as { avoidableClass?: unknown }).avoidableClass;
      let avoidableClass: AvoidableGuardClass | undefined;
      if (rawClass !== undefined && rawClass !== null && rawClass !== '') {
        if (!isAvoidableGuardClass(rawClass)) {
          res.status(400).json({
            error: `avoidableClass must be one of: ${AVOIDABLE_GUARD_CLASSES.join(', ')}`,
          });
          return;
        }
        avoidableClass = rawClass;
      }

      const answer: StagedIntentAnswer = {
        chosenLabel,
        freeForm,
        ...(avoidableClass ? { avoidableClass } : {}),
      };
      const resolved = transitionStagedIntent(row.id, 'committed', {
        annotation: null,
        answer: JSON.stringify(answer),
      });
      const resolvedIntent = rowToApi(resolved);
      broadcastIntentChange(resolvedIntent);

      recordEvent({
        event_type: 'staged_intent_disposition',
        actor_type: 'human',
        actor_id: null,
        project_id: resolvedIntent.projectId,
        task_id: row.task_id,
        payload: {
          intentId: row.id,
          disposition: 'answer',
          chosenLabel,
          freeForm,
          ...(avoidableClass ? { avoidableClass } : {}),
        },
      });

      await planningOrchestrator?.handleDisposition({
        intent: resolved,
        disposition: 'answer',
        answer,
      });

      res.json({ ok: true, intent: resolvedIntent });
    }),
  );

  return router;
}
