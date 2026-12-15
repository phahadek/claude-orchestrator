import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config')>();
  return {
    ...actual,
    ALLOWED_TOOLS: [],
    GITHUB_REPO: 'owner/repo',
    config: {},
    runtimeSettings: {
      sessionMode: 'cli',
      session_mode: 'cli',
      max_concurrent_code_sessions: 10,
    },
    normalizePath: (p: string) => p,
    getProjectById: vi.fn(() => ({
      id: 'proj-1',
      name: 'Test',
      baseBranch: 'dev',
    })),
  };
});

vi.mock('../../orchestration/localBranchHelpers', () => ({
  getCurrentBranch: vi.fn(async () => 'feature/my-task'),
  hasNonEmptyDiff: vi.fn(async () => false),
}));
vi.mock('../../github/NoOpInvestigator', () => ({
  NoOpInvestigator: vi
    .fn()
    .mockImplementation(() => ({ investigate: vi.fn(async () => {}) })),
  isSessionStreamQuiet: vi.fn(() => true),
}));
vi.mock('../../audit/AuditLog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../audit/AuditLog')>();
  return { ...actual };
});
vi.mock('../sessionRecovery', () => ({
  recoverSession: vi.fn(async () => {}),
}));

import { db } from '../../db/db';
import { insertSession } from '../../db/queries';
import { AgentSession } from '../AgentSession';
import type { ISessionRunner, RawSessionEvent } from '../SessionRunner';
import type { ISessionManager } from '../SessionAuditor';
import type { TaskBackend } from '../../tasks/TaskBackend';

const SESSION_ID = 'sess-interrupt';

function fakeTaskBackend(): TaskBackend {
  return {
    type: 'notion',
    fetchReadyTasks: vi.fn(async () => []),
    attachPR: vi.fn(async () => {}),
    updateStatus: vi.fn(async () => {}),
    fetchTaskPage: vi.fn(async () => ''),
  } as unknown as TaskBackend;
}

function setup(interruptResult = true) {
  let resolveRun!: (code: number | null) => void;
  const runPromise = new Promise<number | null>((resolve) => {
    resolveRun = resolve;
  });
  let emit: (e: RawSessionEvent) => void = () => {};
  const runner: ISessionRunner = {
    run: vi.fn((_p, _r, _o, onEvent) => {
      emit = onEvent;
      return runPromise;
    }),
    sendMessage: vi.fn(() => true),
    interrupt: vi.fn(() => interruptResult),
    endSession: vi.fn(async () => false),
    kill: vi.fn(async () => resolveRun(null)),
    pause: vi.fn(async () => {}),
    hasSpawnError: false,
  };
  const sm = {
    markSessionErrored: vi.fn(),
    send: vi.fn(),
    isAlive: vi.fn(() => false),
  };
  insertSession({
    session_id: SESSION_ID,
    task_id: 'task-1',
    task_url: 'https://notion.so/task-1',
    project_context_url: 'https://notion.so/ctx',
    status: 'running',
    started_at: Date.now(),
    session_type: 'groom',
  });
  const session = new AgentSession(
    SESSION_ID,
    'https://notion.so/task',
    'https://notion.so/ctx',
    fakeTaskBackend(),
    '/tmp/worktree',
    'notion:task-abc',
    undefined,
    undefined,
    'groom',
    sm as unknown as ISessionManager,
    undefined,
    [],
    undefined,
    runner,
  );
  return {
    session,
    runner,
    sm,
    resolveRun,
    emit: (e: RawSessionEvent) => emit(e),
  };
}

function row() {
  return db
    .prepare(
      'SELECT status, last_error_detail FROM sessions WHERE session_id = ?',
    )
    .get(SESSION_ID) as { status: string; last_error_detail: string | null };
}

beforeEach(() => {
  db.prepare('DELETE FROM audit_log').run();
  db.prepare('DELETE FROM sessions').run();
  db.prepare('DELETE FROM session_events').run();
});

describe('AgentSession.interrupt', () => {
  it('leaves the session idle with no error classification when the interrupted turn ends in an is_error result', async () => {
    const { session, sm, resolveRun, emit } = setup();
    const runPromise = session.run();
    await new Promise((r) => setTimeout(r, 0));
    session.sendMessage('work');

    expect(session.interrupt()).toBe(true);
    emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      result: 'interrupted',
    });

    expect(session.lastTurnInterrupted).toBe(true);
    expect(row().status).toBe('idle');
    expect(row().last_error_detail).toBeNull();
    expect(sm.markSessionErrored).not.toHaveBeenCalled();

    resolveRun(null);
    await runPromise;
    expect(sm.markSessionErrored).not.toHaveBeenCalled();
    expect(row().status).not.toBe('error');
    expect(row().last_error_detail).toBeNull();
  });

  it('does not flag the turn as interrupted when the runner refuses the interrupt', async () => {
    const { session, emit } = setup(false);
    void session.run();
    await new Promise((r) => setTimeout(r, 0));
    session.sendMessage('work');

    expect(session.interrupt()).toBe(false);
    emit({ type: 'result', is_error: false });

    expect(session.lastTurnInterrupted).toBe(false);
  });

  it('does not arm the flag when no turn is in flight, so a later real error is not swallowed', async () => {
    const { session, runner, emit } = setup();
    void session.run();
    await new Promise((r) => setTimeout(r, 0));
    session.sendMessage('work');
    emit({ type: 'result', is_error: false });

    expect(session.interrupt()).toBe(false);
    expect(runner.interrupt).not.toHaveBeenCalled();

    session.sendMessage('next');
    emit({ type: 'result', is_error: true, result: 'real failure' });
    expect(session.lastTurnInterrupted).toBe(false);
    expect(row().status).not.toBe('idle');
  });

  it('clears a pending interrupt when a new message is sent before its result arrives', async () => {
    const { session, emit } = setup();
    void session.run();
    await new Promise((r) => setTimeout(r, 0));
    session.sendMessage('work');
    expect(session.interrupt()).toBe(true);

    session.sendMessage('next');
    emit({ type: 'result', is_error: true, result: 'real failure' });
    expect(session.lastTurnInterrupted).toBe(false);
  });

  it('clears the interrupted flag once a new message is sent', async () => {
    const { session, emit } = setup();
    void session.run();
    await new Promise((r) => setTimeout(r, 0));
    session.sendMessage('work');

    session.interrupt();
    emit({ type: 'result', is_error: true, result: 'interrupted' });
    expect(session.lastTurnInterrupted).toBe(true);

    session.sendMessage('continue');
    expect(session.lastTurnInterrupted).toBe(false);
  });
});
