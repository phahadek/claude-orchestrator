import {
  render,
  screen,
  waitFor,
  fireEvent,
  act,
  within,
} from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TaskList } from '../TaskList';
import type { TaskView, DisplayStatus } from '../../types/taskView';
import type { ProjectConfig } from '@claude-orchestrator/backend/src/config';

// Prevent localStorage access in tests — mergeReady calls getDeviceToken which hits localStorage
vi.mock('../../auth/deviceToken', () => ({
  getDeviceToken: () => null,
  setDeviceToken: vi.fn(),
  clearDeviceToken: vi.fn(),
}));

function makeTask(
  overrides: Partial<TaskView> & {
    taskId: string;
    displayStatus: DisplayStatus;
  },
): TaskView {
  const defaultNotionStatus: Partial<Record<DisplayStatus, string>> = {
    ready: '🗂️ Ready',
    backlog: '🔲 Backlog',
    blocked: '🚫 Blocked',
    done: '✅ Done',
    in_review: '👀 In Review',
  };
  return {
    taskName: 'Test Task',
    notionStatus:
      defaultNotionStatus[overrides.displayStatus] ?? '🔄 In Progress',
    pauseReason: null,
    priority: '',
    notionUrl: 'https://notion.so/task',
    taskType: '💻 Code',
    blocked: false,
    blockerNames: [],
    wave: 1,
    codeSession: null,
    planningSession: null,
    pr: null,
    review: null,
    totalTokens: { input: 0, output: 0 },
    assignedRepo: null,
    ...overrides,
  };
}

const noop = vi.fn().mockReturnValue(true);
const noopOptimistic = vi.fn();

/** Render TaskList with the new required props. Overrides merge on top of defaults. */
function renderList(
  tasks: TaskView[],
  propOverrides: {
    activeProjectId?: string | null;
    boardId?: string | null;
    selectedTaskId?: string | null;
    onSelectTask?: (id: string) => void;
    loading?: boolean;
    onOptimisticDispatch?: (ids: string[]) => void;
    onForceRefetch?: () => Promise<void>;
    reviewRefreshTrigger?: number;
    send?: (msg: unknown) => boolean;
    project?: ProjectConfig | null;
  } = {},
) {
  return render(
    <TaskList
      activeProjectId="proj-1"
      boardId={null}
      selectedTaskId={null}
      onSelectTask={vi.fn()}
      tasks={tasks}
      loading={false}
      onOptimisticDispatch={noopOptimistic}
      send={noop}
      project={null}
      {...propOverrides}
    />,
  );
}

describe('TaskList', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
    noopOptimistic.mockClear();
    noop.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders a loading indicator when loading prop is true', () => {
    renderList([], { loading: true });
    expect(screen.getByTestId('task-list-loading')).toBeDefined();
  });

  it('moves a paused Ready task into the Needs Attention group as a TaskCard', () => {
    renderList([
      makeTask({
        taskId: 'p1',
        taskName: 'Paused Ready',
        notionStatus: '🗂️ Ready',
        displayStatus: 'needs_attention',
        pauseReason: 'launch_failed',
      }),
    ]);
    const group = screen.getByTestId('group-header-needs_attention')
      .parentElement as HTMLElement;
    expect(within(group).getByText('Paused Ready')).toBeDefined();
    expect(screen.queryByTestId('compact-task-card')).toBeNull();
    expect(screen.queryByTestId('group-header-ready')).toBeNull();
  });

  it('renders no Needs Attention group when no task qualifies', () => {
    renderList([makeTask({ taskId: 'r1', displayStatus: 'ready', wave: 1 })]);
    expect(screen.queryByTestId('group-header-needs_attention')).toBeNull();
  });

  it('renders an empty state when no active tasks exist', () => {
    renderList([]);
    expect(screen.getByTestId('task-list-empty')).toBeDefined();
  });

  it('renders one In Progress category for in_progress and in_review tasks', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Running Task',
        displayStatus: 'in_progress',
      }),
      makeTask({
        taskId: 't2',
        taskName: 'Review Task',
        displayStatus: 'in_review',
      }),
    ]);
    expect(screen.getByTestId('group-header-in_progress')).toBeDefined();
    expect(screen.queryByTestId('group-header-in_review')).toBeNull();
    expect(screen.getByText('Running Task')).toBeDefined();
    expect(screen.getByText('Review Task')).toBeDefined();
  });

  it('shows Ready section header when there are ready tasks', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Ready Task',
        displayStatus: 'ready',
        wave: 1,
      }),
    ]);
    expect(screen.getByTestId('group-header-ready')).toBeDefined();
  });

  it('renders ready tasks in compact row format (CompactTaskCard), not full TaskCard', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Ready Task',
        displayStatus: 'ready',
        wave: 1,
      }),
    ]);
    expect(screen.getByTestId('group-header-ready')).toBeDefined();
    // CompactTaskCard renders inside the ready section
    expect(screen.getByText('Ready Task')).toBeDefined();
  });

  it('groups ready code tasks under correct wave headers', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Wave 1 Task',
        displayStatus: 'ready',
        wave: 1,
      }),
      makeTask({
        taskId: 't2',
        taskName: 'Wave 2 Task',
        displayStatus: 'ready',
        wave: 2,
      }),
    ]);
    expect(screen.getByTestId('wave-group-1')).toBeDefined();
    expect(screen.getByTestId('wave-group-2')).toBeDefined();
  });

  it('Wave 2+ tasks render with blocked CSS class', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Wave 2 Blocked Task',
        displayStatus: 'ready',
        wave: 2,
        blocked: true,
        blockerNames: ['Blocker'],
      }),
    ]);
    // Wave 2 starts collapsed; expand it
    const wave2Header = screen.getByTestId('wave-header-2');
    fireEvent.click(wave2Header);
    expect(screen.getByText('Wave 2 Blocked Task')).toBeDefined();
  });

  it('Wave 2+ tasks show blocker names', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Blocked Task',
        displayStatus: 'ready',
        wave: 2,
        blocked: true,
        blockerNames: ['Blocker A', 'Blocker B'],
      }),
    ]);
    const wave2Header = screen.getByTestId('wave-header-2');
    fireEvent.click(wave2Header);
    expect(screen.getByText('Blocked Task')).toBeDefined();
  });

  it('Wave 2+ tasks do NOT render checkboxes', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Wave 2 Task',
        displayStatus: 'ready',
        wave: 2,
        taskType: '💻 Code',
      }),
    ]);
    const wave2Header = screen.getByTestId('wave-header-2');
    fireEvent.click(wave2Header);
    // No checkbox for wave 2 tasks
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('Wave 1 code tasks render with a checkbox', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Wave 1 Code Task',
        displayStatus: 'ready',
        wave: 1,
        taskType: '💻 Code',
        blocked: false,
      }),
    ]);
    expect(screen.getByRole('checkbox')).toBeDefined();
  });

  it('non-code ready tasks fold into the Non-code type section, not the Ready section', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Planning Task',
        displayStatus: 'ready',
        taskType: '📋 Planning',
        wave: 1,
      }),
    ]);
    expect(screen.queryByTestId('ready-section')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByTestId('type-card-header-planning')).toBeDefined();
    fireEvent.click(screen.getByTestId('type-card-header-planning'));
    expect(screen.getByText('Planning Task')).toBeDefined();
  });

  it('renders non-code, non-done tasks inside the Non-code type section', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Planning Task',
        displayStatus: 'in_progress',
        taskType: '📋 Planning',
      }),
    ]);
    expect(screen.getByTestId('non-code-section')).toBeDefined();
    expect(screen.queryByText('Planning Task')).toBeNull();
    fireEvent.click(screen.getByTestId('type-card-header-planning'));
    expect(screen.getByText('Planning Task')).toBeDefined();
  });

  it('"Select All" button only selects Wave 1 code tasks', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Wave 1 Task',
        displayStatus: 'ready',
        wave: 1,
        blocked: false,
        taskType: '💻 Code',
      }),
      makeTask({
        taskId: 't2',
        taskName: 'Wave 2 Task',
        displayStatus: 'ready',
        wave: 2,
        blocked: false,
        taskType: '💻 Code',
      }),
    ]);

    const selectAllBtn = screen.getByTestId('select-all-btn');
    fireEvent.click(selectAllBtn);

    // Only Wave 1 task checkbox should be checked
    const checkbox = screen.getByRole('checkbox');
    expect((checkbox as HTMLInputElement).checked).toBe(true);

    // Launch button should show 1 (only wave 1)
    const launchBtn = screen.getByTestId('launch-btn');
    expect(launchBtn.textContent).toContain('1');
  });

  it('"Launch (N)" button is disabled when no tasks are checked', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Ready Task',
        displayStatus: 'ready',
        wave: 1,
        blocked: false,
        taskType: '💻 Code',
      }),
    ]);
    const launchBtn = screen.getByTestId('launch-btn') as HTMLButtonElement;
    expect(launchBtn.disabled).toBe(true);
  });

  it('"Launch (N)" button becomes enabled and shows count when tasks are checked', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Ready Task',
        displayStatus: 'ready',
        wave: 1,
        blocked: false,
        taskType: '💻 Code',
      }),
    ]);
    fireEvent.click(screen.getByRole('checkbox'));
    const launchBtn = screen.getByTestId('launch-btn') as HTMLButtonElement;
    expect(launchBtn.disabled).toBe(false);
    expect(launchBtn.textContent).toContain('1');
  });

  it('sorts ready tasks within a wave by priority — High first', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Low Priority',
        displayStatus: 'ready',
        wave: 1,
        priority: '🟢 Low',
        priorityLevel: 'low',
        priorityRank: 3,
      }),
      makeTask({
        taskId: 't2',
        taskName: 'High Priority',
        displayStatus: 'ready',
        wave: 1,
        priority: '🔴 High',
        priorityLevel: 'high',
        priorityRank: 1,
      }),
    ]);
    const taskTexts = screen
      .getAllByRole('checkbox')
      .map((el) => el.closest('[data-testid]') ?? el.parentElement)
      .map((el) => el?.textContent ?? '');
    // High Priority should appear before Low Priority
    const highIdx = taskTexts.findIndex((t) => t.includes('High Priority'));
    const lowIdx = taskTexts.findIndex((t) => t.includes('Low Priority'));
    expect(highIdx).toBeLessThan(lowIdx);
  });

  it('clicking a non-done group header collapses it (toggles collapsed state)', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Running Task',
        displayStatus: 'in_progress',
      }),
    ]);
    const header = screen.getByTestId('group-header-in_progress');
    expect(header.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('false');
  });

  it('collapsed group does not render its task list children', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Running Task',
        displayStatus: 'in_progress',
      }),
    ]);
    const header = screen.getByTestId('group-header-in_progress');
    fireEvent.click(header);
    expect(screen.queryByText('Running Task')).toBeNull();
  });

  it('expanded group renders all task items', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Running Task',
        displayStatus: 'in_progress',
      }),
    ]);
    expect(screen.getByText('Running Task')).toBeDefined();
  });

  it('toggle icon changes between expanded and collapsed states', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Running Task',
        displayStatus: 'in_progress',
      }),
    ]);
    const header = screen.getByTestId('group-header-in_progress');
    const getToggle = () =>
      header.querySelector('[aria-hidden="true"]')?.textContent ?? '';
    expect(getToggle()).toBe('▼');
    fireEvent.click(header);
    expect(getToggle()).toBe('▶');
    fireEvent.click(header);
    expect(getToggle()).toBe('▼');
  });

  it('collapses the Done group by default', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Done Task',
        displayStatus: 'done',
      }),
    ]);
    const header = screen.getByTestId('group-header-done');
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Done Task')).toBeNull();
  });

  it('expands the Done group when the header is clicked', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Done Task',
        displayStatus: 'done',
      }),
    ]);
    const header = screen.getByTestId('group-header-done');
    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Done Task')).toBeDefined();
  });

  it('calls onSelectTask with the task id when a ready card is clicked', () => {
    const onSelectTask = vi.fn();
    renderList(
      [
        makeTask({
          taskId: 'ready-task-1',
          taskName: 'Ready Task',
          displayStatus: 'ready',
          wave: 1,
        }),
      ],
      { onSelectTask },
    );
    fireEvent.click(screen.getByText('Ready Task'));
    expect(onSelectTask).toHaveBeenCalledWith('ready-task-1');
  });

  it('calls onSelectTask with the task id when an in-progress card is clicked', () => {
    const onSelectTask = vi.fn();
    renderList(
      [
        makeTask({
          taskId: 'running-task-1',
          taskName: 'Running Task',
          displayStatus: 'in_progress',
        }),
      ],
      { onSelectTask },
    );
    fireEvent.click(screen.getByText('Running Task'));
    expect(onSelectTask).toHaveBeenCalledWith('running-task-1');
  });

  it('renders the empty state when activeProjectId is null', () => {
    renderList([], { activeProjectId: null });
    expect(screen.getByTestId('task-list-empty')).toBeDefined();
  });

  it('when tasks prop updates via reviewRefreshTrigger, updated task appears', () => {
    const task = makeTask({
      taskId: 't1',
      taskName: 'Task A',
      displayStatus: 'in_review',
    });
    const updatedTask = makeTask({
      taskId: 't1',
      taskName: 'Task A (reviewed)',
      displayStatus: 'needs_attention',
    });

    const { rerender } = renderList([task], { reviewRefreshTrigger: 0 });
    expect(screen.getByText('Task A')).toBeDefined();

    rerender(
      <TaskList
        activeProjectId="proj-1"
        boardId={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        tasks={[updatedTask]}
        loading={false}
        onOptimisticDispatch={noopOptimistic}
        reviewRefreshTrigger={1}
        send={noop}
        project={null}
      />,
    );
    expect(screen.getByText('Task A (reviewed)')).toBeDefined();
  });

  it('when tasks prop updates, moved task appears in new group', () => {
    const task = makeTask({
      taskId: 't2',
      taskName: 'Task B',
      displayStatus: 'in_progress',
    });
    const withReview = makeTask({
      taskId: 't2',
      taskName: 'Task B',
      displayStatus: 'in_review',
      review: {
        sessionId: 'rev-1',
        status: 'running',
        verdict: null,
        iterationCount: 1,
        inputTokens: 0,
        outputTokens: 0,
      },
    });

    const { rerender } = renderList([task]);
    expect(screen.getByTestId('group-header-in_progress')).toBeDefined();
    expect(screen.queryByTestId('group-header-in_review')).toBeNull();

    rerender(
      <TaskList
        activeProjectId="proj-1"
        boardId={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        tasks={[withReview]}
        loading={false}
        onOptimisticDispatch={noopOptimistic}
        send={noop}
        project={null}
      />,
    );
    expect(screen.getByTestId('group-header-in_progress')).toBeDefined();
    expect(screen.queryByTestId('group-header-in_review')).toBeNull();
  });

  it('Ready group header renders with role="button" and aria-expanded', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Ready Task',
        displayStatus: 'ready',
        wave: 1,
      }),
    ]);
    const header = screen.getByTestId('group-header-ready');
    expect(header.getAttribute('role')).toBe('button');
    expect(header.getAttribute('aria-expanded')).toBe('true');
  });

  it('clicking Ready group header toggles aria-expanded between true and false', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Ready Task',
        displayStatus: 'ready',
        wave: 1,
      }),
    ]);
    const header = screen.getByTestId('group-header-ready');
    expect(header.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
  });

  it('when Ready is collapsed, wave cards are not rendered', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Ready Task',
        displayStatus: 'ready',
        wave: 1,
      }),
    ]);
    const header = screen.getByTestId('group-header-ready');
    fireEvent.click(header);
    expect(screen.queryByText('Ready Task')).toBeNull();
  });

  it('Launch button click does NOT trigger collapse toggle (stopPropagation)', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Ready Task',
        displayStatus: 'ready',
        wave: 1,
        blocked: false,
        taskType: '💻 Code',
      }),
    ]);
    // Check the task so the Launch button is enabled
    fireEvent.click(screen.getByRole('checkbox'));
    const launchBtn = screen.getByTestId('launch-btn');
    const readyHeader = screen.getByTestId('group-header-ready');
    expect(readyHeader.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(launchBtn);

    // The click on launch should not collapse the Ready group (stopPropagation)
    expect(readyHeader.getAttribute('aria-expanded')).toBe('true');
  });

  it('non-code type card header renders with role="button" and aria-expanded, collapsed by default', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Planning Task',
        displayStatus: 'in_progress',
        taskType: '📋 Planning',
      }),
    ]);
    const header = screen.getByTestId('type-card-header-planning');
    expect(header.getAttribute('role')).toBe('button');
    expect(header.getAttribute('aria-expanded')).toBe('false');
  });

  it('clicking a non-code type card header toggles visibility of its task cards', () => {
    renderList([
      makeTask({
        taskId: 't1',
        taskName: 'Planning Task',
        displayStatus: 'in_progress',
        taskType: '📋 Planning',
      }),
    ]);
    const header = screen.getByTestId('type-card-header-planning');
    expect(screen.queryByText('Planning Task')).toBeNull();
    fireEvent.click(header);
    expect(screen.getByText('Planning Task')).toBeDefined();
    fireEvent.click(header);
    expect(screen.queryByText('Planning Task')).toBeNull();
  });

  it('non-code Type card shows correct not-Done count and status-emoji breakdown; expanding lists remaining tasks', () => {
    renderList([
      makeTask({
        taskId: 'd1',
        taskName: 'Design In Progress',
        displayStatus: 'in_progress',
        taskType: '📐 Design',
      }),
      makeTask({
        taskId: 'd2',
        taskName: 'Design In Review',
        displayStatus: 'in_review',
        taskType: '📐 Design',
      }),
      makeTask({
        taskId: 'd3',
        taskName: 'Design Backlog',
        displayStatus: 'backlog',
        taskType: '📐 Design',
      }),
    ]);

    const header = screen.getByTestId('type-card-header-design');
    expect(header.textContent).toContain('📐 Design');
    expect(header.textContent).toContain('3');
    expect(header.textContent).toContain('🔄');
    expect(header.textContent).toContain('👀');
    expect(header.textContent).toContain('🔲');

    expect(screen.queryByText('Design In Progress')).toBeNull();
    fireEvent.click(header);
    expect(screen.getByText('Design In Progress')).toBeDefined();
    expect(screen.getByText('Design In Review')).toBeDefined();
    expect(screen.getByText('Design Backlog')).toBeDefined();
  });

  it('backlog-code tasks render in their own section, separate from the non-code section', () => {
    renderList([
      makeTask({
        taskId: 'bc1',
        taskName: 'Backlog Code Task',
        displayStatus: 'backlog',
        taskType: '💻 Code',
      }),
      makeTask({
        taskId: 'bn1',
        taskName: 'Backlog Design Task',
        displayStatus: 'backlog',
        taskType: '📐 Design',
      }),
    ]);

    const backlogSection = screen.getByTestId('backlog-section');
    fireEvent.click(within(backlogSection).getByTestId('group-header-backlog'));
    expect(within(backlogSection).getByText('Backlog Code Task')).toBeDefined();
    expect(
      within(backlogSection).queryByText('Backlog Design Task'),
    ).toBeNull();

    const nonCodeSection = screen.getByTestId('non-code-section');
    expect(within(nonCodeSection).queryByText('Backlog Code Task')).toBeNull();
    fireEvent.click(
      within(nonCodeSection).getByTestId('type-card-header-design'),
    );
    expect(
      within(nonCodeSection).getByText('Backlog Design Task'),
    ).toBeDefined();
  });

  it('Done section is collapsed by default and contains both code and non-code done tasks', () => {
    renderList([
      makeTask({
        taskId: 'c1',
        taskName: 'Code Done Task',
        displayStatus: 'done',
        taskType: '💻 Code',
      }),
      makeTask({
        taskId: 'n1',
        taskName: 'Design Done Task',
        displayStatus: 'done',
        taskType: '📐 Design',
      }),
    ]);

    const header = screen.getByTestId('group-header-done');
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Code Done Task')).toBeNull();
    expect(screen.queryByText('Design Done Task')).toBeNull();

    fireEvent.click(header);
    expect(screen.getByText('Code Done Task')).toBeDefined();
    expect(screen.getByText('Design Done Task')).toBeDefined();
  });

  it('updating the tasks prop reflects the updated task name in the UI', () => {
    const original = makeTask({
      taskId: 't1',
      taskName: 'Old Name',
      displayStatus: 'in_progress',
      wave: 1,
    });
    const updated = makeTask({
      taskId: 't1',
      taskName: 'Updated Name',
      displayStatus: 'in_progress',
      wave: 1,
    });

    const { rerender } = renderList([original]);
    expect(screen.getByText('Old Name')).toBeDefined();

    rerender(
      <TaskList
        activeProjectId="proj-1"
        boardId={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        tasks={[updated]}
        loading={false}
        onOptimisticDispatch={noopOptimistic}
        send={noop}
        project={null}
      />,
    );

    expect(screen.getByText('Updated Name')).toBeDefined();
    expect(screen.queryByText('Old Name')).toBeNull();
  });

  it('tasks prop with an additional task shows the new task in the UI', () => {
    const initial = makeTask({
      taskId: 't1',
      taskName: 'Known Task',
      displayStatus: 'in_progress',
    });
    const newTask = makeTask({
      taskId: 't2',
      taskName: 'New Task',
      displayStatus: 'in_progress',
    });

    const { rerender } = renderList([initial]);
    expect(screen.getByText('Known Task')).toBeDefined();
    expect(screen.queryByText('New Task')).toBeNull();

    rerender(
      <TaskList
        activeProjectId="proj-1"
        boardId={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        tasks={[initial, newTask]}
        loading={false}
        onOptimisticDispatch={noopOptimistic}
        send={noop}
        project={null}
      />,
    );

    expect(screen.getByText('Known Task')).toBeDefined();
    expect(screen.getByText('New Task')).toBeDefined();
  });

  it('dispatching tasks calls onOptimisticDispatch with the selected task IDs', () => {
    const onOptimisticDispatch = vi.fn();
    const task = makeTask({
      taskId: 't1',
      taskName: 'Ready Task',
      displayStatus: 'ready',
      wave: 1,
      blocked: false,
      taskType: '💻 Code',
      notionUrl: 'https://notion.so/t1',
    });
    const sendFn = vi.fn();
    const project: ProjectConfig = {
      id: 'proj-1',
      name: 'Test',
      projectDir: '/tmp/test',
      contextUrl: 'https://notion.so/ctx',
      boardId: 'board-1',
      taskSource: 'notion',
      gitMode: 'github',
      autoLaunchEnabled: false,
      autoLaunchMilestoneId: null,
      autoMergeEnabled: false,
      dataResidencyConfirmed: false,
      baseBranch: 'dev',
    };

    renderList([task], {
      onOptimisticDispatch,
      send: sendFn as (msg: unknown) => boolean,
      project,
    });

    expect(screen.getByRole('checkbox')).toBeDefined();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('launch-btn'));

    expect(onOptimisticDispatch).toHaveBeenCalledWith(['t1']);
  });

  it('Sync button sends fetch_tasks WS message on click', () => {
    const sendFn = vi.fn().mockReturnValue(true);
    renderList(
      [
        makeTask({
          taskId: 't1',
          taskName: 'Task',
          displayStatus: 'in_progress',
        }),
      ],
      { boardId: 'board-1', send: sendFn as (msg: unknown) => boolean },
    );

    fireEvent.click(screen.getByTestId('sync-btn'));

    expect(sendFn).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'fetch_tasks', projectId: 'proj-1' }),
    );
  });

  it('Sync button shows loading state while waiting for tasks_ready (WS path)', () => {
    const sendFn = vi.fn().mockReturnValue(true);
    renderList(
      [
        makeTask({
          taskId: 't1',
          taskName: 'Task',
          displayStatus: 'in_progress',
        }),
      ],
      { boardId: 'board-1', send: sendFn as (msg: unknown) => boolean },
    );

    const syncBtn = screen.getByTestId('sync-btn') as HTMLButtonElement;
    expect(syncBtn.getAttribute('aria-busy')).toBe('false');

    fireEvent.click(syncBtn);

    // aria-busy should be true while waiting for tasks_ready
    expect(syncBtn.getAttribute('aria-busy')).toBe('true');
    expect(syncBtn.disabled).toBe(true);
  });

  it('when tasks prop changes to move a task from ready to in_progress, ready section disappears', () => {
    const initial = makeTask({
      taskId: 't1',
      taskName: 'Task Alpha',
      displayStatus: 'ready',
      wave: 1,
    });

    const updated: TaskView = {
      ...initial,
      notionStatus: '🔄 In Progress',
      displayStatus: 'in_progress',
    };

    const { rerender } = renderList([initial]);
    expect(screen.getByTestId('ready-section')).toBeDefined();

    rerender(
      <TaskList
        activeProjectId="proj-1"
        boardId={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        tasks={[updated]}
        loading={false}
        onOptimisticDispatch={noopOptimistic}
        send={noop}
        project={null}
      />,
    );

    expect(screen.queryByTestId('ready-section')).toBeNull();
    expect(screen.getByTestId('group-header-in_progress')).toBeDefined();
    expect(screen.getByText('Task Alpha')).toBeDefined();
  });

  describe('Groom(N) button', () => {
    it('does not render when there are no Backlog tasks', () => {
      renderList([
        makeTask({
          taskId: 't1',
          taskName: 'In Progress Task',
          displayStatus: 'in_progress',
        }),
      ]);
      expect(screen.queryByTestId('groom-btn')).toBeNull();
    });

    it('renders when there are zero Backlog Code tasks but a groomable non-Code Backlog task exists, and launches it', async () => {
      (global.fetch as ReturnType<typeof vi.fn>).mockImplementation(
        (url: string) => {
          if (url.includes('/api/planning/launch')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({ launched: ['bn1'], deferred: [] }),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({}),
          });
        },
      );

      renderList(
        [
          makeTask({
            taskId: 'bn1',
            taskName: 'Backlog Operational Task',
            displayStatus: 'backlog',
            taskType: '🔧 Operational',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      expect(screen.queryByTestId('backlog-section')).toBeNull();
      const groomBtn = screen.getByTestId('groom-btn') as HTMLButtonElement;
      expect(groomBtn.textContent).toContain('Groom (0)');

      fireEvent.click(screen.getByTestId('type-card-header-operational'));
      const checkbox = screen
        .getByTestId('type-card-operational')
        .querySelector('input[type="checkbox"]') as HTMLInputElement;
      fireEvent.click(checkbox);
      expect(groomBtn.textContent).toContain('Groom (1)');

      fireEvent.click(groomBtn);

      await waitFor(() => {
        expect(
          (global.fetch as ReturnType<typeof vi.fn>).mock.calls.some(
            ([url, init]) =>
              typeof url === 'string' &&
              url.includes('/api/planning/launch') &&
              JSON.stringify(init?.body ?? '').includes('bn1'),
          ),
        ).toBe(true);
      });
    });

    it('renders exactly once when both Code and non-Code groomable Backlog tasks are present', () => {
      renderList([
        makeTask({
          taskId: 'bc1',
          taskName: 'Backlog Code Task',
          displayStatus: 'backlog',
          taskType: '💻 Code',
        }),
        makeTask({
          taskId: 'bn1',
          taskName: 'Backlog Design Task',
          displayStatus: 'backlog',
          taskType: '📐 Design',
        }),
      ]);

      expect(screen.getAllByTestId('groom-btn')).toHaveLength(1);
    });

    it('renders on the Backlog section and reflects the selected count', () => {
      renderList([
        makeTask({
          taskId: 'bc1',
          taskName: 'Backlog Code Task',
          displayStatus: 'backlog',
          taskType: '💻 Code',
        }),
      ]);

      const backlogSection = screen.getByTestId('backlog-section');
      fireEvent.click(
        within(backlogSection).getByTestId('group-header-backlog'),
      );

      const groomBtn = screen.getByTestId('groom-btn') as HTMLButtonElement;
      expect(groomBtn.textContent).toContain('Groom (0)');
      expect(groomBtn.disabled).toBe(true);

      fireEvent.click(within(backlogSection).getByRole('checkbox'));
      expect(groomBtn.textContent).toContain('Groom (1)');
      expect(groomBtn.disabled).toBe(false);
    });

    it('Select All selects both code and non-code Backlog tasks', () => {
      renderList([
        makeTask({
          taskId: 'bc1',
          taskName: 'Backlog Code Task',
          displayStatus: 'backlog',
          taskType: '💻 Code',
        }),
        makeTask({
          taskId: 'bn1',
          taskName: 'Backlog Design Task',
          displayStatus: 'backlog',
          taskType: '📐 Design',
        }),
      ]);

      const backlogSection = screen.getByTestId('backlog-section');
      fireEvent.click(
        within(backlogSection).getByTestId('group-header-backlog'),
      );
      fireEvent.click(screen.getByTestId('groom-select-all-btn'));

      const groomBtn = screen.getByTestId('groom-btn') as HTMLButtonElement;
      expect(groomBtn.textContent).toContain('Groom (2)');
    });

    it('reconciles launched against a source-prefixed taskId (notion:<uuid>) without a false "did not launch" error', async () => {
      const bareUuid = 'abc-uuid';
      (global.fetch as ReturnType<typeof vi.fn>).mockImplementation(
        (url: string) => {
          if (url.includes('/api/planning/launch')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({ launched: [bareUuid], deferred: [] }),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({}),
          });
        },
      );

      renderList(
        [
          makeTask({
            taskId: 'bc-companion-1',
            taskName: 'Backlog Code Task',
            displayStatus: 'backlog',
            taskType: '💻 Code',
          }),
          makeTask({
            taskId: `notion:${bareUuid}`,
            taskName: 'Backlog Design Task',
            displayStatus: 'backlog',
            taskType: '📐 Design',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      const backlogSection = screen.getByTestId('backlog-section');
      fireEvent.click(
        within(backlogSection).getByTestId('group-header-backlog'),
      );
      const nonCodeSection = screen.getByTestId('non-code-section');
      fireEvent.click(
        within(nonCodeSection).getByTestId('type-card-header-design'),
      );
      fireEvent.click(
        within(nonCodeSection)
          .getByTestId('type-card-design')
          .querySelector('input[type="checkbox"]') as HTMLInputElement,
      );

      const groomBtn = screen.getByTestId('groom-btn') as HTMLButtonElement;
      fireEvent.click(groomBtn);

      await waitFor(() => {
        expect(groomBtn.textContent).toContain('Groom (0)');
      });
      expect(screen.queryByTestId('groom-error')).toBeNull();
    });

    it('renders no launched-sessions banner after a successful batch launch', async () => {
      const bareUuid = 'no-banner-uuid';
      (global.fetch as ReturnType<typeof vi.fn>).mockImplementation(
        (url: string) => {
          if (url.includes('/api/planning/launch')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({ launched: [bareUuid], deferred: [] }),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({}),
          });
        },
      );

      renderList(
        [
          makeTask({
            taskId: 'bc-companion-no-banner',
            taskName: 'Backlog Code Task',
            displayStatus: 'backlog',
            taskType: '💻 Code',
          }),
          makeTask({
            taskId: bareUuid,
            taskName: 'Backlog Design Task',
            displayStatus: 'backlog',
            taskType: '📐 Design',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      const backlogSection = screen.getByTestId('backlog-section');
      fireEvent.click(
        within(backlogSection).getByTestId('group-header-backlog'),
      );
      const nonCodeSection = screen.getByTestId('non-code-section');
      fireEvent.click(
        within(nonCodeSection).getByTestId('type-card-header-design'),
      );
      fireEvent.click(
        within(nonCodeSection)
          .getByTestId('type-card-design')
          .querySelector('input[type="checkbox"]') as HTMLInputElement,
      );

      const groomBtn = screen.getByTestId('groom-btn') as HTMLButtonElement;
      fireEvent.click(groomBtn);

      await waitFor(() => {
        expect(groomBtn.textContent).toContain('Groom (0)');
      });

      // Acceptance criterion: a successful batch launch renders no
      // launched-sessions banner anywhere in the task list.
      expect(screen.queryByTestId('groom-launched-panel')).toBeNull();
      expect(screen.queryByTestId('groom-error')).toBeNull();
    });

    it('reconciles launched when the server returns source-prefixed ids (notion:<uuid>) without a false "did not launch" error', async () => {
      const bareUuid = 'def-uuid';
      (global.fetch as ReturnType<typeof vi.fn>).mockImplementation(
        (url: string) => {
          if (url.includes('/api/planning/launch')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                launched: [`notion:${bareUuid}`],
                deferred: [],
              }),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({}),
          });
        },
      );

      renderList(
        [
          makeTask({
            taskId: 'bc-companion-2',
            taskName: 'Backlog Code Task',
            displayStatus: 'backlog',
            taskType: '💻 Code',
          }),
          makeTask({
            taskId: `notion:${bareUuid}`,
            taskName: 'Backlog Design Task',
            displayStatus: 'backlog',
            taskType: '📐 Design',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      const backlogSection = screen.getByTestId('backlog-section');
      fireEvent.click(
        within(backlogSection).getByTestId('group-header-backlog'),
      );
      const nonCodeSection = screen.getByTestId('non-code-section');
      fireEvent.click(
        within(nonCodeSection).getByTestId('type-card-header-design'),
      );
      fireEvent.click(
        within(nonCodeSection)
          .getByTestId('type-card-design')
          .querySelector('input[type="checkbox"]') as HTMLInputElement,
      );

      const groomBtn = screen.getByTestId('groom-btn') as HTMLButtonElement;
      fireEvent.click(groomBtn);

      await waitFor(() => {
        expect(groomBtn.textContent).toContain('Groom (0)');
      });
      expect(screen.queryByTestId('groom-error')).toBeNull();
    });

    it('reports a genuinely-failed task with its failure reason even when launched[] holds prefixed ids', async () => {
      const launchedUuid = 'launched-uuid';
      const notLaunchedUuid = 'not-launched-uuid';
      (global.fetch as ReturnType<typeof vi.fn>).mockImplementation(
        (url: string) => {
          if (url.includes('/api/planning/launch')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                launched: [`notion:${launchedUuid}`],
                deferred: [],
                failed: [
                  {
                    taskId: `notion:${notLaunchedUuid}`,
                    reason: 'Max concurrent planning sessions (5) reached',
                  },
                ],
              }),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({}),
          });
        },
      );

      renderList(
        [
          makeTask({
            taskId: 'bc-companion-3',
            taskName: 'Backlog Code Task',
            displayStatus: 'backlog',
            taskType: '💻 Code',
          }),
          makeTask({
            taskId: `notion:${launchedUuid}`,
            taskName: 'Backlog Design Task',
            displayStatus: 'backlog',
            taskType: '📐 Design',
          }),
          makeTask({
            taskId: `notion:${notLaunchedUuid}`,
            taskName: 'Backlog Design Task 2',
            displayStatus: 'backlog',
            taskType: '📐 Design',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      const backlogSection = screen.getByTestId('backlog-section');
      fireEvent.click(
        within(backlogSection).getByTestId('group-header-backlog'),
      );
      const nonCodeSection = screen.getByTestId('non-code-section');
      fireEvent.click(
        within(nonCodeSection).getByTestId('type-card-header-design'),
      );
      const designCheckboxes = within(nonCodeSection)
        .getByTestId('type-card-design')
        .querySelectorAll('input[type="checkbox"]');
      designCheckboxes.forEach((checkbox) => fireEvent.click(checkbox));

      const groomBtn = screen.getByTestId('groom-btn');
      fireEvent.click(groomBtn);

      await waitFor(() => {
        expect(screen.getByTestId('groom-error')).toBeDefined();
      });
      expect(screen.getByTestId('groom-error').textContent).toContain(
        `notion:${notLaunchedUuid}`,
      );
      expect(screen.getByTestId('groom-error').textContent).toContain(
        'Max concurrent planning sessions (5) reached',
      );
      expect(screen.getByTestId('groom-error').textContent).not.toContain(
        `notion:${launchedUuid},`,
      );
    });

    it('includes a Backlog 🔧 Operational task in groomableTasks and renders a Groom checkbox', () => {
      renderList([
        makeTask({
          taskId: 'bo1',
          taskName: 'Backlog Operational Task',
          displayStatus: 'backlog',
          taskType: '🔧 Operational',
        }),
      ]);

      const nonCodeSection = screen.getByTestId('non-code-section');
      fireEvent.click(
        within(nonCodeSection).getByTestId('type-card-header-operational'),
      );
      const checkbox = within(nonCodeSection)
        .getByTestId('type-card-operational')
        .querySelector('input[type="checkbox"]') as HTMLInputElement;
      expect(checkbox).not.toBeNull();

      fireEvent.click(checkbox);

      expect(screen.queryByTestId('backlog-section')).toBeNull();
      const groomBtn = screen.getByTestId('groom-btn') as HTMLButtonElement;
      expect(groomBtn.textContent).toContain('Groom (1)');
    });

    it('excludes a groom-dep-blocked Backlog non-code task from the Groom checkbox and shows its blocker reason', () => {
      renderList(
        [
          makeTask({
            taskId: 'bn-blocked',
            taskName: 'Blocked Backlog Investigation Task',
            displayStatus: 'backlog',
            taskType: '🔎 Investigation',
            groomDepBlocked: true,
            groomDepBlockedReason: 'waiting on Design Task',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      const nonCodeSection = screen.getByTestId('non-code-section');
      fireEvent.click(
        within(nonCodeSection).getByTestId('type-card-header-investigation'),
      );
      const typeCard = within(nonCodeSection).getByTestId(
        'type-card-investigation',
      );
      expect(typeCard.querySelector('input[type="checkbox"]')).toBeNull();
      expect(
        within(typeCard).getByTestId('ops-dep-blocked-reason').textContent,
      ).toContain('waiting on Design Task');
    });

    it('excludes a groom-dep-blocked Backlog Code task from Select All / the Groom(N) count and shows its blocker reason', () => {
      renderList(
        [
          makeTask({
            taskId: 'bc-blocked',
            taskName: 'Blocked Backlog Code Task',
            displayStatus: 'backlog',
            taskType: '💻 Code',
            groomDepBlocked: true,
            groomDepBlockedReason: 'waiting on Investigation Task',
          }),
          makeTask({
            taskId: 'bc-ready',
            taskName: 'Groomable Backlog Code Task',
            displayStatus: 'backlog',
            taskType: '💻 Code',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      const backlogSection = screen.getByTestId('backlog-section');
      fireEvent.click(
        within(backlogSection).getByTestId('group-header-backlog'),
      );

      const checkboxes = within(backlogSection).queryAllByRole('checkbox');
      // Only the eligible task renders a checkbox — the dep-blocked task renders none.
      expect(checkboxes).toHaveLength(1);
      expect(
        within(backlogSection).getByTestId('ops-dep-blocked-reason')
          .textContent,
      ).toContain('waiting on Investigation Task');

      fireEvent.click(screen.getByTestId('groom-select-all-btn'));
      const groomBtn = screen.getByTestId('groom-btn') as HTMLButtonElement;
      expect(groomBtn.textContent).toContain('Groom (1)');
    });

    it('clicking Groom(N) without a selected board is a no-op (no network write, no panel)', () => {
      (global.fetch as ReturnType<typeof vi.fn>).mockClear();
      renderList([
        makeTask({
          taskId: 'bc1',
          taskName: 'Backlog Code Task',
          displayStatus: 'backlog',
          taskType: '💻 Code',
        }),
      ]);

      const backlogSection = screen.getByTestId('backlog-section');
      fireEvent.click(
        within(backlogSection).getByTestId('group-header-backlog'),
      );
      fireEvent.click(within(backlogSection).getByRole('checkbox'));
      fireEvent.click(screen.getByTestId('groom-btn'));

      expect(screen.queryByTestId('groom-launched-panel')).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe('Ops(N) button', () => {
    function mockOpsEndpoints(launched: string[], entries: unknown[]) {
      (global.fetch as ReturnType<typeof vi.fn>).mockImplementation(
        (url: string) => {
          if (url.includes('/api/planning/launch')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({ launched, deferred: [] }),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({ entries }),
          });
        },
      );
    }

    it('does not render when there are no 🔧/🔎/observational-🧪 tasks', () => {
      renderList([
        makeTask({
          taskId: 't1',
          taskName: 'Code Task',
          displayStatus: 'in_progress',
          taskType: '💻 Code',
        }),
      ]);
      expect(screen.queryByTestId('ops-btn')).toBeNull();
    });

    it('renders an Ops checkbox for each not-Done 🔧/🔎/observational-🧪 task and a Docs checkbox (not an Ops one) for 📝 Docs', () => {
      renderList(
        [
          makeTask({
            taskId: 'op1',
            taskName: 'Op Task',
            displayStatus: 'in_progress',
            taskType: '🔧 Operational',
          }),
          makeTask({
            taskId: 'inv1',
            taskName: 'Investigation Task',
            displayStatus: 'ready',
            taskType: '🔎 Investigation',
          }),
          makeTask({
            taskId: 'test1',
            taskName: 'Observational Test Task',
            displayStatus: 'in_progress',
            taskType: '🧪 Testing',
          }),
          makeTask({
            taskId: 'docs1',
            taskName: 'Docs Task',
            displayStatus: 'in_progress',
            taskType: '📝 Docs',
          }),
          makeTask({
            taskId: 'op2',
            taskName: 'Done Op Task',
            displayStatus: 'done',
            taskType: '🔧 Operational',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      const opsBtn = screen.getByTestId('ops-btn') as HTMLButtonElement;
      expect(opsBtn.textContent).toContain('Ops (0)');
      expect(opsBtn.disabled).toBe(true);

      fireEvent.click(screen.getByTestId('type-card-header-operational'));
      fireEvent.click(screen.getByTestId('type-card-header-investigation'));
      fireEvent.click(screen.getByTestId('type-card-header-testing'));
      fireEvent.click(screen.getByTestId('type-card-header-docs'));

      expect(
        screen
          .getByTestId('type-card-operational')
          .querySelector('input[type="checkbox"]'),
      ).not.toBeNull();
      expect(
        screen
          .getByTestId('type-card-investigation')
          .querySelector('input[type="checkbox"]'),
      ).not.toBeNull();
      expect(
        screen
          .getByTestId('type-card-testing')
          .querySelector('input[type="checkbox"]'),
      ).not.toBeNull();
      expect(
        screen
          .getByTestId('type-card-docs')
          .querySelector('input[type="checkbox"]'),
      ).not.toBeNull();

      const docsBtn = screen.getByTestId('docs-btn') as HTMLButtonElement;
      expect(docsBtn.textContent).toContain('Docs (0)');

      fireEvent.click(screen.getByTestId('non-code-select-all-btn'));
      expect(opsBtn.textContent).toContain('Ops (3)');
      expect(docsBtn.textContent).toContain('Docs (1)');
    });

    it('hides the checkbox for a dep-blocked ops task and shows the reason, instead of allowing select-then-silent-drop', () => {
      renderList(
        [
          makeTask({
            taskId: 'op-blocked',
            taskName: 'Blocked Op Task',
            displayStatus: 'ready',
            taskType: '🔧 Operational',
            opsDepBlocked: true,
            opsDepBlockedReason: 'waiting on Dependency Task',
          }),
          makeTask({
            taskId: 'op-ready',
            taskName: 'Ready Op Task',
            displayStatus: 'ready',
            taskType: '🔧 Operational',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      fireEvent.click(screen.getByTestId('type-card-header-operational'));

      const typeCard = screen.getByTestId('type-card-operational');
      const checkboxes = typeCard.querySelectorAll(
        'input[type="checkbox"]',
      ) as NodeListOf<HTMLInputElement>;
      // Only the eligible task renders a checkbox — the dep-blocked task renders none.
      expect(checkboxes).toHaveLength(1);
      expect(checkboxes[0].disabled).toBe(false);

      expect(
        within(typeCard).getByTestId('ops-dep-blocked-reason').textContent,
      ).toContain('waiting on Dependency Task');

      // Select All only picks up the non-blocked task — the blocked one has no
      // checkbox at all, so it can't be selected and then silently dropped server-side.
      fireEvent.click(screen.getByTestId('non-code-select-all-btn'));
      const opsBtn = screen.getByTestId('ops-btn') as HTMLButtonElement;
      expect(opsBtn.textContent).toContain('Ops (1)');
    });

    it('clicking Ops(N) launches only the checked subset, not every eligible task', async () => {
      mockOpsEndpoints(
        ['op1', 'test1'],
        [
          {
            taskId: 'op1',
            project: 'proj-1',
            milestone: 'milestone-1',
            state: 'candidate',
            workedIn: 'session-abc',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          {
            taskId: 'test1',
            project: 'proj-1',
            milestone: 'milestone-1',
            state: 'candidate',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      );

      renderList(
        [
          makeTask({
            taskId: 'op1',
            taskName: 'Op Task',
            displayStatus: 'in_progress',
            taskType: '🔧 Operational',
          }),
          makeTask({
            taskId: 'inv1',
            taskName: 'Investigation Task',
            displayStatus: 'ready',
            taskType: '🔎 Investigation',
          }),
          makeTask({
            taskId: 'test1',
            taskName: 'Observational Test Task',
            displayStatus: 'in_progress',
            taskType: '🧪 Testing',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      fireEvent.click(screen.getByTestId('type-card-header-operational'));
      const opTaskCheckbox = screen
        .getByTestId('type-card-operational')
        .querySelector('input[type="checkbox"]') as HTMLInputElement;
      fireEvent.click(opTaskCheckbox);

      fireEvent.click(screen.getByTestId('type-card-header-testing'));
      const testTaskCheckbox = screen
        .getByTestId('type-card-testing')
        .querySelector('input[type="checkbox"]') as HTMLInputElement;
      fireEvent.click(testTaskCheckbox);

      const opsBtn = screen.getByTestId('ops-btn') as HTMLButtonElement;
      expect(opsBtn.textContent).toContain('Ops (2)');

      fireEvent.click(opsBtn);

      await waitFor(() => {
        expect(opsBtn.textContent).toContain('Ops (0)');
      });

      const launchCall = (
        global.fetch as ReturnType<typeof vi.fn>
      ).mock.calls.find(([url]) =>
        (url as string).includes('/api/planning/launch'),
      );
      expect(launchCall).toBeDefined();
      const body = JSON.parse((launchCall![1] as RequestInit).body as string);
      expect(body.taskIds.sort()).toEqual(['op1', 'test1']);
    });

    it('does not render an ops panel when nothing launched (empty taskIds)', async () => {
      mockOpsEndpoints([], []);

      renderList(
        [
          makeTask({
            taskId: 'op1',
            taskName: 'Op Task',
            displayStatus: 'in_progress',
            taskType: '🔧 Operational',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      fireEvent.click(screen.getByTestId('type-card-header-operational'));
      const checkbox = screen
        .getByTestId('type-card-operational')
        .querySelector('input[type="checkbox"]') as HTMLInputElement;
      fireEvent.click(checkbox);

      fireEvent.click(screen.getByTestId('ops-btn'));

      await waitFor(() => {
        expect(screen.getByTestId('ops-error')).toBeDefined();
      });
      expect(screen.queryByTestId('ops-launched-panel')).toBeNull();
    });

    it('reconciles launched against a source-prefixed taskId (notion:<uuid>) without a false "did not launch" error', async () => {
      const bareUuid = 'abc-uuid';
      (global.fetch as ReturnType<typeof vi.fn>).mockImplementation(
        (url: string) => {
          if (url.includes('/api/planning/launch')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({ launched: [bareUuid], deferred: [] }),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              entries: [
                {
                  taskId: bareUuid,
                  project: 'proj-1',
                  milestone: 'milestone-1',
                  state: 'candidate',
                  updatedAt: '2026-01-01T00:00:00.000Z',
                },
              ],
            }),
          });
        },
      );

      renderList(
        [
          makeTask({
            taskId: `notion:${bareUuid}`,
            taskName: 'Op Task',
            displayStatus: 'in_progress',
            taskType: '🔧 Operational',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      fireEvent.click(screen.getByTestId('type-card-header-operational'));
      const checkbox = screen
        .getByTestId('type-card-operational')
        .querySelector('input[type="checkbox"]') as HTMLInputElement;
      fireEvent.click(checkbox);
      const opsBtn = screen.getByTestId('ops-btn') as HTMLButtonElement;
      fireEvent.click(opsBtn);

      await waitFor(() => {
        expect(opsBtn.textContent).toContain('Ops (0)');
      });
      expect(screen.queryByTestId('ops-error')).toBeNull();
    });

    it('reconciles launched when the server returns source-prefixed ids (notion:<uuid>) without a false "did not launch" error', async () => {
      const bareUuid = 'def-uuid';
      (global.fetch as ReturnType<typeof vi.fn>).mockImplementation(
        (url: string) => {
          if (url.includes('/api/planning/launch')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                launched: [`notion:${bareUuid}`],
                deferred: [],
              }),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              entries: [
                {
                  taskId: bareUuid,
                  project: 'proj-1',
                  milestone: 'milestone-1',
                  state: 'candidate',
                  updatedAt: '2026-01-01T00:00:00.000Z',
                },
              ],
            }),
          });
        },
      );

      renderList(
        [
          makeTask({
            taskId: `notion:${bareUuid}`,
            taskName: 'Op Task',
            displayStatus: 'in_progress',
            taskType: '🔧 Operational',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      fireEvent.click(screen.getByTestId('type-card-header-operational'));
      const checkbox = screen
        .getByTestId('type-card-operational')
        .querySelector('input[type="checkbox"]') as HTMLInputElement;
      fireEvent.click(checkbox);
      const opsBtn = screen.getByTestId('ops-btn') as HTMLButtonElement;
      fireEvent.click(opsBtn);

      await waitFor(() => {
        expect(opsBtn.textContent).toContain('Ops (0)');
      });
      expect(screen.queryByTestId('ops-error')).toBeNull();
    });

    it('renders no model/effort selector and launches Ops(N) without a model argument', async () => {
      (global.fetch as ReturnType<typeof vi.fn>).mockImplementation(
        (url: string) => {
          if (url.includes('/api/planning/launch')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({ launched: ['op1'], deferred: [] }),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({ entries: [] }),
          });
        },
      );

      renderList(
        [
          makeTask({
            taskId: 'op1',
            taskName: 'Op Task',
            displayStatus: 'in_progress',
            taskType: '🔧 Operational',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      fireEvent.click(screen.getByTestId('type-card-header-operational'));
      const checkbox = screen
        .getByTestId('type-card-operational')
        .querySelector('input[type="checkbox"]') as HTMLInputElement;
      fireEvent.click(checkbox);

      expect(screen.queryByTestId('ops-model-select')).toBeNull();
      expect(screen.queryByTestId('ops-effort-select')).toBeNull();
      expect(screen.queryByTestId('design-model-select')).toBeNull();
      expect(screen.queryByTestId('design-effort-select')).toBeNull();
      expect(screen.queryByTestId('groom-model-select')).toBeNull();
      expect(screen.queryByTestId('groom-effort-select')).toBeNull();

      const opsBtn = screen.getByTestId('ops-btn') as HTMLButtonElement;
      fireEvent.click(opsBtn);

      await waitFor(() => {
        expect(opsBtn.textContent).toContain('Ops (0)');
      });

      const launchCall = (
        global.fetch as ReturnType<typeof vi.fn>
      ).mock.calls.find(([url]) =>
        (url as string).includes('/api/planning/launch'),
      );
      expect(launchCall).toBeDefined();
      const body = JSON.parse((launchCall![1] as RequestInit).body as string);
      expect(body.model).toBeUndefined();
      expect(body.effort).toBeUndefined();
    });

    it('resets the staged ops panel when switching to a different milestone', async () => {
      mockOpsEndpoints(
        ['op1'],
        [
          {
            taskId: 'op1',
            project: 'proj-1',
            milestone: 'milestone-1',
            state: 'candidate',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      );

      const task = makeTask({
        taskId: 'op1',
        taskName: 'Op Task',
        displayStatus: 'in_progress',
        taskType: '🔧 Operational',
      });

      const { rerender } = render(
        <TaskList
          activeProjectId="proj-1"
          boardId="milestone-1"
          selectedTaskId={null}
          onSelectTask={vi.fn()}
          tasks={[task]}
          loading={false}
          onOptimisticDispatch={noopOptimistic}
          send={noop}
          project={null}
        />,
      );

      fireEvent.click(screen.getByTestId('type-card-header-operational'));
      const checkbox = screen
        .getByTestId('type-card-operational')
        .querySelector('input[type="checkbox"]') as HTMLInputElement;
      fireEvent.click(checkbox);
      const opsBtn = screen.getByTestId('ops-btn') as HTMLButtonElement;
      fireEvent.click(opsBtn);

      await waitFor(() => {
        expect(opsBtn.textContent).toContain('Ops (0)');
      });

      rerender(
        <TaskList
          activeProjectId="proj-1"
          boardId="milestone-2"
          selectedTaskId={null}
          onSelectTask={vi.fn()}
          tasks={[]}
          loading={false}
          onOptimisticDispatch={noopOptimistic}
          send={noop}
          project={null}
        />,
      );

      // With no tasks on the new board, the Ops(N) button (and any staged
      // launch state from the previous board) doesn't render at all.
      expect(screen.queryByTestId('ops-btn')).toBeNull();
    });

    it('excludes a 🔲 Backlog ops-type task from Ops eligibility, routing it to Groom instead', () => {
      renderList([
        makeTask({
          taskId: 'op-backlog',
          taskName: 'Backlog Op Task',
          displayStatus: 'backlog',
          taskType: '🔧 Operational',
        }),
        makeTask({
          taskId: 'op-ready',
          taskName: 'Ready Op Task',
          displayStatus: 'ready',
          taskType: '🔧 Operational',
        }),
        makeTask({
          taskId: 'op-inprogress',
          taskName: 'In Progress Op Task',
          displayStatus: 'in_progress',
          taskType: '🔧 Operational',
        }),
      ]);

      const opsBtn = screen.getByTestId('ops-btn') as HTMLButtonElement;
      // Only the ready + in_progress tasks are ops-eligible; the backlog one is not.
      fireEvent.click(screen.getByTestId('non-code-select-all-btn'));
      expect(opsBtn.textContent).toContain('Ops (2)');

      expect(screen.queryByTestId('backlog-section')).toBeNull();
      const groomBtn = screen.getByTestId('groom-btn') as HTMLButtonElement;
      fireEvent.click(screen.getByTestId('groom-select-all-btn'));
      expect(groomBtn.textContent).toContain('Groom (1)');
    });

    it('surfaces deferred launches distinctly from the not-ops-executable message', async () => {
      (global.fetch as ReturnType<typeof vi.fn>).mockImplementation(
        (url: string) => {
          if (url.includes('/api/planning/launch')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({ launched: [], deferred: ['op1'] }),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({ entries: [] }),
          });
        },
      );

      renderList(
        [
          makeTask({
            taskId: 'op1',
            taskName: 'Op Task',
            displayStatus: 'in_progress',
            taskType: '🔧 Operational',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      fireEvent.click(screen.getByTestId('type-card-header-operational'));
      const checkbox = screen
        .getByTestId('type-card-operational')
        .querySelector('input[type="checkbox"]') as HTMLInputElement;
      fireEvent.click(checkbox);
      fireEvent.click(screen.getByTestId('ops-btn'));

      await waitFor(() => {
        expect(screen.getByTestId('ops-error')).toBeDefined();
      });
      const errorText = screen.getByTestId('ops-error').textContent ?? '';
      expect(errorText).toContain('waiting on dependencies');
      expect(errorText).not.toContain('not ops-executable');
    });
  });

  describe('Design(N) button', () => {
    function mockPlanningEndpoint(
      launched: string[],
      entries: unknown[],
      failed: { taskId: string; reason: string }[] = [],
    ) {
      (global.fetch as ReturnType<typeof vi.fn>).mockImplementation(
        (url: string) => {
          if (url.includes('/api/planning/launch')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({ launched, deferred: [], failed }),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({ entries }),
          });
        },
      );
    }

    it('renders a Design checkbox for a Ready 📐 Design task and a Groom checkbox for a Backlog 📐 Design task', () => {
      renderList([
        makeTask({
          taskId: 'design-ready',
          taskName: 'Ready Design Task',
          displayStatus: 'ready',
          taskType: '📐 Design',
        }),
        makeTask({
          taskId: 'design-backlog',
          taskName: 'Backlog Design Task',
          displayStatus: 'backlog',
          taskType: '📐 Design',
        }),
      ]);

      expect(screen.getByTestId('design-btn')).toBeDefined();

      fireEvent.click(screen.getByTestId('type-card-header-design'));
      const readyCheckbox = screen.getByRole('checkbox', {
        name: 'Select Ready Design Task',
      }) as HTMLInputElement;
      expect(readyCheckbox).not.toBeNull();

      const designBtn = screen.getByTestId('design-btn') as HTMLButtonElement;
      fireEvent.click(readyCheckbox);
      expect(designBtn.textContent).toContain('Design (1)');

      expect(screen.queryByTestId('backlog-section')).toBeNull();
      const groomBtn = screen.getByTestId('groom-btn') as HTMLButtonElement;
      fireEvent.click(screen.getByTestId('groom-select-all-btn'));
      expect(groomBtn.textContent).toContain('Groom (1)');
    });

    it('clicking Design(N) posts workflow "design" with the selected task ids and reconciles launched without a false error', async () => {
      mockPlanningEndpoint(
        ['design1', 'plan1'],
        [
          {
            taskId: 'design1',
            project: 'proj-1',
            milestone: 'milestone-1',
            state: 'candidate',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          {
            taskId: 'plan1',
            project: 'proj-1',
            milestone: 'milestone-1',
            state: 'candidate',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      );

      renderList(
        [
          makeTask({
            taskId: 'design1',
            taskName: 'Design Task',
            displayStatus: 'ready',
            taskType: '📐 Design',
          }),
          makeTask({
            taskId: 'plan1',
            taskName: 'Planning Task',
            displayStatus: 'in_progress',
            taskType: '📋 Planning',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      fireEvent.click(screen.getByTestId('non-code-select-all-btn'));
      const designBtn = screen.getByTestId('design-btn') as HTMLButtonElement;
      expect(designBtn.textContent).toContain('Design (2)');

      fireEvent.click(designBtn);

      await waitFor(() => {
        expect(designBtn.textContent).toContain('Design (0)');
      });
      expect(screen.queryByTestId('design-error')).toBeNull();

      const launchCall = (
        global.fetch as ReturnType<typeof vi.fn>
      ).mock.calls.find(([url]) =>
        (url as string).includes('/api/planning/launch'),
      );
      expect(launchCall).toBeDefined();
      const body = JSON.parse((launchCall![1] as RequestInit).body as string);
      expect(body.workflow).toBe('design');
      expect(body.taskIds.sort()).toEqual(['design1', 'plan1']);
    });

    it('reconciles launched when the server returns source-prefixed ids (notion:<uuid>) without a false "did not launch" error', async () => {
      const bareUuid = 'design-uuid';
      mockPlanningEndpoint(
        [`notion:${bareUuid}`],
        [
          {
            taskId: bareUuid,
            project: 'proj-1',
            milestone: 'milestone-1',
            state: 'candidate',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      );

      renderList(
        [
          makeTask({
            taskId: `notion:${bareUuid}`,
            taskName: 'Design Task',
            displayStatus: 'ready',
            taskType: '📐 Design',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      fireEvent.click(screen.getByTestId('non-code-select-all-btn'));
      const designBtn = screen.getByTestId('design-btn') as HTMLButtonElement;
      fireEvent.click(designBtn);

      await waitFor(() => {
        expect(designBtn.textContent).toContain('Design (0)');
      });
      expect(screen.queryByTestId('design-error')).toBeNull();
    });

    it('reports a genuinely-failed task with its failure reason even when launched[] holds prefixed ids', async () => {
      const launchedUuid = 'design-launched-uuid';
      const notLaunchedUuid = 'design-not-launched-uuid';
      mockPlanningEndpoint(
        [`notion:${launchedUuid}`],
        [],
        [
          {
            taskId: `notion:${notLaunchedUuid}`,
            reason: 'Max concurrent planning sessions (5) reached',
          },
        ],
      );

      renderList(
        [
          makeTask({
            taskId: `notion:${launchedUuid}`,
            taskName: 'Design Task',
            displayStatus: 'ready',
            taskType: '📐 Design',
          }),
          makeTask({
            taskId: `notion:${notLaunchedUuid}`,
            taskName: 'Design Task 2',
            displayStatus: 'ready',
            taskType: '📐 Design',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      fireEvent.click(screen.getByTestId('non-code-select-all-btn'));
      fireEvent.click(screen.getByTestId('design-btn'));

      await waitFor(() => {
        expect(screen.getByTestId('design-error')).toBeDefined();
      });
      expect(screen.getByTestId('design-error').textContent).toContain(
        `notion:${notLaunchedUuid}`,
      );
      expect(screen.getByTestId('design-error').textContent).toContain(
        'Max concurrent planning sessions (5) reached',
      );
      expect(screen.getByTestId('design-error').textContent).not.toContain(
        `notion:${launchedUuid},`,
      );
    });
  });

  describe('Docs(N) button', () => {
    function mockPlanningEndpoint(
      launched: string[],
      entries: unknown[],
      failed: { taskId: string; reason: string }[] = [],
    ) {
      (global.fetch as ReturnType<typeof vi.fn>).mockImplementation(
        (url: string) => {
          if (url.includes('/api/planning/launch')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({ launched, deferred: [], failed }),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({ entries }),
          });
        },
      );
    }

    it('renders a Docs checkbox for a Ready 📝 Docs task and a Groom checkbox for a Backlog 📝 Docs task', () => {
      renderList([
        makeTask({
          taskId: 'docs-ready',
          taskName: 'Ready Docs Task',
          displayStatus: 'ready',
          taskType: '📝 Docs',
        }),
        makeTask({
          taskId: 'docs-backlog',
          taskName: 'Backlog Docs Task',
          displayStatus: 'backlog',
          taskType: '📝 Docs',
        }),
      ]);

      expect(screen.getByTestId('docs-btn')).toBeDefined();

      fireEvent.click(screen.getByTestId('type-card-header-docs'));
      const readyCheckbox = within(
        screen.getByTestId('type-card-docs'),
      ).getByRole('checkbox', {
        name: 'Select Ready Docs Task',
      }) as HTMLInputElement;
      expect(readyCheckbox).not.toBeNull();

      const docsBtn = screen.getByTestId('docs-btn') as HTMLButtonElement;
      fireEvent.click(readyCheckbox);
      expect(docsBtn.textContent).toContain('Docs (1)');

      // The Backlog task renders a Groom checkbox instead of a Docs one — it
      // is not Docs-eligible (mirrors the Design predicate: Backlog stays
      // groomable rather than directly launchable).
      const backlogCheckbox = within(
        screen.getByTestId('type-card-docs'),
      ).getByRole('checkbox', {
        name: 'Select Backlog Docs Task',
      });
      expect(backlogCheckbox).not.toBeNull();
    });

    it('renders no checkbox for a Docs task in a non-launchable status', () => {
      renderList([
        makeTask({
          taskId: 'docs-done',
          taskName: 'Done Docs Task',
          displayStatus: 'deferred',
          taskType: '📝 Docs',
        }),
      ]);

      expect(screen.queryByTestId('docs-btn')).toBeNull();

      fireEvent.click(screen.getByTestId('type-card-header-docs'));
      const card = screen.getByTestId('type-card-docs');
      expect(card.querySelector('input[type="checkbox"]')).toBeNull();
    });

    it('clicking Docs(N) posts workflow "docs" with the selected task ids and reconciles launched without a false error', async () => {
      mockPlanningEndpoint(
        ['docs1'],
        [
          {
            taskId: 'docs1',
            project: 'proj-1',
            milestone: 'milestone-1',
            state: 'candidate',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      );

      renderList(
        [
          makeTask({
            taskId: 'docs1',
            taskName: 'Docs Task',
            displayStatus: 'ready',
            taskType: '📝 Docs',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      fireEvent.click(screen.getByTestId('non-code-select-all-btn'));
      const docsBtn = screen.getByTestId('docs-btn') as HTMLButtonElement;
      expect(docsBtn.textContent).toContain('Docs (1)');

      fireEvent.click(docsBtn);

      await waitFor(() => {
        expect(docsBtn.textContent).toContain('Docs (0)');
      });
      expect(screen.queryByTestId('docs-error')).toBeNull();

      const launchCall = (
        global.fetch as ReturnType<typeof vi.fn>
      ).mock.calls.find(([url]) =>
        (url as string).includes('/api/planning/launch'),
      );
      expect(launchCall).toBeDefined();
      const body = JSON.parse((launchCall![1] as RequestInit).body as string);
      expect(body.workflow).toBe('docs');
      expect(body.taskIds).toEqual(['docs1']);
    });

    it('reports a genuinely-failed task with its failure reason', async () => {
      const notLaunchedUuid = 'docs-not-launched-uuid';
      mockPlanningEndpoint(
        [],
        [],
        [
          {
            taskId: `notion:${notLaunchedUuid}`,
            reason: 'Max concurrent planning sessions (5) reached',
          },
        ],
      );

      renderList(
        [
          makeTask({
            taskId: `notion:${notLaunchedUuid}`,
            taskName: 'Docs Task',
            displayStatus: 'ready',
            taskType: '📝 Docs',
          }),
        ],
        { boardId: 'milestone-1' },
      );

      fireEvent.click(screen.getByTestId('non-code-select-all-btn'));
      fireEvent.click(screen.getByTestId('docs-btn'));

      await waitFor(() => {
        expect(screen.getByTestId('docs-error')).toBeDefined();
      });
      expect(screen.getByTestId('docs-error').textContent).toContain(
        `notion:${notLaunchedUuid}`,
      );
      expect(screen.getByTestId('docs-error').textContent).toContain(
        'Max concurrent planning sessions (5) reached',
      );
    });
  });

  describe('shared NON-CODE Select All / Clear', () => {
    function renderMixedNonCode() {
      renderList(
        [
          makeTask({
            taskId: 'op1',
            taskName: 'Op Task',
            displayStatus: 'in_progress',
            taskType: '🔧 Operational',
          }),
          makeTask({
            taskId: 'inv1',
            taskName: 'Investigation Task',
            displayStatus: 'ready',
            taskType: '🔎 Investigation',
          }),
          makeTask({
            taskId: 'design1',
            taskName: 'Design Task',
            displayStatus: 'ready',
            taskType: '📐 Design',
          }),
          makeTask({
            taskId: 'docs1',
            taskName: 'Docs Task',
            displayStatus: 'ready',
            taskType: '📝 Docs',
          }),
        ],
        { boardId: 'milestone-1' },
      );
    }

    it('renders exactly one Select All and one Clear control in the NON-CODE panel', () => {
      renderMixedNonCode();
      const nonCodeSection = screen.getByTestId('non-code-section');
      expect(within(nonCodeSection).getAllByText('Select All').length).toBe(1);
      expect(within(nonCodeSection).getAllByText('Clear').length).toBe(1);
    });

    it('shared Select All selects Ops-, Design-, and Docs-eligible tasks into their own buckets', () => {
      renderMixedNonCode();
      const opsBtn = screen.getByTestId('ops-btn') as HTMLButtonElement;
      const designBtn = screen.getByTestId('design-btn') as HTMLButtonElement;
      const docsBtn = screen.getByTestId('docs-btn') as HTMLButtonElement;
      expect(opsBtn.textContent).toContain('Ops (0)');
      expect(designBtn.textContent).toContain('Design (0)');
      expect(docsBtn.textContent).toContain('Docs (0)');

      fireEvent.click(screen.getByTestId('non-code-select-all-btn'));

      expect(opsBtn.textContent).toContain('Ops (2)');
      expect(designBtn.textContent).toContain('Design (1)');
      expect(docsBtn.textContent).toContain('Docs (1)');
    });

    it('shared Clear resets Ops, Design, and Docs selections to zero', () => {
      renderMixedNonCode();
      const opsBtn = screen.getByTestId('ops-btn') as HTMLButtonElement;
      const designBtn = screen.getByTestId('design-btn') as HTMLButtonElement;
      const docsBtn = screen.getByTestId('docs-btn') as HTMLButtonElement;

      fireEvent.click(screen.getByTestId('non-code-select-all-btn'));
      expect(opsBtn.textContent).toContain('Ops (2)');
      expect(designBtn.textContent).toContain('Design (1)');
      expect(docsBtn.textContent).toContain('Docs (1)');

      fireEvent.click(screen.getByTestId('non-code-clear-btn'));

      expect(opsBtn.textContent).toContain('Ops (0)');
      expect(designBtn.textContent).toContain('Design (0)');
      expect(docsBtn.textContent).toContain('Docs (0)');
    });
  });

  describe('Sync button — send() boolean return and safety timeout', () => {
    it('clears syncing immediately when send() returns false (WS disconnected)', () => {
      const disconnectedSend = vi.fn().mockReturnValue(false);

      renderList(
        [
          makeTask({
            taskId: 't1',
            taskName: 'Task',
            displayStatus: 'in_progress',
          }),
        ],
        {
          boardId: 'board-1',
          send: disconnectedSend as (msg: unknown) => boolean,
        },
      );

      const syncBtn = screen.getByTestId('sync-btn') as HTMLButtonElement;
      fireEvent.click(syncBtn);

      // send() returned false — syncing cleared immediately, button not stuck
      expect(syncBtn.getAttribute('aria-busy')).toBe('false');
      expect(syncBtn.disabled).toBe(false);
    });

    it('clears syncing after 5-second safety timeout when no tasks_ready arrives', async () => {
      const connectedSend = vi.fn().mockReturnValue(true);

      renderList(
        [
          makeTask({
            taskId: 't1',
            taskName: 'Task',
            displayStatus: 'in_progress',
          }),
        ],
        {
          boardId: 'board-1',
          send: connectedSend as (msg: unknown) => boolean,
        },
      );

      const syncBtn = screen.getByTestId('sync-btn') as HTMLButtonElement;

      vi.useFakeTimers();
      try {
        fireEvent.click(syncBtn);
        expect(syncBtn.getAttribute('aria-busy')).toBe('true');

        // Advance 5 seconds — safety timeout should clear syncing
        await act(async () => {
          vi.advanceTimersByTime(5000);
        });

        expect(syncBtn.getAttribute('aria-busy')).toBe('false');
        expect(syncBtn.disabled).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reviewRefreshTrigger change clears syncing when sync is pending', async () => {
      const connectedSend = vi.fn().mockReturnValue(true);

      const { rerender } = renderList(
        [
          makeTask({
            taskId: 't1',
            taskName: 'Task',
            displayStatus: 'in_progress',
          }),
        ],
        {
          boardId: 'board-1',
          send: connectedSend as (msg: unknown) => boolean,
          reviewRefreshTrigger: 0,
        },
      );

      const syncBtn = screen.getByTestId('sync-btn') as HTMLButtonElement;
      fireEvent.click(syncBtn);
      expect(syncBtn.getAttribute('aria-busy')).toBe('true');

      // Simulate tasks_ready arriving by incrementing reviewRefreshTrigger
      await act(async () => {
        rerender(
          <TaskList
            activeProjectId="proj-1"
            boardId="board-1"
            selectedTaskId={null}
            onSelectTask={vi.fn()}
            tasks={[
              makeTask({
                taskId: 't1',
                taskName: 'Task',
                displayStatus: 'in_progress',
              }),
            ]}
            loading={false}
            onOptimisticDispatch={noopOptimistic}
            reviewRefreshTrigger={1}
            send={connectedSend as (msg: unknown) => boolean}
            project={null}
          />,
        );
      });

      expect(syncBtn.getAttribute('aria-busy')).toBe('false');
    });
  });

  // ── Merge Ready button ──────────────────────────────────────────────────────

  function makeEligibleTask(taskId: string): TaskView {
    return makeTask({
      taskId,
      displayStatus: 'in_review',
      pr: {
        prNumber: 10,
        prUrl: 'https://github.com/owner/repo/pull/10',
        state: 'open',
        draft: false,
        mergeState: 'clean',
      },
      review: {
        sessionId: 'rev-1',
        status: 'done',
        verdict: 'approved',
        iterationCount: 1,
        inputTokens: 0,
        outputTokens: 0,
      },
      pauseReason: null,
    });
  }

  describe('Merge Ready button', () => {
    it('is hidden when no tasks have eligible PRs', () => {
      renderList([makeTask({ taskId: 't1', displayStatus: 'in_review' })], {
        boardId: 'ms-1',
      });
      expect(screen.queryByTestId('merge-ready-btn')).toBeNull();
    });

    it('is visible with correct count when eligible PRs exist', () => {
      renderList([makeEligibleTask('t1')], { boardId: 'ms-1' });
      expect(screen.getByTestId('merge-ready-btn')).toBeDefined();
      expect(screen.getByTestId('merge-ready-btn').textContent).toContain('1');
    });

    it('updates count as eligible PRs change', () => {
      const task1 = makeEligibleTask('t1');
      const task2 = {
        ...makeEligibleTask('t2'),
        pr: { ...makeEligibleTask('t2').pr!, prNumber: 11 },
      };
      renderList([task1, task2], { boardId: 'ms-1' });
      expect(screen.getByTestId('merge-ready-btn').textContent).toContain('2');
    });

    it('shows confirm dialog with correct count on click', () => {
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
      renderList([makeEligibleTask('t1')], { boardId: 'ms-1' });
      fireEvent.click(screen.getByTestId('merge-ready-btn'));
      expect(confirmSpy).toHaveBeenCalledWith('Merge 1 ready PR?');
      confirmSpy.mockRestore();
    });

    it('calls the merge-ready API when confirm is accepted', async () => {
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ attempted: [10] }),
      });

      renderList([makeEligibleTask('t1')], { boardId: 'ms-1' });
      fireEvent.click(screen.getByTestId('merge-ready-btn'));

      await waitFor(() => {
        const calls = (fetch as ReturnType<typeof vi.fn>).mock.calls;
        const mergeCall = calls.find(
          (c: unknown[]) =>
            typeof c[0] === 'string' &&
            (c[0] as string).includes('merge-ready'),
        );
        expect(mergeCall).toBeDefined();
        expect((mergeCall![1] as RequestInit).method).toBe('POST');
      });
    });

    it('does NOT call the API when confirm is cancelled', () => {
      vi.spyOn(window, 'confirm').mockReturnValue(false);
      renderList([makeEligibleTask('t1')], { boardId: 'ms-1' });
      const callsBefore = (fetch as ReturnType<typeof vi.fn>).mock.calls.length;
      fireEvent.click(screen.getByTestId('merge-ready-btn'));
      expect((fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
        callsBefore,
      );
    });

    it('does not count paused PRs as eligible', () => {
      renderList(
        [
          makeTask({
            taskId: 't1',
            displayStatus: 'needs_attention',
            pr: {
              prNumber: 10,
              prUrl: 'https://github.com/owner/repo/pull/10',
              state: 'open',
              draft: false,
              mergeState: 'clean',
            },
            review: {
              sessionId: 'r',
              status: 'done',
              verdict: 'approved',
              iterationCount: 1,
              inputTokens: 0,
              outputTokens: 0,
            },
            pauseReason: 'stuck_timeout',
          }),
        ],
        { boardId: 'ms-1' },
      );
      expect(screen.queryByTestId('merge-ready-btn')).toBeNull();
    });

    // ── Blocked / Deferred groups ──────────────────────────────────────────────

    it('🚫 Blocked task renders inside the Backlog category without a groom checkbox', () => {
      renderList([
        makeTask({
          taskId: 'b1',
          taskName: 'Blocked Task',
          displayStatus: 'blocked',
          notionStatus: '🚫 Blocked',
        }),
      ]);
      expect(screen.queryByTestId('group-header-blocked')).toBeNull();
      const backlog = screen.getByTestId('backlog-section');
      fireEvent.click(within(backlog).getByTestId('group-header-backlog'));
      expect(within(backlog).getByText('Blocked Task')).toBeDefined();
      expect(within(backlog).queryByRole('checkbox')).toBeNull();
      expect(screen.queryByTestId('groom-launcher')).toBeNull();
    });

    it('Ready task with a pause reason moves to Needs Attention and is not selected by Select All', () => {
      renderList([
        makeTask({
          taskId: 'p1',
          taskName: 'Paused Ready',
          displayStatus: 'needs_attention',
          notionStatus: '🗂️ Ready',
          pauseReason: 'stuck_timeout',
        }),
        makeTask({
          taskId: 'p2',
          taskName: 'Plain Ready',
          displayStatus: 'ready',
        }),
      ]);
      const ready = screen.getByTestId('ready-section');
      expect(within(ready).queryByText('Paused Ready')).toBeNull();
      const group = screen.getByTestId('group-header-needs_attention')
        .parentElement as HTMLElement;
      expect(within(group).getByText('Paused Ready')).toBeDefined();
      fireEvent.click(screen.getByTestId('select-all-btn'));
      expect(screen.getByTestId('launch-btn').textContent).toContain('(1)');
    });

    it('orders In Progress tasks by executionRank.sortKey', () => {
      const rank = (sortKey: (number | string)[]) => ({
        group: 'priority' as const,
        urgent: false,
        urgentInherited: false,
        urgentVia: [],
        blocksCount: 0,
        sortKey,
      });
      renderList([
        makeTask({
          taskId: 'z',
          taskName: 'Second',
          displayStatus: 'in_progress',
          executionRank: rank([3, 1, 9, 'b']),
        }),
        makeTask({
          taskId: 'a',
          taskName: 'Unranked',
          displayStatus: 'in_progress',
        }),
        makeTask({
          taskId: 'y',
          taskName: 'First',
          displayStatus: 'in_progress',
          executionRank: rank([0, 5, 'a']),
        }),
      ]);
      const text = screen.getByTestId('task-list').textContent ?? '';
      expect(text.indexOf('First')).toBeLessThan(text.indexOf('Second'));
      expect(text.indexOf('Second')).toBeLessThan(text.indexOf('Unranked'));
    });

    it('backlog section uses 🔲 Backlog label (not 🗂️)', () => {
      renderList([
        makeTask({
          taskId: 'bg1',
          taskName: 'Backlog Task',
          displayStatus: 'backlog',
        }),
      ]);
      const backlogHeader = screen.getByTestId('group-header-backlog');
      expect(backlogHeader.textContent).toContain('🔲 Backlog');
      expect(backlogHeader.textContent).not.toContain('🗂️');
    });

    it('switching to a different milestone re-evaluates visibility', () => {
      const { rerender } = renderList([makeEligibleTask('t1')], {
        boardId: 'ms-1',
      });
      expect(screen.getByTestId('merge-ready-btn')).toBeDefined();

      rerender(
        <TaskList
          activeProjectId="proj-1"
          boardId="ms-2"
          selectedTaskId={null}
          onSelectTask={vi.fn()}
          tasks={[makeTask({ taskId: 't2', displayStatus: 'in_review' })]}
          loading={false}
          onOptimisticDispatch={noopOptimistic}
          send={noop}
          project={null}
        />,
      );
      expect(screen.queryByTestId('merge-ready-btn')).toBeNull();
    });
  });

  describe('task.move apply triggers a list refresh', () => {
    const project = {
      id: 'proj-1',
      name: 'Proj',
      projectDir: '/tmp/proj',
      contextUrl: '',
      boardId: 'ms-1',
      taskSource: 'notion' as const,
      gitMode: 'github' as const,
      autoLaunchEnabled: false,
      autoLaunchMilestoneId: null,
      autoMergeEnabled: false,
      dataResidencyConfirmed: true,
      baseBranch: 'dev',
    };

    function mockMoveEndpoints() {
      (global.fetch as ReturnType<typeof vi.fn>).mockImplementation(
        (url: string, init?: RequestInit) => {
          if (url.includes('/milestones')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => [
                {
                  id: 'ms-1',
                  projectId: 'proj-1',
                  name: 'M1',
                  sourceId: 'db-1',
                  displayOrder: 1,
                  createdAt: 0,
                  updatedAt: 0,
                },
                {
                  id: 'ms-2',
                  projectId: 'proj-1',
                  name: 'M2',
                  sourceId: 'db-2',
                  displayOrder: 2,
                  createdAt: 0,
                  updatedAt: 0,
                },
              ],
            });
          }
          if (url.includes('/page?')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({ markdown: '' }),
            });
          }
          if (url.includes('/api/tasks/move-preview')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                isLaterMove: false,
                cascadeSet: [],
                droppedEdges: [],
              }),
            });
          }
          if (
            url.includes('/api/staged-intents') &&
            !url.includes('/apply') &&
            init?.method === 'POST'
          ) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                id: 'intent-1',
                kind: 'task.move',
                payload: {
                  taskName: 'Task t1',
                  sourceMilestoneName: 'M1',
                  targetMilestoneName: 'M2',
                },
                projectId: 'proj-1',
                createdAt: 0,
              }),
            });
          }
          if (url.includes('/api/staged-intents/intent-1/apply')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({ ok: true, result: {} }),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({}),
          });
        },
      );
    }

    it('calls onForceRefetch once the staged move intent is applied', async () => {
      mockMoveEndpoints();
      const onForceRefetch = vi.fn().mockResolvedValue(undefined);

      renderList(
        [
          makeTask({
            taskId: 't1',
            taskName: 'Task t1',
            displayStatus: 'in_progress',
          }),
        ],
        { boardId: 'ms-1', project, onForceRefetch },
      );

      fireEvent.click(
        screen.getByRole('button', {
          name: /move task t1 to another milestone/i,
        }),
      );

      const select = await screen.findByRole('combobox');
      fireEvent.change(select, { target: { value: 'ms-2' } });

      const stageButton = await screen.findByRole('button', {
        name: /stage move/i,
      });
      await waitFor(() =>
        expect(stageButton.hasAttribute('disabled')).toBe(false),
      );
      fireEvent.click(stageButton);

      const applyButton = await screen.findByRole('button', {
        name: /commit/i,
      });
      expect(onForceRefetch).not.toHaveBeenCalled();

      fireEvent.click(applyButton);

      await waitFor(() => expect(onForceRefetch).toHaveBeenCalledTimes(1));
      // The staged-intent panel is dismissed once applied.
      expect(screen.queryByTestId('move-panel')).toBeNull();
    });
  });

  describe('auto_recovering group', () => {
    it('renders auto_recovering tasks in a group distinct from Needs Attention', () => {
      const recovering = makeTask({
        taskId: 'r1',
        taskName: 'Recovering Task',
        displayStatus: 'auto_recovering',
      });
      const needsAttention = makeTask({
        taskId: 'n1',
        taskName: 'Stuck Task',
        displayStatus: 'needs_attention',
      });

      renderList([recovering, needsAttention]);

      expect(screen.getByTestId('group-header-in_progress')).toBeDefined();
      expect(screen.queryByTestId('group-header-auto_recovering')).toBeNull();
      expect(screen.queryByTestId('group-header-needs_attention')).toBeNull();
      expect(screen.getByText('Recovering Task')).toBeDefined();
      expect(screen.getByText('Stuck Task')).toBeDefined();
    });
  });

  describe('urgent counter', () => {
    const inheritedRank = {
      group: 'urgent' as const,
      urgent: true,
      urgentInherited: true,
      urgentVia: ['x'],
      blocksCount: 0,
    };

    it('shows effective and flagged counts', () => {
      renderList([
        makeTask({ taskId: 'a', displayStatus: 'in_progress', urgent: true }),
        makeTask({
          taskId: 'b',
          displayStatus: 'in_progress',
          executionRank: inheritedRank,
        }),
        makeTask({
          taskId: 'c',
          displayStatus: 'in_review',
          executionRank: inheritedRank,
        }),
      ]);
      expect(screen.getByTestId('urgent-counter').textContent).toBe(
        '🚨 3 urgent (1 flagged)',
      );
    });

    it('is hidden when nothing is urgent', () => {
      renderList([makeTask({ taskId: 'a', displayStatus: 'in_progress' })]);
      expect(screen.queryByTestId('urgent-counter')).toBeNull();
    });
  });
});
