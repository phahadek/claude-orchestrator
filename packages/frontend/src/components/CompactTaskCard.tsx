import type { TaskView } from '../types/taskView';
import { STATUS_EMOJI } from '../utils/taskSort';
import { recoverTask } from '../utils/recoverTask';
import { UrgentToggle } from './UrgentToggle';
import styles from './CompactTaskCard.module.css';

interface Props {
  task: TaskView;
  /** Show checkbox (Wave 1 code tasks only). */
  showCheckbox: boolean;
  checked: boolean;
  onCheckChange: (taskId: string, checked: boolean) => void;
  onClick: () => void;
  /** Show a status emoji badge — used where rows mix multiple statuses (e.g. non-code type cards). */
  showStatus?: boolean;
  /** Reason shown below the row (e.g. a dep-blocked ops task), e.g. "waiting on <dep>". No checkbox is rendered when set. */
  blockedReason?: string | null;
  /** Project id for the urgent siren toggle; the toggle is hidden when absent. */
  projectId?: string | null;
}

const PRIORITY_ICONS: Record<NonNullable<TaskView['priorityLevel']>, string> = {
  critical: '🔴',
  high: '🟠',
  medium: '🟡',
  low: '🟢',
};

function planningSessionTypeLabel(sessionType: string): string {
  if (sessionType === 'groom') return 'Grooming';
  if (sessionType === 'design') return 'Design';
  if (sessionType === 'docs') return 'Docs';
  if (sessionType === 'split') return 'Split';
  return 'Ops';
}

export function CompactTaskCard({
  task,
  showCheckbox,
  checked,
  onCheckChange,
  onClick,
  showStatus = false,
  blockedReason = null,
  projectId = null,
}: Props) {
  const priorityIcon = task.priorityLevel
    ? PRIORITY_ICONS[task.priorityLevel]
    : '';
  const isBlocked = task.blocked;
  const notLaunchable =
    task.displayStatus !== 'ready' && !!(task.pauseDetail ?? task.pauseReason);
  const recovery = task.recoveryDescriptor;
  const canRecover =
    !!projectId && !!recovery?.available && recovery.action !== 'send_review';
  const statusLabel = task.displayStatus
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');

  return (
    <div
      className={`${styles.row}${isBlocked ? ` ${styles.blocked}` : ''}`}
      data-status={task.displayStatus}
      data-testid="compact-task-card"
    >
      <div
        className={styles.main}
        onClick={onClick}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') onClick();
        }}
      >
        {showCheckbox ? (
          <input
            type="checkbox"
            className={styles.checkbox}
            checked={checked}
            onChange={(e) => {
              e.stopPropagation();
              onCheckChange(task.taskId, e.target.checked);
            }}
            onClick={(e) => e.stopPropagation()}
            aria-label={`Select ${task.taskName}`}
          />
        ) : (
          <span className={styles.checkboxPlaceholder} aria-hidden="true" />
        )}

        <span className={styles.priorityDot} aria-label={task.priority}>
          {priorityIcon}
        </span>
        <span className={styles.typeIcon} aria-hidden="true">
          {task.taskType.split(' ')[0]}
        </span>
        <span className={styles.taskName}>{task.taskName}</span>

        {notLaunchable && !showStatus && (
          <span aria-label={task.displayStatus}>
            {STATUS_EMOJI[task.displayStatus]}
          </span>
        )}

        {task.planningSession && (
          <span
            className={styles.planningIcon}
            data-testid="compact-planning-icon"
            title={`Held by ${planningSessionTypeLabel(task.planningSession.sessionType)} session (${task.planningSession.status})`}
          >
            🧭
          </span>
        )}

        {projectId && <UrgentToggle task={task} projectId={projectId} />}

        {showStatus && (
          <span
            className={styles.statusIcon}
            aria-label={task.displayStatus}
            data-testid="compact-status-icon"
          >
            {STATUS_EMOJI[task.displayStatus]}
          </span>
        )}
      </div>

      {isBlocked && task.blockerNames.length > 0 && (
        <div className={styles.blockers} data-testid="blocker-names">
          {task.blockerNames.slice(0, 2).map((name, i) => (
            <span key={i} className={styles.blockerName}>
              ↳ blocked by: {name}
            </span>
          ))}
          {task.blockerNames.length > 2 && (
            <span className={styles.blockerName}>
              ↳ +{task.blockerNames.length - 2} more
            </span>
          )}
        </div>
      )}

      {notLaunchable && (
        <div className={styles.blockers}>
          <span
            className={styles.blockerName}
            data-testid="compact-not-launchable-reason"
          >
            ↳ {statusLabel}: {task.pauseDetail ?? task.pauseReason ?? ''}
          </span>
          {canRecover && recovery && (
            <button
              type="button"
              data-testid="compact-recover-btn"
              onClick={(e) => {
                e.stopPropagation();
                void recoverTask(task.taskId, projectId!).catch(() => {});
              }}
            >
              {recovery.label}
            </button>
          )}
        </div>
      )}

      {blockedReason && (
        <div className={styles.blockers} data-testid="ops-dep-blocked-reason">
          <span className={styles.blockerName}>↳ {blockedReason}</span>
        </div>
      )}

      {task.groomDepDangling && (
        <div
          className={styles.blockers}
          data-testid="groom-dep-dangling-reason"
        >
          <span className={`${styles.blockerName} ${styles.dangling}`}>
            ⚠ dangling dependency
            {task.groomDepDanglingIds && task.groomDepDanglingIds.length > 0
              ? `: ${task.groomDepDanglingIds.join(', ')}`
              : ''}
          </span>
        </div>
      )}
    </div>
  );
}
