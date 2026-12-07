import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../audit/AuditLog', () => ({ recordEvent: vi.fn() }));
vi.mock('../db/db', async () => {
  const { setupTestDb } = await import('../../test/helpers/setupTestDb.js');
  return { db: setupTestDb() };
});

import { db } from '../db/db';
import { stageIntent } from '../routes/stagedIntents';
import {
  insertSession,
  insertTestRequestRun,
  insertTestRunResults,
} from '../db/queries';

const PER_TEST = 'tests.adapters.camara.test_adapter.test_one';
const MODULE = 'tests.adapters.camara.test_adapter';

function seedRun(
  runId: string,
  sessionId: string | null,
  rows: Array<{ id: string; outcome: string }>,
) {
  insertTestRequestRun(runId, 'proj-1', `hash-${runId}`, sessionId, 0);
  insertTestRunResults(
    runId,
    'proj-1',
    rows.map((r) => ({
      test_id: r.id,
      name: r.id,
      outcome: r.outcome,
      duration_ms: 1,
    })),
    null,
    false,
  );
}

function payload(testIds: string[], targetedRunIds: string[]) {
  return {
    taskId: 'task-1',
    testIds,
    evidence: { traceReads: 'r', targetedRunIds, investigationNote: 'n' },
  };
}

const stage = (p: unknown) =>
  stageIntent('test.override', p, 'proj-1', null, 'sess-1');

describe('test.override stage-time testIds validation', () => {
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

  it('accepts per-test ids that failed in a targeted run', () => {
    seedRun('run-a', null, [{ id: PER_TEST, outcome: 'failed' }]);
    expect(() => stage(payload([PER_TEST], ['run-a']))).not.toThrow();
  });

  it('rejects a module-level id, naming it and an example valid id', () => {
    seedRun('run-a', null, [{ id: PER_TEST, outcome: 'failed' }]);
    expect(() => stage(payload([MODULE], ['run-a']))).toThrow(
      new RegExp(
        `test.override rejected[\\s\\S]*${MODULE}[\\s\\S]*${PER_TEST}`,
      ),
    );
  });

  it('rejects an id that passed in the referenced run', () => {
    seedRun('run-a', null, [
      { id: PER_TEST, outcome: 'passed' },
      { id: 'other.test', outcome: 'failed' },
    ]);
    expect(() => stage(payload([PER_TEST], ['run-a']))).toThrow(PER_TEST);
  });

  it('rejects an id absent from every referenced run', () => {
    seedRun('run-a', null, [{ id: 'other.test', outcome: 'failed' }]);
    expect(() => stage(payload(['missing.test'], ['run-a']))).toThrow(
      'missing.test',
    );
  });

  it("accepts an id failing in a run of the session's own task outside targetedRunIds", () => {
    seedRun('run-own', 'sess-1', [{ id: PER_TEST, outcome: 'error' }]);
    seedRun('run-a', null, [{ id: 'other.test', outcome: 'failed' }]);
    expect(() => stage(payload([PER_TEST], ['run-a']))).not.toThrow();
  });
});
