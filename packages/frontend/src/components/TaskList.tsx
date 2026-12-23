import { useState, useEffect, useCallback, useRef } from 'react';
import type { TaskView, DisplayStatus } from '../types/taskView';
import type { ClientMessage } from '@claude-orchestrator/backend/src/ws/types';
import type { ProjectConfig } from '@claude-orchestrator/backend/src/config';
import { TaskCard } from './TaskCard';
import { CompactTaskCard } from './CompactTaskCard';
import { isEffectivelyUrgent } from '../utils/urgent';
import { BacklogCodeSection } from './BacklogCodeSection';
import { NonCodeTypeSection } from './NonCodeTypeSection';
import { StagedIntentPanel } from './StagedIntentPanel';
import type { StagedIntent } from '../api/stagedIntents';
import { opsJournalApi } from '../api/opsJournal';
import { useDispatch } from '../hooks/useDispatch';
import { projectsApi } from '../api/projects';
import {
  sortByPriority,
  sortByExecutionRank,
  codeCategory,
} from '../utils/taskSort';
import { bareTaskId } from '../utils/taskId';
import styles from './TaskList.module.css';

interface Props {
  activeProjectId: string | null;
  boardId: string | null;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  /** Task list from App — single source of truth shared with the detail pane. */
  tasks: TaskView[];
  /** True while App is loading/refreshing the task list. */
  loading: boolean;
  /** Called when tasks are optimistically moved to In Progress after dispatch. */
  onOptimisticDispatch: (taskIds: string[]) => void;
  /** Called to force a REST re-fetch (used by Sync in non-milestone views). */
  onForceRefetch?: () => Promise<void>;
  /** Incremented when tasks_ready / pr_review_complete arrive — used to clear syncing indicator. */
  reviewRefreshTrigger?: number;
  /** refreshedAt timestamp from the latest task_cache_updated event for this board — clears the Sync spinner. */
  cacheUpdatedAt?: number;
  send: (msg: ClientMessage) => boolean;
  project: ProjectConfig | null;
}

const GROUP_LABELS: Record<DisplayStatus, string> = {
  needs_attention: '⚠️ Needs Attention',
  ready_to_merge: '✅ Ready to Merge',
  auto_recovering: '🔁 Auto-Recovering',
  in_progress: '🔄 In Progress',
  in_review: '👀 In Review',
  ready: '🗂️ Ready',
  done: '✔️ Done',
  backlog: '🔲 Backlog',
  blocked: '🚫 Blocked',
  deferred: '⏭️ Deferred',
};

// Task types eligible for the Ops(N) checkbox — 🧪 Testing here means observational
// Testing, which opsLoad.ts folds into the ops worklist alongside 🔧 Operational and
// 🔎 Investigation; authoring-Testing tasks are 💻 Code and are dropped server-side by
// /ops/launch's worklist.executable filter (the frontend can't see Mode to exclude them).
const OPS_TASK_TYPES = ['🔧 Operational', '🔎 Investigation', '🧪 Testing'];

// Task types eligible for the Design(N) checkbox — Ready/In Progress 📐 Design and
// 📋 Planning tasks. Backlog tasks of these types remain groomable instead (they
// need promotion to Ready first).
const DESIGN_TASK_TYPES = ['📐 Design', '📋 Planning'];

// Task types eligible for the Docs(N) checkbox — mirrors the Design predicate's
// reasoning: Ready/In Progress 📝 Docs tasks are launchable, Backlog tasks remain
// groomable instead (they need promotion to Ready first).
const DOCS_TASK_TYPES = ['📝 Docs'];

/**
 * Reconciles a Groom(N)/Ops(N)/Design(N) launch response against the tasks the
 * operator selected, producing operator-facing messages:
 * - deferred: waiting on dependencies (unchanged from before failed[] existed).
 * - failed: the launcher attempted dispatch and it failed — names the reason
 *   (e.g. a saturated planning pool) rather than a generic "did not launch".
 * - not accounted for at all (e.g. dropped by a server-side eligibility
 *   filter before the launcher ever saw them) — falls back to a generic
 *   "not executable" message, since the API has no reason to report here.
 */
function formatLaunchMessages(
  selectedIds: string[],
  result: {
    launched: string[];
    deferred: string[];
    failed?: { taskId: string; reason: string }[];
  },
  notExecutableLabel: string,
): string | null {
  const launchedIds = new Set(result.launched.map(bareTaskId));
  const deferredIds = new Set(result.deferred.map(bareTaskId));
  const failed = result.failed ?? [];
  const failedIds = new Set(failed.map((f) => bareTaskId(f.taskId)));
  const deferred = selectedIds.filter((id) => deferredIds.has(bareTaskId(id)));
  const notAccountedFor = selectedIds.filter(
    (id) =>
      !launchedIds.has(bareTaskId(id)) &&
      !deferredIds.has(bareTaskId(id)) &&
      !failedIds.has(bareTaskId(id)),
  );

  const messages: string[] = [];
  if (deferred.length > 0) {
    messages.push(
      `${deferred.length} selected task${deferred.length === 1 ? '' : 's'} waiting on dependencies — will launch when unblocked: ${deferred.join(', ')}`,
    );
  }
  if (failed.length > 0) {
    const details = failed.map((f) => `${f.taskId} (${f.reason})`).join(', ');
    messages.push(
      `${failed.length} selected task${failed.length === 1 ? '' : 's'} failed to launch: ${details}`,
    );
  }
  if (notAccountedFor.length > 0) {
    messages.push(
      `${notAccountedFor.length} selected task${notAccountedFor.length === 1 ? '' : 's'} did not launch (${notExecutableLabel}): ${notAccountedFor.join(', ')}`,
    );
  }
  return messages.length > 0 ? messages.join(' ') : null;
}

/** Group tasks by wave number, returning a map of wave → sorted tasks. */
function groupByWave(tasks: TaskView[]): Map<number, TaskView[]> {
  const map = new Map<number, TaskView[]>();
  for (const task of tasks) {
    const wave = task.wave ?? 1;
    if (!map.has(wave)) map.set(wave, []);
    map.get(wave)!.push(task);
  }
  for (const [wave, waveTasks] of map) {
    map.set(wave, sortByExecutionRank(waveTasks));
  }
  return map;
}

/** Compact wave-grouped section for Ready tasks with Select All / Launch controls. */
function ReadySection({
  tasks,
  onSelectTask,
  send,
  project,
  isExpanded,
  onToggleCollapse,
  onOptimisticDispatch,
  projectId,
}: {
  projectId: string | null;
  tasks: TaskView[];
  onSelectTask: (taskId: string) => void;
  send: (msg: ClientMessage) => boolean;
  project: ProjectConfig | null;
  isExpanded: boolean;
  onToggleCollapse: () => void;
  onOptimisticDispatch: (taskIds: string[]) => void;
}) {
  const dispatch = useDispatch(send, project);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  // Wave 2+ start collapsed by default; wave 1 starts expanded
  const [collapsedWaves, setCollapsedWaves] = useState<Set<number>>(() => {
    const initialMap = groupByWave(tasks);
    return new Set(Array.from(initialMap.keys()).filter((w) => w > 1));
  });

  const wave1CodeTasks = tasks.filter(
    (t) => (t.wave ?? 1) === 1 && !t.blocked && t.displayStatus === 'ready',
  );
  const totalCount = tasks.length;
  const waveMap = groupByWave(tasks);
  const waveNumbers = Array.from(waveMap.keys()).sort((a, b) => a - b);

  function toggleCheck(taskId: string, checked: boolean) {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(taskId);
      else next.delete(taskId);
      return next;
    });
  }

  function handleSelectAll() {
    setCheckedIds(new Set(wave1CodeTasks.map((t) => t.taskId)));
  }

  function handleLaunch() {
    const toDispatch = wave1CodeTasks
      .filter((t) => checkedIds.has(t.taskId))
      .map((t) => ({
        notionUrl: t.notionUrl,
        taskId: t.taskId,
        taskType: t.taskType,
        taskName: t.taskName,
      }));
    if (toDispatch.length === 0) return;
    dispatch(toDispatch);
    if (project) {
      onOptimisticDispatch(
        wave1CodeTasks
          .filter((t) => checkedIds.has(t.taskId))
          .map((t) => t.taskId),
      );
    }
    setCheckedIds(new Set());
  }

  function toggleWaveCollapse(wave: number) {
    setCollapsedWaves((prev) => {
      const next = new Set(prev);
      if (next.has(wave)) next.delete(wave);
      else next.add(wave);
      return next;
    });
  }

  const checkedCount = wave1CodeTasks.filter((t) =>
    checkedIds.has(t.taskId),
  ).length;

  return (
    <div
      className={styles.group}
      data-status="ready"
      data-testid="ready-section"
    >
      <div
        className={`${styles.groupHeader} ${styles.groupHeaderToggle}`}
        onClick={onToggleCollapse}
        role="button"
        aria-expanded={isExpanded}
        data-testid="group-header-ready"
      >
        <span className={styles.toggle} aria-hidden="true">
          {isExpanded ? '▼' : '▶'}
        </span>
        <span className={styles.groupLabel}>{GROUP_LABELS.ready}</span>
        <span className={styles.groupCount}>{totalCount}</span>
        <div
          className={styles.launchControls}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            className={styles.selectAllBtn}
            onClick={handleSelectAll}
            disabled={wave1CodeTasks.length === 0}
            data-testid="select-all-btn"
          >
            Select All
          </button>
          <button
            className={styles.launchBtn}
            onClick={handleLaunch}
            disabled={checkedCount === 0}
            data-testid="launch-btn"
          >
            Launch ({checkedCount})
          </button>
        </div>
      </div>

      {isExpanded && (
        <div className={styles.groupCards}>
          {waveNumbers.map((wave) => {
            const waveTasks = waveMap.get(wave)!;
            const isCollapsed = collapsedWaves.has(wave);
            const isWaveExpanded = !isCollapsed;

            return (
              <div
                key={wave}
                className={styles.waveGroup}
                data-testid={`wave-group-${wave}`}
              >
                <div
                  className={styles.waveHeader}
                  onClick={() => toggleWaveCollapse(wave)}
                  role="button"
                  aria-expanded={isWaveExpanded}
                  data-testid={`wave-header-${wave}`}
                >
                  <span className={styles.waveLabel}>
                    Wave {wave} ({waveTasks.length})
                  </span>
                  <span className={styles.waveToggle} aria-hidden="true">
                    {isWaveExpanded ? '▾' : '▸'}
                  </span>
                </div>

                {isWaveExpanded &&
                  waveTasks.map((task) => (
                    <CompactTaskCard
                      key={task.taskId}
                      task={task}
                      showCheckbox={
                        wave === 1 &&
                        !task.blocked &&
                        task.displayStatus === 'ready' &&
                        task.taskType.includes('💻')
                      }
                      checked={checkedIds.has(task.taskId)}
                      onCheckChange={toggleCheck}
                      onClick={() => onSelectTask(task.taskId)}
                      projectId={projectId}
                    />
                  ))}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function TaskList({
  activeProjectId,
  boardId,
  selectedTaskId,
  onSelectTask,
  tasks,
  loading,
  onOptimisticDispatch,
  onForceRefetch,
  reviewRefreshTrigger,
  cacheUpdatedAt,
  send,
  project,
}: Props) {
  const [syncing, setSyncing] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(
    new Set(['done', 'backlog']),
  );
  const [groomCheckedIds, setGroomCheckedIds] = useState<Set<string>>(
    new Set(),
  );
  const [groomLoading, setGroomLoading] = useState(false);
  const [groomError, setGroomError] = useState<string | null>(null);
  // Ops(N): launches one individual, dependency-ordered session per selected
  // task (mirrors the manual-UI launch path).
  const [opsLoading, setOpsLoading] = useState(false);
  const [opsError, setOpsError] = useState<string | null>(null);
  const [opsCheckedIds, setOpsCheckedIds] = useState<Set<string>>(new Set());
  // Design(N): mirrors Ops(N) — launches one individual design/planning session
  // per selected task via the same unified planning-launch route.
  const [designLoading, setDesignLoading] = useState(false);
  const [designError, setDesignError] = useState<string | null>(null);
  const [designCheckedIds, setDesignCheckedIds] = useState<Set<string>>(
    new Set(),
  );
  // Docs(N): mirrors Design(N) — launches one individual docs session per
  // selected task via the same unified planning-launch route.
  const [docsLoading, setDocsLoading] = useState(false);
  const [docsError, setDocsError] = useState<string | null>(null);
  const [docsCheckedIds, setDocsCheckedIds] = useState<Set<string>>(new Set());
  // Cross-milestone move: the shared staged-intent display renders whichever
  // task.move intent was most recently staged from a TaskCard on this board.
  const [moveIntent, setMoveIntent] = useState<StagedIntent | null>(null);

  // Reset the shared staged-intent display when the active milestone/project
  // changes so a stale intent from the previous board never carries over.
  useEffect(() => {
    setGroomError(null);
    setOpsError(null);
    setOpsCheckedIds(new Set());
    setDesignError(null);
    setDesignCheckedIds(new Set());
    setDocsError(null);
    setDocsCheckedIds(new Set());
    setMoveIntent(null);
  }, [activeProjectId, boardId]);

  const toggleGroup = useCallback((status: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      return next;
    });
  }, []);

  const NON_MILESTONE_BOARD_ID = '__non_milestone__';
  const isNonMilestoneView = boardId === NON_MILESTONE_BOARD_ID;

  // True while a user-initiated Sync is waiting for the tasks_ready → fetch cycle to complete.
  const syncPendingRef = useRef(false);

  // Clear syncing when tasks_ready arrives (the data refresh itself is handled by App.tsx).
  useEffect(() => {
    if (!reviewRefreshTrigger) return;
    if (!syncPendingRef.current) return;
    syncPendingRef.current = false;
    if (syncTimeoutRef.current) {
      clearTimeout(syncTimeoutRef.current);
      syncTimeoutRef.current = null;
    }
    setSyncing(false);
  }, [reviewRefreshTrigger]);

  // Clear syncing when task_cache_updated fires for this board (Sync button flow).
  useEffect(() => {
    if (!cacheUpdatedAt) return;
    if (!syncPendingRef.current) return;
    syncPendingRef.current = false;
    if (syncTimeoutRef.current) {
      clearTimeout(syncTimeoutRef.current);
      // eslint-disable-next-line react-hooks/immutability -- Reason: deliberate ref mutation — syncTimeoutRef holds a timeout handle for bookkeeping, not a rendered value; clearing it imperatively is correct
      syncTimeoutRef.current = null;
    }
    setSyncing(false);
  }, [cacheUpdatedAt]);

  const handleOptimisticDispatch = useCallback(
    (taskIds: string[]) => {
      onOptimisticDispatch(taskIds);
    },
    [onOptimisticDispatch],
  );

  const syncTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Send WS fetch_tasks with skipCache=true and wait for the tasks_ready response before
  // reading from the REST endpoint. App.tsx handles the actual REST fetch via its effect.
  const handleSync = useCallback(() => {
    if (!activeProjectId || syncing) return;
    setSyncing(true);
    syncPendingRef.current = true;
    if (!boardId || isNonMilestoneView) {
      // Non-milestone view: delegate re-fetch to App.tsx via callback.
      if (onForceRefetch) {
        void onForceRefetch().finally(() => {
          syncPendingRef.current = false;
          setSyncing(false);
        });
      } else {
        syncPendingRef.current = false;
        setSyncing(false);
      }
      return;
    }
    const sent = send({
      type: 'fetch_tasks',
      projectId: activeProjectId,
      milestoneId: boardId,
      skipCache: true,
    });
    if (!sent) {
      // WS not open — clear immediately so the button doesn't stay stuck
      syncPendingRef.current = false;
      setSyncing(false);
      return;
    }
    // Safety timeout: clear syncing if no tasks_ready arrives within 5 seconds
    if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
    // eslint-disable-next-line react-hooks/immutability -- Reason: deliberate ref mutation — syncTimeoutRef holds a timeout handle for bookkeeping; assigning it imperatively is the correct pattern
    syncTimeoutRef.current = setTimeout(() => {
      syncTimeoutRef.current = null;
      if (syncPendingRef.current) {
        syncPendingRef.current = false;
        setSyncing(false);
      }
    }, 5000);
  }, [
    activeProjectId,
    boardId,
    isNonMilestoneView,
    syncing,
    send,
    onForceRefetch,
  ]);

  const mergeReadyCount = tasks.filter(
    (t) =>
      t.pr !== null &&
      t.pr.state === 'open' &&
      t.review !== null &&
      t.review.verdict === 'approved' &&
      t.pauseReason === null &&
      t.pr.mergeState === 'clean',
  ).length;

  const handleMergeReady = useCallback(() => {
    if (!activeProjectId || !boardId) return;
    if (
      !window.confirm(
        `Merge ${mergeReadyCount} ready PR${mergeReadyCount === 1 ? '' : 's'}?`,
      )
    )
      return;
    void projectsApi.mergeReady(activeProjectId, boardId);
  }, [activeProjectId, boardId, mergeReadyCount]);

  const syncButton = (
    <div className={styles.listHeader}>
      {mergeReadyCount > 0 && (
        <button
          className={styles.mergeReadyBtn}
          onClick={handleMergeReady}
          data-testid="merge-ready-btn"
        >
          Merge Ready ({mergeReadyCount})
        </button>
      )}
      <button
        className={`${styles.syncBtn}${syncing ? ` ${styles.syncBtnLoading}` : ''}`}
        onClick={handleSync}
        disabled={syncing || !activeProjectId}
        aria-busy={syncing}
        title="Sync tasks from Notion"
        data-testid="sync-btn"
      >
        <span className={styles.syncIcon} aria-hidden="true">
          ↻
        </span>
        {syncing ? 'Syncing…' : 'Sync'}
      </button>
    </div>
  );

  if (loading) {
    return (
      <div className={styles.taskListContainer}>
        {syncButton}
        <div className={styles.loading} data-testid="task-list-loading">
          <span className={styles.loadingSpinner} aria-hidden="true" />
          <span>Loading tasks…</span>
        </div>
      </div>
    );
  }

  if (tasks.length === 0) {
    return (
      <div className={styles.taskListContainer}>
        {syncButton}
        <div className={styles.empty} data-testid="task-list-empty">
          No active tasks found.
        </div>
      </div>
    );
  }

  const codeTasks = tasks.filter((t) => t.taskType.includes('💻'));
  const nonCodeTasks = tasks.filter((t) => !t.taskType.includes('💻'));

  const codeDoneTasks = codeTasks.filter((t) => codeCategory(t) === 'done');
  const nonCodeDoneTasks = nonCodeTasks.filter(
    (t) => t.displayStatus === 'done',
  );
  const doneCount = codeDoneTasks.length + nonCodeDoneTasks.length;

  const codeNotDone = codeTasks.filter((t) => codeCategory(t) !== 'done');
  const nonCodeNotDone = nonCodeTasks.filter((t) => t.displayStatus !== 'done');

  const readyCodeTasks = codeNotDone.filter((t) => codeCategory(t) === 'ready');
  const needsAttentionCodeTasks = sortByExecutionRank(
    codeNotDone.filter((t) => codeCategory(t) === 'needs_attention'),
  );
  const inProgressCodeTasks = sortByExecutionRank(
    codeNotDone.filter((t) => codeCategory(t) === 'in_progress'),
  );
  const backlogCodeTasks = codeNotDone.filter(
    (t) => codeCategory(t) === 'backlog',
  );
  const backlogNonCodeTasks = nonCodeNotDone.filter(
    (t) => t.displayStatus === 'backlog',
  );
  const groomableTasks = [...backlogCodeTasks, ...backlogNonCodeTasks].filter(
    (t) => t.displayStatus === 'backlog' && !t.groomDepBlocked,
  );
  const groomSelectedCount = groomableTasks.filter((t) =>
    groomCheckedIds.has(t.taskId),
  ).length;

  function toggleGroomCheck(taskId: string, checked: boolean) {
    setGroomCheckedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(taskId);
      else next.delete(taskId);
      return next;
    });
  }

  function handleGroomSelectAll() {
    setGroomCheckedIds(new Set(groomableTasks.map((t) => t.taskId)));
  }

  // Launches one individual grooming session per selected Backlog task via the
  // unified planning-launch route, mirroring handleOpsLaunch.
  async function handleGroomLaunch() {
    const selectedIds = groomableTasks
      .filter((t) => groomCheckedIds.has(t.taskId))
      .map((t) => t.taskId);
    if (!activeProjectId || !boardId || selectedIds.length === 0) return;
    setGroomLoading(true);
    setGroomError(null);
    try {
      const result = await opsJournalApi.launch(
        'groom',
        activeProjectId,
        boardId,
        selectedIds,
      );
      setGroomError(formatLaunchMessages(selectedIds, result, 'not groomable'));
      setGroomCheckedIds(new Set());
    } catch (err) {
      setGroomError(
        err instanceof Error
          ? err.message
          : 'Failed to launch grooming sessions',
      );
    } finally {
      setGroomLoading(false);
    }
  }

  // A dep-blocked ops task (its dependency isn't ✅ Done + deployed, per the
  // backend's opsLoad.ts classification) would otherwise render a selectable
  // checkbox here, get selected, and then be silently dropped by
  // /ops/launch's worklist.executable filter. Surface it as disabled +
  // reasoned instead — see opsDepBlocked/opsDepBlockedReason on TaskView.
  function isOpsDepBlocked(t: TaskView): boolean {
    return (
      OPS_TASK_TYPES.includes(t.taskType) &&
      (t.displayStatus === 'ready' || t.displayStatus === 'in_progress') &&
      !!t.opsDepBlocked
    );
  }

  // Ops(N) checkbox eligibility: mirrors the backend's executable predicate
  // (opsLoad.ts) — only 🗂️ Ready / 🔄 In Progress 🔧/🔎/observational-🧪 tasks are
  // launchable. Type-based only — the frontend can't see Mode, so an
  // authoring-Testing task also renders a checkbox here; /ops/launch drops it
  // server-side and handleOpsLaunch surfaces the gap via the launched[]
  // reconciliation below. Backlog ops-type tasks fall through to the Groom
  // checkbox instead (see groomableTasks above).
  function isOpsEligible(t: TaskView): boolean {
    return (
      OPS_TASK_TYPES.includes(t.taskType) &&
      (t.displayStatus === 'ready' || t.displayStatus === 'in_progress') &&
      !isOpsDepBlocked(t)
    );
  }
  const opsEligibleTasks = tasks.filter(isOpsEligible);
  const opsSelectedCount = opsEligibleTasks.filter((t) =>
    opsCheckedIds.has(t.taskId),
  ).length;

  function toggleOpsCheck(taskId: string, checked: boolean) {
    setOpsCheckedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(taskId);
      else next.delete(taskId);
      return next;
    });
  }

  function handleOpsSelectAll() {
    setOpsCheckedIds(new Set(opsEligibleTasks.map((t) => t.taskId)));
  }

  function handleOpsClearSelection() {
    setOpsCheckedIds(new Set());
  }

  // Launches one individual, dependency-ordered session per checked, ops-eligible
  // task via the backend ops launcher, then reads back the ops_journal rows to
  // render in the shared StagedIntentPanel. Launched sessions themselves render
  // on the right panel like any other session.
  async function handleOpsLaunch() {
    const selectedIds = opsEligibleTasks
      .filter((t) => opsCheckedIds.has(t.taskId))
      .map((t) => t.taskId);
    if (!activeProjectId || !boardId || selectedIds.length === 0) return;
    setOpsLoading(true);
    setOpsError(null);
    try {
      const result = await opsJournalApi.launch(
        'ops',
        activeProjectId,
        boardId,
        selectedIds,
      );
      setOpsError(
        formatLaunchMessages(selectedIds, result, 'not ops-executable'),
      );
      setOpsCheckedIds(new Set());
    } catch (err) {
      setOpsError(
        err instanceof Error ? err.message : 'Failed to launch ops sessions',
      );
    } finally {
      setOpsLoading(false);
    }
  }

  // Design(N) checkbox eligibility: Ready/In Progress 📐 Design and 📋 Planning
  // tasks. Backlog tasks of these types fall through to the Groom checkbox
  // instead (see groomableTasks above).
  function isDesignEligible(t: TaskView): boolean {
    return (
      DESIGN_TASK_TYPES.includes(t.taskType) &&
      (t.displayStatus === 'ready' || t.displayStatus === 'in_progress')
    );
  }
  const designEligibleTasks = tasks.filter(isDesignEligible);
  const designSelectedCount = designEligibleTasks.filter((t) =>
    designCheckedIds.has(t.taskId),
  ).length;

  function toggleDesignCheck(taskId: string, checked: boolean) {
    setDesignCheckedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(taskId);
      else next.delete(taskId);
      return next;
    });
  }

  function handleDesignSelectAll() {
    setDesignCheckedIds(new Set(designEligibleTasks.map((t) => t.taskId)));
  }

  function handleDesignClearSelection() {
    setDesignCheckedIds(new Set());
  }

  // Docs(N) checkbox eligibility: Ready/In Progress 📝 Docs tasks — mirrors the
  // Design predicate's reasoning. Backlog tasks fall through to the Groom
  // checkbox instead (see groomableTasks above).
  function isDocsEligible(t: TaskView): boolean {
    return (
      DOCS_TASK_TYPES.includes(t.taskType) &&
      (t.displayStatus === 'ready' || t.displayStatus === 'in_progress')
    );
  }
  const docsEligibleTasks = tasks.filter(isDocsEligible);
  const docsSelectedCount = docsEligibleTasks.filter((t) =>
    docsCheckedIds.has(t.taskId),
  ).length;

  function toggleDocsCheck(taskId: string, checked: boolean) {
    setDocsCheckedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(taskId);
      else next.delete(taskId);
      return next;
    });
  }

  function handleDocsSelectAll() {
    setDocsCheckedIds(new Set(docsEligibleTasks.map((t) => t.taskId)));
  }

  function handleDocsClearSelection() {
    setDocsCheckedIds(new Set());
  }

  // Launches one individual docs session per checked, docs-eligible task via
  // the unified planning-launch route, mirroring handleDesignLaunch.
  async function handleDocsLaunch() {
    const selectedIds = docsEligibleTasks
      .filter((t) => docsCheckedIds.has(t.taskId))
      .map((t) => t.taskId);
    if (!activeProjectId || !boardId || selectedIds.length === 0) return;
    setDocsLoading(true);
    setDocsError(null);
    try {
      const result = await opsJournalApi.launch(
        'docs',
        activeProjectId,
        boardId,
        selectedIds,
      );
      setDocsError(
        formatLaunchMessages(selectedIds, result, 'not docs-executable'),
      );
      setDocsCheckedIds(new Set());
    } catch (err) {
      setDocsError(
        err instanceof Error ? err.message : 'Failed to launch docs sessions',
      );
    } finally {
      setDocsLoading(false);
    }
  }

  // Shared Select All / Clear for the NON-CODE panel — selects each eligible
  // task into its own bucket (Ops/Design/Docs types never overlap, so there's
  // no precedence to resolve here); the launch buttons stay separate.
  function handleNonCodeSelectAll() {
    handleOpsSelectAll();
    handleDesignSelectAll();
    handleDocsSelectAll();
  }

  function handleNonCodeClearSelection() {
    handleOpsClearSelection();
    handleDesignClearSelection();
    handleDocsClearSelection();
  }

  // Launches one individual design/planning session per checked, design-eligible
  // task via the unified planning-launch route, mirroring handleOpsLaunch.
  async function handleDesignLaunch() {
    const selectedIds = designEligibleTasks
      .filter((t) => designCheckedIds.has(t.taskId))
      .map((t) => t.taskId);
    if (!activeProjectId || !boardId || selectedIds.length === 0) return;
    setDesignLoading(true);
    setDesignError(null);
    try {
      const result = await opsJournalApi.launch(
        'design',
        activeProjectId,
        boardId,
        selectedIds,
      );
      setDesignError(
        formatLaunchMessages(selectedIds, result, 'not design-executable'),
      );
      setDesignCheckedIds(new Set());
    } catch (err) {
      setDesignError(
        err instanceof Error ? err.message : 'Failed to launch design sessions',
      );
    } finally {
      setDesignLoading(false);
    }
  }

  const urgentEffectiveCount = codeNotDone.filter(isEffectivelyUrgent).length;
  const urgentDirectCount = codeNotDone.filter((t) => t.urgent).length;

  return (
    <div className={styles.taskListContainer}>
      {syncButton}
      <div className={styles.taskList} data-testid="task-list">
        {/* 💻 Code */}
        {urgentEffectiveCount > 0 && (
          <div className={styles.urgentCounter} data-testid="urgent-counter">
            🚨 {urgentEffectiveCount} urgent ({urgentDirectCount} flagged)
          </div>
        )}
        {inProgressCodeTasks.length > 0 && (
          <div className={styles.group} data-status="in_progress">
            <div
              className={`${styles.groupHeader} ${styles.groupHeaderToggle}`}
              onClick={() => toggleGroup('in_progress')}
              role="button"
              aria-expanded={!collapsed.has('in_progress')}
              data-testid="group-header-in_progress"
            >
              <span className={styles.groupLabel}>
                {GROUP_LABELS.in_progress}
              </span>
              <span className={styles.groupCount}>
                {inProgressCodeTasks.length}
              </span>
              <span className={styles.toggle} aria-hidden="true">
                {!collapsed.has('in_progress') ? '▼' : '▶'}
              </span>
            </div>

            {!collapsed.has('in_progress') && (
              <div className={styles.groupCards}>
                {inProgressCodeTasks.map((task) => (
                  <TaskCard
                    key={task.taskId}
                    task={task}
                    selected={task.taskId === selectedTaskId}
                    onClick={() => onSelectTask(task.taskId)}
                    send={send}
                    project={project}
                    boardId={boardId}
                    onMoveStaged={setMoveIntent}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {needsAttentionCodeTasks.length > 0 && (
          <div className={styles.group} data-status="needs_attention">
            <div
              className={`${styles.groupHeader} ${styles.groupHeaderToggle}`}
              onClick={() => toggleGroup('needs_attention')}
              role="button"
              aria-expanded={!collapsed.has('needs_attention')}
              data-testid="group-header-needs_attention"
            >
              <span className={styles.groupLabel}>
                {GROUP_LABELS.needs_attention}
              </span>
              <span className={styles.groupCount}>
                {needsAttentionCodeTasks.length}
              </span>
              <span className={styles.toggle} aria-hidden="true">
                {!collapsed.has('needs_attention') ? '▼' : '▶'}
              </span>
            </div>

            {!collapsed.has('needs_attention') && (
              <div className={styles.groupCards}>
                {needsAttentionCodeTasks.map((task) => (
                  <TaskCard
                    key={task.taskId}
                    task={task}
                    selected={task.taskId === selectedTaskId}
                    onClick={() => onSelectTask(task.taskId)}
                    send={send}
                    project={project}
                    boardId={boardId}
                    onMoveStaged={setMoveIntent}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {readyCodeTasks.length > 0 && (
          <ReadySection
            key="ready"
            tasks={readyCodeTasks}
            projectId={activeProjectId}
            onSelectTask={onSelectTask}
            send={send}
            project={project}
            isExpanded={!collapsed.has('ready')}
            onToggleCollapse={() => toggleGroup('ready')}
            onOptimisticDispatch={handleOptimisticDispatch}
          />
        )}

        {/* Groom launcher — spans both Code and non-Code Backlog sections, so it
            must render at this shared scope rather than inside either section. */}
        {groomableTasks.length > 0 && (
          <div
            className={`${styles.groupHeader} ${styles.groomLauncher}`}
            data-testid="groom-launcher"
          >
            <span className={styles.groupLabel}>🌱 Groom</span>
            <span className={styles.groupCount}>{groomableTasks.length}</span>
            <div className={styles.launchControls}>
              <button
                className={styles.selectAllBtn}
                onClick={handleGroomSelectAll}
                disabled={groomLoading}
                data-testid="groom-select-all-btn"
              >
                Select All
              </button>
              <button
                className={styles.groomBtn}
                onClick={() => void handleGroomLaunch()}
                disabled={groomSelectedCount === 0 || groomLoading}
                data-testid="groom-btn"
              >
                {groomLoading ? 'Loading…' : `Groom (${groomSelectedCount})`}
              </button>
            </div>
          </div>
        )}
        {groomError && (
          <div className={styles.error} data-testid="groom-error">
            {groomError}
          </div>
        )}

        {/* 🔲 Backlog — Code */}
        <BacklogCodeSection
          tasks={backlogCodeTasks}
          isExpanded={!collapsed.has('backlog')}
          onToggleCollapse={() => toggleGroup('backlog')}
          onSelectTask={onSelectTask}
          groomCheckedIds={groomCheckedIds}
          onGroomCheckChange={toggleGroomCheck}
        />

        {/* 📋 Non-code, by type */}
        {nonCodeNotDone.length > 0 && (
          <div
            className={`${styles.group} ${styles.nonCodeGroup}`}
            data-testid="non-code-section"
          >
            <div className={styles.sectionHeading}>
              <span className={styles.groupLabel}>📋 Non-code</span>
              <span className={styles.groupCount}>{nonCodeNotDone.length}</span>
              {(opsEligibleTasks.length > 0 ||
                designEligibleTasks.length > 0 ||
                docsEligibleTasks.length > 0) && (
                <div className={styles.launchControls}>
                  <button
                    className={styles.selectAllBtn}
                    onClick={handleNonCodeSelectAll}
                    disabled={opsLoading || designLoading || docsLoading}
                    data-testid="non-code-select-all-btn"
                  >
                    Select All
                  </button>
                  <button
                    className={styles.selectAllBtn}
                    onClick={handleNonCodeClearSelection}
                    disabled={
                      opsLoading ||
                      designLoading ||
                      docsLoading ||
                      (opsSelectedCount === 0 &&
                        designSelectedCount === 0 &&
                        docsSelectedCount === 0)
                    }
                    data-testid="non-code-clear-btn"
                  >
                    Clear
                  </button>
                  {opsEligibleTasks.length > 0 && (
                    <button
                      className={styles.opsBtn}
                      onClick={() => void handleOpsLaunch()}
                      disabled={
                        opsLoading || !boardId || opsSelectedCount === 0
                      }
                      data-testid="ops-btn"
                    >
                      {opsLoading ? 'Loading…' : `Ops (${opsSelectedCount})`}
                    </button>
                  )}
                  {designEligibleTasks.length > 0 && (
                    <button
                      className={styles.opsBtn}
                      onClick={() => void handleDesignLaunch()}
                      disabled={
                        designLoading || !boardId || designSelectedCount === 0
                      }
                      data-testid="design-btn"
                    >
                      {designLoading
                        ? 'Loading…'
                        : `Design (${designSelectedCount})`}
                    </button>
                  )}
                  {docsEligibleTasks.length > 0 && (
                    <button
                      className={styles.opsBtn}
                      onClick={() => void handleDocsLaunch()}
                      disabled={
                        docsLoading || !boardId || docsSelectedCount === 0
                      }
                      data-testid="docs-btn"
                    >
                      {docsLoading ? 'Loading…' : `Docs (${docsSelectedCount})`}
                    </button>
                  )}
                </div>
              )}
            </div>
            {opsError && (
              <div className={styles.error} data-testid="ops-error">
                {opsError}
              </div>
            )}
            {designError && (
              <div className={styles.error} data-testid="design-error">
                {designError}
              </div>
            )}
            {docsError && (
              <div className={styles.error} data-testid="docs-error">
                {docsError}
              </div>
            )}
            <NonCodeTypeSection
              tasks={nonCodeNotDone}
              onSelectTask={onSelectTask}
              groomCheckedIds={groomCheckedIds}
              onGroomCheckChange={toggleGroomCheck}
              opsCheckedIds={opsCheckedIds}
              onOpsCheckChange={toggleOpsCheck}
              isOpsEligible={isOpsEligible}
              isOpsDepBlocked={isOpsDepBlocked}
              designCheckedIds={designCheckedIds}
              onDesignCheckChange={toggleDesignCheck}
              isDesignEligible={isDesignEligible}
              docsCheckedIds={docsCheckedIds}
              onDocsCheckChange={toggleDocsCheck}
              isDocsEligible={isDocsEligible}
            />
          </div>
        )}

        {moveIntent && (
          <div className={styles.opsPlaceholderPanel} data-testid="move-panel">
            <StagedIntentPanel
              intent={moveIntent}
              onApplied={() => {
                setMoveIntent(null);
                // A move touches two milestones' task_cache rows server-side;
                // the WS task_cache_updated broadcast alone won't repaint this
                // view unless it happens to be one of the affected boards, so
                // force the same re-fetch path the Sync button uses.
                void onForceRefetch?.();
              }}
              onRejected={() => setMoveIntent(null)}
              onDismiss={() => setMoveIntent(null)}
            />
          </div>
        )}

        {/* ✅ Done — all Types, collapsed by default */}
        {doneCount > 0 && (
          <div
            className={styles.group}
            data-status="done"
            data-testid="done-section"
          >
            <div
              className={`${styles.groupHeader} ${styles.groupHeaderToggle}`}
              onClick={() => toggleGroup('done')}
              role="button"
              aria-expanded={!collapsed.has('done')}
              data-testid="group-header-done"
            >
              <span className={styles.toggle} aria-hidden="true">
                {!collapsed.has('done') ? '▼' : '▶'}
              </span>
              <span className={styles.groupLabel}>{GROUP_LABELS.done}</span>
              <span className={styles.groupCount}>{doneCount}</span>
            </div>
            {!collapsed.has('done') && (
              <div className={styles.groupCards}>
                {sortByPriority(codeDoneTasks).map((task) => (
                  <TaskCard
                    key={task.taskId}
                    task={task}
                    selected={task.taskId === selectedTaskId}
                    onClick={() => onSelectTask(task.taskId)}
                    send={send}
                    project={project}
                  />
                ))}
                {sortByPriority(nonCodeDoneTasks).map((task) => (
                  <CompactTaskCard
                    key={task.taskId}
                    task={task}
                    showCheckbox={false}
                    checked={false}
                    onCheckChange={() => {}}
                    onClick={() => onSelectTask(task.taskId)}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
