/**
 * A usage-limit result (is_error: true, api_error_status: 429) must park the
 * session idle with usage_limit_deferred — not be caught first by the generic
 * is_error -> cli_result_error branch in run().
 */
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
vi.mock('../../orchestration/usageAdmission', () => ({
  recordObservedUsageLimit: vi.fn().mockReturnValue({
    allowed: false,
    deferredUntil: 1234567890,
    window: 'weekly',
  }),
}));

import { db } from '../../db/db';
import { insertSession, upsertSessionEvent } from '../../db/queries';
import { recordObservedUsageLimit } from '../../orchestration/usageAdmission';
import { AgentSession } from '../AgentSession';
import type { ISessionRunner } from '../SessionRunner';
import type { ISessionManager } from '../SessionAuditor';
import type { TaskBackend } from '../../tasks/TaskBackend';

const WEEKLY = "You've hit your weekly limit · resets 11pm (UTC)";
const SESSION = "You've hit your session limit · resets 12:10am (UTC)";

function fakeTaskBackend(): TaskBackend {
  return {
    type: 'notion',
    fetchReadyTasks: vi.fn(async () => []),
    attachPR: vi.fn(async () => {}),
    updateStatus: vi.fn(async () => {}),
    fetchTaskPage: vi.fn(async () => ''),
  } as unknown as TaskBackend;
}

function makeFakeRunner() {
  let resolveRun!: (code: number | null) => void;
  const runPromise = new Promise<number | null>((resolve) => {
    resolveRun = resolve;
  });
  const runner: ISessionRunner = {
    run: vi.fn(() => runPromise),
    sendMessage: vi.fn(),
    endSession: vi.fn(async () => false),
    kill: vi.fn(async () => {
      resolveRun(null);
    }),
    pause: vi.fn(async () => {}),
    hasSpawnError: false,
  };
  return { runner, resolveRun };
}

function seed(sessionId: string, payloads: Record<string, unknown>[]): void {
  insertSession({
    session_id: sessionId,
    task_id: 'task-1',
    task_url: 'https://notion.so/task-1',
    project_context_url: 'https://notion.so/ctx',
    status: 'running',
    started_at: Date.now(),
    session_type: 'groom',
  });
  payloads.forEach((p, i) =>
    upsertSessionEvent({
      session_id: sessionId,
      event_type: 'system',
      payload: JSON.stringify(p),
      timestamp: Date.now() + i,
    }),
  );
}

async function runWithExit(
  sessionId: string,
  exitCode: number | null,
): Promise<{ markSessionErrored: ReturnType<typeof vi.fn> }> {
  const { runner, resolveRun } = makeFakeRunner();
  const sm = {
    markSessionErrored: vi.fn(),
    send: vi.fn(),
    isAlive: vi.fn(() => false),
  };
  const session = new AgentSession(
    sessionId,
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
  const runPromise = session.run();
  resolveRun(exitCode);
  await runPromise;
  return sm;
}

function limitResult(text: string, isError = true, status = 429) {
  return {
    type: 'result',
    subtype: 'success',
    is_error: isError,
    api_error_status: status,
    terminal_reason: 'api_error',
    result: text,
  };
}

function pauseIntervals(sessionId: string, reason: string): number {
  return (
    db
      .prepare(
        'SELECT COUNT(*) AS n FROM session_pause_intervals WHERE session_id = ? AND pause_reason LIKE ?',
      )
      .get(sessionId, `%"reason":"${reason}"%`) as { n: number }
  ).n;
}

function status(sessionId: string): string | undefined {
  return (
    db
      .prepare('SELECT status FROM sessions WHERE session_id = ?')
      .get(sessionId) as { status: string } | undefined
  )?.status;
}

beforeEach(() => {
  db.prepare('DELETE FROM audit_log').run();
  db.prepare('DELETE FROM session_pause_intervals').run();
  db.prepare('DELETE FROM sessions').run();
  db.prepare('DELETE FROM session_events').run();
  vi.clearAllMocks();
});

describe('AgentSession.run — usage-limit result parks instead of cli_result_error', () => {
  it.each([
    ['exit 0', 0],
    ['non-zero exit', 1],
    ['null exit (post-result grace kill)', null],
  ])('parks idle with usage_limit_deferred on %s', async (_label, code) => {
    const id = `sess-limit-${String(code)}`;
    seed(id, [limitResult(WEEKLY)]);

    const sm = await runWithExit(id, code);

    expect(sm.markSessionErrored).not.toHaveBeenCalled();
    expect(status(id)).toBe('idle');
    expect(pauseIntervals(id, 'usage_limit_deferred')).toBe(1);
    expect(recordObservedUsageLimit).toHaveBeenCalledTimes(1);
    expect(recordObservedUsageLimit).toHaveBeenCalledWith(WEEKLY);
  });

  it('still parks when a non-turn-level event follows the 429 result', async () => {
    const id = 'sess-limit-trailing';
    seed(id, [limitResult(WEEKLY), { type: 'tool_progress' }]);

    const sm = await runWithExit(id, 0);

    expect(sm.markSessionErrored).not.toHaveBeenCalled();
    expect(status(id)).toBe('idle');
    expect(pauseIntervals(id, 'usage_limit_deferred')).toBe(1);
    expect(recordObservedUsageLimit).toHaveBeenCalledWith(WEEKLY);
  });

  it('parks the session-limit variant the same way', async () => {
    const id = 'sess-limit-session-variant';
    seed(id, [limitResult(SESSION)]);

    const sm = await runWithExit(id, null);

    expect(sm.markSessionErrored).not.toHaveBeenCalled();
    expect(status(id)).toBe('idle');
    expect(recordObservedUsageLimit).toHaveBeenCalledWith(SESSION);
  });

  it('an is_error result without api_error_status 429 still takes cli_result_error', async () => {
    const id = 'sess-non-limit-error';
    seed(id, [
      {
        type: 'result',
        subtype: 'success',
        is_error: true,
        result: 'Some other CLI failure',
      },
    ]);

    const sm = await runWithExit(id, 0);

    expect(sm.markSessionErrored).toHaveBeenCalledWith(
      id,
      'error',
      'cli_result_error',
      'Some other CLI failure',
    );
    expect(pauseIntervals(id, 'usage_limit_deferred')).toBe(0);
    expect(recordObservedUsageLimit).not.toHaveBeenCalled();
  });
});
