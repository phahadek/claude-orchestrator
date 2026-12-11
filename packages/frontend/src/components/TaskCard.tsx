import { useState } from 'react';
import { authedFetch } from '../api/projects';
import type { TaskView, DisplayStatus, PauseReason } from '../types/taskView';
import type { ClientMessage } from '@claude-orchestrator/backend/src/ws/types';
import type { ProjectConfig } from '@claude-orchestrator/backend/src/config';
import { parsePauseReason } from '@claude-orchestrator/backend/src/db/pauseReason';
import { formatTokenCount } from '@claude-orchestrator/backend/src/utils/usage';
import { CIBadges, PipelineStageBadge } from './CIBadges';
import { FloorSignOffDetail } from './FloorSignOffDetail';
import { deriveFloorSignOff } from '../utils/floorSignOff';
import { ContextBadge } from './ContextBadge';
import { getTaskSourceLinkLabel } from '../utils/taskSourceLabel';
import { UrgentToggle } from './UrgentToggle';
import { TaskMoveDialog } from './TaskMoveDialog';
import type { StagedIntent } from '../api/stagedIntents';
import styles from './TaskCard.module.css';

interface Props {
  task: TaskView;
  selected: boolean;
  onClick: () => void;
  send: (msg: ClientMessage) => void;
  project: ProjectConfig | null;
  /** The current board (milestone) id, used to resolve the move source milestone. */
  boardId?: string | null;
  /** Called when a task.move intent is staged, so the parent can display it. */
  onMoveStaged?: (intent: StagedIntent) => void;
}

function getProjectRepos(
  project: { githubRepo?: string } | null | undefined,
): string[] {
  const raw = project?.githubRepo;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as string[];
  } catch {
    /* bare string */
  }
  return [raw];
}

const STATUS_LABELS: Record<DisplayStatus, string> = {
  needs_attention: '⚠️ Needs Attention',
  auto_recovering: '🔁 Auto-Recovering',
  ready_to_merge: '✅ Ready to Merge',
  in_progress: '🔄 In Progress',
  in_review: '👀 In Review',
  ready: '🗂️ Ready',
  done: '✔️ Done',
  backlog: '🔲 Backlog',
  blocked: '🚫 Blocked',
  deferred: '⏭️ Deferred',
};

const PAUSE_REASON_LABELS: Record<PauseReason, string> = {
  max_reviews: 'Max review iterations reached — re-review or close the PR.',
  stuck_timeout: 'Session stuck — no progress within the timeout window.',
  ci_failing: 'CI is failing — fix the failing checks and push.',
  ci_billing_blocked:
    'GitHub billing limit reached — jobs cannot start. Resolve billing in GitHub settings, then re-run failed jobs.',
  auto_merge_failed: 'Auto-merge failed — merge manually or investigate.',
  pr_closed: 'PR was closed during auto-merge — reopen or create a new PR.',
  review_failed: 'Re-review failed unexpectedly — check the backend logs.',
  api_overloaded:
    'API overloaded (529) — session paused. Resume when the API recovers.',
  merge_conflict:
    'Merge conflict detected — rebase onto the base branch and resolve conflicts.',
  awaiting_human_approval:
    'Awaiting human approval — approve the PR to proceed with auto-merge.',
  human_changes_requested:
    'Human reviewer requested changes — address the feedback and push.',
  pr_body_invalid:
    'PR body missing required sections — update the PR description and resume.',
  attribution_missing:
    'Commit attribution trailer missing — add AI-Authored-By to commits and push.',
  audit_findings:
    'Post-session audit found issues — review and address the findings.',
  pr_creation_failed:
    "PR creation failed — the session couldn't open its PR. Review and retry.",
  stalled_idle:
    'Session stalled without opening a PR — review and resume or abort.',
  notion_done_update_stuck:
    'PR merged but Notion status update failed repeatedly — update Notion to Done manually and clear the pause.',
  launch_failed:
    'Launch failed repeatedly — fix the underlying issue (e.g. delete the stale branch) then restart the backend.',
  diverged_branch:
    'Branch has diverged from origin — manual reconciliation needed before auto-push can resume.',
  diverged_branch_unresolved:
    'Branch diverged and repeated rebase nudges failed — manual rebase required.',
  analyze_failing:
    'Static analysis gate failed — fix the reported issues and re-push.',
  analyze_infra_failure:
    'Static analysis gate hit an infrastructure failure (timeout / OOM / heap) that survived automatic re-runs — not a code defect. Fix the host budget, then rerun.',
  rate_limit:
    'API rate limit reached — session paused. Will resume automatically.',
  stalled_no_relaunch_target:
    'PR stalled — no session to relaunch a fixer onto. Redispatch required.',
  needs_repo:
    'No repo assigned — assign a target repository before this task can launch.',
  autofix_git_infra_failure:
    'Git infrastructure failure (exit 128) during autofix — likely a corrupted .git/config. The orchestrator attempted a repair; manual inspection may be needed.',
  autofix_tool_infra_failure:
    'Autofix tool could not execute — a host/environment issue (config load abort, toolchain incompatibility), not a code defect. Fix the host tooling, then rerun.',
  gate_timeout_infra_failure:
    'A verify command exceeded its timeout budget and was killed — a hung/wedged process, not a code defect. Fix the host/test issue, then rerun.',
  pre_review_interrupted_exhausted:
    'The pre-review pipeline was interrupted repeatedly and automatic re-drives are exhausted. Rerun the pre-review pipeline to continue.',
  test_cancelled:
    'An operator cancelled the PR gate test run — no verdict was produced. Rerun the pre-review pipeline or push a new commit to continue.',
  workflow_scope_denied:
    'Push rejected: the auto-dispatch PAT lacks the `workflow` scope and cannot modify .github/workflows/. Re-type this task as 🛠️ Tooling and land it interactively with a workflow-scoped credential.',
  resume_failed:
    'Session could not be resumed at boot (missing worktree, or the resumed process failed immediately) — review and redispatch when ready.',
  review_rules_escalation:
    'Reviewer escalated per project-specific review rules — see the review summary for details, then use "Send review to session" to forward the findings with your decision.',
  baseline_escalation_floor:
    'Sign-off required — the diff touches CI/workflow config, migrations, auth, or secrets (baseline escalation floor). Approve the PR to sign off.',
  migration_number_collision:
    "This PR's new migration number already exists on the base branch — the session has been asked to renumber it; the merge is retried after the next push.",
  migration_head_fork:
    'Merging this PR would leave the base branch with more than one Alembic head — the session has been asked to re-point its migration at the base head; the merge is retried after the next push.',
  depth_review_escalation:
    'Depth review found a security/concurrency/reliability/data-integrity defect beyond spec-conformance — see the review summary for details and resolve manually.',
  depth_review_pending:
    'Depth review pass is in flight — auto-merge is held until it completes or times out. No action needed.',
  planning_crashed:
    'Planning session crashed repeatedly — review the session and redispatch planning when ready.',
  planning_first_turn_empty:
    'Planning session finished its first turn without staging anything — review the transcript and redispatch or close.',
  planning_terminal_no_decision:
    'Planning session reached a terminal state without ever staging a decision — review and redispatch planning when ready.',
  planning_terminal_blocked_members:
    'Planning session reached a terminal state with staged intents still blocked in verification — the group can no longer be superseded by that session; review and disposition the blocked members manually.',
  planning_design_closing_set_resume_exhausted:
    'Design session parked terminal-empty repeatedly without applying its closing set, and its automatic resume budget is exhausted — the session is still resumable; review and resume it manually.',
  ops_terminal_group_incomplete:
    'Ops session reached a terminal state with its closing group missing the journal.setState -> "resolved" transition — the investigation journal is stuck and the task will not close; stage the missing transition manually.',
  ops_journal_terminal_incomplete:
    'Ops session reached a terminal state with its ops_journal entry still at an intermediate waypoint after one self-correct nudge — the investigation stopped short of its type-appropriate terminal (resolved/applied-pending-confirm) or an explicit blocked; review and redispatch to continue it.',
  auth_failed:
    'The CLI failed to authenticate (OAuth session expired and could not be refreshed) — session parked idle; resume once authentication is restored.',
  usage_limit_deferred:
    'Plan usage limit exhausted — launch deferred until the window resets. Will resume automatically.',
  api_overloaded_exhausted:
    'API overloaded (529) — automatic retries were exhausted. Review and resume manually.',
  manual_verification_pending:
    'Manual verification required — review the checklist and sign off to allow auto-merge.',
  test_request_cycle_exceeded:
    'Session exceeded its test.request cycle limit — review and resume manually.',
  test_report_acquisition_failed:
    'Test report declared but not acquired — the report was missing, malformed, or the run was killed before teardown. Fix the test harness/glob; this does not block merge if tests passed.',
  ci_not_completing:
    'CI is taking longer than usual to report a result — the merge sweep keeps retrying automatically and will merge once the PR goes clean. No action needed.',
  mcp_unreachable_exhausted:
    "Session's orchestrator MCP server never connected and automatic in-place respawn attempts were exhausted — review and resume manually.",
  verdict_routing_failed:
    'A review verdict had no session to route feedback to (e.g. an orphaned PR with no linked session) — assign a session or redispatch manually.',
  test_runner_unreachable:
    'The remote test runner never returned a result for a test run (it never pulled the run, or went silent mid-run). The run was not a verdict on the code — check the runner; does not block merge.',
  unexercised_paths:
    'Some changed paths were claimed by no test command, so they were not exercised by the passing run — does not block merge. Clears once a run covers every path.',
  base_attributable_test_excluded:
    'A failing F2 test was excluded as a confirmed base-branch break (clearing both masking guards) — does not block merge. No action needed.',
  orchestrator_mcp_connect_failed:
    "Session's orchestrator MCP server did not connect — the session cannot run test.request. Automatic in-place respawn is attempting to recover; no action needed unless it escalates.",
};

function verdictLabel(verdict: string): string {
  if (verdict === 'approved') return '✅ Approved';
  if (verdict === 'needs_changes') return '🔁 Needs changes';
  if (verdict === 'incomplete') return '❌ Incomplete';
  return verdict;
}

function planningSessionTypeLabel(sessionType: string): string {
  if (sessionType === 'groom') return 'Grooming';
  if (sessionType === 'design') return 'Design';
  if (sessionType === 'docs') return 'Docs';
  if (sessionType === 'split') return 'Split';
  return 'Ops';
}

export function TaskCard({
  task,
  selected,
  onClick,
  project,
  boardId = null,
  onMoveStaged,
}: Props) {
  const { codeSession, planningSession, pr, review } = task;
  const isMultiRepo = getProjectRepos(project).length > 1;
  const needsRepo = isMultiRepo && task.assignedRepo === null;
  const [recoveryInFlight, setRecoveryInFlight] = useState(false);
  const [showMoveDialog, setShowMoveDialog] = useState(false);
  const statusKey = task.displayStatus.replace(/_/g, '-') as string;

  // Derive implementing/reviewing pre-stages when no post-PR pipeline stage is active.
  // Post-PR stages (pr.preReviewStage) always take precedence.
  const derivedPreStage: string | null = (() => {
    if (
      !pr &&
      codeSession?.status === 'running' &&
      (codeSession.sessionType === 'standard' || !codeSession.sessionType)
    )
      return 'implementing';
    if (
      pr &&
      review?.status === 'running' &&
      (review.verdict === null || review.iterationCount > 1)
    )
      return 'reviewing';
    return null;
  })();
  const isNonCode = !task.taskType.includes('💻');
  const pauseStruct = parsePauseReason(task.pauseReason);
  const floor = deriveFloorSignOff(
    task.pauseEntries ??
      (task.pauseReason === 'baseline_escalation_floor'
        ? [{ reason: task.pauseReason, detail: task.pauseDetail }]
        : null),
  );
  const [verifyInFlight, setVerifyInFlight] = useState(false);

  const [decisionOpen, setDecisionOpen] = useState(false);
  const [decisionText, setDecisionText] = useState('');

  const handleRecover = async (e: React.SyntheticEvent) => {
    e.stopPropagation();
    if (recoveryInFlight || !project?.id) return;
    if (task.recoveryDescriptor?.action === 'send_review' && !decisionOpen) {
      setDecisionOpen(true);
      return;
    }
    setRecoveryInFlight(true);
    try {
      const isSendReview = task.recoveryDescriptor?.action === 'send_review';
      await authedFetch(
        `/api/tasks/${encodeURIComponent(task.taskId)}/recover?projectId=${encodeURIComponent(project.id)}`,
        isSendReview
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ operatorNote: decisionText }),
            }
          : { method: 'POST' },
      );
      if (isSendReview) {
        setDecisionOpen(false);
        setDecisionText('');
      }
    } catch {
      // state will be updated via WS broadcast
    } finally {
      setRecoveryInFlight(false);
    }
  };

  const manualVerificationPending =
    pauseStruct?.reason === 'manual_verification_pending';
  const manualVerificationItems: string[] = (() => {
    if (!manualVerificationPending || !task.pauseDetail) return [];
    try {
      const parsed: unknown = JSON.parse(task.pauseDetail);
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === 'string')
        : [];
    } catch {
      return [];
    }
  })();

  const handleVerifyManualItems = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (verifyInFlight || !pr) return;
    const match = pr.prUrl.match(/github\.com\/([^/]+)\/([^/]+)\/pull\//);
    if (!match) return;
    const [, owner, repoName] = match;
    setVerifyInFlight(true);
    try {
      await authedFetch(
        `/api/prs/${owner}/${repoName}/${pr.prNumber}/verify-manual-items`,
        { method: 'POST' },
      );
    } catch {
      // state will be updated via WS broadcast
    } finally {
      setVerifyInFlight(false);
    }
  };

  return (
    <div
      className={`${styles.card} ${selected ? styles.selected : ''} ${isNonCode ? styles.nonCode : ''}`}
      onClick={onClick}
      data-status={task.displayStatus}
    >
      <div className={styles.header}>
        <span className={styles.taskName}>{task.taskName}</span>
        {project?.id && <UrgentToggle task={task} projectId={project.id} />}
        <span
          className={`${styles.statusBadge} ${styles[`status-${statusKey}`] ?? ''}`}
          title={
            pauseStruct
              ? `[${pauseStruct.source}] ${PAUSE_REASON_LABELS[pauseStruct.reason] ?? pauseStruct.reason}` +
                (task.pauseDetail ? ` (${task.pauseDetail})` : '')
              : undefined
          }
          data-pause-severity={pauseStruct?.severity}
          data-pause-source={pauseStruct?.source}
        >
          {STATUS_LABELS[task.displayStatus]}
        </span>
      </div>

      {task.priority && <div className={styles.priority}>{task.priority}</div>}

      {planningSession && (
        <div className={styles.sessionRow}>
          <span
            className={`${styles.sessionStatus} ${styles.planningSessionBadge} ${styles[`session-${planningSession.status}`] ?? ''}`}
            title={`Held by ${planningSessionTypeLabel(planningSession.sessionType)} session (${planningSession.status})`}
          >
            🧭 {planningSessionTypeLabel(planningSession.sessionType)}:{' '}
            {planningSession.status}
          </span>
        </div>
      )}

      {!isNonCode && (
        <>
          {codeSession && (
            <div className={styles.sessionRow}>
              <span
                className={`${styles.sessionStatus} ${styles[`session-${codeSession.status}`] ?? ''}`}
              >
                {codeSession.status}
              </span>
              {codeSession.lastMessage && (
                <span className={styles.lastMessage}>
                  {codeSession.lastMessage}
                </span>
              )}
            </div>
          )}

          {codeSession &&
            ['running', 'needs_permission', 'retrying', 'starting'].includes(
              codeSession.status,
            ) && (
              <div className={styles.contextRow}>
                <ContextBadge
                  contextOccupancyTokens={codeSession.context_occupancy_tokens}
                  compactionCount={codeSession.compaction_count}
                  model={codeSession.model}
                />
              </div>
            )}

          {!codeSession && <span className={styles.placeholder}>—</span>}

          {pr ? (
            <div className={styles.prRow}>
              <a
                href={pr.prUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.prLink}
                onClick={(e) => e.stopPropagation()}
              >
                #{pr.prNumber}
              </a>
              <span className={styles.prState}>
                {pr.draft ? 'draft' : pr.state}
              </span>
              {pr.mergeState === 'dirty' && (
                <span
                  className={styles.conflictBadge}
                  title="PR has merge conflicts"
                >
                  ⚠ Conflict
                </span>
              )}
              {review?.verdict && (
                <span
                  className={`${styles.verdict} ${styles[`verdict-${review.verdict.replace(/_/g, '-')}`] ?? ''}`}
                >
                  {verdictLabel(review.verdict)}
                </span>
              )}
              <CIBadges
                mergeState={pr.mergeState}
                pauseReason={task.pauseReason}
                prState={pr.state}
                floorSignOff={null}
              />
              <PipelineStageBadge
                stage={pr.preReviewStage ?? derivedPreStage}
                prState={pr.state}
                compact
              />
            </div>
          ) : derivedPreStage ? (
            <div className={styles.prRow}>
              <PipelineStageBadge stage={derivedPreStage} compact />
            </div>
          ) : (
            <span className={styles.placeholder}>—</span>
          )}
        </>
      )}

      {floor && (
        <FloorSignOffDetail floor={floor} reasonLabels={PAUSE_REASON_LABELS} />
      )}

      {manualVerificationPending && (
        <div className={styles.manualVerification}>
          {manualVerificationItems.length > 0 && (
            <ul className={styles.manualVerificationList}>
              {manualVerificationItems.map((item, idx) => (
                <li key={idx}>{item}</li>
              ))}
            </ul>
          )}
          <button
            className={styles.verifyManualButton}
            disabled={verifyInFlight || !pr}
            onClick={(e) => void handleVerifyManualItems(e)}
            title="Sign off on manual verification and allow auto-merge"
          >
            ✔ Verified — allow auto-merge
          </button>
        </div>
      )}

      <div className={styles.cardFooter}>
        {task.notionUrl && (
          <a
            href={task.notionUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={styles.notionLink}
            onClick={(e) => e.stopPropagation()}
          >
            {getTaskSourceLinkLabel(project?.taskSource ?? 'notion')}
          </a>
        )}
        {(task.totalTokens?.input ?? 0) + (task.totalTokens?.output ?? 0) >
          0 && (
          <span className={styles.tokenBadge}>
            {formatTokenCount(
              (task.totalTokens?.input ?? 0) + (task.totalTokens?.output ?? 0),
            )}{' '}
            tokens
          </span>
        )}
        {needsRepo && (
          <span
            className={styles.needsRepoBadge}
            title="Assign a target repository"
          >
            ⚠ Needs repo
          </span>
        )}
        {isNonCode ? (
          <span className={styles.taskTypeLabel}>{task.taskType}</span>
        ) : (
          task.recoveryDescriptor?.available && (
            <button
              className={styles.unblockButton}
              disabled={recoveryInFlight}
              onClick={(e) => void handleRecover(e)}
              title={task.recoveryDescriptor.label}
              aria-label={`${task.recoveryDescriptor.label} ${task.taskName}`}
            >
              ↩ {task.recoveryDescriptor.label}
            </button>
          )
        )}
        {!isNonCode && decisionOpen && (
          <span onClick={(e) => e.stopPropagation()}>
            <input
              type="text"
              value={decisionText}
              placeholder="Operator decision (optional)"
              aria-label={`Operator decision for ${task.taskName}`}
              onChange={(e) => setDecisionText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleRecover(e);
              }}
            />
            <button
              className={styles.unblockButton}
              disabled={recoveryInFlight}
              onClick={(e) => void handleRecover(e)}
              aria-label={`Submit decision for ${task.taskName}`}
            >
              Send
            </button>
          </span>
        )}
        {project?.id && (
          <button
            className={styles.moveButton}
            onClick={(e) => {
              e.stopPropagation();
              setShowMoveDialog(true);
            }}
            title="Move to another milestone"
            aria-label={`Move ${task.taskName} to another milestone`}
          >
            ↗ Move
          </button>
        )}
      </div>
      {showMoveDialog && project?.id && (
        <TaskMoveDialog
          task={task}
          projectId={project.id}
          currentBoardId={boardId}
          onClose={() => setShowMoveDialog(false)}
          onStaged={(intent) => {
            onMoveStaged?.(intent);
            setShowMoveDialog(false);
          }}
        />
      )}
    </div>
  );
}
