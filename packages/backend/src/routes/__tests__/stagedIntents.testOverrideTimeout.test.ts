import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../audit/AuditLog', () => ({ recordEvent: vi.fn() }));
vi.mock('../../db/db', async () => {
  const { setupTestDb } = await import('../../../test/helpers/setupTestDb.js');
  return { db: setupTestDb() };
});

import { db } from '../../db/db';
import { stageIntent } from '../stagedIntents';
import {
  insertSession,
  insertTestRequestRun,
  insertTestRunResults,
} from '../../db/queries';

function seedRun(
  runId: string,
  failureReason: string | null,
  failing: string[],
) {
  insertTestRequestRun(runId, 'proj-1', `hash-${runId}`, null, 0);
  if (failureReason) {
    db.prepare(
      `UPDATE test_request_runs SET state = 'failed', failure_reason = ? WHERE id = ?`,
    ).run(failureReason, runId);
  }
  if (failing.length > 0) {
    insertTestRunResults(
      runId,
      'proj-1',
      failing.map((id) => ({
        test_id: id,
        name: id,
        outcome: 'failed',
        duration_ms: 1,
      })),
      null,
      false,
    );
  }
}

function payload(targetedRunIds: string[]) {
  return {
    taskId: 'task-1',
    testIds: ['pkg.test_one'],
    evidence: { traceReads: 'r', targetedRunIds, investigationNote: 'n' },
  };
}

const stage = (p: unknown) =>
  stageIntent('test.override', p, 'proj-1', null, 'sess-1');

describe('test.override stage-time whole-run failure rejection', () => {
  beforeEach(() => {
    db.prepare('DELETE FROM test_run_results').run();
    db.prepare('DELETE FROM test_request_runs').run();
    db.prepare('DELETE FROM sessions').run();
    insertSession({
      session_id: 'sess-1',
      task_id: 'task-1',
      task_url: null,
      project_context_url: null,
      status: 'idle',
      started_at: 0,
      session_type: 'standard',
    });
  });

  it.each(['timeout', 'oom_killed', 'worker_crash'])(
    'rejects when every targeted run ended with %s and no failing rows',
    (reason) => {
      seedRun('run-a', reason, []);
      seedRun('run-b', reason, []);
      expect(() => stage(payload(['run-a', 'run-b']))).toThrow(
        new RegExp(
          `run-a: failure_reason=${reason}[\\s\\S]*run-b: failure_reason=${reason}[\\s\\S]*no override can excuse it`,
        ),
      );
    },
  );

  it('falls through to per-test validation when a run has real failing rows', () => {
    seedRun('run-a', 'timeout', []);
    seedRun('run-b', null, ['pkg.test_one']);
    expect(() => stage(payload(['run-a', 'run-b']))).not.toThrow();
  });
});
