/**
 * The test.request lane's own concerns, independent of the staged-intent
 * auto-grant wiring: coalescing two concurrent requests for the same
 * (project, content-hash) into one execution, and crash-recovery marking a
 * leftover `running` row as `failed` at boot.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../db/db', async () => {
  const { setupTestDb } = await import('../../../test/helpers/setupTestDb.js');
  return { db: setupTestDb() };
});

const {
  mockRunTestCommands,
  mockInsertCoverage,
  mockCollectStructuredTestResult,
  mockClearReportFiles,
  mockHasAdmission,
  mockLoadOrchestratorConfig,
  mockIngestOffMainThread,
  mockComputeHash,
  mockMarkRunning,
  mockCompleteRun,
} = vi.hoisted(() => ({
  mockComputeHash: vi.fn(),
  mockRunTestCommands: vi.fn(),
  mockInsertCoverage: vi.fn(),
  mockCollectStructuredTestResult: vi.fn(() => null),
  mockClearReportFiles: vi.fn(),
  mockHasAdmission: vi.fn(() => ({ allowed: false })),
  mockLoadOrchestratorConfig: vi.fn(() => ({ test_report_glob: '' })),
  // Default implementation is set inside the vi.mock('../../db/queries', ...)
  // factory below, once the real module is available — it delegates to the
  // actual ingestTestRunResultsOffMainThread, so every test not explicitly
  // exercising dispatch ordering/failure behaves exactly as before this
  // worker existed (this whole suite runs against a `:memory:` db, so that
  // real implementation always takes its synchronous in-process fallback
  // branch). Individual tests layer a `mockImplementationOnce` on top to
  // observe or control one specific dispatch.
  mockIngestOffMainThread: vi.fn(),
  mockMarkRunning: vi.fn(),
  mockCompleteRun: vi.fn(),
}));

vi.mock('../../session/test-runner', () => ({
  runTestCommands: mockRunTestCommands,
  // testRequestLane.ts calls the off-main-thread wrapper, not
  // collectStructuredTestResult directly — mockCollectStructuredTestResult's
  // plain (non-Promise) return values still work under `await`, so every
  // existing `mockReturnValue`/`mockReturnValueOnce` call site is unchanged.
  collectStructuredTestResultOffMainThread: mockCollectStructuredTestResult,
  clearReportFiles: mockClearReportFiles,
}));

vi.mock('../../session/orchestrator-config', () => ({
  resolvePreGrantCapabilities: vi.fn(() => []),
  loadOrchestratorConfig: mockLoadOrchestratorConfig,
}));

// Default: the tree is unchanged since admission, i.e. the hash equals the
// oldest still-queued row's hash (the semaphore is FIFO, so that row is the
// one about to execute). Individual tests override via mockResolvedValueOnce.
vi.mock('../../session/analyzeGating', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../session/analyzeGating')>();
  const { db: testDb } = await import('../../db/db');
  // Rows stay 'queued' until markTestRequestRunRunning, so concurrent
  // executions must not both resolve to the same oldest row.
  const claimed = new Set<string>();
  mockComputeHash.mockImplementation(async (worktreePath: string) => {
    const rows = testDb
      .prepare(
        `SELECT id, content_hash FROM test_request_runs
         WHERE state = 'queued' AND worktree_path = ?
         ORDER BY requested_at, rowid`,
      )
      .all(worktreePath) as { id: string; content_hash: string }[];
    const row = rows.find((r) => !claimed.has(r.id));
    if (!row) return null;
    claimed.add(row.id);
    return row.content_hash;
  });
  return { ...actual, computeWholeTreeContentHash: mockComputeHash };
});

// Host memory headroom is real-machine-dependent; the lane must not consult
// it once a run holds a permit, so mockHeadroom refuses and tests assert the
// run starts anyway.
vi.mock('../memoryAdmission', () => ({
  hasMemoryHeadroom: mockHasAdmission,
}));

// See mockIngestOffMainThread's own doc comment above for why only this one
// export is overridden — everything else in db/queries.ts runs for real
// against the in-memory test db this suite mocks db/db.ts with.
vi.mock('../../db/queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/queries')>();
  mockIngestOffMainThread.mockImplementation(
    actual.ingestTestRunResultsOffMainThread,
  );
  mockInsertCoverage.mockImplementation(actual.insertCoverageTestRequestRun);
  mockMarkRunning.mockImplementation(actual.markTestRequestRunRunning);
  mockCompleteRun.mockImplementation(actual.completeTestRequestRun);
  return {
    ...actual,
    markTestRequestRunRunning: mockMarkRunning,
    completeTestRequestRun: mockCompleteRun,
    ingestTestRunResultsOffMainThread: mockIngestOffMainThread,
    insertCoverageTestRequestRun: mockInsertCoverage,
  };
});

const { mockGetProjectById, mockMerge, mockRunAutofix, mockLoadAutofixCmds } =
  vi.hoisted(() => ({
    mockGetProjectById: vi.fn(),
    mockMerge: vi.fn(),
    mockRunAutofix: vi.fn(),
    mockLoadAutofixCmds: vi.fn(() => [] as string[]),
  }));

vi.mock('../../config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config')>();
  mockGetProjectById.mockImplementation(actual.getProjectById);
  return { ...actual, getProjectById: mockGetProjectById };
});

vi.mock('../localBranchHelpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../localBranchHelpers')>();
  return {
    ...actual,
    fetchBaseBranch: vi.fn(async () => undefined),
    mergeBaseIntoSessionBranch: mockMerge,
  };
});

vi.mock('../../session/autofix-runner', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../session/autofix-runner')>();
  return {
    ...actual,
    loadAutofixCommands: mockLoadAutofixCmds,
    runAutofix: mockRunAutofix,
  };
});

// The lane resolves projects through config's real getProjectById, which
// reaches ProjectService only once it has registered itself on load.
import '../../projects/ProjectService';
import { db } from '../../db/db';
import { readRecentTestOutcomes } from '../../db/testSampleStore';
import {
  runProjectTestRequest,
  admitTestRequest,
  checkTestRequestHold,
  recoverInterruptedTestRequestRuns,
  setTestRequestLaneBroadcast,
  ingestTestRunResults,
  sweepTestRunResultsExtraction,
  computeTestPerfBaseline,
  __resetProjectSemaphoresForTest,
  withdrawQueuedRunsForWorktree,
  rebindWorktreeContentHash,
  testRequestLaneEvents,
  getRunIngestionPromise,
  cancelTestRequestRun,
  admitTestRequest,
  LaneDbLockError,
} from '../testRequestLane';
import {
  Semaphore,
  LaneRunWithdrawnError,
} from '../../tasks/deferralClassifier';
import {
  insertTestRequestRun,
  completeTestRequestRun,
  clearSupersededStructuredResults,
  clearExtractedStructuredResultsBatch,
  listRunningTestRequestRuns,
  getLatestTestRequestRun,
  deleteTestRequestRunsForContentHash,
  listTestRunResultsForRun,
  ingestTestRunResultsTx,
  runHasExtractedReport,
  getTestRunSummary,
  getTestPerfBaseline,
  listRecentValidTestDurations,
  computeTestFlipRateFlag,
  computeTestFailureBreadthFlag,
  countTestRequestRunsNeedingExtraction,
  insertProject,
  getFailingTestIdsForRun,
  getTestRequestRunById,
  getLatestTestRequestRunForSession,
  insertMilestone,
  upsertTaskCache,
  setTaskUrgent,
  insertSession,
} from '../../db/queries';
import { trackRunIngestion } from '../runTestOutcomes';
import { logger } from '../../logger';
import type { NotionTask } from '../../notion/types';
import { resolveAutoLaunchMilestoneId } from '../autoLaunchMilestone';
import {
  withCheckoutInstallLock,
  __checkoutInstallLockMapSizeForTest,
} from '../checkoutInstallLock';
import { typedSetSetting } from '../../config/settings';
import { isMergeHeld } from '../mergeHold';
import { newGateScratchPath, gateScratchPrefix } from '../combinedTree';

beforeEach(() => {
  mockRunTestCommands.mockReset();
  mockCollectStructuredTestResult.mockReset();
  mockCollectStructuredTestResult.mockReturnValue(null);
  mockClearReportFiles.mockReset();
  mockHasAdmission.mockReset();
  mockHasAdmission.mockReturnValue({ allowed: false });
  mockLoadOrchestratorConfig.mockReset();
  mockLoadOrchestratorConfig.mockReturnValue({ test_report_glob: '' });
  db.prepare('DELETE FROM test_run_results').run();
  db.prepare('DELETE FROM test_run_summaries').run();
  db.prepare('DELETE FROM test_request_runs').run();
  db.prepare('DELETE FROM test_perf_baselines').run();
  db.prepare('DELETE FROM test_sample').run();
  db.prepare('DELETE FROM test_sample_history').run();
  db.prepare('DELETE FROM projects').run();
  db.prepare(
    `DELETE FROM settings WHERE key IN ('test_request_max_concurrent', 'test_request_memory_ceiling_mb', 'test_request_per_run_memory_mb')`,
  ).run();
  __resetProjectSemaphoresForTest();
});

let sampleSeq = 0;

/**
 * Ingests one synthetic passing test result (with a backing test_request_runs
 * row for the FK) for a given test_id/duration/validity, through the same
 * ingestTestRunResultsTx path production ingestion uses — so the
 * test_perf_baselines digest (recent_outcomes/recent_durations) the
 * baseline/flip-rate query functions now read from gets populated exactly
 * like a real run would. concurrentRunCount is required, not defaulted — the
 * whole point of these baseline/flip-rate tests is exercising query logic
 * given an arbitrary already-recorded value, not re-deriving what the
 * production admission path writes; see the "concurrent_run_count" describe
 * block below for tests that drive the real admission path instead.
 */
function insertSample(
  testId: string,
  durationMs: number,
  opts: {
    concurrentRunCount: number;
    oomKilled?: boolean;
    foreignConcurrentRunCount?: number | null;
  },
): void {
  const runId = `perf-run-${testId}-${sampleSeq++}`;
  insertTestRequestRun(runId, 'proj-1', `perf-hash-${runId}`, null, Date.now());
  ingestTestRunResultsTx(
    runId,
    'proj-1',
    [
      {
        test_id: testId,
        name: testId,
        outcome: 'passed',
        duration_ms: durationMs,
      },
    ],
    opts.concurrentRunCount,
    opts.oomKilled ?? false,
    false,
    opts.foreignConcurrentRunCount,
  );
}

/**
 * Like insertSample, but with a caller-chosen outcome — for flip-rate digest
 * tests. contentHash defaults to one value shared per testId (rather than a
 * fresh value per call) so a caller exercising transition-counting across
 * several calls for the same testId gets same-tree pairs by default, as
 * computeTestFlipRateFlag requires — matching how a real flapping test's
 * re-runs of unchanged code would share a content hash. Pass an explicit
 * contentHash to simulate distinct trees instead.
 */
function insertOutcomeSample(
  testId: string,
  outcome: 'passed' | 'failed',
  durationMs: number,
  opts: {
    concurrentRunCount: number;
    oomKilled?: boolean;
    foreignConcurrentRunCount?: number | null;
    contentHash?: string | null;
  },
): void {
  const runId = `flip-run-${testId}-${sampleSeq++}`;
  const contentHash =
    opts.contentHash === undefined ? `flip-hash-${testId}` : opts.contentHash;
  insertTestRequestRun(
    runId,
    'proj-1',
    contentHash ?? `flip-hash-${runId}`,
    null,
    Date.now(),
  );
  ingestTestRunResultsTx(
    runId,
    'proj-1',
    [{ test_id: testId, name: testId, outcome, duration_ms: durationMs }],
    opts.concurrentRunCount,
    opts.oomKilled ?? false,
    false,
    opts.foreignConcurrentRunCount,
    contentHash,
  );
}

// Admits within one millisecond tie on requestedAt; waiting keeps queue order deterministic.
function tickMs(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 3));
}

function baseSpec(
  overrides: Partial<Parameters<typeof runProjectTestRequest>[0]> = {},
) {
  return {
    projectId: 'proj-1',
    contentHash: 'hash-a',
    worktreePath: '/tmp/wt',
    commands: ['npm test'],
    timeoutSec: 60,
    maxRssMb: 0,
    sessionId: null,
    runOrigin: null,
    producer: 'session_request',
    ...overrides,
  };
}

/**
 * Raw row lookup by (project, content-hash, run_kind), bypassing
 * getLatestTestRequestRun's settled-run "crash guard" (a failed row with no
 * structured_result and no test_run_results is excluded there on purpose —
 * it can't be told apart from a whole-process crash, so it must never be
 * served as a cached verdict). Tests asserting a column this task added
 * (failed_command, failure_reason) on a report-less failing row need the
 * unfiltered row, not the cache-lookup's opinion about replay-worthiness.
 */
function getRawRun(
  contentHash: string,
  runKind: string,
):
  | { failed_command: string | null; failure_reason: string | null }
  | undefined {
  return db
    .prepare(
      `SELECT failed_command, failure_reason FROM test_request_runs WHERE project_id = ? AND content_hash = ? AND run_kind = ?`,
    )
    .get('proj-1', contentHash, runKind) as
    | { failed_command: string | null; failure_reason: string | null }
    | undefined;
}

/** Inserts a settled `failed` run with no structured_result and no test_run_results rows — the "broken" (report-less crash) shape. */
function insertBrokenRun(
  projectId: string,
  contentHash: string,
  failureReason:
    | 'timeout'
    | 'oom_killed'
    | 'teardown_failed'
    | 'tool_infra_failure'
    | 'execution_failed'
    | 'generic',
): string {
  const runId = `broken-${projectId}-${contentHash}-${failureReason}`;
  insertTestRequestRun(runId, projectId, contentHash, null, Date.now());
  completeTestRequestRun(runId, 'failed', 'boom', failureReason);
  return runId;
}

// test_sample retention (db/testSampleStore.ts).
const TEST_OUTCOME_WINDOW = 200;
const TEST_DURATION_WINDOW = 32;

describe('checkTestRequestHold', () => {
  function holdParams(
    overrides: Partial<Parameters<typeof checkTestRequestHold>[0]> = {},
  ): Parameters<typeof checkTestRequestHold>[0] {
    return {
      projectId: 'proj-hold',
      sessionId: null,
      contentHash: 'hold-hash',
      runKind: 'full',
      baseSha: null,
      ...overrides,
    };
  }

  it.each([
    'timeout',
    'oom_killed',
    'teardown_failed',
    'tool_infra_failure',
    'execution_failed',
    'generic',
  ] as const)(
    'holds for a settled, report-less failed run with failure_reason %s',
    (reason) => {
      const runId = insertBrokenRun('proj-hold', 'hold-hash', reason);
      const result = checkTestRequestHold(holdParams());
      expect(result).toEqual({
        held: true,
        priorRunId: runId,
        failureReason: reason,
        priorState: 'failed',
      });
    },
  );

  it.each(['interrupted_running', 'interrupted_queued'] as const)(
    'does not hold when the latest row is a boot-sweep %s interruption',
    (reason) => {
      const runId = `interrupted-${reason}`;
      insertTestRequestRun(runId, 'proj-hold', 'hold-hash', null, Date.now());
      completeTestRequestRun(runId, 'failed', 'restarted', reason);
      expect(checkTestRequestHold(holdParams())).toEqual({ held: false });
    },
  );

  it('does not hold when a real sweep marked the running row interrupted_running', () => {
    insertTestRequestRun(
      'swept-run',
      'proj-hold',
      'hold-hash',
      null,
      Date.now(),
    );
    recoverInterruptedTestRequestRuns();
    expect(
      getLatestTestRequestRun('proj-hold', 'hold-hash', 'full', null, true)
        ?.failure_reason,
    ).toBe('interrupted_running');
    expect(checkTestRequestHold(holdParams())).toEqual({ held: false });
  });

  it('does not hold when the settled failed run carries a structured_result (report-bearing failure) — that one still replays as unchangedReplay', () => {
    const runId = 'report-bearing-fail';
    insertTestRequestRun(runId, 'proj-hold', 'hold-hash', null, Date.now());
    completeTestRequestRun(
      runId,
      'failed',
      'boom',
      'generic',
      JSON.stringify({ suites: [] }),
    );
    expect(checkTestRequestHold(holdParams())).toEqual({ held: false });
  });

  it.each(['timeout', 'oom_killed'] as const)(
    'holds a %s run even when it carries a structured_result',
    (reason) => {
      const runId = `report-bearing-${reason}`;
      insertTestRequestRun(runId, 'proj-hold', 'hold-hash', null, Date.now());
      completeTestRequestRun(
        runId,
        'failed',
        'ran out of clock',
        reason,
        JSON.stringify({ suites: [] }),
      );
      expect(
        getLatestTestRequestRun('proj-hold', 'hold-hash', 'full', null),
      ).toBeUndefined();
      expect(checkTestRequestHold(holdParams())).toEqual({
        held: true,
        priorRunId: runId,
        failureReason: reason,
        priorState: 'failed',
      });
    },
  );

  it('does not hold when the only prior row for this lane key is superseded — it never executed', () => {
    const runId = 'superseded-run';
    insertTestRequestRun(runId, 'proj-hold', 'hold-hash', null, Date.now());
    completeTestRequestRun(runId, 'failed', 'withdrawn', 'superseded');
    expect(checkTestRequestHold(holdParams())).toEqual({ held: false });
  });

  it('does not hold for a request whose content_hash differs from the broken row (the tree changed)', () => {
    insertBrokenRun('proj-hold', 'hold-hash', 'timeout');
    expect(
      checkTestRequestHold(holdParams({ contentHash: 'different-hash' })),
    ).toEqual({ held: false });
  });

  it('does not hold when nothing has ever run for this lane key', () => {
    expect(
      checkTestRequestHold(holdParams({ contentHash: 'never-run-hash' })),
    ).toEqual({ held: false });
  });

  it('does not hold when this session already has a pending request against the identical tree — admitTestRequest would reuse it rather than execute fresh', () => {
    mockRunTestCommands.mockImplementation(() => new Promise(() => {}));
    const admission = admitTestRequest(
      baseSpec({
        projectId: 'proj-hold-pending',
        contentHash: 'pending-hash',
        sessionId: 'session-pending',
      }),
    );
    admission.result.catch(() => {});

    expect(
      checkTestRequestHold({
        projectId: 'proj-hold-pending',
        sessionId: 'session-pending',
        contentHash: 'pending-hash',
        runKind: 'full',
        baseSha: null,
      }),
    ).toEqual({ held: false });
  });

  it('does not hold when an in-flight (coalescing) run already exists for this exact key', () => {
    mockRunTestCommands.mockImplementation(() => new Promise(() => {}));
    const admission = admitTestRequest(
      baseSpec({
        projectId: 'proj-hold-inflight',
        contentHash: 'inflight-hash',
      }),
    );
    admission.result.catch(() => {});

    expect(
      checkTestRequestHold(
        holdParams({
          projectId: 'proj-hold-inflight',
          contentHash: 'inflight-hash',
        }),
      ),
    ).toEqual({ held: false });
  });
});

describe('runProjectTestRequest — coalescing', () => {
  it('two concurrent requests for the same (project, content-hash) share one execution; the joiner reports joined=true and the shared runId', async () => {
    let resolveRun: (v: { passed: boolean; output: string }) => void;
    mockRunTestCommands.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRun = resolve;
        }),
    );

    const spec = baseSpec();
    const p1 = runProjectTestRequest(spec);
    const p2 = runProjectTestRequest(spec);

    await vi.waitFor(() => expect(mockRunTestCommands).toHaveBeenCalled());
    resolveRun!({ passed: true, output: 'ok' });
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    expect(r1.passed).toBe(true);
    expect(r1.joined).toBe(false);
    expect(r2.joined).toBe(true);
    expect(r2.runId).toBe(r1.runId);
  });

  it('a worktree edited between admission and execution is withdrawn as content_changed without running commands', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });
    mockComputeHash.mockResolvedValueOnce('hash-edited');

    const r = await runProjectTestRequest(
      baseSpec({ contentHash: 'hash-stale' }),
    );

    expect(r.passed).toBe(false);
    expect(r.superseded).toBe(true);
    expect(r.supersededBy).toBe('content_changed');
    expect(mockRunTestCommands).not.toHaveBeenCalled();
    const row = getTestRequestRunById(r.runId);
    expect(row?.state).toBe('failed');
    expect(row?.superseded_by).toBe('content_changed');
  });

  it('fails closed when re-hashing at execution start throws, and still releases the permit', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });
    mockComputeHash.mockRejectedValueOnce(new Error('boom'));

    const r = await runProjectTestRequest(
      baseSpec({ contentHash: 'hash-throws' }),
    );
    expect(r.superseded).toBe(true);
    expect(r.supersededBy).toBe('content_changed');
    expect(mockRunTestCommands).not.toHaveBeenCalled();

    const next = await runProjectTestRequest(
      baseSpec({ contentHash: 'hash-after-throw' }),
    );
    expect(next.passed).toBe(true);
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
  });

  it('an unchanged tree still executes normally', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });
    const r = await runProjectTestRequest(
      baseSpec({ contentHash: 'hash-unchanged' }),
    );
    expect(r.passed).toBe(true);
    expect(r.superseded).toBeUndefined();
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
  });

  it('a different content-hash starts an independent execution', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    await runProjectTestRequest(baseSpec({ contentHash: 'hash-a' }));
    await runProjectTestRequest(baseSpec({ contentHash: 'hash-b' }));

    expect(mockRunTestCommands).toHaveBeenCalledTimes(2);
  });

  it('a scoped run and a full run against the identical content-hash execute independently and are stored as two distinct rows, each queryable by run_kind', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    // Distinct, non-overlapping commands — this test asserts run_kind
    // independence, not the coverage-reuse mechanism (see the "admitTestRequest
    // — coverage reuse" describe block for that), so the two runs must not
    // be eligible to cover one another.
    await runProjectTestRequest(
      baseSpec({
        contentHash: 'hash-kind',
        runKind: 'full',
        commands: ['npm run full-only'],
      }),
    );
    await runProjectTestRequest(
      baseSpec({
        contentHash: 'hash-kind',
        runKind: 'scoped',
        commands: ['npm run scoped-only'],
      }),
    );

    expect(mockRunTestCommands).toHaveBeenCalledTimes(2);
    const rows = db
      .prepare(
        `SELECT run_kind, base_sha FROM test_request_runs WHERE project_id = ? AND content_hash = ? ORDER BY run_kind`,
      )
      .all('proj-1', 'hash-kind') as Array<{
      run_kind: string;
      base_sha: string | null;
    }>;
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.run_kind).sort()).toEqual(['full', 'scoped']);

    const scoped = getLatestTestRequestRun('proj-1', 'hash-kind', 'scoped');
    const full = getLatestTestRequestRun('proj-1', 'hash-kind', 'full');
    expect(scoped?.run_kind).toBe('scoped');
    expect(full?.run_kind).toBe('full');
    expect(scoped?.id).not.toBe(full?.id);
  });

  it('a run with no runKind stated defaults to full and stores base_sha NULL', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    await runProjectTestRequest(baseSpec({ contentHash: 'hash-default-kind' }));

    const row = getLatestTestRequestRun('proj-1', 'hash-default-kind');
    expect(row?.run_kind).toBe('full');
    expect(row?.base_sha).toBeNull();
  });

  it('a base-relative scoped run (e.g. vitest --changed) stores its base_sha', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    await runProjectTestRequest(
      baseSpec({
        contentHash: 'hash-base-relative',
        runKind: 'scoped',
        baseSha: 'abc123',
      }),
    );

    const row = getLatestTestRequestRun(
      'proj-1',
      'hash-base-relative',
      'scoped',
    );
    expect(row?.run_kind).toBe('scoped');
    expect(row?.base_sha).toBe('abc123');
  });

  it('a marker-exclusion scoped run (no base dependency) stores base_sha NULL', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    await runProjectTestRequest(
      baseSpec({ contentHash: 'hash-marker-exclusion', runKind: 'scoped' }),
    );

    const row = getLatestTestRequestRun(
      'proj-1',
      'hash-marker-exclusion',
      'scoped',
    );
    expect(row?.run_kind).toBe('scoped');
    expect(row?.base_sha).toBeNull();
  });

  it('records a completed run in test_request_runs, linked to the originating session', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: false, output: 'boom' });

    await runProjectTestRequest(
      baseSpec({ contentHash: 'hash-c', sessionId: 'session-1' }),
    );

    const row = db
      .prepare(
        `SELECT r.state, o.output, r.session_id, r.failure_reason FROM test_request_runs r
         LEFT JOIN test_request_run_output o ON o.run_id = r.id WHERE r.project_id = ? AND r.content_hash = ?`,
      )
      .get('proj-1', 'hash-c') as {
      state: string;
      output: string;
      session_id: string | null;
      failure_reason: string | null;
    };
    expect(row.state).toBe('failed');
    expect(row.output).toBe('boom');
    expect(row.session_id).toBe('session-1');
    expect(row.failure_reason).toBe('generic');
  });

  it('captures requested_at at call time, before a queued run acquires its permit', async () => {
    vi.useFakeTimers();
    try {
      typedSetSetting('test_request_max_concurrent', 1);
      const resolvers: Array<(v: { passed: boolean; output: string }) => void> =
        [];
      mockRunTestCommands.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvers.push(resolve);
          }),
      );

      const holder = runProjectTestRequest(
        baseSpec({ contentHash: 'hash-d-holder' }),
      );
      await vi.waitFor(() => expect(resolvers).toHaveLength(1));

      const before = Date.now();
      const run = runProjectTestRequest(baseSpec({ contentHash: 'hash-d' }));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(resolvers).toHaveLength(1);

      resolvers[0]({ passed: true, output: 'ok' });
      await holder;
      await vi.waitFor(() => expect(resolvers).toHaveLength(2));
      resolvers[1]({ passed: true, output: 'ok' });
      await run;

      const row = db
        .prepare(
          `SELECT requested_at, started_at FROM test_request_runs WHERE project_id = ? AND content_hash = ?`,
        )
        .get('proj-1', 'hash-d') as {
        requested_at: number;
        started_at: number;
      };
      expect(row.requested_at).toBe(before);
      expect(row.started_at).toBeGreaterThan(row.requested_at);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts a run as soon as it holds a permit, with no timer advance, even when host memory headroom is refused', async () => {
    vi.useFakeTimers();
    try {
      mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

      await runProjectTestRequest(
        baseSpec({ contentHash: 'hash-no-admission-wait' }),
      );

      expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
      const row = db
        .prepare(
          `SELECT started_at FROM test_request_runs WHERE content_hash = ?`,
        )
        .get('hash-no-admission-wait') as { started_at: number | null };
      expect(row.started_at).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('with capacity 2 and two runs in flight, a third run starts as soon as one releases and records concurrent_run_count 1', async () => {
    typedSetSetting('test_request_max_concurrent', 2);
    const resolvers: Array<(v: { passed: boolean; output: string }) => void> =
      [];
    mockRunTestCommands.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const p1 = runProjectTestRequest(
      baseSpec({ contentHash: 'cap-a', worktreePath: '/tmp/wt-cap-a' }),
    );
    const p2 = runProjectTestRequest(
      baseSpec({ contentHash: 'cap-b', worktreePath: '/tmp/wt-cap-b' }),
    );
    const p3 = runProjectTestRequest(
      baseSpec({ contentHash: 'cap-c', worktreePath: '/tmp/wt-cap-c' }),
    );
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));

    resolvers[0]({ passed: true, output: 'ok' });
    await vi.waitFor(() => expect(resolvers).toHaveLength(3));

    resolvers[1]({ passed: true, output: 'ok' });
    resolvers[2]({ passed: true, output: 'ok' });
    await Promise.all([p1, p2, p3]);

    const row = db
      .prepare(
        `SELECT concurrent_run_count FROM test_request_runs WHERE content_hash = 'cap-c'`,
      )
      .get() as { concurrent_run_count: number };
    expect(row.concurrent_run_count).toBe(1);
  });

  it('distinguishes timeout, oom-kill, and generic failure sub-reasons', async () => {
    mockRunTestCommands.mockResolvedValueOnce({
      passed: false,
      output: 'timed out',
      timedOut: true,
    });
    await runProjectTestRequest(baseSpec({ contentHash: 'hash-timeout' }));

    mockRunTestCommands.mockResolvedValueOnce({
      passed: false,
      output: 'oom',
      oomKilled: true,
    });
    await runProjectTestRequest(baseSpec({ contentHash: 'hash-oom' }));

    mockRunTestCommands.mockResolvedValueOnce({
      passed: false,
      output: 'nonzero exit',
    });
    await runProjectTestRequest(baseSpec({ contentHash: 'hash-generic' }));

    mockRunTestCommands.mockResolvedValueOnce({
      passed: false,
      output: '$ uv run task test\nspawn /bin/sh ENOENT',
      spawnFailed: true,
    });
    await runProjectTestRequest(baseSpec({ contentHash: 'hash-spawn' }));

    const reasonFor = (contentHash: string) =>
      (
        db
          .prepare(
            `SELECT failure_reason FROM test_request_runs WHERE project_id = ? AND content_hash = ?`,
          )
          .get('proj-1', contentHash) as { failure_reason: string }
      ).failure_reason;

    expect(reasonFor('hash-timeout')).toBe('timeout');
    expect(reasonFor('hash-oom')).toBe('oom_killed');
    expect(reasonFor('hash-generic')).toBe('generic');
    // Distinct from 'generic' — the runner never executed at all, so this
    // must never be indistinguishable from an ordinary suite failure.
    expect(reasonFor('hash-spawn')).toBe('execution_failed');
  });

  it('classifies a timed-out run whose output matches a configured crash signature as worker_crash, not timeout', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      test_report_glob: '',
      test_crash_signatures: ['node down: Not properly terminated'],
    });
    mockRunTestCommands.mockResolvedValueOnce({
      passed: false,
      output:
        "[gw3] node down: Not properly terminated\nreplacing crashed worker gw3\nworker gw3 crashed while running 'tests/foo.py::test_bar'",
      timedOut: true,
    });
    await runProjectTestRequest(baseSpec({ contentHash: 'hash-worker-crash' }));

    const reasonFor = (contentHash: string) =>
      (
        db
          .prepare(
            `SELECT failure_reason FROM test_request_runs WHERE project_id = ? AND content_hash = ?`,
          )
          .get('proj-1', contentHash) as { failure_reason: string }
      ).failure_reason;

    expect(reasonFor('hash-worker-crash')).toBe('worker_crash');
  });

  it('keeps failure_reason=timeout for a timed-out run when test_crash_signatures is unset or empty', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({ test_report_glob: '' });
    mockRunTestCommands.mockResolvedValueOnce({
      passed: false,
      output: '[gw3] node down: Not properly terminated',
      timedOut: true,
    });
    await runProjectTestRequest(
      baseSpec({ contentHash: 'hash-timeout-no-signatures' }),
    );

    const row = db
      .prepare(
        `SELECT failure_reason FROM test_request_runs WHERE project_id = ? AND content_hash = ?`,
      )
      .get('proj-1', 'hash-timeout-no-signatures') as {
      failure_reason: string;
    };
    expect(row.failure_reason).toBe('timeout');
  });

  describe('environment_failure classification', () => {
    const ENV_SIG = '[vitest-worker]: Timeout calling';
    const ENV_OUT = '[vitest-worker]: Timeout calling "onTaskUpdate"';
    const reasonFor = (contentHash: string) =>
      (
        db
          .prepare(
            `SELECT failure_reason FROM test_request_runs WHERE project_id = ? AND content_hash = ?`,
          )
          .get('proj-1', contentHash) as { failure_reason: string }
      ).failure_reason;

    it('classifies a non-timed-out failed run matching a declared environment signature as environment_failure', async () => {
      mockLoadOrchestratorConfig.mockReturnValue({
        test_report_glob: '',
        test_environment_failure_signatures: [ENV_SIG],
      });
      mockRunTestCommands.mockResolvedValueOnce({
        passed: false,
        output: ENV_OUT,
      });
      await runProjectTestRequest(baseSpec({ contentHash: 'hash-env' }));
      expect(reasonFor('hash-env')).toBe('environment_failure');
    });

    it('stays generic when no environment signature is declared', async () => {
      mockLoadOrchestratorConfig.mockReturnValue({ test_report_glob: '' });
      mockRunTestCommands.mockResolvedValueOnce({
        passed: false,
        output: ENV_OUT,
      });
      await runProjectTestRequest(baseSpec({ contentHash: 'hash-env-none' }));
      expect(reasonFor('hash-env-none')).toBe('generic');
    });

    it('keeps timeout for a timed-out run matching only an environment signature', async () => {
      mockLoadOrchestratorConfig.mockReturnValue({
        test_report_glob: '',
        test_environment_failure_signatures: [ENV_SIG],
      });
      mockRunTestCommands.mockResolvedValueOnce({
        passed: false,
        output: ENV_OUT,
        timedOut: true,
      });
      await runProjectTestRequest(baseSpec({ contentHash: 'hash-env-to' }));
      expect(reasonFor('hash-env-to')).toBe('timeout');
    });

    it('keeps worker_crash for a timed-out run matching a crash signature even when an environment signature also matches', async () => {
      mockLoadOrchestratorConfig.mockReturnValue({
        test_report_glob: '',
        test_crash_signatures: ['node down'],
        test_environment_failure_signatures: [ENV_SIG],
      });
      mockRunTestCommands.mockResolvedValueOnce({
        passed: false,
        output: `node down\n${ENV_OUT}`,
        timedOut: true,
      });
      await runProjectTestRequest(baseSpec({ contentHash: 'hash-env-crash' }));
      expect(reasonFor('hash-env-crash')).toBe('worker_crash');
    });

    it('classifies a failed command that exited 127 as environment_failure with no signature declared', async () => {
      mockLoadOrchestratorConfig.mockReturnValue({ test_report_glob: '' });
      mockRunTestCommands.mockResolvedValueOnce({
        passed: false,
        output: 'sh: 1: vitest: not found',
        failedCommand: 'npm --prefix web run test',
        failedExitCode: 127,
      });
      await runProjectTestRequest(baseSpec({ contentHash: 'hash-127' }));
      expect(reasonFor('hash-127')).toBe('environment_failure');
    });

    it('stays generic for a failed command that exited 1', async () => {
      mockLoadOrchestratorConfig.mockReturnValue({ test_report_glob: '' });
      mockRunTestCommands.mockResolvedValueOnce({
        passed: false,
        output: '1 failed',
        failedCommand: 'npm test',
        failedExitCode: 1,
      });
      await runProjectTestRequest(baseSpec({ contentHash: 'hash-exit1' }));
      expect(reasonFor('hash-exit1')).toBe('generic');
    });

    it('a settled environment_failure is never replayed — a request on the same tree starts a fresh run', async () => {
      mockLoadOrchestratorConfig.mockReturnValue({ test_report_glob: '' });
      mockRunTestCommands.mockResolvedValueOnce({
        passed: false,
        output: 'sh: 1: vitest: not found',
        failedCommand: 'npm run test',
        failedExitCode: 127,
      });
      await runProjectTestRequest(baseSpec({ contentHash: 'hash-127-retry' }));

      mockRunTestCommands.mockResolvedValueOnce({ passed: true, output: 'ok' });
      const admission = admitTestRequest(
        baseSpec({ contentHash: 'hash-127-retry' }),
      );
      const result = await admission.result;

      expect(mockRunTestCommands).toHaveBeenCalledTimes(2);
      expect(admission.unchangedReplay).toBe(false);
      expect(result.passed).toBe(true);
      const count = (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM test_request_runs WHERE project_id = ? AND content_hash = ?`,
          )
          .get('proj-1', 'hash-127-retry') as { n: number }
      ).n;
      expect(count).toBe(2);
    });
  });

  it('a spawn failure is never replayed as a cached unchangedReplay result — a retry against the same tree re-executes', async () => {
    mockRunTestCommands.mockResolvedValueOnce({
      passed: false,
      output: 'spawn /bin/sh ENOENT',
      spawnFailed: true,
    });
    await runProjectTestRequest(baseSpec({ contentHash: 'hash-spawn-retry' }));

    mockRunTestCommands.mockResolvedValueOnce({ passed: true, output: 'ok' });
    const admission = admitTestRequest(
      baseSpec({ contentHash: 'hash-spawn-retry' }),
    );
    const retryResult = await admission.result;

    expect(mockRunTestCommands).toHaveBeenCalledTimes(2);
    expect(admission.unchangedReplay).toBe(false);
    expect(retryResult.unchangedReplay).toBe(false);
    expect(retryResult.passed).toBe(true);
  });

  it('an interrupted_running row is never replayed as an unchangedReplay verdict — a retry re-executes', async () => {
    insertTestRequestRun(
      'interrupted-run',
      'proj-1',
      'hash-interrupted',
      null,
      Date.now(),
    );
    recoverInterruptedTestRequestRuns();

    mockRunTestCommands.mockResolvedValueOnce({ passed: true, output: 'ok' });
    const admission = admitTestRequest(
      baseSpec({ contentHash: 'hash-interrupted' }),
    );
    const result = await admission.result;

    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    expect(admission.unchangedReplay).toBe(false);
    expect(result.unchangedReplay).toBe(false);
    expect(result.passed).toBe(true);
  });

  it('an ordinary settled failure IS replayed as unchangedReplay on a subsequent request against the same tree', async () => {
    // A genuine failure (as opposed to a whole-process crash) carries a
    // structured result — that's what makes it a verdict getLatestTestRequestRun
    // will hand back instead of triggering a fresh run.
    mockLoadOrchestratorConfig.mockReturnValue({ test_report_glob: '*.xml' });
    mockCollectStructuredTestResult.mockReturnValue({
      format: 'junit-xml',
      suites: [],
      totals: { passed: 0, failed: 1, skipped: 0, errors: 0 },
      durationMsTotal: 5,
    });
    mockRunTestCommands.mockResolvedValueOnce({
      passed: false,
      output: 'assertion failed',
    });
    await runProjectTestRequest(
      baseSpec({ contentHash: 'hash-ordinary-replay' }),
    );

    const admission = admitTestRequest(
      baseSpec({ contentHash: 'hash-ordinary-replay' }),
    );
    const replay = await admission.result;

    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    expect(admission.unchangedReplay).toBe(true);
    expect(replay.unchangedReplay).toBe(true);
    expect(replay.passed).toBe(false);
  });
});

describe('getLatestTestRequestRun — a crash with no verdict must not squat the cache slot', () => {
  function insertResultRow(runId: string): void {
    db.prepare(
      `INSERT INTO test_run_results (test_request_run_id, project_id, test_id, name, outcome, duration_ms, created_at)
       VALUES (?, 'proj-1', 'some-test', 'some-test', 'passed', 10, ?)`,
    ).run(runId, Date.now());
  }

  it('excludes a settled row with structured_result NULL and zero test_run_results rows (a crash, not a verdict)', () => {
    insertTestRequestRun('crash-1', 'proj-1', 'hash-crash-1', null, Date.now());
    completeTestRequestRun('crash-1', 'failed', 'vitest: not found', 'generic');

    expect(getLatestTestRequestRun('proj-1', 'hash-crash-1')).toBeUndefined();
  });

  it('still returns a settled failed row with zero test_run_results but a non-null structured_result', () => {
    insertTestRequestRun(
      'verdict-1',
      'proj-1',
      'hash-verdict-1',
      null,
      Date.now(),
    );
    completeTestRequestRun(
      'verdict-1',
      'failed',
      'one test failed',
      'generic',
      '{"summary":"1 failed"}',
    );

    const row = getLatestTestRequestRun('proj-1', 'hash-verdict-1');
    expect(row?.id).toBe('verdict-1');
  });

  it('still returns a settled failed row with test_run_results rows but a null structured_result', () => {
    insertTestRequestRun(
      'verdict-2',
      'proj-1',
      'hash-verdict-2',
      null,
      Date.now(),
    );
    completeTestRequestRun('verdict-2', 'failed', 'one test failed', 'generic');
    insertResultRow('verdict-2');

    const row = getLatestTestRequestRun('proj-1', 'hash-verdict-2');
    expect(row?.id).toBe('verdict-2');
  });

  it('still returns a normal failed run with per-test rows — a real failing verdict is unaffected', () => {
    insertTestRequestRun(
      'failed-verdict-1',
      'proj-1',
      'hash-failed-1',
      null,
      Date.now(),
    );
    completeTestRequestRun(
      'failed-verdict-1',
      'failed',
      'one test failed',
      'generic',
    );
    insertResultRow('failed-verdict-1');

    const row = getLatestTestRequestRun('proj-1', 'hash-failed-1');
    expect(row?.id).toBe('failed-verdict-1');
    expect(row?.state).toBe('failed');
  });

  it('excludes a crash row even when failure_reason is generic — the discriminator is result-presence, not the reason string', () => {
    insertTestRequestRun('crash-2', 'proj-1', 'hash-crash-2', null, Date.now());
    completeTestRequestRun('crash-2', 'failed', 'boom', 'generic');

    const row = getLatestTestRequestRun('proj-1', 'hash-crash-2');
    expect(row).toBeUndefined();
  });

  it('preserves the existing run_kind = "full" scoping alongside the new verdict filter', () => {
    insertTestRequestRun(
      'crash-scoped',
      'proj-1',
      'hash-crash-scoped',
      null,
      Date.now(),
      null,
      undefined,
      undefined,
      'running',
      'scoped',
    );
    completeTestRequestRun(
      'crash-scoped',
      'failed',
      'one test failed',
      'generic',
      '{"summary":"1 failed"}',
    );

    expect(
      getLatestTestRequestRun('proj-1', 'hash-crash-scoped', 'full'),
    ).toBeUndefined();
    expect(
      getLatestTestRequestRun('proj-1', 'hash-crash-scoped', 'scoped')?.id,
    ).toBe('crash-scoped');
  });

  it('with only a crash row present for a content hash, a fresh test request runs instead of short-circuiting on the cached crash', async () => {
    insertTestRequestRun('crash-3', 'proj-1', 'hash-crash-3', null, Date.now());
    completeTestRequestRun('crash-3', 'failed', 'vitest: not found', 'generic');

    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });
    await runProjectTestRequest(baseSpec({ contentHash: 'hash-crash-3' }));

    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);

    const rows = db
      .prepare(
        `SELECT id, state FROM test_request_runs WHERE project_id = ? AND content_hash = ? ORDER BY rowid`,
      )
      .all('proj-1', 'hash-crash-3') as Array<{ id: string; state: string }>;
    expect(rows.map((r) => r.id)).toContain('crash-3');
    expect(rows.length).toBe(2);
  });

  it('excludes a settled passed row with structured_result NULL and test_report_acquisition_attempted=1 — a "pass" with no evidence any assertion ran', () => {
    insertTestRequestRun(
      'vacuous-1',
      'proj-1',
      'hash-vacuous-1',
      null,
      Date.now(),
    );
    completeTestRequestRun(
      'vacuous-1',
      'passed',
      'exited 0',
      null,
      null,
      false,
      true,
    );

    expect(getLatestTestRequestRun('proj-1', 'hash-vacuous-1')).toBeUndefined();
  });

  it('still returns a settled passed row with test_report_acquisition_attempted=1 and a non-null structured_result — a genuine verdict', () => {
    insertTestRequestRun(
      'verdict-3',
      'proj-1',
      'hash-verdict-3',
      null,
      Date.now(),
    );
    completeTestRequestRun(
      'verdict-3',
      'passed',
      '5 passed',
      null,
      '{"summary":"5 passed"}',
      false,
      true,
    );

    const row = getLatestTestRequestRun('proj-1', 'hash-verdict-3');
    expect(row?.id).toBe('verdict-3');
  });

  it('still returns a settled passed row with structured_result NULL when test_report_acquisition_attempted=0 — no report glob configured is not a vacuousness signal', () => {
    insertTestRequestRun(
      'verdict-4',
      'proj-1',
      'hash-verdict-4',
      null,
      Date.now(),
    );
    completeTestRequestRun(
      'verdict-4',
      'passed',
      'exited 0, no glob configured',
      null,
      null,
      false,
      false,
    );

    const row = getLatestTestRequestRun('proj-1', 'hash-verdict-4');
    expect(row?.id).toBe('verdict-4');
  });
});

describe('runProjectTestRequest — checkout install lock', () => {
  it('a test run in flight causes a concurrently-requested install-deps to wait until the run settles', async () => {
    insertProject({
      id: 'proj-lock-a',
      name: 'Lock A',
      project_dir: '/tmp/checkout-lock-a',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    let resolveRun: (v: { passed: boolean; output: string }) => void;
    mockRunTestCommands.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRun = resolve;
        }),
    );

    const runPromise = runProjectTestRequest(
      baseSpec({ projectId: 'proj-lock-a', contentHash: 'lock-hash-a' }),
    );
    await vi.waitFor(() => expect(mockRunTestCommands).toHaveBeenCalled());

    let installRan = false;
    const installPromise = withCheckoutInstallLock(
      '/tmp/checkout-lock-a',
      async () => {
        installRan = true;
      },
    );

    // Give the install a chance to run prematurely before the test run settles.
    await new Promise((r) => setTimeout(r, 10));
    expect(installRan).toBe(false);

    resolveRun!({ passed: true, output: 'ok' });
    await runPromise;
    await installPromise;
    expect(installRan).toBe(true);
  });

  it('an install-deps in flight causes a concurrently-requested test run to wait until the install completes', async () => {
    insertProject({
      id: 'proj-lock-b',
      name: 'Lock B',
      project_dir: '/tmp/checkout-lock-b',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    let releaseInstall: () => void;
    const installPromise = withCheckoutInstallLock(
      '/tmp/checkout-lock-b',
      () =>
        new Promise<void>((resolve) => {
          releaseInstall = resolve;
        }),
    );

    const runPromise = runProjectTestRequest(
      baseSpec({
        projectId: 'proj-lock-b',
        contentHash: 'lock-hash-b',
        worktreePath: '/tmp/checkout-lock-b',
      }),
    );

    await new Promise((r) => setTimeout(r, 10));
    expect(mockRunTestCommands).not.toHaveBeenCalled();

    releaseInstall!();
    await installPromise;
    await runPromise;
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
  });

  it('two runs against different project checkouts do not serialize against each other', async () => {
    insertProject({
      id: 'proj-lock-c1',
      name: 'Lock C1',
      project_dir: '/tmp/checkout-lock-c1',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    insertProject({
      id: 'proj-lock-c2',
      name: 'Lock C2',
      project_dir: '/tmp/checkout-lock-c2',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });

    let releaseInstall: () => void;
    const installPromise = withCheckoutInstallLock(
      '/tmp/checkout-lock-c1',
      () =>
        new Promise<void>((resolve) => {
          releaseInstall = resolve;
        }),
    );

    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });
    const runPromise = runProjectTestRequest(
      baseSpec({
        projectId: 'proj-lock-c2',
        contentHash: 'lock-hash-c2',
        worktreePath: '/tmp/checkout-lock-c2',
      }),
    );

    await runPromise;
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);

    releaseInstall!();
    await installPromise;
  });

  it('a project whose worktrees provision their own dependencies does not acquire the lock', async () => {
    insertProject({
      id: 'proj-lock-bootstrap',
      name: 'Lock Bootstrap',
      project_dir: '/tmp/checkout-lock-bootstrap',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    mockLoadOrchestratorConfig.mockReturnValue({
      test_report_glob: '',
      bootstrap_script: './scripts/bootstrap.sh',
    });
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    let releaseInstall: () => void;
    const installPromise = withCheckoutInstallLock(
      '/tmp/checkout-lock-bootstrap',
      () =>
        new Promise<void>((resolve) => {
          releaseInstall = resolve;
        }),
    );

    // The run must not wait on the held install lock, since this project's
    // worktrees don't share the checkout's node_modules.
    await runProjectTestRequest(
      baseSpec({
        projectId: 'proj-lock-bootstrap',
        contentHash: 'lock-hash-bootstrap',
        worktreePath: '/tmp/checkout-lock-bootstrap',
      }),
    );
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);

    releaseInstall!();
    await installPromise;
  });

  it('the lock is released when the guarded operation throws, and a later acquirer is not deadlocked', async () => {
    await expect(
      withCheckoutInstallLock('/tmp/checkout-lock-throw', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    let secondRan = false;
    await withCheckoutInstallLock('/tmp/checkout-lock-throw', async () => {
      secondRan = true;
    });
    expect(secondRan).toBe(true);
  });

  it('the lock map entry self-cleans once the chain for a checkout is idle', async () => {
    const before = __checkoutInstallLockMapSizeForTest();
    await withCheckoutInstallLock('/tmp/checkout-lock-selfclean', async () => {
      // no-op
    });
    expect(__checkoutInstallLockMapSizeForTest()).toBe(before);
  });

  it('two concurrently-requested test runs against the same project checkout do not serialize against each other', async () => {
    insertProject({
      id: 'proj-lock-readers',
      name: 'Lock Readers',
      project_dir: '/tmp/checkout-lock-readers',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    const resolvers: Array<(v: { passed: boolean; output: string }) => void> =
      [];
    mockRunTestCommands.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const p1 = runProjectTestRequest(
      baseSpec({
        projectId: 'proj-lock-readers',
        contentHash: 'lock-readers-a',
        worktreePath: '/tmp/checkout-lock-readers',
      }),
    );
    const p2 = runProjectTestRequest(
      baseSpec({
        projectId: 'proj-lock-readers',
        contentHash: 'lock-readers-b',
        worktreePath: '/tmp/checkout-lock-readers-2',
      }),
    );

    // Both runs must be admitted into runTestCommands concurrently — the
    // checkout lock must not cut same-project run concurrency to 1.
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(2),
    );

    resolvers.forEach((resolve) => resolve({ passed: true, output: 'ok' }));
    await Promise.all([p1, p2]);
  });
});

describe('runProjectTestRequest — the lane never fails fast', () => {
  it('executes every subsequent command when an earlier one fails, using the real runTestCommands rather than the module mock', async () => {
    const actual = await vi.importActual<
      typeof import('../../session/test-runner')
    >('../../session/test-runner');
    mockRunTestCommands.mockImplementation(actual.runTestCommands);

    const result = await runProjectTestRequest(
      baseSpec({
        contentHash: 'hash-no-failfast-real',
        commands: ['exit 1', 'echo backend-suite-ran'],
        timeoutSec: 10,
      }),
    );

    expect(result.passed).toBe(false);
    // Both commands' own '$ <cmd>' markers must be present — proof the
    // second command actually ran rather than the loop breaking after the
    // first command's failure.
    expect(result.output).toContain('$ exit 1');
    expect(result.output).toContain('$ echo backend-suite-ran');
    expect(result.output).toContain('backend-suite-ran');
  });

  it('never passes failFast: true to runTestCommands', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    await runProjectTestRequest(
      baseSpec({ contentHash: 'hash-no-failfast-opt' }),
    );

    expect(mockRunTestCommands).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.any(Number),
      expect.any(Function),
      expect.objectContaining({ failFast: false }),
    );
  });

  it('a base probe (no originating session) whose frontend command fails still records backend failures in its per-test results', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      test_report_glob: 'reports/*.xml',
    });
    mockRunTestCommands.mockResolvedValue({
      passed: false,
      output: 'frontend failed\nbackend failed',
    });
    mockCollectStructuredTestResult.mockReturnValue({
      format: 'junit-xml',
      suites: [
        {
          name: 'frontend',
          tests: [
            {
              id: 'frontend-test',
              name: 'frontend-test',
              outcome: 'failed',
              durationMs: 5,
            },
          ],
        },
        {
          name: 'backend',
          tests: [
            {
              id: 'backend-test',
              name: 'backend-test',
              outcome: 'failed',
              durationMs: 7,
            },
          ],
        },
      ],
      totals: { passed: 0, failed: 2, skipped: 0, errors: 0 },
      durationMsTotal: 12,
    });

    await runProjectTestRequest(
      baseSpec({
        contentHash: 'hash-base-probe',
        commands: [
          'npm run test -w packages/frontend',
          'npm run test -w packages/backend',
        ],
        sessionId: null,
      }),
    );

    const run = getLatestTestRequestRun('proj-1', 'hash-base-probe')!;
    expect(run.session_id).toBeNull();
    await ingestTestRunResults(run);

    const testIds = listTestRunResultsForRun(run.id).map((r) => r.test_id);
    expect(testIds).toContain('frontend-test');
    expect(testIds).toContain('backend-test');
  });
});

describe('runProjectTestRequest — verify run_kind (failFast/env/failed_command)', () => {
  it('forwards spec.failFast through to runTestCommands, and defaults to false when omitted', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    await runProjectTestRequest(
      baseSpec({
        contentHash: 'hash-verify-failfast',
        runKind: 'verify',
        failFast: true,
      }),
    );

    expect(mockRunTestCommands).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.any(Number),
      expect.any(Function),
      expect.objectContaining({ failFast: true }),
    );
  });

  it('forwards spec.env through to runTestCommands', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });
    const env = { ...process.env, UV_CACHE_DIR: '/tmp/scoped-cache' };

    await runProjectTestRequest(
      baseSpec({ contentHash: 'hash-verify-env', runKind: 'verify', env }),
    );

    expect(mockRunTestCommands).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.any(Number),
      expect.any(Function),
      expect.objectContaining({ env }),
    );
  });

  it('persists the first failing command onto test_request_runs.failed_command for a fail-fast verify run', async () => {
    mockRunTestCommands.mockResolvedValue({
      passed: false,
      output: 'pyright failed',
      failedCommand: 'uv run pyright',
    });

    await runProjectTestRequest(
      baseSpec({
        contentHash: 'hash-verify-failed-command',
        runKind: 'verify',
        failFast: true,
        commands: ['uv run pyright', 'uv run task test'],
      }),
    );

    // A report-less failing row is intentionally excluded from
    // getLatestTestRequestRun's own lookup (see getRawRun's doc comment) —
    // query the raw row to confirm the column was persisted regardless.
    const run = getRawRun('hash-verify-failed-command', 'verify')!;
    expect(run.failed_command).toBe('uv run pyright');
  });

  it('leaves failed_command null for a passing run', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    await runProjectTestRequest(
      baseSpec({
        contentHash: 'hash-verify-passed',
        runKind: 'verify',
        failFast: true,
      }),
    );

    const run = getLatestTestRequestRun(
      'proj-1',
      'hash-verify-passed',
      'verify',
    )!;
    expect(run.failed_command).toBeNull();
  });

  it('a verify run and a full run against the identical content-hash never coalesce, and each is independently queryable by run_kind', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    // Distinct, non-overlapping commands — this test asserts run_kind
    // independence, not the coverage-reuse mechanism (see the "admitTestRequest
    // — coverage reuse" describe block for that), so the two runs must not
    // be eligible to cover one another.
    await runProjectTestRequest(
      baseSpec({
        contentHash: 'hash-verify-vs-full',
        runKind: 'full',
        commands: ['npm run full-only'],
      }),
    );
    await runProjectTestRequest(
      baseSpec({
        contentHash: 'hash-verify-vs-full',
        runKind: 'verify',
        commands: ['npm run verify-only'],
      }),
    );

    expect(mockRunTestCommands).toHaveBeenCalledTimes(2);
    expect(
      getLatestTestRequestRun('proj-1', 'hash-verify-vs-full', 'full'),
    ).toBeTruthy();
    expect(
      getLatestTestRequestRun('proj-1', 'hash-verify-vs-full', 'verify'),
    ).toBeTruthy();
  });

  it("a settled verify run's failed_command is replayed on a cache hit against an unchanged tree, with no fresh execution", async () => {
    mockRunTestCommands.mockResolvedValue({
      passed: false,
      output: 'tsc failed',
      failedCommand: 'tsc',
    });
    // getLatestTestRequestRun's settled-run guard only ever replays a
    // failed row that carries evidence of having actually executed
    // (structured_result, or a test_run_results row) — a report-less
    // failure is deliberately excluded (see getRawRun's doc comment) so it
    // is never mistaken for a genuine verdict. Give this run a
    // structured_result so it's eligible to be replayed at all.
    mockLoadOrchestratorConfig.mockReturnValue({
      test_report_glob: 'reports/*.xml',
    });
    mockCollectStructuredTestResult.mockReturnValue({
      format: 'junit-xml',
      suites: [],
      totals: { passed: 0, failed: 1, skipped: 0, errors: 0 },
      durationMsTotal: 10,
    });

    await runProjectTestRequest(
      baseSpec({
        contentHash: 'hash-verify-replay',
        runKind: 'verify',
        failFast: true,
      }),
    );
    mockRunTestCommands.mockClear();

    const replay = await runProjectTestRequest(
      baseSpec({
        contentHash: 'hash-verify-replay',
        runKind: 'verify',
        failFast: true,
      }),
    );

    expect(mockRunTestCommands).not.toHaveBeenCalled();
    expect(replay.passed).toBe(false);
    expect(replay.failedCommand).toBe('tsc');
    expect((replay as { unchangedReplay: boolean }).unchangedReplay).toBe(true);
  });

  it('a toolchain-version mismatch completes a verify run as failed with tool_infra_failure and never spawns a command', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    const result = await runProjectTestRequest(
      baseSpec({
        contentHash: 'hash-verify-tool-mismatch',
        runKind: 'verify',
        failFast: true,
        expectedToolVersions: [
          {
            version_command: 'echo actual-version',
            expected: 'never-matches-this-string',
          },
        ],
      }),
    );

    expect(mockRunTestCommands).not.toHaveBeenCalled();
    expect(result.passed).toBe(false);
    expect(
      (result as { isToolInfraFailure?: boolean }).isToolInfraFailure,
    ).toBe(true);
    // Excluded from getLatestTestRequestRun's own lookup — a report-less
    // failure carries no evidence of having executed (see getRawRun's doc
    // comment) — so assert against the raw row instead.
    const run = getRawRun('hash-verify-tool-mismatch', 'verify')!;
    expect(run.failure_reason).toBe('tool_infra_failure');
  });
});

describe('run_kind=verify samples in the per-test flip-rate / duration rollups', () => {
  it('commingle with full-run samples for the same test_id — listRecentValidTestDurations and computeTestFlipRateFlag are unfiltered by run_kind', () => {
    insertOutcomeSample('shared-test', 'passed', 100, {
      concurrentRunCount: 0,
      contentHash: 'tree-shared',
    });
    const verifyRunId = `verify-flip-run-${sampleSeq++}`;
    insertTestRequestRun(
      verifyRunId,
      'proj-1',
      'tree-shared',
      null,
      Date.now(),
      0,
      null,
      'pr_gate',
      'passed',
      'verify',
    );
    ingestTestRunResultsTx(
      verifyRunId,
      'proj-1',
      [
        {
          test_id: 'shared-test',
          name: 'shared-test',
          outcome: 'failed',
          duration_ms: 150,
        },
      ],
      0,
      false,
      false,
      null,
      'tree-shared',
    );

    // Both samples (one from an ordinary run, one from a 'verify' run) land
    // in the same digest, keyed only by test_id — a decision this task
    // deliberately keeps unfiltered rather than partitioning by run_kind.
    expect(listRecentValidTestDurations('shared-test', 10)).toEqual([150, 100]);
    const flag = computeTestFlipRateFlag('shared-test', 10, 1);
    expect(flag.sampleCount).toBe(2);
    expect(flag.transitionCount).toBe(1);
  });
});

describe('recoverInterruptedTestRequestRuns', () => {
  it('marks a leftover running row as failed with failure_reason interrupted_running and its existing output string, and invokes clearSupersededStructuredResults + broadcastRunStatus', () => {
    insertTestRequestRun('run-1', 'proj-1', 'hash-x', null, Date.now());
    // A superseded sibling row so clearSupersededStructuredResults' effect
    // (clearing an already-extracted older row's structured_result for the
    // same key) is observable.
    insertTestRequestRun(
      'run-1-older',
      'proj-1',
      'hash-x',
      null,
      Date.now() - 1,
    );
    completeTestRequestRun(
      'run-1-older',
      'passed',
      'ok',
      null,
      '{"suites":[]}',
    );
    ingestTestRunResultsTx('run-1-older', 'proj-1', [], 1, false, false, null);
    expect(listRunningTestRequestRuns()).toHaveLength(1);

    const broadcasts: Array<{ runId: string; status: string }> = [];
    setTestRequestLaneBroadcast((msg) => {
      if (msg.type === 'test_request_run_status') {
        broadcasts.push({ runId: msg.runId, status: msg.status });
      }
    });

    recoverInterruptedTestRequestRuns();
    setTestRequestLaneBroadcast(() => {});

    expect(listRunningTestRequestRuns()).toHaveLength(0);
    const row = db
      .prepare(
        `SELECT r.state, r.failure_reason, o.output FROM test_request_runs r
         LEFT JOIN test_request_run_output o ON o.run_id = r.id WHERE r.id = ?`,
      )
      .get('run-1') as {
      state: string;
      failure_reason: string;
      output: string;
    };
    expect(row.state).toBe('failed');
    expect(row.failure_reason).toBe('interrupted_running');
    expect(row.output).toBe(
      '[testRequestLane] backend restarted mid-run — treated as failed',
    );
    expect(broadcasts.some((b) => b.runId === 'run-1')).toBe(true);

    const olderRow = db
      .prepare(`SELECT structured_result FROM test_request_runs WHERE id = ?`)
      .get('run-1-older') as { structured_result: string | null };
    expect(olderRow.structured_result).toBeNull();
  });

  it('marks a leftover queued row as failed with failure_reason interrupted_queued and an output stating it never began executing, and invokes broadcastRunStatus', () => {
    insertTestRequestRun(
      'run-queued-1',
      'proj-1',
      'hash-queued-1',
      null,
      Date.now(),
      null,
      null,
      'session_request',
      'queued',
    );
    const before = db
      .prepare(`SELECT state FROM test_request_runs WHERE id = ?`)
      .get('run-queued-1') as { state: string };
    expect(before.state).toBe('queued');

    const broadcasts: Array<{ runId: string; status: string }> = [];
    setTestRequestLaneBroadcast((msg) => {
      if (msg.type === 'test_request_run_status') {
        broadcasts.push({ runId: msg.runId, status: msg.status });
      }
    });

    recoverInterruptedTestRequestRuns();
    setTestRequestLaneBroadcast(() => {});

    const after = db
      .prepare(
        `SELECT r.state, r.failure_reason, o.output FROM test_request_runs r
         LEFT JOIN test_request_run_output o ON o.run_id = r.id WHERE r.id = ?`,
      )
      .get('run-queued-1') as {
      state: string;
      failure_reason: string;
      output: string;
    };
    expect(after.state).toBe('failed');
    expect(after.failure_reason).toBe('interrupted_queued');
    expect(after.output).toContain('never began executing');
    expect(broadcasts.some((b) => b.runId === 'run-queued-1')).toBe(true);
  });

  it('gives a running row and a queued row swept together different failure_reason values', () => {
    insertTestRequestRun(
      'run-mixed-running',
      'proj-1',
      'hash-mixed-a',
      null,
      Date.now(),
    );
    insertTestRequestRun(
      'run-mixed-queued',
      'proj-1',
      'hash-mixed-b',
      null,
      Date.now(),
      null,
      null,
      'session_request',
      'queued',
    );

    recoverInterruptedTestRequestRuns();

    const rows = db
      .prepare(
        `SELECT id, failure_reason FROM test_request_runs WHERE id IN (?, ?)`,
      )
      .all('run-mixed-running', 'run-mixed-queued') as Array<{
      id: string;
      failure_reason: string;
    }>;
    const reasons = Object.fromEntries(
      rows.map((r) => [r.id, r.failure_reason]),
    );
    expect(reasons['run-mixed-running']).toBe('interrupted_running');
    expect(reasons['run-mixed-queued']).toBe('interrupted_queued');
    expect(reasons['run-mixed-running']).not.toBe(reasons['run-mixed-queued']);
  });
});

describe('admitTestRequest — durable queued state', () => {
  it('records the row as queued, queryable, before its semaphore permit is acquired', () => {
    insertProject({
      id: 'proj-queued-durable',
      name: 'Queued Durable',
      project_dir: '/tmp/proj-queued-durable',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    typedSetSetting('test_request_max_concurrent', 1);
    // Never resolves — the first request holds the only permit for the
    // whole test, so the second request's row stays queued throughout.
    mockRunTestCommands.mockImplementation(() => new Promise(() => {}));

    admitTestRequest(
      baseSpec({
        projectId: 'proj-queued-durable',
        contentHash: 'queued-durable-a',
      }),
    );
    const second = admitTestRequest(
      baseSpec({
        projectId: 'proj-queued-durable',
        contentHash: 'queued-durable-b',
      }),
    );

    const row = db
      .prepare(`SELECT state, producer FROM test_request_runs WHERE id = ?`)
      .get(second.runId) as { state: string; producer: string | null };
    expect(row.state).toBe('queued');
    expect(row.producer).toBe('session_request');
  });
});

// ── concurrent_run_count / oom_killed — validity signals captured at run time ──

describe('concurrent_run_count', () => {
  it('stores 0 — satisfying the concurrent_run_count = 0 validity predicate — for a run admitted with no concurrent peer', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    await runProjectTestRequest(baseSpec({ contentHash: 'hash-solo' }));

    const row = db
      .prepare(
        `SELECT concurrent_run_count FROM test_request_runs WHERE content_hash = ?`,
      )
      .get('hash-solo') as { concurrent_run_count: number };
    expect(row.concurrent_run_count).toBe(0);
  });

  it('stores a nonzero peer count — failing the concurrent_run_count = 0 validity predicate — for a run admitted alongside one concurrent peer', async () => {
    const resolvers: Array<(v: { passed: boolean; output: string }) => void> =
      [];
    mockRunTestCommands.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const p1 = runProjectTestRequest(
      baseSpec({ contentHash: 'hash-conc-1', worktreePath: '/tmp/wt-conc-1' }),
    );
    const p2 = runProjectTestRequest(
      baseSpec({ contentHash: 'hash-conc-2', worktreePath: '/tmp/wt-conc-2' }),
    );

    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(2),
    );
    resolvers.forEach((resolve) => resolve({ passed: true, output: 'ok' }));
    await Promise.all([p1, p2]);

    const rows = db
      .prepare(
        `SELECT concurrent_run_count FROM test_request_runs WHERE content_hash IN ('hash-conc-1', 'hash-conc-2') ORDER BY concurrent_run_count`,
      )
      .all() as { concurrent_run_count: number }[];
    const counts = rows.map((r) => r.concurrent_run_count);
    // Both runs are admitted concurrently (default global limit is 2),
    // so each recorded peer count (occupancy excluding self) must fall
    // within [0, 1] — and since both were in flight together, at least one
    // of them must have observed the other, i.e. a peer count of 1, which
    // fails the = 0 validity predicate.
    for (const count of counts) {
      expect(count).toBeGreaterThanOrEqual(0);
      expect(count).toBeLessThanOrEqual(1);
    }
    expect(Math.max(...counts)).toBe(1);
  });
});

describe('foreign_concurrent_run_count', () => {
  it('records 0 for both counts on a run with no peers at all', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    await runProjectTestRequest(baseSpec({ contentHash: 'hash-foreign-solo' }));

    const row = db
      .prepare(
        `SELECT concurrent_run_count, foreign_concurrent_run_count FROM test_request_runs WHERE content_hash = ?`,
      )
      .get('hash-foreign-solo') as {
      concurrent_run_count: number;
      foreign_concurrent_run_count: number;
    };
    expect(row.concurrent_run_count).toBe(0);
    expect(row.foreign_concurrent_run_count).toBe(0);
  });

  it('counts a peer running for a different project in both concurrent_run_count (host-wide, via the global semaphore) and foreign_concurrent_run_count (the other-project subset)', async () => {
    insertProject({
      id: 'proj-2',
      name: 'proj-2',
      project_dir: '/tmp/proj-2',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });

    const resolvers: Array<(v: { passed: boolean; output: string }) => void> =
      [];
    mockRunTestCommands.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const p1 = runProjectTestRequest(
      baseSpec({ contentHash: 'hash-foreign-1' }),
    );
    const p2 = runProjectTestRequest(
      baseSpec({
        projectId: 'proj-2',
        contentHash: 'hash-foreign-2',
        worktreePath: '/tmp/wt-proj-2',
      }),
    );

    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(2),
    );
    resolvers.forEach((resolve) => resolve({ passed: true, output: 'ok' }));
    await Promise.all([p1, p2]);

    const row1 = db
      .prepare(
        `SELECT concurrent_run_count, foreign_concurrent_run_count FROM test_request_runs WHERE content_hash = ?`,
      )
      .get('hash-foreign-1') as {
      concurrent_run_count: number;
      foreign_concurrent_run_count: number;
    };
    const row2 = db
      .prepare(
        `SELECT concurrent_run_count, foreign_concurrent_run_count FROM test_request_runs WHERE content_hash = ?`,
      )
      .get('hash-foreign-2') as {
      concurrent_run_count: number;
      foreign_concurrent_run_count: number;
    };

    // The two runs share one global semaphore, so each sees the other as a
    // host-wide peer regardless of project — concurrent_run_count is 1 for
    // both, matching the concurrent_run_count = 0 validity predicate's
    // intent (a same-project 0 while another project's suite ran was never
    // really a solo run).
    expect(row1.concurrent_run_count).toBe(1);
    expect(row2.concurrent_run_count).toBe(1);
    // Each run's foreign count is the other-project subset of that same
    // host-wide occupancy — here, entirely the other project's run.
    expect(row1.foreign_concurrent_run_count).toBe(1);
    expect(row2.foreign_concurrent_run_count).toBe(1);
  });
});

describe('concurrent_run_count validity signal — end-to-end through the production admission path', () => {
  function structuredResultFor(
    testId: string,
    outcome: 'passed' | 'failed',
    durationMs: number,
  ) {
    return {
      format: 'junit-xml' as const,
      suites: [
        {
          name: 'suite',
          tests: [{ id: testId, name: testId, outcome, durationMs }],
        },
      ],
      totals: {
        passed: outcome === 'passed' ? 1 : 0,
        failed: outcome === 'failed' ? 1 : 0,
        skipped: 0,
        errors: 0,
      },
      durationMsTotal: durationMs,
    };
  }

  it('listRecentValidTestDurations returns a non-empty sample set and computeTestPerfBaseline writes a baseline row for a test ingested through the lane with no concurrent peer', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      test_report_glob: 'reports/*.xml',
    });
    const testId = 'e2e-perf-test';
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });
    mockCollectStructuredTestResult.mockReturnValue(
      structuredResultFor(testId, 'passed', 123),
    );

    await runProjectTestRequest(baseSpec({ contentHash: 'hash-e2e-perf' }));
    const run = getLatestTestRequestRun('proj-1', 'hash-e2e-perf')!;
    expect(run.concurrent_run_count).toBe(0);
    await ingestTestRunResults(run);

    expect(listRecentValidTestDurations(testId, 10)).toEqual([123]);

    const baseline = getTestPerfBaseline(testId);
    expect(baseline).toBeDefined();
    expect(baseline!.sample_count).toBe(1);
  });

  it('computeTestFlipRateFlag accumulates samples and flags a test whose outcomes alternate past the configured threshold, using samples ingested through the lane', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      test_report_glob: 'reports/*.xml',
    });
    const testId = 'e2e-flip-test';
    const outcomes: Array<'passed' | 'failed'> = [
      'passed',
      'failed',
      'passed',
      'failed',
    ];
    // Flakiness is an alternation *within one tree* — every sample below
    // shares this single content hash, matching computeTestFlipRateFlag's
    // same-tree-pair requirement. A repeat request against an already-
    // settled hash would otherwise be served from the unchangedReplay cache
    // rather than re-executing, so each iteration after the first clears the
    // prior settled row via the same sanctioned flaky-path deletion the
    // "deleteTestRequestRunsForContentHash" tests above exercise.
    const contentHash = 'hash-e2e-flip';

    for (const [i, outcome] of outcomes.entries()) {
      if (i > 0) {
        // deleteTestRequestRunsForContentHash alone would violate the
        // test_run_results/test_run_summaries FK against the row it's
        // about to delete, once ingestTestRunResults has already extracted
        // it (as this loop does every iteration) — clear the extracted
        // rows first, same as a real flaky.confirm actuation would need a
        // prior run with no extraction pending.
        const priorRun = getLatestTestRequestRun('proj-1', contentHash)!;
        db.prepare(
          `DELETE FROM test_run_results WHERE test_request_run_id = ?`,
        ).run(priorRun.id);
        db.prepare(
          `DELETE FROM test_run_summaries WHERE test_request_run_id = ?`,
        ).run(priorRun.id);
        deleteTestRequestRunsForContentHash('proj-1', contentHash);
      }
      mockRunTestCommands.mockResolvedValueOnce({
        passed: outcome === 'passed',
        output: 'ok',
      });
      mockCollectStructuredTestResult.mockReturnValueOnce(
        structuredResultFor(testId, outcome, 10),
      );
      await runProjectTestRequest(baseSpec({ contentHash }));
      const run = getLatestTestRequestRun('proj-1', contentHash)!;
      expect(run.concurrent_run_count).toBe(0);
      await ingestTestRunResults(run);
    }

    const flag = computeTestFlipRateFlag(testId, 10, 2);
    expect(flag.sampleCount).toBe(4);
    expect(flag.transitionCount).toBe(3);
    expect(flag.flagged).toBe(true);
  });

  it('computeTestFailureBreadthFlag flags a deterministically-failing test (never alternates, so flip-rate alone could never flag it) once it has failed across enough distinct content hashes ingested through the lane', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      test_report_glob: 'reports/*.xml',
    });
    const testId = 'e2e-breadth-test';
    mockRunTestCommands.mockResolvedValue({ passed: false, output: 'fail' });
    mockCollectStructuredTestResult.mockReturnValue(
      structuredResultFor(testId, 'failed', 10),
    );

    for (let i = 0; i < 3; i++) {
      const contentHash = `hash-e2e-breadth-${i}`;
      await runProjectTestRequest(baseSpec({ contentHash }));
      const run = getLatestTestRequestRun('proj-1', contentHash)!;
      await ingestTestRunResults(run);
    }

    const flipFlag = computeTestFlipRateFlag(testId, 10, 2);
    expect(flipFlag.transitionCount).toBe(0);
    expect(flipFlag.flagged).toBe(false);

    const breadthFlag = computeTestFailureBreadthFlag(
      testId,
      24,
      3,
      Date.now() + 1,
      { sessionIds: [], worktreePaths: [] },
    );
    expect(breadthFlag.distinctContentHashCount).toBe(3);
    expect(breadthFlag.flagged).toBe(true);
  });
});

// ── global test-run concurrency cap (settings.test_request_max_concurrent) ──

describe('global test-run concurrency cap', () => {
  /**
   * Queues every runTestCommands call behind a resolver the test controls,
   * so admission can be observed via call count rather than timing.
   */
  function queueingRunTestCommands() {
    const resolvers: Array<(v: { passed: boolean; output: string }) => void> =
      [];
    mockRunTestCommands.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );
    return resolvers;
  }

  it('caps admission across every project combined — a third request queues regardless of which project it belongs to', async () => {
    insertProject({
      id: 'proj-global-a',
      name: 'Global A',
      project_dir: '/tmp/proj-global-a',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    insertProject({
      id: 'proj-global-b',
      name: 'Global B',
      project_dir: '/tmp/proj-global-b',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    const resolvers = queueingRunTestCommands();

    // Global default (test_request_max_concurrent) is 2 — two requests from
    // project A plus one from project B should admit exactly two, and the
    // third (from B) must queue, regardless of it being a different project.
    const a1 = runProjectTestRequest(
      baseSpec({
        projectId: 'proj-global-a',
        contentHash: 'ga-1',
        worktreePath: '/tmp/wt-ga-1',
      }),
    );
    const a2 = runProjectTestRequest(
      baseSpec({
        projectId: 'proj-global-a',
        contentHash: 'ga-2',
        worktreePath: '/tmp/wt-ga-2',
      }),
    );
    const b1 = runProjectTestRequest(
      baseSpec({
        projectId: 'proj-global-b',
        contentHash: 'gb-1',
        worktreePath: '/tmp/wt-gb-1',
      }),
    );
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(2),
    );

    resolvers.forEach((resolve) => resolve({ passed: true, output: 'ok' }));
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(3),
    );
    resolvers[resolvers.length - 1]({ passed: true, output: 'ok' });

    await Promise.all([a1, a2, b1]);
  });

  it('applies a changed global limit on the very next acquire, without a process restart', async () => {
    insertProject({
      id: 'proj-live-resize',
      name: 'Live Resize',
      project_dir: '/tmp/proj-live-resize',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    typedSetSetting('test_request_max_concurrent', 1);
    const resolvers = queueingRunTestCommands();

    const first = runProjectTestRequest(
      baseSpec({
        projectId: 'proj-live-resize',
        contentHash: 'resize-a',
        worktreePath: '/tmp/wt-resize-a',
      }),
    );
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
    );

    // Second request queues behind the limit-1 semaphore — not yet admitted.
    const second = runProjectTestRequest(
      baseSpec({
        projectId: 'proj-live-resize',
        contentHash: 'resize-b',
        worktreePath: '/tmp/wt-resize-b',
      }),
    );

    // Raise the limit without restarting the process — the next acquire
    // (from a third request) must see the new value and, per Semaphore.resize,
    // wake the already-queued second request too.
    typedSetSetting('test_request_max_concurrent', 2);
    const third = runProjectTestRequest(
      baseSpec({
        projectId: 'proj-live-resize',
        contentHash: 'resize-c',
        worktreePath: '/tmp/wt-resize-c',
      }),
    );

    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(2),
    );

    resolvers.forEach((resolve) => resolve({ passed: true, output: 'ok' }));
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(3),
    );
    resolvers[resolvers.length - 1]({ passed: true, output: 'ok' });

    await Promise.all([first, second, third]);
  });

  async function burstAndCountAdmitted(
    count: number,
    projectId: string,
  ): Promise<number> {
    insertProject({
      id: projectId,
      name: projectId,
      project_dir: `/tmp/${projectId}`,
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    let inFlight = 0;
    let maxInFlight = 0;
    mockRunTestCommands.mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 30));
      inFlight--;
      return { passed: true, output: 'ok' };
    });
    await Promise.all(
      Array.from({ length: count }, (_, i) =>
        runProjectTestRequest(
          baseSpec({
            projectId,
            contentHash: `mem-${i}`,
            // Distinct worktrees: a newer admission withdraws older queued
            // runs sharing its worktree, which would hide the queueing.
            worktreePath: `/tmp/wt-${projectId}-${i}`,
          }),
        ),
      ),
    );
    expect(mockRunTestCommands).toHaveBeenCalledTimes(count);
    return maxInFlight;
  }

  it('memory ceiling bounds a burst: ceiling=1000, perRun=400 caps at 2 even with max_concurrent=5', async () => {
    typedSetSetting('test_request_max_concurrent', 5);
    typedSetSetting('test_request_memory_ceiling_mb', 1000);
    typedSetSetting('test_request_per_run_memory_mb', 400);
    expect(await burstAndCountAdmitted(5, 'proj-mem-a')).toBe(2);
  });

  it('ceiling=0 leaves test_request_max_concurrent unchanged', async () => {
    typedSetSetting('test_request_max_concurrent', 3);
    typedSetSetting('test_request_memory_ceiling_mb', 0);
    expect(await burstAndCountAdmitted(5, 'proj-mem-b')).toBe(3);
  });

  it('a ceiling smaller than perRun still admits one run', async () => {
    typedSetSetting('test_request_max_concurrent', 5);
    typedSetSetting('test_request_memory_ceiling_mb', 100);
    typedSetSetting('test_request_per_run_memory_mb', 400);
    expect(await burstAndCountAdmitted(3, 'proj-mem-c')).toBe(1);
  });
});

describe('one executing run per worktree', () => {
  function queueingRunTestCommands() {
    const resolvers: Array<(v: { passed: boolean; output: string }) => void> =
      [];
    mockRunTestCommands.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );
    return resolvers;
  }
  const gate = (overrides = {}) =>
    baseSpec({
      runOrigin: 'pr_pipeline',
      producer: 'pr_gate',
      ...overrides,
    } as never);

  it('holds a session run until an executing gate run in the same worktree settles', async () => {
    insertProject({
      id: 'proj-1',
      name: 'P',
      project_dir: '/tmp/p1',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    const resolvers = queueingRunTestCommands();
    const g = runProjectTestRequest(gate({ contentHash: 'wt-gate' }));
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
    );
    const s = runProjectTestRequest(baseSpec({ contentHash: 'wt-sess' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);

    resolvers[0]({ passed: true, output: 'ok' });
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(2),
    );
    resolvers[1]({ passed: true, output: 'ok' });
    await Promise.all([g, s]);
  });

  it('holds a gate run until an executing session run in the same worktree settles', async () => {
    const resolvers = queueingRunTestCommands();
    const s = runProjectTestRequest(baseSpec({ contentHash: 'wt-sess2' }));
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
    );
    const g = runProjectTestRequest(gate({ contentHash: 'wt-gate2' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);

    resolvers[0]({ passed: true, output: 'ok' });
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(2),
    );
    resolvers[1]({ passed: true, output: 'ok' });
    await Promise.all([s, g]);
  });

  it('runs different worktrees concurrently up to the global cap', async () => {
    const resolvers = queueingRunTestCommands();
    const a = runProjectTestRequest(
      baseSpec({ contentHash: 'wt-a', worktreePath: '/tmp/wt-a' }),
    );
    const b = runProjectTestRequest(
      gate({ contentHash: 'wt-b', worktreePath: '/tmp/wt-b' }),
    );
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(2),
    );
    resolvers.forEach((r) => r({ passed: true, output: 'ok' }));
    await Promise.all([a, b]);
  });

  it('does not take the merge hold for a worktree-busy pass-over', async () => {
    insertProject({
      id: 'proj-1',
      name: 'P',
      project_dir: '/tmp/p1',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    db.prepare('DELETE FROM sessions WHERE session_id = ?').run('sess-mh');
    insertSession({
      session_id: 'sess-mh',
      task_id: null,
      task_url: null,
      project_context_url: null,
      project_id: 'proj-1',
      status: 'done',
      started_at: new Date().toISOString(),
    } as Parameters<typeof insertSession>[0]);
    const resolvers = queueingRunTestCommands();
    const g = runProjectTestRequest(gate({ contentHash: 'mh-gate' }));
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
    );
    const s = runProjectTestRequest(
      baseSpec({ contentHash: 'mh-sess', sessionId: 'sess-mh' }),
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(isMergeHeld('sess-mh')).toBe(false);

    resolvers[0]({ passed: true, output: 'ok' });
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(2),
    );
    expect(isMergeHeld('sess-mh')).toBe(false);
    resolvers[1]({ passed: true, output: 'ok' });
    await Promise.all([g, s]);
  });
});

describe('backend vitest config', () => {
  it('caps workers at 3', async () => {
    const cfg = (await import('../../../vitest.config')).default;
    expect((cfg as { test?: { maxWorkers?: number } }).test?.maxWorkers).toBe(
      3,
    );
  });
});

describe('admitTestRequest — live queue position', () => {
  /** Queues every runTestCommands call behind a resolver the test controls. */
  function queueingRunTestCommands() {
    const resolvers: Array<(v: { passed: boolean; output: string }) => void> =
      [];
    mockRunTestCommands.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );
    return resolvers;
  }

  it('reports status "running", position 0 when admitted immediately', () => {
    mockRunTestCommands.mockImplementation(() => new Promise(() => {}));
    const admission = admitTestRequest(
      baseSpec({ projectId: 'proj-admit-1', contentHash: 'admit-1-a' }),
    );
    expect(admission.status).toBe('running');
    expect(admission.position).toBe(0);
    expect(admission.reused).toBe(false);
  });

  it('reports queue position/depth from the single global FIFO — shared across projects, not scoped per project', () => {
    insertProject({
      id: 'proj-fifo-a',
      name: 'FIFO A',
      project_dir: '/tmp/proj-fifo-a',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    insertProject({
      id: 'proj-fifo-b',
      name: 'FIFO B',
      project_dir: '/tmp/proj-fifo-b',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    typedSetSetting('test_request_max_concurrent', 1);
    mockRunTestCommands.mockImplementation(() => new Promise(() => {}));

    // First request (project A) takes the one global permit.
    const first = admitTestRequest(
      baseSpec({ projectId: 'proj-fifo-a', contentHash: 'fifo-a-1' }),
    );
    expect(first.status).toBe('running');

    // Second request, from a *different* project, queues behind it — the
    // global cap has no per-project carve-out.
    const second = admitTestRequest(
      baseSpec({ projectId: 'proj-fifo-b', contentHash: 'fifo-b-1' }),
    );
    expect(second.status).toBe('queued');
    expect(second.position).toBe(1);
    expect(second.queueDepth).toBe(1);

    // Third request, back on project A: the queue is per-project and served
    // round-robin by project id, so A's waiter is estimated ahead of B's
    // (position is global, depth is shared across projects).
    const third = admitTestRequest(
      baseSpec({ projectId: 'proj-fifo-a', contentHash: 'fifo-a-2' }),
    );
    expect(third.status).toBe('queued');
    expect(third.position).toBe(1);
    expect(third.queueDepth).toBe(2);
  });

  it('reports status "queued" with a position/depth, initially', async () => {
    insertProject({
      id: 'proj-admit-2',
      name: 'Admit 2',
      project_dir: '/tmp/proj-admit-2',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    typedSetSetting('test_request_max_concurrent', 1);
    const resolvers = queueingRunTestCommands();

    const first = admitTestRequest(
      baseSpec({
        projectId: 'proj-admit-2',
        contentHash: 'admit-2-a',
        worktreePath: '/tmp/wt-admit-2-a',
      }),
    );
    expect(first.status).toBe('running');

    await tickMs();
    const second = admitTestRequest(
      baseSpec({
        projectId: 'proj-admit-2',
        contentHash: 'admit-2-b',
        worktreePath: '/tmp/wt-admit-2-b',
      }),
    );
    expect(second.status).toBe('queued');
    expect(second.position).toBe(1);
    expect(second.queueDepth).toBe(1);

    await tickMs();
    const third = admitTestRequest(
      baseSpec({
        projectId: 'proj-admit-2',
        contentHash: 'admit-2-c',
        worktreePath: '/tmp/wt-admit-2-c',
      }),
    );
    expect(third.status).toBe('queued');
    expect(third.position).toBe(2);
    expect(third.queueDepth).toBe(2);

    resolvers[0]({ passed: true, output: 'ok' });
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(2),
    );
    resolvers[1]({ passed: true, output: 'ok' });
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(3),
    );
    resolvers[2]({ passed: true, output: 'ok' });

    await Promise.all([first.result, second.result, third.result]);
  });

  it("a re-request from a session with one already queued gets that same request's live position back — which decreases as earlier runs complete", async () => {
    insertProject({
      id: 'proj-admit-2b',
      name: 'Admit 2b',
      project_dir: '/tmp/proj-admit-2b',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    typedSetSetting('test_request_max_concurrent', 1);
    const resolvers = queueingRunTestCommands();

    // Two other sessions' requests occupy the running slot and the front of
    // the queue ahead of the session under test.
    admitTestRequest(
      baseSpec({
        projectId: 'proj-admit-2b',
        contentHash: 'admit-2b-ahead-1',
        sessionId: 'session-ahead-1',
        worktreePath: '/tmp/wt-2b-ahead-1',
      }),
    );
    await tickMs();
    admitTestRequest(
      baseSpec({
        projectId: 'proj-admit-2b',
        contentHash: 'admit-2b-ahead-2',
        sessionId: 'session-ahead-2',
        worktreePath: '/tmp/wt-2b-ahead-2',
      }),
    );

    await tickMs();
    const firstAsk = admitTestRequest(
      baseSpec({
        projectId: 'proj-admit-2b',
        contentHash: 'admit-2b-mine',
        sessionId: 'session-under-test',
        worktreePath: '/tmp/wt-2b-mine',
      }),
    );
    expect(firstAsk.status).toBe('queued');
    expect(firstAsk.position).toBe(2);

    // Completing the running run wakes the first queued waiter (the "ahead-2"
    // request), moving this session's own request up one spot.
    resolvers[0]({ passed: true, output: 'ok' });
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(2),
    );

    const secondAsk = admitTestRequest(
      baseSpec({
        projectId: 'proj-admit-2b',
        contentHash: 'admit-2b-mine',
        sessionId: 'session-under-test',
        worktreePath: '/tmp/wt-2b-mine',
      }),
    );
    expect(secondAsk.reused).toBe(true);
    expect(secondAsk.runId).toBe(firstAsk.runId);
    expect(secondAsk.status).toBe('queued');
    expect(secondAsk.position).toBe(1);
    // Re-asking never enqueues a second waiter for the same session.
    expect(mockRunTestCommands).toHaveBeenCalledTimes(2);

    resolvers[1]({ passed: true, output: 'ok' });
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(3),
    );
    resolvers[2]({ passed: true, output: 'ok' });

    await Promise.all([firstAsk.result, secondAsk.result]);
  });

  it('a second call from the same session against the same tree reuses the pending request instead of admitting a new one', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    const first = admitTestRequest(
      baseSpec({
        projectId: 'proj-admit-3',
        contentHash: 'admit-3-tree',
        sessionId: 'session-dedupe',
      }),
    );
    const second = admitTestRequest(
      baseSpec({
        projectId: 'proj-admit-3',
        contentHash: 'admit-3-tree',
        sessionId: 'session-dedupe',
      }),
    );

    expect(first.reused).toBe(false);
    expect(second.reused).toBe(true);
    expect(second.runId).toBe(first.runId);
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
    );

    const [r1, r2] = await Promise.all([first.result, second.result]);
    expect(r1.runId).toBe(r2.runId);
  });

  it('a re-request against a different tree from the same session supersedes the stale pending request and re-enqueues fresh, rather than returning the stale position', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    const stale = admitTestRequest(
      baseSpec({
        projectId: 'proj-admit-4',
        contentHash: 'admit-4-old-tree',
        sessionId: 'session-supersede',
      }),
    );
    expect(stale.reused).toBe(false);

    const fresh = admitTestRequest(
      baseSpec({
        projectId: 'proj-admit-4',
        contentHash: 'admit-4-new-tree',
        sessionId: 'session-supersede',
      }),
    );

    expect(fresh.reused).toBe(false);
    expect(fresh.runId).not.toBe(stale.runId);

    const [staleResult, freshResult] = await Promise.all([
      stale.result,
      fresh.result,
    ]);
    expect(mockRunTestCommands).toHaveBeenCalledTimes(2);
    expect(staleResult.runId).toBe(stale.runId);
    expect(freshResult.runId).toBe(fresh.runId);
  });

  it('session-scoped dedupe never applies when sessionId is null — content-hash coalescing across two different sessions is unchanged', async () => {
    let resolveRun: (v: { passed: boolean; output: string }) => void;
    mockRunTestCommands.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRun = resolve;
        }),
    );

    const fromSessionA = admitTestRequest(
      baseSpec({
        projectId: 'proj-admit-5',
        contentHash: 'admit-5-shared-tree',
        sessionId: 'session-a',
      }),
    );
    const fromSessionB = admitTestRequest(
      baseSpec({
        projectId: 'proj-admit-5',
        contentHash: 'admit-5-shared-tree',
        sessionId: 'session-b',
      }),
    );

    expect(fromSessionA.reused).toBe(false);
    // Not session-dedupe-"reused" (that's a same-session concept) — this is
    // the pre-existing content-hash coalescing, still exercised via `joined`
    // on the eventual result.
    expect(fromSessionB.runId).toBe(fromSessionA.runId);
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
    );

    resolveRun!({ passed: true, output: 'ok' });
    const [rA, rB] = await Promise.all([
      fromSessionA.result,
      fromSessionB.result,
    ]);
    expect(rA.joined).toBe(false);
    expect(rB.joined).toBe(true);
  });

  it('runProjectTestRequest (the plain-awaitable wrapper) resolves to the same result admitTestRequest(...).result would', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });
    const result = await runProjectTestRequest(
      baseSpec({ projectId: 'proj-admit-6', contentHash: 'admit-6-a' }),
    );
    expect(result.passed).toBe(true);
    expect(result.joined).toBe(false);
  });
});

describe('admitTestRequest — settled-run guard', () => {
  it('a re-request for a content hash whose previous run already settled is answered from that result, without a second test_request_runs row or a second executor call', async () => {
    mockRunTestCommands.mockResolvedValue({
      passed: true,
      output: 'first run output',
    });

    const first = await runProjectTestRequest(
      baseSpec({ projectId: 'proj-settled-1', contentHash: 'settled-1-hash' }),
    );
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);

    const second = await runProjectTestRequest(
      baseSpec({ projectId: 'proj-settled-1', contentHash: 'settled-1-hash' }),
    );

    // No fresh execution happened for the second call.
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    expect(second.runId).toBe(first.runId);
    expect(second.passed).toBe(true);
    expect(second.unchangedReplay).toBe(true);
    expect(first.unchangedReplay).toBe(false);

    const rowCount = db
      .prepare(
        `SELECT COUNT(*) AS n FROM test_request_runs WHERE project_id = ? AND content_hash = ?`,
      )
      .get('proj-settled-1', 'settled-1-hash') as { n: number };
    expect(rowCount.n).toBe(1);
  });

  it('a request whose recomputed content hash differs from the settled prior run still executes fresh — the guard never suppresses a genuine change', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    await runProjectTestRequest(
      baseSpec({ projectId: 'proj-settled-2', contentHash: 'settled-2-old' }),
    );
    await runProjectTestRequest(
      baseSpec({ projectId: 'proj-settled-2', contentHash: 'settled-2-new' }),
    );

    expect(mockRunTestCommands).toHaveBeenCalledTimes(2);
    const rows = db
      .prepare(
        `SELECT content_hash FROM test_request_runs WHERE project_id = ?`,
      )
      .all('proj-settled-2') as { content_hash: string }[];
    expect(rows.map((r) => r.content_hash).sort()).toEqual([
      'settled-2-new',
      'settled-2-old',
    ]);
  });

  it('the guard is keyed on the server-recomputed hash argument, not any caller assertion — an identical-looking spec with a different contentHash never gets a replay', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    await runProjectTestRequest(
      baseSpec({
        projectId: 'proj-settled-3',
        contentHash: 'settled-3-a',
        sessionId: 'session-hash-honesty',
      }),
    );
    const replayed = await runProjectTestRequest(
      baseSpec({
        projectId: 'proj-settled-3',
        contentHash: 'settled-3-b',
        sessionId: 'session-hash-honesty',
      }),
    );

    // A different (server-recomputed) hash is a genuinely different tree —
    // no caller field can mark it "unchanged" instead.
    expect(mockRunTestCommands).toHaveBeenCalledTimes(2);
    expect(replayed.unchangedReplay).toBe(false);
  });

  it('does not advance concurrent content-hash coalescing across two different sessions requesting the same tree while it is still running', async () => {
    let resolveRun: (v: { passed: boolean; output: string }) => void;
    mockRunTestCommands.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRun = resolve;
        }),
    );

    const fromSessionA = admitTestRequest(
      baseSpec({
        projectId: 'proj-settled-4',
        contentHash: 'settled-4-shared',
        sessionId: 'session-a',
      }),
    );
    const fromSessionB = admitTestRequest(
      baseSpec({
        projectId: 'proj-settled-4',
        contentHash: 'settled-4-shared',
        sessionId: 'session-b',
      }),
    );

    expect(fromSessionA.unchangedReplay).toBe(false);
    expect(fromSessionB.unchangedReplay).toBe(false);
    expect(fromSessionB.runId).toBe(fromSessionA.runId);
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
    );

    resolveRun!({ passed: true, output: 'ok' });
    await Promise.all([fromSessionA.result, fromSessionB.result]);
  });

  it('a session whose prior identical-tree run failed can still reach a fresh execution via the sanctioned flaky path (deleteTestRequestRunsForContentHash), rather than being pinned to the old failing result forever', async () => {
    // A genuine failure (as opposed to a whole-process crash) carries a
    // structured result — that's what makes it a cached verdict in the
    // first place, which this test then invalidates via the flaky path.
    mockLoadOrchestratorConfig.mockReturnValue({ test_report_glob: '*.xml' });
    mockCollectStructuredTestResult.mockReturnValue({
      format: 'junit-xml',
      suites: [],
      totals: { passed: 0, failed: 1, skipped: 0, errors: 0 },
      durationMsTotal: 5,
    });
    mockRunTestCommands.mockResolvedValueOnce({
      passed: false,
      output: 'boom',
    });

    const failedFirst = await runProjectTestRequest(
      baseSpec({ projectId: 'proj-settled-5', contentHash: 'settled-5-hash' }),
    );
    expect(failedFirst.passed).toBe(false);

    // Without intervention, a re-request is answered from the failing
    // settled result rather than re-executing.
    const stillReplayed = await runProjectTestRequest(
      baseSpec({ projectId: 'proj-settled-5', contentHash: 'settled-5-hash' }),
    );
    expect(stillReplayed.unchangedReplay).toBe(true);
    expect(stillReplayed.passed).toBe(false);
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);

    // F2's flaky.confirm actuation invalidates the cached run for this
    // (project, content-hash) — the sanctioned path back to a fresh run.
    deleteTestRequestRunsForContentHash('proj-settled-5', 'settled-5-hash');

    mockRunTestCommands.mockResolvedValueOnce({ passed: true, output: 'ok' });
    const fresh = await runProjectTestRequest(
      baseSpec({ projectId: 'proj-settled-5', contentHash: 'settled-5-hash' }),
    );
    expect(fresh.unchangedReplay).toBe(false);
    expect(fresh.passed).toBe(true);
    expect(mockRunTestCommands).toHaveBeenCalledTimes(2);
  });

  it('a settled passed row with structured_result null despite test_report_acquisition_attempted=1 (report never matched) is never replayed as unchangedReplay — a subsequent request executes fresh', async () => {
    // The process exited 0 (passed) but the JUnit report was never matched —
    // collectStructuredTestResult returns null even though a glob was
    // configured, so the settled row carries no evidence any assertion ran.
    mockLoadOrchestratorConfig.mockReturnValue({ test_report_glob: '*.xml' });
    mockCollectStructuredTestResult.mockReturnValue(null);
    mockRunTestCommands.mockResolvedValueOnce({
      passed: true,
      output: 'exited 0, no report found',
    });

    const first = await runProjectTestRequest(
      baseSpec({ projectId: 'proj-settled-6', contentHash: 'settled-6-hash' }),
    );
    expect(first.passed).toBe(true);
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);

    mockRunTestCommands.mockResolvedValueOnce({ passed: true, output: 'ok' });
    const second = await runProjectTestRequest(
      baseSpec({ projectId: 'proj-settled-6', contentHash: 'settled-6-hash' }),
    );

    expect(second.unchangedReplay).toBe(false);
    expect(mockRunTestCommands).toHaveBeenCalledTimes(2);

    const rowCount = db
      .prepare(
        `SELECT COUNT(*) AS n FROM test_request_runs WHERE project_id = ? AND content_hash = ?`,
      )
      .get('proj-settled-6', 'settled-6-hash') as { n: number };
    expect(rowCount.n).toBe(2);
  });

  it('a passed verify run with test_report_glob configured records acquisition_attempted=0 and is replayed as unchangedReplay with no new row', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({ test_report_glob: '*.xml' });
    mockCollectStructuredTestResult.mockReturnValue(null);
    mockRunTestCommands.mockResolvedValueOnce({
      passed: true,
      output: 'tsc ok',
    });

    const first = await runProjectTestRequest(
      baseSpec({
        projectId: 'proj-settled-verify',
        contentHash: 'settled-verify-hash',
        runKind: 'verify',
      }),
    );
    expect(first.passed).toBe(true);

    const second = await runProjectTestRequest(
      baseSpec({
        projectId: 'proj-settled-verify',
        contentHash: 'settled-verify-hash',
        runKind: 'verify',
      }),
    );

    expect(second.unchangedReplay).toBe(true);
    expect(second.runId).toBe(first.runId);
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);

    const rows = db
      .prepare(
        `SELECT test_report_acquisition_attempted AS a FROM test_request_runs WHERE project_id = ? AND content_hash = ?`,
      )
      .all('proj-settled-verify', 'settled-verify-hash') as { a: number }[];
    expect(rows).toEqual([{ a: 0 }]);
  });

  describe('expected report count passed to the collector', () => {
    const verifyCommands = ['pyright', 'task test', 'npx vitest run'];
    const cfg = {
      test_report_glob: '*.xml',
      test: ['task test', 'npx vitest run'],
      test_scoped: [],
    };

    it('excludes non-report commands (pyright) from the expected count on a passing verify run', async () => {
      mockLoadOrchestratorConfig.mockReturnValue(cfg);
      mockRunTestCommands.mockResolvedValueOnce({ passed: true, output: 'ok' });
      await runProjectTestRequest(
        baseSpec({ commands: verifyCommands, failFast: true }),
      );
      expect(mockCollectStructuredTestResult.mock.calls[0]?.[2]).toBe(2);
    });

    it('excludes fail-fast-skipped commands from the expected count', async () => {
      mockLoadOrchestratorConfig.mockReturnValue(cfg);
      mockRunTestCommands.mockResolvedValueOnce({
        passed: false,
        output: 'fail',
        failedCommand: 'task test',
      });
      await runProjectTestRequest(
        baseSpec({ commands: verifyCommands, failFast: true }),
      );
      expect(mockCollectStructuredTestResult.mock.calls[0]?.[2]).toBe(1);
    });

    it('still expects a report from a report-producing command that ran and failed (missing report stays incomplete)', async () => {
      mockLoadOrchestratorConfig.mockReturnValue(cfg);
      mockRunTestCommands.mockResolvedValueOnce({
        passed: false,
        output: 'oom',
        failedCommand: 'npx vitest run',
      });
      await runProjectTestRequest(
        baseSpec({ commands: verifyCommands, failFast: true }),
      );
      expect(mockCollectStructuredTestResult.mock.calls[0]?.[2]).toBe(2);
    });

    it('keeps the full count for a test: lane run where every command writes a report', async () => {
      mockLoadOrchestratorConfig.mockReturnValue(cfg);
      mockRunTestCommands.mockResolvedValueOnce({ passed: true, output: 'ok' });
      await runProjectTestRequest(
        baseSpec({ commands: ['task test', 'npx vitest run'] }),
      );
      expect(mockCollectStructuredTestResult.mock.calls[0]?.[2]).toBe(2);
    });
  });

  it('a settled passed row with a genuine non-vacuous structured_result is still replayed as unchangedReplay', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({ test_report_glob: '*.xml' });
    mockCollectStructuredTestResult.mockReturnValue({
      format: 'junit-xml',
      suites: [],
      totals: { passed: 5, failed: 0, skipped: 0, errors: 0 },
      durationMsTotal: 5,
    });
    mockRunTestCommands.mockResolvedValueOnce({
      passed: true,
      output: '5 passed',
    });

    await runProjectTestRequest(
      baseSpec({ projectId: 'proj-settled-7', contentHash: 'settled-7-hash' }),
    );
    const replay = await runProjectTestRequest(
      baseSpec({ projectId: 'proj-settled-7', contentHash: 'settled-7-hash' }),
    );

    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    expect(replay.unchangedReplay).toBe(true);
    expect(replay.passed).toBe(true);
  });

  it.each(['timeout', 'tool_infra_failure'] as const)(
    'a settled filtered-pass row (state=passed, failure_reason=%s) replays without timedOut / isToolInfraFailure',
    async (reason) => {
      mockLoadOrchestratorConfig.mockReturnValue({ test_report_glob: '' });
      mockCollectStructuredTestResult.mockReturnValue(null);
      mockRunTestCommands.mockResolvedValueOnce({
        passed: true,
        output: 'ok',
      });
      const projectId = `proj-fp-${reason}`;
      const contentHash = `fp-hash-${reason}`;
      const first = await runProjectTestRequest(
        baseSpec({ projectId, contentHash }),
      );
      db.prepare(
        `UPDATE test_request_runs SET failure_reason = ? WHERE id = ?`,
      ).run(reason, first.runId);

      const replay = await runProjectTestRequest(
        baseSpec({ projectId, contentHash }),
      );

      expect(replay.unchangedReplay).toBe(true);
      expect(replay.passed).toBe(true);
      expect(replay.timedOut).toBe(false);
      expect(replay.isToolInfraFailure).toBe(false);
    },
  );

  it('a settled passed row with test_report_acquisition_attempted=0 (no report glob configured) is still replayed as unchangedReplay — a null structured_result there is not a vacuousness signal', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({ test_report_glob: '' });
    mockCollectStructuredTestResult.mockReturnValue(null);
    mockRunTestCommands.mockResolvedValueOnce({
      passed: true,
      output: 'ok, no report configured',
    });

    await runProjectTestRequest(
      baseSpec({ projectId: 'proj-settled-8', contentHash: 'settled-8-hash' }),
    );
    const replay = await runProjectTestRequest(
      baseSpec({ projectId: 'proj-settled-8', contentHash: 'settled-8-hash' }),
    );

    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    expect(replay.unchangedReplay).toBe(true);
    expect(replay.passed).toBe(true);
  });

  it('admitTestRequest returns unchangedReplay: true for a settled passed row in the post-sweep shape (structured_result NULL, test_report_acquisition_attempted=1, with a durable test_run_summaries row)', async () => {
    const runId = 'settled-post-sweep-run';
    insertTestRequestRun(
      runId,
      'proj-settled-9',
      'settled-9-hash',
      null,
      Date.now(),
    );
    completeTestRequestRun(
      runId,
      'passed',
      'exited 0',
      null,
      null,
      false,
      true,
    );
    ingestTestRunResultsTx(
      runId,
      'proj-settled-9',
      [
        {
          test_id: 'test-a',
          name: 'test-a',
          outcome: 'passed',
          duration_ms: 5,
        },
      ],
      null,
      false,
      false,
    );

    const admission = admitTestRequest(
      baseSpec({ projectId: 'proj-settled-9', contentHash: 'settled-9-hash' }),
    );
    const result = await admission.result;

    expect(mockRunTestCommands).not.toHaveBeenCalled();
    expect(result.unchangedReplay).toBe(true);
    expect(result.passed).toBe(true);
    expect(result.runId).toBe(runId);
  });
});

describe('admitTestRequest — coverage reuse', () => {
  const VERIFY_COMMANDS = ['npm test', 'npm run lint'];
  const TEST_COMMANDS = ['npm test'];
  const SCOPED_COMMANDS = ['npm test -- --changed foo.ts'];

  it('a scoped request joins an in-flight verify run whose commands cover test:, and resolves passed from it once the verify run passes — without a second execution', async () => {
    let resolveVerify: (v: { passed: boolean; output: string }) => void;
    mockRunTestCommands.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveVerify = resolve;
        }),
    );

    const verifyAdmission = admitTestRequest(
      baseSpec({
        projectId: 'proj-cov-1',
        contentHash: 'cov-1-hash',
        commands: VERIFY_COMMANDS,
        runKind: 'verify',
      }),
    );

    const scopedAdmission = admitTestRequest(
      baseSpec({
        projectId: 'proj-cov-1',
        contentHash: 'cov-1-hash',
        commands: SCOPED_COMMANDS,
        coverageCommands: TEST_COMMANDS,
        runKind: 'scoped',
        sessionId: 'session-cov-1',
      }),
    );

    // No second execution was started for the scoped request — it's
    // waiting on the in-flight verify run instead.
    await vi.waitFor(() => expect(mockRunTestCommands).toHaveBeenCalled());
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);

    resolveVerify!({ passed: true, output: 'verify ok' });
    const [verifyResult, scopedResult] = await Promise.all([
      verifyAdmission.result,
      scopedAdmission.result,
    ]);

    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    expect(verifyResult.passed).toBe(true);
    expect(scopedResult.passed).toBe(true);
    expect(scopedResult.runId).not.toBe(verifyResult.runId);

    const coverageRow = db
      .prepare(`SELECT * FROM test_request_runs WHERE id = ?`)
      .get(scopedResult.runId) as {
      coverage_source_run_id: string | null;
      session_id: string | null;
      run_kind: string;
      state: string;
    };
    expect(coverageRow.coverage_source_run_id).toBe(verifyResult.runId);
    expect(coverageRow.session_id).toBe('session-cov-1');
    expect(coverageRow.run_kind).toBe('scoped');
    expect(coverageRow.state).toBe('passed');
  });

  it('when the covering in-flight verify run fails, the waiting scoped request falls through and executes fresh', async () => {
    let resolveVerify: (v: { passed: boolean; output: string }) => void;
    mockRunTestCommands.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveVerify = resolve;
        }),
    );
    mockRunTestCommands.mockResolvedValueOnce({
      passed: true,
      output: 'scoped ok',
    });

    const verifyAdmission = admitTestRequest(
      baseSpec({
        projectId: 'proj-cov-2',
        contentHash: 'cov-2-hash',
        commands: VERIFY_COMMANDS,
        runKind: 'verify',
      }),
    );
    const scopedAdmission = admitTestRequest(
      baseSpec({
        projectId: 'proj-cov-2',
        contentHash: 'cov-2-hash',
        commands: SCOPED_COMMANDS,
        coverageCommands: TEST_COMMANDS,
        runKind: 'scoped',
        sessionId: 'session-cov-2',
      }),
    );

    await vi.waitFor(() => expect(mockRunTestCommands).toHaveBeenCalled());
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    resolveVerify!({ passed: false, output: 'verify failed' });

    const scopedResult = await scopedAdmission.result;
    await verifyAdmission.result;

    // The scoped request executed fresh once the covering run failed.
    expect(mockRunTestCommands).toHaveBeenCalledTimes(2);
    expect(scopedResult.passed).toBe(true);
    expect(scopedResult.unchangedReplay).toBe(false);

    const row = db
      .prepare(
        `SELECT coverage_source_run_id FROM test_request_runs WHERE id = ?`,
      )
      .get(scopedResult.runId) as { coverage_source_run_id: string | null };
    expect(row.coverage_source_run_id).toBeNull();
  });

  it('a full request with a settled passed covering verify run returns without executing, writing one session-attributed coverage row', async () => {
    mockRunTestCommands.mockResolvedValueOnce({
      passed: true,
      output: 'verify ok',
    });
    const verifyResult = await runProjectTestRequest(
      baseSpec({
        projectId: 'proj-cov-3',
        contentHash: 'cov-3-hash',
        commands: VERIFY_COMMANDS,
        runKind: 'verify',
      }),
    );
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);

    const fullResult = await runProjectTestRequest(
      baseSpec({
        projectId: 'proj-cov-3',
        contentHash: 'cov-3-hash',
        commands: TEST_COMMANDS,
        runKind: 'full',
        sessionId: 'session-cov-3',
      }),
    );

    // No second execution — satisfied by the settled verify run's verdict.
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    expect(fullResult.passed).toBe(true);
    expect(fullResult.unchangedReplay).toBe(true);
    expect(fullResult.runId).not.toBe(verifyResult.runId);

    const rows = db
      .prepare(
        `SELECT id, coverage_source_run_id, session_id, run_kind FROM test_request_runs WHERE project_id = ? AND content_hash = ?`,
      )
      .all('proj-cov-3', 'cov-3-hash') as Array<{
      id: string;
      coverage_source_run_id: string | null;
      session_id: string | null;
      run_kind: string;
    }>;
    expect(rows).toHaveLength(2);
    const coverageRow = rows.find((r) => r.id === fullResult.runId);
    expect(coverageRow?.coverage_source_run_id).toBe(verifyResult.runId);
    expect(coverageRow?.session_id).toBe('session-cov-3');
    expect(coverageRow?.run_kind).toBe('full');
  });

  function busyError(): Error {
    return Object.assign(new Error('database is locked'), {
      code: 'SQLITE_BUSY',
    });
  }

  async function settleVerify(projectId: string, contentHash: string) {
    mockRunTestCommands.mockResolvedValueOnce({
      passed: true,
      output: 'verify ok',
    });
    await runProjectTestRequest(
      baseSpec({
        projectId,
        contentHash,
        commands: VERIFY_COMMANDS,
        runKind: 'verify',
      }),
    );
  }

  it('defers the coverage insert until the covering run ingestion settles, then inserts exactly once', async () => {
    await settleVerify('proj-pend-1', 'pend-1-hash');
    const verifyRow = db
      .prepare(
        `SELECT id FROM test_request_runs WHERE project_id = ? AND content_hash = ?`,
      )
      .get('proj-pend-1', 'pend-1-hash') as { id: string };
    let release!: () => void;
    trackRunIngestion(
      verifyRow.id,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    mockInsertCoverage.mockClear();

    const admission = admitTestRequest(
      baseSpec({
        projectId: 'proj-pend-1',
        contentHash: 'pend-1-hash',
        commands: TEST_COMMANDS,
        runKind: 'full',
        sessionId: 'session-pend-1',
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(mockInsertCoverage).not.toHaveBeenCalled();

    release();
    const result = await admission.result;
    expect(result.passed).toBe(true);
    expect(mockInsertCoverage).toHaveBeenCalledTimes(1);
    const rows = db
      .prepare(
        `SELECT id FROM test_request_runs WHERE coverage_source_run_id = ?`,
      )
      .all(verifyRow.id) as { id: string }[];
    expect(rows).toEqual([{ id: admission.runId }]);
  });

  it('inserts synchronously when the covering run has no pending ingestion', async () => {
    await settleVerify('proj-pend-2', 'pend-2-hash');
    const admission = admitTestRequest(
      baseSpec({
        projectId: 'proj-pend-2',
        contentHash: 'pend-2-hash',
        commands: TEST_COMMANDS,
        runKind: 'full',
        sessionId: 'session-pend-2',
      }),
    );
    expect(getTestRequestRunById(admission.runId)).toBeTruthy();
    expect((await admission.result).passed).toBe(true);
  });

  it('never sleeps on the main thread: a SQLITE_BUSY coverage write fails after one attempt', async () => {
    await settleVerify('proj-busy-2', 'busy-2-hash');
    mockInsertCoverage.mockClear();
    mockInsertCoverage.mockImplementationOnce(() => {
      throw busyError();
    });
    const waitSpy = vi.spyOn(Atomics, 'wait');
    try {
      expect(() =>
        admitTestRequest(
          baseSpec({
            projectId: 'proj-busy-2',
            contentHash: 'busy-2-hash',
            commands: TEST_COMMANDS,
            runKind: 'full',
            sessionId: 'session-busy-2',
          }),
        ),
      ).toThrow(LaneDbLockError);
      expect(mockInsertCoverage).toHaveBeenCalledTimes(1);
      expect(waitSpy).not.toHaveBeenCalled();
    } finally {
      waitSpy.mockRestore();
    }
  });

  it('retries a transient SQLITE_BUSY on markTestRequestRunRunning and settles normally', async () => {
    mockMarkRunning.mockClear();
    mockMarkRunning.mockImplementationOnce(() => {
      throw busyError();
    });
    mockRunTestCommands.mockResolvedValueOnce({ passed: true, output: 'ok' });
    const waitSpy = vi.spyOn(Atomics, 'wait').mockReturnValue('ok');
    try {
      const result = await runProjectTestRequest(
        baseSpec({
          projectId: 'proj-busy-run-1',
          contentHash: 'busy-run-1-hash',
          commands: TEST_COMMANDS,
          runKind: 'full',
        }),
      );
      expect(result.passed).toBe(true);
      expect(mockMarkRunning).toHaveBeenCalledTimes(2);
      expect(getTestRequestRunById(result.runId)?.state).toBe('passed');
    } finally {
      waitSpy.mockRestore();
    }
  });

  it('surfaces LaneDbLockError, logs the original error, and releases the permit when the settle write stays SQLITE_BUSY', async () => {
    mockMarkRunning.mockImplementation(() => {
      throw busyError();
    });
    mockCompleteRun.mockImplementation(() => {
      throw busyError();
    });
    const waitSpy = vi.spyOn(Atomics, 'wait').mockReturnValue('ok');
    const errorSpy = vi.spyOn(logger, 'error');
    try {
      const admission = admitTestRequest(
        baseSpec({
          projectId: 'proj-busy-run-2',
          contentHash: 'busy-run-2-hash',
          commands: TEST_COMMANDS,
          runKind: 'full',
        }),
      );
      const err = await admission.result.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LaneDbLockError);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({ runId: admission.runId }),
        expect.stringContaining('run execution failed'),
      );
    } finally {
      waitSpy.mockRestore();
      errorSpy.mockRestore();
      mockMarkRunning.mockReset();
      mockCompleteRun.mockReset();
      const actual =
        await vi.importActual<typeof import('../../db/queries')>(
          '../../db/queries',
        );
      mockMarkRunning.mockImplementation(actual.markTestRequestRunRunning);
      mockCompleteRun.mockImplementation(actual.completeTestRequestRun);
    }

    // Permit released: the next run sees no concurrent peer.
    mockRunTestCommands.mockResolvedValueOnce({ passed: true, output: 'ok' });
    const next = await runProjectTestRequest(
      baseSpec({
        projectId: 'proj-busy-run-3',
        contentHash: 'busy-run-3-hash',
        commands: TEST_COMMANDS,
        runKind: 'full',
      }),
    );
    expect(next.passed).toBe(true);
    const row = db
      .prepare(
        'SELECT concurrent_run_count FROM test_request_runs WHERE id = ?',
      )
      .get(next.runId) as { concurrent_run_count: number };
    expect(row.concurrent_run_count).toBe(0);
  });

  it('a settled failed covering run is never reused for a narrower request — it executes fresh', async () => {
    mockRunTestCommands.mockResolvedValueOnce({
      passed: false,
      output: 'verify failed',
    });
    await runProjectTestRequest(
      baseSpec({
        projectId: 'proj-cov-4',
        contentHash: 'cov-4-hash',
        commands: VERIFY_COMMANDS,
        runKind: 'verify',
      }),
    );
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);

    mockRunTestCommands.mockResolvedValueOnce({
      passed: true,
      output: 'scoped ok',
    });
    const scopedResult = await runProjectTestRequest(
      baseSpec({
        projectId: 'proj-cov-4',
        contentHash: 'cov-4-hash',
        commands: SCOPED_COMMANDS,
        coverageCommands: TEST_COMMANDS,
        runKind: 'scoped',
      }),
    );

    expect(mockRunTestCommands).toHaveBeenCalledTimes(2);
    expect(scopedResult.unchangedReplay).toBe(false);
  });

  it('a request whose commands are not covered by the settled run behaves exactly as today — it executes fresh', async () => {
    mockRunTestCommands.mockResolvedValueOnce({
      passed: true,
      output: 'lint only',
    });
    await runProjectTestRequest(
      baseSpec({
        projectId: 'proj-cov-5',
        contentHash: 'cov-5-hash',
        // Missing 'npm test' — does not cover a full request's test: set.
        commands: ['npm run lint'],
        runKind: 'verify',
      }),
    );
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);

    mockRunTestCommands.mockResolvedValueOnce({
      passed: true,
      output: 'full ok',
    });
    const fullResult = await runProjectTestRequest(
      baseSpec({
        projectId: 'proj-cov-5',
        contentHash: 'cov-5-hash',
        commands: TEST_COMMANDS,
        runKind: 'full',
      }),
    );

    expect(mockRunTestCommands).toHaveBeenCalledTimes(2);
    expect(fullResult.unchangedReplay).toBe(false);
  });

  it('getLatestTestRequestRunForSession returns the session-attributed coverage row', async () => {
    mockRunTestCommands.mockResolvedValueOnce({
      passed: true,
      output: 'verify ok',
    });
    await runProjectTestRequest(
      baseSpec({
        projectId: 'proj-cov-6',
        contentHash: 'cov-6-hash',
        commands: VERIFY_COMMANDS,
        runKind: 'verify',
      }),
    );

    const fullResult = await runProjectTestRequest(
      baseSpec({
        projectId: 'proj-cov-6',
        contentHash: 'cov-6-hash',
        commands: TEST_COMMANDS,
        runKind: 'full',
        sessionId: 'session-cov-6',
      }),
    );

    const forSession = getLatestTestRequestRunForSession(
      'proj-cov-6',
      'session-cov-6',
    );
    expect(forSession?.id).toBe(fullResult.runId);
    expect(forSession?.coverage_source_run_id).not.toBeNull();
  });

  it('excludes the coverage row from execution-shaped reads — no test_run_results/summary row, and it is invisible to the duration/flip-rate/breadth corpus', async () => {
    mockRunTestCommands.mockResolvedValueOnce({
      passed: true,
      output: 'verify ok',
    });
    await runProjectTestRequest(
      baseSpec({
        projectId: 'proj-cov-7',
        contentHash: 'cov-7-hash',
        commands: VERIFY_COMMANDS,
        runKind: 'verify',
      }),
    );

    const fullResult = await runProjectTestRequest(
      baseSpec({
        projectId: 'proj-cov-7',
        contentHash: 'cov-7-hash',
        commands: TEST_COMMANDS,
        runKind: 'full',
      }),
    );

    // The coverage path never dispatches ingestion — no digest/summary rows
    // are ever written against it, so duration baselines, flip-rate and
    // breadth-corpus reads (all sourced from those tables) never see it.
    const summaryCount = db
      .prepare(
        `SELECT COUNT(*) AS n FROM test_run_summaries WHERE test_request_run_id = ?`,
      )
      .get(fullResult.runId) as { n: number };
    expect(summaryCount.n).toBe(0);

    const resultsCount = db
      .prepare(
        `SELECT COUNT(*) AS n FROM test_run_results WHERE test_request_run_id = ?`,
      )
      .get(fullResult.runId) as { n: number };
    expect(resultsCount.n).toBe(0);

    expect(mockIngestOffMainThread).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: fullResult.runId }),
    );
  });
});

describe('admitTestRequest — coverage reuse on the filtered verdict', () => {
  const COMMANDS = ['npm test'];
  const BROKEN = 'base-broken-test';
  const REAL = 'really-failing-test';
  const savedProject = mockGetProjectById.getMockImplementation();

  beforeEach(() => {
    mockGetProjectById.mockReturnValue({
      id: 'proj-1',
      projectDir: '/tmp/p1',
      baseBranch: 'dev',
    });
  });
  afterEach(() => {
    mockGetProjectById.mockReset();
    if (savedProject) mockGetProjectById.mockImplementation(savedProject);
  });

  function structured(ids: string[]) {
    return {
      format: 'junit-xml' as const,
      suites: [
        {
          name: 'suite',
          tests: ids.map((id) => ({
            id,
            name: id,
            outcome: 'failed' as const,
            durationMs: 5,
            failureMessage: `${id} boom`,
          })),
        },
      ],
      totals: { passed: 0, failed: ids.length, skipped: 0, errors: 0 },
      durationMsTotal: 5,
    };
  }

  async function seedBreadth(): Promise<void> {
    mockLoadOrchestratorConfig.mockReturnValue({
      test_report_glob: 'reports/*.xml',
    });
    mockRunTestCommands.mockResolvedValue({ passed: false, output: 'fail' });
    mockCollectStructuredTestResult.mockReturnValue(structured([BROKEN]));
    for (let i = 0; i < 3; i++) {
      const contentHash = `hash-red-base-${i}`;
      await runProjectTestRequest(
        baseSpec({ contentHash, worktreePath: '/tmp/wt-seed' }),
      );
      await ingestTestRunResults(
        getLatestTestRequestRun('proj-1', contentHash)!,
      );
    }
    mockRunTestCommands.mockReset();
    mockCollectStructuredTestResult.mockReset();
  }

  function admitPair(hash: string, sourceIds: string[]) {
    let resolveSource: (v: { passed: boolean; output: string }) => void;
    mockRunTestCommands.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSource = resolve;
        }),
    );
    mockCollectStructuredTestResult.mockReturnValue(structured(sourceIds));
    const source = admitTestRequest(
      baseSpec({
        contentHash: hash,
        worktreePath: '/tmp/wt-own',
        commands: COMMANDS,
        runKind: 'full',
        sessionId: 'session-red-src',
      }),
    );
    const gate = admitTestRequest(
      baseSpec({
        contentHash: hash,
        worktreePath: '/tmp/wt-own',
        commands: COMMANDS,
        runKind: 'verify',
        producer: 'pr_gate',
      }),
    );
    return {
      source,
      gate,
      finish: () => resolveSource!({ passed: false, output: 'fail' }),
    };
  }

  it('joins an in-flight failed run whose failures are all excused, writing a coverage row without a fresh execution', async () => {
    await seedBreadth();
    const { source, gate, finish } = admitPair('hash-red-1', [BROKEN]);
    await vi.waitFor(() => expect(mockRunTestCommands).toHaveBeenCalled());
    finish();
    const [sourceResult, gateResult] = await Promise.all([
      source.result,
      gate.result,
    ]);
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    expect(sourceResult.passed).toBe(false);
    expect(gateResult.passed).toBe(true);
    const row = db
      .prepare(`SELECT * FROM test_request_runs WHERE id = ?`)
      .get(gateResult.runId) as {
      coverage_source_run_id: string | null;
      state: string;
      breadth_origin: string | null;
    };
    expect(row.coverage_source_run_id).toBe(sourceResult.runId);
    expect(row.state).toBe('passed');
    const srcRow = db
      .prepare(
        `SELECT state, breadth_origin FROM test_request_runs WHERE id = ?`,
      )
      .get(sourceResult.runId) as {
      state: string;
      breadth_origin: string | null;
    };
    expect(srcRow.state).toBe('passed');
    expect(row.breadth_origin).toBe('tree:hash-red-1');
    expect(srcRow.breadth_origin).toBe('session:session-red-src');
    const origins = db
      .prepare(
        `SELECT DISTINCT breadth_origin FROM test_request_runs WHERE content_hash = ?`,
      )
      .all('hash-red-1') as { breadth_origin: string }[];
    expect(origins.map((o) => o.breadth_origin).sort()).toEqual([
      'session:session-red-src',
      'tree:hash-red-1',
    ]);

    // The flipped source is now returned for a later same-hash verify.
    const later = admitTestRequest(
      baseSpec({
        contentHash: 'hash-red-1',
        worktreePath: '/tmp/wt-own',
        commands: COMMANDS,
        runKind: 'verify',
        producer: 'pr_gate',
      }),
    );
    const laterResult = await later.result;
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    expect(laterResult.passed).toBe(true);
  });

  it('does not treat a raw-failed source as covering, nor fall back to a fresh admit, until its ingestion and the filter complete', async () => {
    await seedBreadth();
    let releaseIngestion!: () => void;
    const ingestionGate = new Promise<void>((resolve) => {
      releaseIngestion = resolve;
    });
    mockIngestOffMainThread.mockImplementationOnce(
      async (_targetPath, _args, syncFallback: () => void) => {
        await ingestionGate;
        syncFallback();
        return { alreadyExtracted: false, processed: 1, commitCount: 1 };
      },
    );
    const { source, gate, finish } = admitPair('hash-red-3', [BROKEN]);
    await vi.waitFor(() => expect(mockRunTestCommands).toHaveBeenCalled());
    finish();
    await source.result;

    let gateSettled = false;
    void gate.result.then(() => {
      gateSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gateSettled).toBe(false);
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    const before = db
      .prepare(`SELECT state FROM test_request_runs WHERE id = ?`)
      .get(source.runId) as { state: string };
    expect(before.state).toBe('failed');

    releaseIngestion();
    const gateResult = await gate.result;
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    expect(gateResult.passed).toBe(true);
    const row = db
      .prepare(
        `SELECT coverage_source_run_id FROM test_request_runs WHERE id = ?`,
      )
      .get(gateResult.runId) as { coverage_source_run_id: string | null };
    expect(row.coverage_source_run_id).toBe(source.runId);
  });

  it('falls through to a fresh execution when one failure is not excused', async () => {
    await seedBreadth();
    mockRunTestCommands.mockResolvedValueOnce({
      passed: false,
      output: 'fresh',
    });
    const { source, gate, finish } = admitPair('hash-red-2', [BROKEN, REAL]);
    await vi.waitFor(() => expect(mockRunTestCommands).toHaveBeenCalled());
    finish();
    const [, gateResult] = await Promise.all([source.result, gate.result]);
    expect(mockRunTestCommands).toHaveBeenCalledTimes(2);
    expect(gateResult.passed).toBe(false);
    const row = db
      .prepare(
        `SELECT coverage_source_run_id FROM test_request_runs WHERE id = ?`,
      )
      .get(gateResult.runId) as { coverage_source_run_id: string | null };
    expect(row.coverage_source_run_id).toBeNull();
  });
});

describe('admitTestRequest — per-command partial coverage', () => {
  const FULL = ['task test-static', 'uv run task test', 'npx vitest run'];
  const VERIFY = [...FULL, 'uv run pyright'];

  async function seedFull(
    project: string,
    hash: string,
    opts: { baseSha?: string | null; state?: 'passed' | 'failed' } = {},
  ) {
    mockRunTestCommands.mockResolvedValueOnce({
      passed: opts.state !== 'failed',
      output: 'full out',
      failedCommand: opts.state === 'failed' ? FULL[1] : undefined,
    });
    const r = await admitTestRequest(
      baseSpec({
        projectId: project,
        contentHash: hash,
        commands: FULL,
        runKind: 'full',
        baseSha: opts.baseSha ?? null,
      }),
    ).result;
    mockRunTestCommands.mockClear();
    return r;
  }

  it('executes only the missing command and records full list plus reuse note', async () => {
    const full = await seedFull('p-part-1', 'h-part-1');
    mockRunTestCommands.mockResolvedValueOnce({
      passed: true,
      output: 'pyright ok',
    });
    const res = await admitTestRequest(
      baseSpec({
        projectId: 'p-part-1',
        contentHash: 'h-part-1',
        commands: VERIFY,
        runKind: 'verify',
        failFast: true,
      }),
    ).result;
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    expect(mockRunTestCommands.mock.calls[0][1]).toEqual(['uv run pyright']);
    expect(mockRunTestCommands.mock.calls[0][4]).toMatchObject({
      failFast: true,
    });
    expect(res.passed).toBe(true);
    const row = db
      .prepare(
        `SELECT r.*, o.output FROM test_request_runs r
         LEFT JOIN test_request_run_output o ON o.run_id = r.id WHERE r.id = ?`,
      )
      .get(res.runId) as {
      state: string;
      commands: string;
      output: string;
      coverage_source_run_id: string | null;
    };
    expect(row.state).toBe('passed');
    expect(JSON.parse(row.commands)).toEqual(VERIFY);
    expect(row.coverage_source_run_id).toBeNull();
    expect(row.output).toContain(full.runId);
    expect(row.output).toContain('uv run task test');
    expect(row.output).toContain('executed: uv run pyright');
  });

  it('a failing missing command fails the row with that failed_command', async () => {
    await seedFull('p-part-2', 'h-part-2');
    mockRunTestCommands.mockResolvedValueOnce({
      passed: false,
      output: 'pyright bad',
      failedCommand: 'uv run pyright',
    });
    const res = await admitTestRequest(
      baseSpec({
        projectId: 'p-part-2',
        contentHash: 'h-part-2',
        commands: VERIFY,
        runKind: 'verify',
      }),
    ).result;
    expect(res.passed).toBe(false);
    const row = db
      .prepare(
        `SELECT state, failed_command FROM test_request_runs WHERE id = ?`,
      )
      .get(res.runId) as { state: string; failed_command: string };
    expect(row.state).toBe('failed');
    expect(row.failed_command).toBe('uv run pyright');
  });

  it('all commands on one passed run still write a coverage row without spawning', async () => {
    const full = await seedFull('p-part-3', 'h-part-3');
    const res = await admitTestRequest(
      baseSpec({
        projectId: 'p-part-3',
        contentHash: 'h-part-3',
        commands: FULL,
        runKind: 'verify',
      }),
    ).result;
    expect(mockRunTestCommands).not.toHaveBeenCalled();
    const row = db
      .prepare(
        `SELECT coverage_source_run_id FROM test_request_runs WHERE id = ?`,
      )
      .get(res.runId) as { coverage_source_run_id: string };
    expect(row.coverage_source_run_id).toBe(full.runId);
  });

  it('a failed same-hash run covers nothing', async () => {
    await seedFull('p-part-4', 'h-part-4', { state: 'failed' });
    mockRunTestCommands.mockResolvedValueOnce({ passed: true, output: 'ok' });
    await admitTestRequest(
      baseSpec({
        projectId: 'p-part-4',
        contentHash: 'h-part-4',
        commands: VERIFY,
        runKind: 'verify',
      }),
    ).result;
    expect(mockRunTestCommands.mock.calls[0][1]).toEqual(VERIFY);
  });

  it('a passed run with a different base_sha covers nothing', async () => {
    await seedFull('p-part-5', 'h-part-5', { baseSha: 'base-a' });
    mockRunTestCommands.mockResolvedValueOnce({ passed: true, output: 'ok' });
    await admitTestRequest(
      baseSpec({
        projectId: 'p-part-5',
        contentHash: 'h-part-5',
        commands: VERIFY,
        runKind: 'verify',
        baseSha: 'base-b',
      }),
    ).result;
    expect(mockRunTestCommands.mock.calls[0][1]).toEqual(VERIFY);
  });

  it('a settled same-run_kind row replays before the partial path', async () => {
    await seedFull('p-part-6', 'h-part-6');
    mockRunTestCommands.mockResolvedValueOnce({ passed: true, output: 'ok' });
    const first = await admitTestRequest(
      baseSpec({
        projectId: 'p-part-6',
        contentHash: 'h-part-6',
        commands: VERIFY,
        runKind: 'verify',
      }),
    ).result;
    mockRunTestCommands.mockClear();
    const again = admitTestRequest(
      baseSpec({
        projectId: 'p-part-6',
        contentHash: 'h-part-6',
        commands: VERIFY,
        runKind: 'verify',
      }),
    );
    expect(again.unchangedReplay).toBe(true);
    expect((await again.result).runId).toBe(first.runId);
    expect(mockRunTestCommands).not.toHaveBeenCalled();
  });
});

describe('Semaphore.withdraw', () => {
  it('withdraws a queued waiter (rejecting its acquire promise with LaneRunWithdrawnError) and leaves a running id untouched', async () => {
    const sem = new Semaphore(1);
    const release = await sem.acquire('run-a');
    const pendingB = sem.acquire('run-b');
    pendingB.catch(() => {});
    expect(sem.queueDepth()).toBe(1);

    // A running (already-acquired) id is not in the queue — no-op.
    expect(sem.withdraw('run-a', 'newer')).toBe(false);

    expect(sem.withdraw('run-b', 'newer')).toBe(true);
    await expect(pendingB).rejects.toBeInstanceOf(LaneRunWithdrawnError);
    await expect(pendingB).rejects.toMatchObject({ supersededBy: 'newer' });
    expect(sem.queueDepth()).toBe(0);

    // Already withdrawn / unknown id — no-op.
    expect(sem.withdraw('run-b', 'newer')).toBe(false);

    release();
  });
});

describe('admitTestRequest — same-worktree supersession', () => {
  /** Queues every runTestCommands call behind a resolver the test controls. */
  function queueingRunTestCommands() {
    const resolvers: Array<(v: { passed: boolean; output: string }) => void> =
      [];
    mockRunTestCommands.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );
    return resolvers;
  }

  it('withdraws a still-queued run for the same worktree when a newer request arrives with a different content_hash — the withdrawn run resolves superseded rather than executing, and only two of three requests ever run', async () => {
    insertProject({
      id: 'proj-supersede-1',
      name: 'Supersede 1',
      project_dir: '/tmp/proj-supersede-1',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    typedSetSetting('test_request_max_concurrent', 1);
    const resolvers = queueingRunTestCommands();
    const worktreePath = '/tmp/wt-supersede-1';

    const first = admitTestRequest(
      baseSpec({
        projectId: 'proj-supersede-1',
        worktreePath,
        contentHash: 'sup1-a',
      }),
    );
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
    );

    const second = admitTestRequest(
      baseSpec({
        projectId: 'proj-supersede-1',
        worktreePath,
        contentHash: 'sup1-b',
      }),
    );
    expect(second.status).toBe('queued');

    const third = admitTestRequest(
      baseSpec({
        projectId: 'proj-supersede-1',
        worktreePath,
        contentHash: 'sup1-c',
      }),
    );

    // `second` was withdrawn the moment `third` arrived — never dequeued,
    // never called runTestCommands.
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);

    const secondResult = await second.result;
    expect(secondResult.superseded).toBe(true);
    expect(secondResult.supersededBy).toBe(third.runId);
    expect(secondResult.passed).toBe(false);

    const row = getTestRequestRunById(second.runId);
    expect(row?.state).toBe('failed');
    expect(row?.failure_reason).toBe('superseded');
    expect(row?.superseded_by).toBe(third.runId);

    const auditRows = (
      db
        .prepare(
          `SELECT payload FROM audit_log WHERE event_type = 'test_run_withdrawn'`,
        )
        .all() as { payload: string }[]
    )
      .map((r) => JSON.parse(r.payload) as { runId: string })
      .filter((p) => p.runId === second.runId);
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      runId: second.runId,
      reason: 'same_worktree',
      supersededBy: third.runId,
    });

    // Complete `first`, freeing the slot for `third` to actually run.
    resolvers[0]({ passed: true, output: 'ok' });
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(2),
    );
    resolvers[1]({ passed: true, output: 'ok' });

    const [firstResult, thirdResult] = await Promise.all([
      first.result,
      third.result,
    ]);
    expect(firstResult.superseded).toBeFalsy();
    expect(thirdResult.superseded).toBeFalsy();
  });

  it('never withdraws a running run, even when a newer same-worktree request arrives with a different content_hash', async () => {
    insertProject({
      id: 'proj-supersede-2',
      name: 'Supersede 2',
      project_dir: '/tmp/proj-supersede-2',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    const resolvers = queueingRunTestCommands();
    const worktreePath = '/tmp/wt-supersede-2';

    const first = admitTestRequest(
      baseSpec({
        projectId: 'proj-supersede-2',
        worktreePath,
        contentHash: 'sup2-a',
      }),
    );
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
    );
    expect(first.status).toBe('running');

    const second = admitTestRequest(
      baseSpec({
        projectId: 'proj-supersede-2',
        worktreePath,
        contentHash: 'sup2-b',
      }),
    );
    // One executing run per worktree: the second waits for the first.
    expect(second.status).toBe('queued');
    resolvers[0]({ passed: true, output: 'ok' });
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(2),
    );
    resolvers[1]({ passed: true, output: 'ok' });
    const [firstResult, secondResult] = await Promise.all([
      first.result,
      second.result,
    ]);
    expect(firstResult.superseded).toBeFalsy();
    expect(secondResult.superseded).toBeFalsy();
  });

  it('does not withdraw a queued run when a newer request shares its content_hash but declares a different run_kind', async () => {
    insertProject({
      id: 'proj-supersede-3',
      name: 'Supersede 3',
      project_dir: '/tmp/proj-supersede-3',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    typedSetSetting('test_request_max_concurrent', 1);
    queueingRunTestCommands();
    const worktreePath = '/tmp/wt-supersede-3';
    const sharedHash = 'sup3-shared';

    // Fills the one running slot with an unrelated tree so everything below
    // queues.
    admitTestRequest(
      baseSpec({
        projectId: 'proj-supersede-3',
        worktreePath,
        contentHash: 'sup3-other',
      }),
    );
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
    );

    const queuedFull = admitTestRequest(
      baseSpec({
        projectId: 'proj-supersede-3',
        worktreePath,
        contentHash: sharedHash,
        runKind: 'full',
      }),
    );
    expect(queuedFull.status).toBe('queued');

    // Same content_hash as queuedFull, but a different run_kind — must not
    // withdraw it.
    const queuedScoped = admitTestRequest(
      baseSpec({
        projectId: 'proj-supersede-3',
        worktreePath,
        contentHash: sharedHash,
        runKind: 'scoped',
      }),
    );
    expect(queuedScoped.status).toBe('queued');

    expect(getTestRequestRunById(queuedFull.runId)?.state).toBe('queued');
  });
});

describe('withdrawQueuedRunsForWorktree — PR-driven withdrawal', () => {
  function queueingRunTestCommands() {
    const resolvers: Array<(v: { passed: boolean; output: string }) => void> =
      [];
    mockRunTestCommands.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );
    return resolvers;
  }

  it('withdraws every still-queued run for the worktree, tagging each with the given reason/marker, and never touches the running one', async () => {
    insertProject({
      id: 'proj-pr-withdraw-1',
      name: 'PR Withdraw 1',
      project_dir: '/tmp/proj-pr-withdraw-1',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    typedSetSetting('test_request_max_concurrent', 1);
    const resolvers = queueingRunTestCommands();
    const worktreePath = '/tmp/wt-pr-withdraw-1';

    const running = admitTestRequest(
      baseSpec({
        projectId: 'proj-pr-withdraw-1',
        worktreePath,
        contentHash: 'pr-withdraw-1-running',
      }),
    );
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
    );

    const queued = admitTestRequest(
      baseSpec({
        projectId: 'proj-pr-withdraw-1',
        worktreePath,
        contentHash: 'pr-withdraw-1-queued',
      }),
    );
    expect(queued.status).toBe('queued');

    const withdrawnCount = withdrawQueuedRunsForWorktree(
      'proj-pr-withdraw-1',
      worktreePath,
      'pr_merged',
      { prNumber: 7, repo: 'owner/repo' },
    );
    expect(withdrawnCount).toBe(1);

    const queuedResult = await queued.result;
    expect(queuedResult.superseded).toBe(true);
    expect(queuedResult.supersededBy).toBe('pr_merged');

    const row = getTestRequestRunById(queued.runId);
    expect(row?.failure_reason).toBe('superseded');
    expect(row?.superseded_by).toBe('pr_merged');

    // The running one is untouched — completing it settles normally.
    resolvers[0]({ passed: true, output: 'ok' });
    const runningResult = await running.result;
    expect(runningResult.superseded).toBeFalsy();
  });

  it.each(['pr_merged', 'pr_closed', 'head_moved'] as const)(
    'withdraws queued gate-scratch runs derived from the session worktree on %s, but not a sibling session whose basename extends it',
    async (reason) => {
      const projectId = `proj-gate-scratch-${reason}`;
      insertProject({
        id: projectId,
        name: projectId,
        project_dir: `/tmp/${projectId}`,
        context_url: null,
        github_repo: null,
        task_source: 'notion',
      });
      typedSetSetting('test_request_max_concurrent', 1);
      const resolvers = queueingRunTestCommands();

      const sessionA = '3d07f4e2-94bc-4578-9a7b-8f3478e7657a';
      const sessionB = `${sessionA}-extra`;
      const wtA = `/tmp/${projectId}/wt/${sessionA}`;
      const wtB = `/tmp/${projectId}/wt/${sessionB}`;
      const scratchA = newGateScratchPath(wtA);
      const scratchB = newGateScratchPath(wtB);
      expect(scratchA.startsWith(gateScratchPrefix(wtA))).toBe(true);
      expect(scratchB.startsWith(gateScratchPrefix(wtA))).toBe(true);

      const holder = admitTestRequest(
        baseSpec({
          projectId,
          worktreePath: `/tmp/${projectId}/other`,
          contentHash: `${reason}-holder`,
        }),
      );
      await vi.waitFor(() =>
        expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
      );

      const gate = admitTestRequest(
        baseSpec({
          projectId,
          worktreePath: scratchA,
          contentHash: `${reason}-gate`,
        }),
      );
      const own = admitTestRequest(
        baseSpec({
          projectId,
          worktreePath: wtA,
          contentHash: `${reason}-own`,
        }),
      );
      const sibling = admitTestRequest(
        baseSpec({
          projectId,
          worktreePath: scratchB,
          contentHash: `${reason}-sibling`,
        }),
      );
      expect(gate.status).toBe('queued');
      expect(own.status).toBe('queued');
      expect(sibling.status).toBe('queued');

      expect(withdrawQueuedRunsForWorktree(projectId, wtA, reason)).toBe(2);

      for (const h of [gate, own]) {
        const row = getTestRequestRunById(h.runId);
        expect(row?.state).toBe('failed');
        expect(row?.failure_reason).toBe('superseded');
        expect(row?.superseded_by).toBe(reason);
        const events = db
          .prepare(
            `SELECT COUNT(*) AS n FROM audit_log
             WHERE event_type = 'test_run_withdrawn' AND payload LIKE ?`,
          )
          .get(`%${h.runId}%`) as { n: number };
        expect(events.n).toBe(1);
      }
      expect(getTestRequestRunById(sibling.runId)?.state).toBe('queued');
      expect(getTestRequestRunById(holder.runId)?.state).toBe('running');

      expect(withdrawQueuedRunsForWorktree(projectId, wtA, reason)).toBe(0);
      resolvers[0]({ passed: true, output: 'ok' });
      await holder.result;
    },
  );
});

describe('oom_killed', () => {
  it('is set when TestCommandResult.oomKilled is true', async () => {
    mockRunTestCommands.mockResolvedValue({
      passed: false,
      output: 'killed',
      oomKilled: true,
    });

    await runProjectTestRequest(baseSpec({ contentHash: 'hash-oom' }));

    const row = db
      .prepare(
        `SELECT oom_killed FROM test_request_runs WHERE content_hash = ?`,
      )
      .get('hash-oom') as { oom_killed: number };
    expect(row.oom_killed).toBe(1);
  });

  it('defaults to 0 when TestCommandResult.oomKilled is absent', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    await runProjectTestRequest(baseSpec({ contentHash: 'hash-no-oom' }));

    const row = db
      .prepare(
        `SELECT oom_killed FROM test_request_runs WHERE content_hash = ?`,
      )
      .get('hash-no-oom') as { oom_killed: number };
    expect(row.oom_killed).toBe(0);
  });
});

// ── structured_result acquisition wiring (testReportGlob) ──────────────────

describe('structured_result acquisition', () => {
  it('leaves structured_result null when testReportGlob is unset, behaving exactly as before', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    await runProjectTestRequest(baseSpec({ contentHash: 'hash-no-glob' }));

    expect(mockCollectStructuredTestResult).not.toHaveBeenCalled();
    const row = db
      .prepare(
        `SELECT structured_result FROM test_request_runs WHERE content_hash = ?`,
      )
      .get('hash-no-glob') as { structured_result: string | null };
    expect(row.structured_result).toBeNull();
  });

  it('persists the acquired structured_result when testReportGlob is set and a report matches', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });
    const structured = {
      format: 'junit-xml' as const,
      suites: [
        {
          name: 'pytest',
          tests: [
            { id: 't1', name: 'test one', outcome: 'passed', durationMs: 10 },
          ],
        },
      ],
      totals: { passed: 1, failed: 0, skipped: 0, errors: 0 },
      durationMsTotal: 10,
    };
    mockCollectStructuredTestResult.mockReturnValue(structured);
    mockLoadOrchestratorConfig.mockReturnValue({
      test_report_glob: 'reports/*.xml',
    });

    await runProjectTestRequest(
      baseSpec({
        contentHash: 'hash-with-glob',
      }),
    );

    expect(mockCollectStructuredTestResult).toHaveBeenCalledWith(
      '/tmp/wt',
      'reports/*.xml',
      1,
      expect.any(Number),
    );
    const row = db
      .prepare(
        `SELECT structured_result FROM test_request_runs WHERE content_hash = ?`,
      )
      .get('hash-with-glob') as { structured_result: string | null };
    expect(JSON.parse(row.structured_result!)).toEqual(structured);
  });

  it('clears prior report files matching testReportGlob before running the test commands, so a crashed command cannot leave a stale report to be re-ingested', async () => {
    const callOrder: string[] = [];
    mockClearReportFiles.mockImplementation(() => {
      callOrder.push('clear');
    });
    mockRunTestCommands.mockImplementation(async () => {
      callOrder.push('run');
      return { passed: true, output: 'ok' };
    });
    mockLoadOrchestratorConfig.mockReturnValue({
      test_report_glob: 'reports/*.xml',
    });

    await runProjectTestRequest(baseSpec({ contentHash: 'hash-clear-order' }));

    expect(mockClearReportFiles).toHaveBeenCalledWith(
      '/tmp/wt',
      'reports/*.xml',
    );
    expect(callOrder).toEqual(['clear', 'run']);
  });

  it('does not attempt cleanup when testReportGlob is unset', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    await runProjectTestRequest(baseSpec({ contentHash: 'hash-no-clear' }));

    expect(mockClearReportFiles).not.toHaveBeenCalled();
  });

  it('still runs to completion and leaves structured_result null when acquisition finds no matching report', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: false, output: 'boom' });
    mockCollectStructuredTestResult.mockReturnValue(null);
    mockLoadOrchestratorConfig.mockReturnValue({
      test_report_glob: 'reports/*.xml',
    });

    await runProjectTestRequest(
      baseSpec({
        contentHash: 'hash-glob-no-match',
      }),
    );

    const row = db
      .prepare(
        `SELECT state, structured_result FROM test_request_runs WHERE content_hash = ?`,
      )
      .get('hash-glob-no-match') as {
      state: string;
      structured_result: string | null;
    };
    expect(row.state).toBe('failed');
    expect(row.structured_result).toBeNull();
  });

  it("clears a superseded run's structured_result once a newer run lands for the same (project, content-hash), leaving its other columns and test_run_results extraction untouched", async () => {
    const structuredFirst = {
      format: 'junit-xml' as const,
      suites: [
        {
          name: 'pytest',
          tests: [
            { id: 't1', name: 'test one', outcome: 'failed', durationMs: 10 },
          ],
        },
      ],
      totals: { passed: 0, failed: 1, skipped: 0, errors: 0 },
      durationMsTotal: 10,
    };
    mockLoadOrchestratorConfig.mockReturnValue({
      test_report_glob: 'reports/*.xml',
    });

    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'first ok' });
    mockCollectStructuredTestResult.mockReturnValue(structuredFirst);
    const first = await runProjectTestRequest(
      baseSpec({ contentHash: 'hash-supersede' }),
    );

    const firstRowBefore = db
      .prepare(`SELECT structured_result FROM test_request_runs WHERE id = ?`)
      .get(first.runId) as { structured_result: string | null };
    expect(firstRowBefore.structured_result).not.toBeNull();

    await ingestTestRunResults(
      getLatestTestRequestRun('proj-1', 'hash-supersede')!,
    );
    const firstRunResultsBefore = listTestRunResultsForRun(first.runId);
    expect(firstRunResultsBefore).toHaveLength(1);

    const structuredSecond = {
      ...structuredFirst,
      suites: [
        {
          name: 'pytest',
          tests: [
            { id: 't1', name: 'test one', outcome: 'failed', durationMs: 12 },
          ],
        },
      ],
    };
    mockRunTestCommands.mockResolvedValue({
      passed: true,
      output: 'second ok',
    });
    mockCollectStructuredTestResult.mockReturnValue(structuredSecond);
    const second = await runProjectTestRequest(
      baseSpec({
        contentHash: 'hash-supersede',
        runKind: 'verify',
        commands: ['npm run verify'],
      }),
    );
    expect(second.runId).not.toBe(first.runId);

    const firstRowAfter = db
      .prepare(
        `SELECT r.state, o.output, r.structured_result FROM test_request_runs r
         LEFT JOIN test_request_run_output o ON o.run_id = r.id WHERE r.id = ?`,
      )
      .get(first.runId) as {
      state: string;
      output: string;
      structured_result: string | null;
    };
    expect(firstRowAfter.structured_result).toBeNull();
    expect(firstRowAfter.state).toBe('passed');
    expect(firstRowAfter.output).toBe('first ok');

    // The now-latest row keeps its own structured_result.
    const secondRow = db
      .prepare(`SELECT structured_result FROM test_request_runs WHERE id = ?`)
      .get(second.runId) as { structured_result: string | null };
    expect(secondRow.structured_result).not.toBeNull();

    // test_run_results extraction for the superseded run is untouched.
    expect(listTestRunResultsForRun(first.runId)).toEqual(
      firstRunResultsBefore,
    );
  });
});

// ── ingestTestRunResults — per-test extraction from structured_result ──────

describe("getRunIngestionPromise — tracks a completed run's own ingestion dispatch while committed rows are still in flight", () => {
  it("stays pending — and the run's test_run_results rows stay unwritten — until the held-open dispatch is released, then resolves once the write commits", async () => {
    mockRunTestCommands.mockResolvedValue({ passed: false, output: 'boom' });
    mockCollectStructuredTestResult.mockReturnValue({
      format: 'junit-xml' as const,
      suites: [
        {
          name: 'pytest',
          tests: [
            {
              id: 't-race',
              name: 'test race',
              outcome: 'failed',
              durationMs: 5,
            },
          ],
        },
      ],
      totals: { passed: 0, failed: 1, skipped: 0, errors: 0 },
      durationMsTotal: 5,
    });
    mockLoadOrchestratorConfig.mockReturnValue({
      test_report_glob: 'reports/*.xml',
    });

    let releaseIngestion: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseIngestion = resolve;
    });
    mockIngestOffMainThread.mockImplementationOnce(
      async (_targetPath, _args, syncFallback: () => void) => {
        await gate;
        // This suite runs against a `:memory:` db, so production code's own
        // ingestTestRunResultsOffMainThread would take its synchronous
        // in-process fallback branch and call this directly — reproduce
        // that so the write this test asserts on actually happens, just
        // delayed behind `gate` rather than skipped outright.
        syncFallback();
        return { alreadyExtracted: false, processed: 1, commitCount: 1 };
      },
    );

    const result = await runProjectTestRequest(
      baseSpec({ contentHash: 'hash-ingestion-race' }),
    );
    expect(result.passed).toBe(false);

    // The completion handler has already returned (runProjectTestRequest
    // resolved) while its own fire-and-forget ingestion dispatch is still
    // held open by the gate above — this is exactly the window in which a
    // reader of getFailingTestIdsForRun(result.runId) would otherwise race
    // an uncommitted write.
    const pending = getRunIngestionPromise(result.runId!);
    expect(pending).toBeDefined();
    expect(getFailingTestIdsForRun(result.runId!)).toEqual([]);

    releaseIngestion();
    await pending;

    const failing = getFailingTestIdsForRun(result.runId!);
    expect(failing).toHaveLength(1);
    expect(failing[0]).toMatchObject({ test_id: 't-race', name: 'test race' });

    // The map-entry cleanup is chained off `pending` itself (a `.finally()`
    // one microtask hop further out than `pending`'s own settlement), so
    // give it a macrotask turn to run before asserting it ran.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getRunIngestionPromise(result.runId!)).toBeUndefined();
  });

  it('is undefined for a run whose ingestion never had anything to write (a passing run with no structured_result path taken)', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });

    const result = await runProjectTestRequest(
      baseSpec({ contentHash: 'hash-no-ingestion' }),
    );

    expect(getRunIngestionPromise(result.runId!)).toBeUndefined();
  });
});

describe('ingestTestRunResults', () => {
  it('writes zero test_run_results rows for a run whose results are all passed', async () => {
    const structured = JSON.stringify({
      suites: [
        {
          tests: [
            { id: 't1', name: 'test one', outcome: 'passed', durationMs: 12 },
            { id: 't2', name: 'test two', outcome: 'passed', durationMs: 34 },
          ],
        },
      ],
    });
    insertTestRequestRun(
      'run-extract-allpass',
      'proj-1',
      'hash-extract-allpass',
      null,
      Date.now(),
    );
    completeTestRequestRun(
      'run-extract-allpass',
      'passed',
      'ok',
      null,
      structured,
    );

    const run = getLatestTestRequestRun('proj-1', 'hash-extract-allpass')!;
    await ingestTestRunResults(run);

    expect(listTestRunResultsForRun('run-extract-allpass')).toHaveLength(0);
  });

  it('writes exactly one row per non-passing result for a mixed run, carrying the run validity signals, and folds the passing result into the digest without a raw row', async () => {
    const structured = JSON.stringify({
      suites: [
        {
          tests: [
            { id: 't1', name: 'test one', outcome: 'passed', durationMs: 12 },
            { id: 't2', name: 'test two', outcome: 'failed', durationMs: 34 },
          ],
        },
      ],
    });
    insertTestRequestRun(
      'run-extract-1',
      'proj-1',
      'hash-extract-1',
      null,
      Date.now(),
      2,
    );
    completeTestRequestRun(
      'run-extract-1',
      'passed',
      'ok',
      null,
      structured,
      true,
    );

    const run = getLatestTestRequestRun('proj-1', 'hash-extract-1')!;
    await ingestTestRunResults(run);

    const rows = listTestRunResultsForRun('run-extract-1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      test_id: 't2',
      name: 'test two',
      outcome: 'failed',
      duration_ms: 34,
      concurrent_run_count: 2,
      oom_killed: 1,
    });

    // t1's passing result never got a raw row, but did reach the digest.
    expect(listRecentValidTestDurations('t1', 10)).toEqual([]); // invalid — concurrent_run_count=2
  });

  it('persists failureMessage/failureTraceExcerpt from structured_result onto the extracted row and getFailingTestIdsForRun', async () => {
    const structured = JSON.stringify({
      suites: [
        {
          tests: [
            { id: 't1', name: 'test one', outcome: 'passed', durationMs: 12 },
            {
              id: 't2',
              name: 'test two',
              outcome: 'failed',
              durationMs: 34,
              failureMessage: 'expected 1 to equal 2',
              failureTraceExcerpt: 'at test two (spec.ts:10:5)',
            },
          ],
        },
      ],
    });
    insertTestRequestRun(
      'run-extract-failure-content',
      'proj-1',
      'hash-extract-failure-content',
      null,
      Date.now(),
      2,
    );
    completeTestRequestRun(
      'run-extract-failure-content',
      'passed',
      'ok',
      null,
      structured,
      true,
    );

    const run = getLatestTestRequestRun(
      'proj-1',
      'hash-extract-failure-content',
    )!;
    await ingestTestRunResults(run);

    const rows = listTestRunResultsForRun('run-extract-failure-content');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      test_id: 't2',
      failure_message: 'expected 1 to equal 2',
      failure_trace_excerpt: 'at test two (spec.ts:10:5)',
    });

    const failing = getFailingTestIdsForRun('run-extract-failure-content');
    expect(failing).toHaveLength(1);
    expect(failing[0]).toMatchObject({
      test_id: 't2',
      failure_message: 'expected 1 to equal 2',
      failure_trace_excerpt: 'at test two (spec.ts:10:5)',
    });
  });

  it('the per-run summary record reports outcome counts equal to the ingested results for a mixed pass/fail/skip run', async () => {
    const structured = JSON.stringify({
      suites: [
        {
          tests: [
            { id: 't1', name: 'n1', outcome: 'passed', durationMs: 10 },
            { id: 't2', name: 'n2', outcome: 'passed', durationMs: 20 },
            { id: 't3', name: 'n3', outcome: 'failed', durationMs: 30 },
            { id: 't4', name: 'n4', outcome: 'skipped', durationMs: 0 },
          ],
        },
      ],
    });
    insertTestRequestRun(
      'run-extract-summary',
      'proj-1',
      'hash-extract-summary',
      null,
      Date.now(),
      0,
    );
    completeTestRequestRun(
      'run-extract-summary',
      'passed',
      'ok',
      null,
      structured,
    );

    const run = getLatestTestRequestRun('proj-1', 'hash-extract-summary')!;
    await ingestTestRunResults(run);

    const summary = getTestRunSummary('run-extract-summary')!;
    expect(summary.passed_count).toBe(2);
    expect(summary.failed_count).toBe(1);
    expect(summary.skipped_count).toBe(1);
    expect(summary.error_count).toBe(0);
    expect(summary.total_count).toBe(4);
    expect(summary.total_duration_ms).toBe(60);
  });

  it('records a timed-out run as incomplete even when its report parsed as complete', async () => {
    const structured = JSON.stringify({
      suites: [
        {
          tests: [{ id: 't1', name: 'n1', outcome: 'passed', durationMs: 10 }],
        },
      ],
    });
    insertTestRequestRun(
      'run-timeout-incomplete',
      'proj-1',
      'hash-timeout-incomplete',
      null,
      Date.now(),
      0,
    );
    completeTestRequestRun(
      'run-timeout-incomplete',
      'failed',
      'timed out',
      'timeout',
      structured,
    );

    const run = getTestRequestRunById('run-timeout-incomplete')!;
    await ingestTestRunResults(run);

    expect(getTestRunSummary('run-timeout-incomplete')?.incomplete).toBe(1);
  });

  it('is idempotent — calling it twice does not duplicate the raw failure row, the summary, or the digest', async () => {
    const structured = JSON.stringify({
      suites: [
        {
          tests: [
            { id: 't1', name: 'n', outcome: 'passed', durationMs: 1 },
            { id: 't2', name: 'n2', outcome: 'failed', durationMs: 2 },
          ],
        },
      ],
    });
    insertTestRequestRun(
      'run-extract-2',
      'proj-1',
      'hash-extract-2',
      null,
      Date.now(),
      0,
    );
    completeTestRequestRun('run-extract-2', 'passed', 'ok', null, structured);

    const run = getLatestTestRequestRun('proj-1', 'hash-extract-2')!;
    await ingestTestRunResults(run);
    await ingestTestRunResults(run);

    expect(listTestRunResultsForRun('run-extract-2')).toHaveLength(1);
    expect(listRecentValidTestDurations('t1', 10)).toEqual([1]);
  });

  it('is a no-op when structured_result is null', async () => {
    insertTestRequestRun(
      'run-extract-3',
      'proj-1',
      'hash-extract-3',
      null,
      Date.now(),
    );
    completeTestRequestRun('run-extract-3', 'passed', 'ok');

    const run = getLatestTestRequestRun('proj-1', 'hash-extract-3')!;
    await ingestTestRunResults(run);

    expect(listTestRunResultsForRun('run-extract-3')).toHaveLength(0);
    expect(runHasExtractedReport('run-extract-3')).toBe(false);
  });

  it("never clears the run's own structured_result — the lone-key own-row clear must not be inlined into the synchronous completion path, so a race with stagedIntents.ts's session-feedback digest read (which happens right after ingestTestRunResults returns) is impossible", async () => {
    const structured = JSON.stringify({
      suites: [
        {
          tests: [{ id: 't1', name: 'n', outcome: 'failed', durationMs: 5 }],
        },
      ],
    });
    insertTestRequestRun(
      'run-extract-lonekey',
      'proj-1',
      'hash-extract-lonekey',
      null,
      Date.now(),
    );
    completeTestRequestRun(
      'run-extract-lonekey',
      'passed',
      'ok',
      null,
      structured,
    );

    const run = getLatestTestRequestRun('proj-1', 'hash-extract-lonekey')!;
    await ingestTestRunResults(run);

    // Extraction succeeded (this is the only run for its key, so there is no
    // "other" row for clearSupersededStructuredResults to have cleared
    // either), yet the row's own blob must still be intact immediately after
    // ingestTestRunResults returns.
    expect(runHasExtractedReport('run-extract-lonekey')).toBe(true);
    const row = db
      .prepare(`SELECT structured_result FROM test_request_runs WHERE id = ?`)
      .get('run-extract-lonekey') as { structured_result: string | null };
    expect(row.structured_result).toBe(structured);
  });
});

describe('sweepTestRunResultsExtraction', () => {
  it('catches a row with structured_result set but no test_run_results rows', async () => {
    const structured = JSON.stringify({
      suites: [
        {
          tests: [{ id: 't1', name: 'n', outcome: 'failed', durationMs: 5 }],
        },
      ],
    });
    insertTestRequestRun(
      'run-sweep-1',
      'proj-1',
      'hash-sweep-1',
      null,
      Date.now(),
    );
    completeTestRequestRun('run-sweep-1', 'passed', 'ok', null, structured);

    expect(listTestRunResultsForRun('run-sweep-1')).toHaveLength(0);

    await sweepTestRunResultsExtraction();

    expect(listTestRunResultsForRun('run-sweep-1')).toHaveLength(1);
  });

  it('clearExtractedStructuredResultsBatch clears an already-summarized row directly, and reports 0 once nothing matches', async () => {
    const structured = JSON.stringify({
      suites: [
        { tests: [{ id: 't1', name: 'n', outcome: 'failed', durationMs: 5 }] },
      ],
    });
    insertTestRequestRun(
      'run-batch-clear',
      'proj-1',
      'hash-batch-clear',
      null,
      Date.now(),
    );
    completeTestRequestRun('run-batch-clear', 'passed', 'ok', null, structured);
    await ingestTestRunResults(
      getLatestTestRequestRun('proj-1', 'hash-batch-clear')!,
    );

    const cleared = clearExtractedStructuredResultsBatch();
    expect(cleared).toBe(1);
    const row = db
      .prepare(`SELECT structured_result FROM test_request_runs WHERE id = ?`)
      .get('run-batch-clear') as { structured_result: string | null };
    expect(row.structured_result).toBeNull();

    expect(clearExtractedStructuredResultsBatch()).toBe(0);
  });

  it('leaves an already-extracted run untouched', async () => {
    const structured = JSON.stringify({
      suites: [
        {
          tests: [{ id: 't1', name: 'n', outcome: 'failed', durationMs: 5 }],
        },
      ],
    });
    insertTestRequestRun(
      'run-sweep-2',
      'proj-1',
      'hash-sweep-2',
      null,
      Date.now(),
    );
    completeTestRequestRun('run-sweep-2', 'passed', 'ok', null, structured);
    await sweepTestRunResultsExtraction();
    expect(listTestRunResultsForRun('run-sweep-2')).toHaveLength(1);

    await sweepTestRunResultsExtraction();

    expect(listTestRunResultsForRun('run-sweep-2')).toHaveLength(1);
  });

  it('is a no-op — writes no duplicate digest samples — when re-run against an already-ingested all-passing run', async () => {
    const structured = JSON.stringify({
      suites: [
        {
          tests: [{ id: 't1', name: 'n', outcome: 'passed', durationMs: 5 }],
        },
      ],
    });
    insertTestRequestRun(
      'run-sweep-allpass',
      'proj-1',
      'hash-sweep-allpass',
      null,
      Date.now(),
      0,
    );
    completeTestRequestRun(
      'run-sweep-allpass',
      'passed',
      'ok',
      null,
      structured,
    );

    // No raw rows and no idempotency-check-detectable state for
    // hasTestRunResults — the boot-sweep case an all-passing run can no
    // longer catch via that check alone; runHasExtractedReport is what makes
    // this idempotent.
    expect(listTestRunResultsForRun('run-sweep-allpass')).toHaveLength(0);
    expect(runHasExtractedReport('run-sweep-allpass')).toBe(false);

    await sweepTestRunResultsExtraction();
    expect(runHasExtractedReport('run-sweep-allpass')).toBe(true);
    const durationsAfterFirstSweep = listRecentValidTestDurations('t1', 10);
    expect(durationsAfterFirstSweep).toEqual([5]);

    await sweepTestRunResultsExtraction();

    expect(listTestRunResultsForRun('run-sweep-allpass')).toHaveLength(0);
    expect(listRecentValidTestDurations('t1', 10)).toEqual([5]);
  });

  it("does not lose a superseded run's per-test data when its extraction was deferred past the run that superseded it", async () => {
    const structuredOld = JSON.stringify({
      suites: [
        {
          tests: [{ id: 't1', name: 'n', outcome: 'failed', durationMs: 5 }],
        },
      ],
    });
    // Simulates a run that completed and wrote structured_result but
    // crashed before its own ingestTestRunResults call — the extraction is
    // left for the boot sweep, same as recoverInterruptedTestRequestRuns'
    // scenario.
    insertTestRequestRun(
      'run-race-old',
      'proj-1',
      'hash-race',
      null,
      Date.now(),
    );
    completeTestRequestRun('run-race-old', 'passed', 'ok', null, structuredOld);
    expect(listTestRunResultsForRun('run-race-old')).toHaveLength(0);

    // A newer run for the same key completes before the sweep runs, and
    // clears every superseded row it can — but 'run-race-old' has not been
    // extracted (no test_run_summaries row) yet, so it must be skipped
    // rather than wiped.
    const structuredNew = JSON.stringify({
      suites: [
        {
          tests: [{ id: 't2', name: 'n2', outcome: 'failed', durationMs: 7 }],
        },
      ],
    });
    insertTestRequestRun(
      'run-race-new',
      'proj-1',
      'hash-race',
      null,
      Date.now() + 1,
    );
    completeTestRequestRun('run-race-new', 'passed', 'ok', null, structuredNew);
    clearSupersededStructuredResults('proj-1', 'hash-race', 'run-race-new');

    const oldRowMidRace = db
      .prepare(`SELECT structured_result FROM test_request_runs WHERE id = ?`)
      .get('run-race-old') as { structured_result: string | null };
    expect(oldRowMidRace.structured_result).toBe(structuredOld);

    // The sweep now extracts the deferred row, and only then retroactively
    // clears its structured_result since a newer run had already superseded
    // it.
    await sweepTestRunResultsExtraction();

    expect(listTestRunResultsForRun('run-race-old')).toHaveLength(1);
    const oldRowAfterSweep = db
      .prepare(`SELECT structured_result FROM test_request_runs WHERE id = ?`)
      .get('run-race-old') as { structured_result: string | null };
    expect(oldRowAfterSweep.structured_result).toBeNull();
  });

  it("clears a lone-key run's own structured_result once the sweep extracts it — the extraction-scoped clear that clearSupersededStructuredResults' supersession-scoped predicate can never reach for a key with only one run", async () => {
    const structured = JSON.stringify({
      suites: [
        {
          tests: [{ id: 't1', name: 'n', outcome: 'failed', durationMs: 5 }],
        },
      ],
    });
    insertTestRequestRun(
      'run-lonekey-sweep',
      'proj-1',
      'hash-lonekey-sweep',
      null,
      Date.now(),
    );
    completeTestRequestRun(
      'run-lonekey-sweep',
      'passed',
      'ok',
      null,
      structured,
    );

    await sweepTestRunResultsExtraction();

    expect(listTestRunResultsForRun('run-lonekey-sweep')).toHaveLength(1);
    const row = db
      .prepare(`SELECT structured_result FROM test_request_runs WHERE id = ?`)
      .get('run-lonekey-sweep') as { structured_result: string | null };
    expect(row.structured_result).toBeNull();
  });

  it('a zero-test run writes exactly one zero-count summary row and no result rows, and leaves the extraction backlog', async () => {
    const structured = JSON.stringify({
      suites: [{ name: 'pytest', tests: [] }],
    });
    insertTestRequestRun(
      'run-zero-tests',
      'proj-1',
      'hash-zero-tests',
      null,
      Date.now(),
    );
    completeTestRequestRun(
      'run-zero-tests',
      'failed',
      'x',
      'generic',
      structured,
    );
    const before = countTestRequestRunsNeedingExtraction();
    expect(before).toBeGreaterThanOrEqual(1);

    await ingestTestRunResults(getTestRequestRunById('run-zero-tests')!);

    expect(runHasExtractedReport('run-zero-tests')).toBe(true);
    const summaries = db
      .prepare(`SELECT * FROM test_run_summaries WHERE test_request_run_id = ?`)
      .all('run-zero-tests') as Record<string, unknown>[];
    expect(summaries).toHaveLength(1);
    expect(summaries[0].total_count).toBe(0);
    expect(summaries[0].passed_count).toBe(0);
    expect(summaries[0].failed_count).toBe(0);
    expect(listTestRunResultsForRun('run-zero-tests')).toHaveLength(0);
    expect(
      (
        db.prepare(`SELECT COUNT(*) AS n FROM test_sample`).get() as {
          n: number;
        }
      ).n,
    ).toBe(0);
    expect(countTestRequestRunsNeedingExtraction()).toBe(before - 1);
  });

  it('a run with structured_result NULL is skipped without writing a summary', async () => {
    insertTestRequestRun(
      'run-null-structured',
      'proj-1',
      'hash-null-structured',
      null,
      Date.now(),
    );
    completeTestRequestRun(
      'run-null-structured',
      'failed',
      'x',
      'generic',
      null,
    );

    await ingestTestRunResults(getTestRequestRunById('run-null-structured')!);

    expect(runHasExtractedReport('run-null-structured')).toBe(false);
  });

  function seedPendingRun(id: string, requestedAt: number): void {
    const structured = JSON.stringify({
      suites: [
        { tests: [{ id: 't1', name: 'n', outcome: 'failed', durationMs: 5 }] },
      ],
    });
    insertTestRequestRun(id, 'proj-1', `hash-${id}`, null, requestedAt);
    completeTestRequestRun(id, 'passed', 'ok', null, structured);
  }

  it('processes at most the configured cap and leaves the remainder pending, rather than draining the whole work list inline', async () => {
    for (let i = 0; i < 5; i++) {
      seedPendingRun(`run-cap-${i}`, Date.now() + i);
    }
    expect(countTestRequestRunsNeedingExtraction()).toBe(5);

    const result = await sweepTestRunResultsExtraction({ cap: 2 });

    expect(result.processed).toBe(2);
    expect(result.remaining).toBe(3);
    expect(countTestRequestRunsNeedingExtraction()).toBe(3);
  });

  it('a later capped call drains the remainder a bounded run left behind', async () => {
    for (let i = 0; i < 5; i++) {
      seedPendingRun(`run-drain-${i}`, Date.now() + i);
    }

    const first = await sweepTestRunResultsExtraction({ cap: 2 });
    expect(first.processed).toBe(2);
    expect(first.remaining).toBe(3);

    const second = await sweepTestRunResultsExtraction({ cap: 2 });
    expect(second.processed).toBe(2);
    expect(second.remaining).toBe(1);

    const third = await sweepTestRunResultsExtraction({ cap: 2 });
    expect(third.processed).toBe(1);
    expect(third.remaining).toBe(0);
  });

  it('reports progress with the remaining count in this batch after each unit of work', async () => {
    for (let i = 0; i < 3; i++) {
      seedPendingRun(`run-progress-${i}`, Date.now() + i);
    }
    const onProgress = vi.fn();

    await sweepTestRunResultsExtraction({ cap: 3, onProgress });

    expect(onProgress).toHaveBeenCalledTimes(3);
    expect(onProgress.mock.calls.map(([remaining]) => remaining)).toEqual([
      2, 1, 0,
    ]);
  });

  it('yields to the event loop between units of work — a macrotask scheduled mid-sweep runs before the sweep resolves', async () => {
    for (let i = 0; i < 3; i++) {
      seedPendingRun(`run-yield-${i}`, Date.now() + i);
    }
    const order: string[] = [];
    const onProgress = () => {
      order.push('sweep-progress');
      setImmediate(() => order.push('macrotask'));
    };

    await sweepTestRunResultsExtraction({ cap: 3, onProgress });

    // Every scheduled macrotask ran before the sweep's own await resolved —
    // if the sweep never yielded, all 'sweep-progress' entries would appear
    // before any 'macrotask' entry.
    expect(order).toEqual([
      'sweep-progress',
      'macrotask',
      'sweep-progress',
      'macrotask',
      'sweep-progress',
      'macrotask',
    ]);
  });
});

// ── computeTestPerfBaseline — rolling per-test median/MAD baseline ─────────

describe('computeTestPerfBaseline', () => {
  it('excludes concurrent/OOM-marked samples from the baseline', () => {
    const testId = 'baseline-excludes-invalid';
    for (let i = 0; i < 10; i++)
      insertSample(testId, 100, { concurrentRunCount: 0 });
    // Invalid samples with wildly different durations must not move the
    // median/MAD at all.
    insertSample(testId, 9999, { concurrentRunCount: 2 });
    insertSample(testId, 1, { concurrentRunCount: 0, oomKilled: true });

    computeTestPerfBaseline(testId, listRecentValidTestDurations(testId, 23));

    const baseline = getTestPerfBaseline(testId)!;
    expect(baseline.median_duration_ms).toBe(100);
    expect(baseline.mad_duration_ms).toBe(0);
    expect(baseline.sample_count).toBe(7); // 10 valid samples minus the 3-sample recent window
  });

  it('does not flag a regression from a single noisy sample', () => {
    const testId = 'single-noisy-sample';
    for (let i = 0; i < 12; i++)
      insertSample(testId, 100, { concurrentRunCount: 0 });
    insertSample(testId, 100, { concurrentRunCount: 0 });
    insertSample(testId, 100, { concurrentRunCount: 0 });
    insertSample(testId, 1000, { concurrentRunCount: 0 }); // one noisy outlier as the most recent sample

    computeTestPerfBaseline(testId, listRecentValidTestDurations(testId, 23));

    const baseline = getTestPerfBaseline(testId)!;
    expect(baseline.is_regressed).toBe(0);
    expect(baseline.last_duration_ms).toBe(1000);
  });

  it('flags a regression from a sustained duration shift across the minimum consecutive run', () => {
    const testId = 'sustained-shift';
    for (let i = 0; i < 15; i++)
      insertSample(testId, 100, { concurrentRunCount: 0 });
    insertSample(testId, 500, { concurrentRunCount: 0 });
    insertSample(testId, 500, { concurrentRunCount: 0 });
    insertSample(testId, 500, { concurrentRunCount: 0 });

    computeTestPerfBaseline(testId, listRecentValidTestDurations(testId, 23));

    const baseline = getTestPerfBaseline(testId)!;
    expect(baseline.is_regressed).toBe(1);
    expect(baseline.median_duration_ms).toBe(100);
  });

  it('persists the per-test aggregate, overwriting the previous baseline rather than appending', () => {
    const testId = 'persists-aggregate';
    for (let i = 0; i < 10; i++)
      insertSample(testId, 50, { concurrentRunCount: 0 });

    computeTestPerfBaseline(testId, listRecentValidTestDurations(testId, 23));
    const first = getTestPerfBaseline(testId)!;
    expect(first.sample_count).toBeGreaterThan(0);

    insertSample(testId, 60, { concurrentRunCount: 0 });
    computeTestPerfBaseline(testId, listRecentValidTestDurations(testId, 23));

    const rows = db
      .prepare('SELECT * FROM test_perf_baselines WHERE test_id = ?')
      .all(testId);
    expect(rows).toHaveLength(1);
    const second = getTestPerfBaseline(testId)!;
    expect(second.last_duration_ms).toBe(60);
  });

  it('is a no-op when there are no valid samples for the test', () => {
    computeTestPerfBaseline('never-seen-test', []);
    expect(getTestPerfBaseline('never-seen-test')).toBeUndefined();
  });

  it('computes from a purely in-memory durations array — never reads test_perf_baselines itself', () => {
    // 20 baseline samples at 100ms plus a 3-sample recent shift to 500ms,
    // newest-first, exactly as ingestTestRunResultsTx's onDigestSample
    // callback would hand it (reversed digest ring) — no DB row for this
    // test_id exists at all.
    const testId = 'baseline-from-memory-only';
    const durations = [500, 500, 500, ...Array<number>(20).fill(100)];

    computeTestPerfBaseline(testId, durations);

    const baseline = getTestPerfBaseline(testId)!;
    expect(baseline.is_regressed).toBe(1);
    expect(baseline.median_duration_ms).toBe(100);
    expect(baseline.sample_count).toBe(20);
  });
});

describe('ingestTestRunResults — inline baseline recomputation', () => {
  it('recomputes the per-test baseline for every test_id touched by the extracted run', async () => {
    const structured = JSON.stringify({
      suites: [
        {
          tests: [
            { id: 'inline-t1', name: 'n1', outcome: 'passed', durationMs: 42 },
          ],
        },
      ],
    });
    insertTestRequestRun(
      'run-inline-baseline',
      'proj-1',
      'hash-inline-baseline',
      null,
      Date.now(),
      0,
    );
    completeTestRequestRun(
      'run-inline-baseline',
      'passed',
      'ok',
      null,
      structured,
    );

    const run = getLatestTestRequestRun('proj-1', 'hash-inline-baseline')!;
    await ingestTestRunResults(run);

    const baseline = getTestPerfBaseline('inline-t1');
    expect(baseline).toBeDefined();
    expect(baseline!.last_duration_ms).toBe(42);
  });
});

/**
 * Spies on every statement execution against test_perf_baselines. Patches
 * Statement.prototype (shared by every cached prepared statement in
 * queries.ts, so this catches a call regardless of whether that statement
 * was already lazily prepared by an earlier test) rather than db.prepare,
 * which would miss any statement queries.ts had already cached.
 */
function spyOnTestPerfBaselineStatements(): {
  calls: Array<{ method: 'run' | 'get' | 'all' }>;
  restore: () => void;
} {
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1')) as Record<
    'run' | 'get' | 'all',
    (this: { source: string }, ...args: unknown[]) => unknown
  >;
  const calls: Array<{ method: 'run' | 'get' | 'all' }> = [];
  const original = { run: proto.run, get: proto.get, all: proto.all };
  (['run', 'get', 'all'] as const).forEach((method) => {
    proto[method] = function (this: { source: string }, ...args: unknown[]) {
      if (this.source.includes('test_perf_baselines')) calls.push({ method });
      return original[method].apply(this, args);
    };
  });
  return {
    calls,
    restore: () => {
      proto.run = original.run;
      proto.get = original.get;
      proto.all = original.all;
    },
  };
}

describe('ingestTestRunResultsTx — skips baseline/flip-rate recompute for non-solo runs', () => {
  function seedBaselineRow(testId: string): void {
    insertTestRequestRun(
      `seed-${testId}`,
      'proj-1',
      `seed-hash-${testId}`,
      null,
      Date.now(),
    );
    ingestTestRunResultsTx(
      `seed-${testId}`,
      'proj-1',
      [{ test_id: testId, name: testId, outcome: 'passed', duration_ms: 42 }],
      0,
      false,
      false,
      0,
      'seed-hash',
      (id) => computeTestPerfBaseline(id, listRecentValidTestDurations(id, 32)),
    );
  }

  it.each([
    [
      'a concurrent peer',
      { concurrentRunCount: 1, foreignConcurrentRunCount: 0 },
    ],
    [
      'a foreign concurrent run',
      { concurrentRunCount: 0, foreignConcurrentRunCount: 1 },
    ],
  ])(
    'appends an outcome sample but leaves durations and the baseline untouched for %s',
    (_label, opts) => {
      const testId = 'concurrent-outcome-only';
      seedBaselineRow(testId);
      const before = getTestPerfBaseline(testId)!;

      insertTestRequestRun('conc-run', 'proj-1', 'conc-hash', null, Date.now());
      const onDigestSample = vi.fn();
      ingestTestRunResultsTx(
        'conc-run',
        'proj-1',
        [
          {
            test_id: testId,
            name: testId,
            outcome: 'failed',
            duration_ms: 999,
          },
        ],
        opts.concurrentRunCount,
        false,
        false,
        opts.foreignConcurrentRunCount,
        'conc-hash',
        onDigestSample,
      );

      expect(onDigestSample).toHaveBeenCalledTimes(1);
      const sample = onDigestSample.mock.calls[0][1];
      expect(sample.durationAdmitted).toBe(false);
      expect(listRecentValidTestDurations(testId, 32)).toEqual([42]);
      expect(readRecentTestOutcomes(db, testId, 200).map((o) => o.o)).toEqual([
        'P',
        'F',
      ]);
      const after = getTestPerfBaseline(testId)!;
      expect(after.median_duration_ms).toBe(before.median_duration_ms);
      expect(after.sample_count).toBe(before.sample_count);
    },
  );

  it.each([
    [
      'an OOM kill',
      { concurrentRunCount: 0, oomKilled: true, timedOut: false },
    ],
    ['a timeout', { concurrentRunCount: 2, oomKilled: false, timedOut: true }],
  ])(
    'issues zero test_perf_baselines statements and leaves the existing row byte-identical for %s',
    (_label, opts) => {
      const testId = 'skip-wasted-work';
      seedBaselineRow(testId);
      const before = getTestPerfBaseline(testId)!;

      insertTestRequestRun(
        'non-solo-run',
        'proj-1',
        'non-solo-hash',
        null,
        Date.now(),
      );
      const spy = spyOnTestPerfBaselineStatements();
      const onDigestSample = vi.fn();
      ingestTestRunResultsTx(
        'non-solo-run',
        'proj-1',
        [
          {
            test_id: testId,
            name: testId,
            outcome: 'passed',
            duration_ms: 999,
          },
        ],
        opts.concurrentRunCount,
        opts.oomKilled,
        false,
        0,
        'non-solo-hash',
        onDigestSample,
        opts.timedOut,
      );
      spy.restore();

      expect(spy.calls).toEqual([]);
      expect(onDigestSample).not.toHaveBeenCalled();
      expect(getTestPerfBaseline(testId)).toEqual(before);
    },
  );
});

describe('ingestTestRunResultsTx — batches per-test baseline writes into the digest transaction', () => {
  it('rolls back the baseline write along with the digest write if the onDigestSample callback throws — proving they share one transaction, not two separate commits', () => {
    const testId = 'solo-atomic-rollback';
    insertTestRequestRun(
      'solo-run-2',
      'proj-1',
      'solo-hash-2',
      null,
      Date.now(),
    );

    expect(() =>
      ingestTestRunResultsTx(
        'solo-run-2',
        'proj-1',
        [{ test_id: testId, name: testId, outcome: 'passed', duration_ms: 55 }],
        0,
        false,
        false,
        0,
        'solo-hash-2',
        () => {
          throw new Error('boom');
        },
      ),
    ).toThrow('boom');

    // If the digest write and the baseline write were two separate
    // (autocommit) writes, the digest write would have already committed
    // before the callback ran and would survive this throw.
    expect(getTestPerfBaseline(testId)).toBeUndefined();
    expect(getTestRunSummary('solo-run-2')).toBeUndefined();
  });
});

describe('ingestTestRunResults — flip-rate recompute reads test_perf_baselines only once per touched test', () => {
  it('a solo run issues exactly one read against test_perf_baselines per test — neither computeTestPerfBaseline nor the flip-rate recompute re-reads it', async () => {
    const structured = JSON.stringify({
      suites: [
        {
          tests: [
            { id: 'flip-inline', name: 'n', outcome: 'passed', durationMs: 10 },
          ],
        },
      ],
    });
    insertTestRequestRun(
      'run-flip-inline',
      'proj-1',
      'hash-flip-inline',
      null,
      Date.now(),
      0,
    );
    completeTestRequestRun('run-flip-inline', 'passed', 'ok', null, structured);
    const run = getLatestTestRequestRun('proj-1', 'hash-flip-inline')!;

    const spy = spyOnTestPerfBaselineStatements();
    await ingestTestRunResults(run);
    spy.restore();

    const reads = spy.calls.filter((c) => c.method === 'get');
    // The digest fetch is gone: ingestion performs no read against
    // test_perf_baselines at all.
    expect(reads).toHaveLength(0);
  });
});

// ── test_perf_baselines digest — fixed-width outcome/duration rings ────────

describe('test_perf_baselines digest', () => {
  it('excludes oom_killed samples from both rings, and concurrent samples from the duration ring only', () => {
    const testId = 'digest-excludes-invalid';
    insertOutcomeSample(testId, 'passed', 100, { concurrentRunCount: 0 });
    insertOutcomeSample(testId, 'failed', 200, { concurrentRunCount: 1 }); // outcome only — concurrent peer
    insertOutcomeSample(testId, 'failed', 300, {
      concurrentRunCount: 0,
      oomKilled: true,
    }); // excluded — oom-killed
    insertOutcomeSample(testId, 'passed', 400, { concurrentRunCount: 0 });

    expect(listRecentValidTestDurations(testId, 10)).toEqual([400, 100]);
    const flag = computeTestFlipRateFlag(testId, 10, 1);
    expect(flag.sampleCount).toBe(3);
    expect(flag.transitionCount).toBe(2); // P, F, P
  });

  it('appends no sample when foreign_concurrent_run_count is non-zero, and does append when both counts are zero and oom_killed is false', () => {
    const testId = 'digest-excludes-foreign';
    insertSample(testId, 100, {
      concurrentRunCount: 0,
      foreignConcurrentRunCount: 1,
    }); // excluded — foreign peer
    insertSample(testId, 200, {
      concurrentRunCount: 0,
      foreignConcurrentRunCount: 0,
    }); // valid — no peer of either kind

    expect(listRecentValidTestDurations(testId, 10)).toEqual([200]);
  });

  it('treats a NULL foreign_concurrent_run_count as zero — a pre-migration row still appends', () => {
    const testId = 'digest-null-foreign-treated-as-zero';
    insertSample(testId, 150, {
      concurrentRunCount: 0,
      foreignConcurrentRunCount: null,
    });

    expect(listRecentValidTestDurations(testId, 10)).toEqual([150]);
  });

  it('matches the transition count a raw-row scan over the same synthetic sequence would produce, including a run that alternates pass/fail every run', () => {
    const testId = 'digest-transition-parity';
    const outcomes: Array<'passed' | 'failed'> = [
      'passed',
      'failed',
      'passed',
      'failed',
      'passed',
      'failed',
    ];
    outcomes.forEach((outcome) =>
      insertOutcomeSample(testId, outcome, 10, { concurrentRunCount: 0 }),
    );

    let expectedTransitions = 0;
    for (let i = 1; i < outcomes.length; i++) {
      if (outcomes[i] !== outcomes[i - 1]) expectedTransitions++;
    }

    const flag = computeTestFlipRateFlag(testId, outcomes.length, 2);
    expect(flag.sampleCount).toBe(outcomes.length);
    expect(flag.transitionCount).toBe(expectedTransitions);
    expect(flag.transitionCount).toBe(outcomes.length - 1); // alternates every run
    expect(flag.flagged).toBe(true);
  });

  it('the outcome window stays fully served at the test_sample outcome retention after ingesting past it', () => {
    const testId = 'digest-outcome-fixed-width';
    const overflow = TEST_OUTCOME_WINDOW + 25;
    for (let i = 0; i < overflow; i++) {
      insertOutcomeSample(testId, i % 2 === 0 ? 'passed' : 'failed', 1, {
        concurrentRunCount: 0,
      });
    }

    const flag = computeTestFlipRateFlag(testId, TEST_OUTCOME_WINDOW, 1);
    expect(flag.sampleCount).toBe(TEST_OUTCOME_WINDOW);
  });

  it('the duration window stays fully served at the test_sample duration retention after ingesting past it', () => {
    const testId = 'digest-duration-fixed-width';
    const overflow = TEST_DURATION_WINDOW + 25;
    for (let i = 0; i < overflow; i++) {
      insertSample(testId, i, { concurrentRunCount: 0 });
    }

    const window = listRecentValidTestDurations(testId, TEST_DURATION_WINDOW);
    expect(window).toHaveLength(TEST_DURATION_WINDOW);
    // Newest-first: the very last ingested sample (overflow - 1) leads.
    expect(window[0]).toBe(overflow - 1);
  });

  it('listRecentValidTestDurations/upsertTestPerfBaseline compute the same median and MAD from the retained window when more runs were ingested than the window retains', () => {
    const testId = 'digest-median-mad-window';
    // 30 old samples at 1000ms (well outside the baseline window), then 23
    // recent valid samples at 100ms — BASELINE_WINDOW_SAMPLES (20) +
    // MIN_CONSECUTIVE_REGRESSED_SAMPLES (3).
    for (let i = 0; i < 30; i++) {
      insertSample(testId, 1000, { concurrentRunCount: 0 });
    }
    for (let i = 0; i < 23; i++) {
      insertSample(testId, 100, { concurrentRunCount: 0 });
    }

    computeTestPerfBaseline(testId, listRecentValidTestDurations(testId, 23));

    const baseline = getTestPerfBaseline(testId)!;
    // The 1000ms samples must have aged fully out of the window — the
    // median/MAD reflect only the 100ms samples.
    expect(baseline.median_duration_ms).toBe(100);
    expect(baseline.mad_duration_ms).toBe(0);
    expect(baseline.sample_count).toBe(20);
  });
});

describe('ingestTestRunResults — per-project single-flight dispatch ordering', () => {
  function structuredFor(testId: string, durationMs: number): string {
    return JSON.stringify({
      suites: [
        {
          tests: [
            {
              id: testId,
              name: testId,
              outcome: 'passed',
              durationMs,
            },
          ],
        },
      ],
    });
  }

  it('serializes two same-project dispatches — the second is not invoked until the first settles', async () => {
    insertTestRequestRun(
      'run-serial-1',
      'proj-1',
      'hash-serial-1',
      null,
      Date.now(),
    );
    completeTestRequestRun(
      'run-serial-1',
      'passed',
      'ok',
      null,
      structuredFor('t-serial-1', 5),
    );
    insertTestRequestRun(
      'run-serial-2',
      'proj-1',
      'hash-serial-2',
      null,
      Date.now(),
    );
    completeTestRequestRun(
      'run-serial-2',
      'passed',
      'ok',
      null,
      structuredFor('t-serial-2', 5),
    );

    const order: string[] = [];
    let releaseFirst: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    mockIngestOffMainThread.mockImplementationOnce(async () => {
      order.push('first-start');
      await firstGate;
      order.push('first-end');
      return { alreadyExtracted: false, processed: 1, commitCount: 1 };
    });
    mockIngestOffMainThread.mockImplementationOnce(async () => {
      order.push('second-start');
      return { alreadyExtracted: false, processed: 1, commitCount: 1 };
    });

    const run1 = getLatestTestRequestRun('proj-1', 'hash-serial-1')!;
    const run2 = getLatestTestRequestRun('proj-1', 'hash-serial-2')!;
    const p1 = ingestTestRunResults(run1);
    const p2 = ingestTestRunResults(run2);

    // Yield a full macrotask turn — enough for every pending microtask
    // (including the queue's own .then/await chaining) to flush, while
    // firstGate stays unresolved so the first dispatch stays suspended and
    // the second must still not have started.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(['first-start']);

    releaseFirst!();
    await p1;
    await p2;

    expect(order).toEqual(['first-start', 'first-end', 'second-start']);
  });

  it('does not let a same-project dispatch failure wedge later dispatches for that project', async () => {
    insertTestRequestRun(
      'run-serial-fail-1',
      'proj-1',
      'hash-serial-fail-1',
      null,
      Date.now(),
    );
    completeTestRequestRun(
      'run-serial-fail-1',
      'passed',
      'ok',
      null,
      structuredFor('t-serial-fail-1', 5),
    );
    insertTestRequestRun(
      'run-serial-fail-2',
      'proj-1',
      'hash-serial-fail-2',
      null,
      Date.now(),
    );
    completeTestRequestRun(
      'run-serial-fail-2',
      'passed',
      'ok',
      null,
      structuredFor('t-serial-fail-2', 5),
    );

    mockIngestOffMainThread.mockImplementationOnce(() =>
      Promise.reject(new Error('worker crashed')),
    );
    const second = vi.fn(async () => ({
      alreadyExtracted: false,
      processed: 1,
      commitCount: 1,
    }));
    mockIngestOffMainThread.mockImplementationOnce(second);

    const run1 = getLatestTestRequestRun('proj-1', 'hash-serial-fail-1')!;
    const run2 = getLatestTestRequestRun('proj-1', 'hash-serial-fail-2')!;

    await expect(ingestTestRunResults(run1)).rejects.toThrow('worker crashed');
    await ingestTestRunResults(run2);

    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe('sweepTestRunResultsExtraction — recovers a run whose dispatch failed before writing anything', () => {
  it('leaves structured_result intact after a failed dispatch, then completes extraction on the next sweep', async () => {
    insertTestRequestRun(
      'run-crash-recover',
      'proj-1',
      'hash-crash-recover',
      null,
      Date.now(),
    );
    const structured = JSON.stringify({
      suites: [
        {
          tests: [
            {
              id: 't-crash-recover',
              name: 't-crash-recover',
              outcome: 'passed',
              durationMs: 5,
            },
          ],
        },
      ],
    });
    completeTestRequestRun(
      'run-crash-recover',
      'passed',
      'ok',
      null,
      structured,
    );

    mockIngestOffMainThread.mockImplementationOnce(() =>
      Promise.reject(new Error('worker exited before posting a result')),
    );

    const run = getLatestTestRequestRun('proj-1', 'hash-crash-recover')!;
    await expect(ingestTestRunResults(run)).rejects.toThrow(
      'worker exited before posting a result',
    );

    // Nothing was written — the run still needs extraction, and its
    // structured_result survives (nothing durable to clear it yet).
    expect(runHasExtractedReport('run-crash-recover')).toBe(false);
    expect(getTestRequestRunById('run-crash-recover')?.structured_result).toBe(
      structured,
    );

    // The next sweep (the mock has reverted to its default — delegate to
    // the real, `:memory:`-fallback implementation) re-dispatches and
    // completes extraction.
    await sweepTestRunResultsExtraction();

    expect(runHasExtractedReport('run-crash-recover')).toBe(true);
    expect(getTestRunSummary('run-crash-recover')?.total_count).toBe(1);
  });
});

describe('rebindWorktreeContentHash — pre-test merge hash rebind', () => {
  it('rebinds queued same-hash runs of one worktree, joins later admissions, and emits the post-merge hash', async () => {
    insertProject({
      id: 'proj-rebind',
      name: 'Rebind',
      project_dir: '/tmp/proj-rebind',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    typedSetSetting('test_request_max_concurrent', 1);
    const resolvers: Array<(v: { passed: boolean; output: string }) => void> =
      [];
    mockRunTestCommands.mockImplementation(
      () => new Promise((resolve) => resolvers.push(resolve)),
    );
    const settled: string[] = [];
    const onSettled = (e: { contentHash: string }) =>
      settled.push(e.contentHash);
    testRequestLaneEvents.on('settled', onSettled);

    const blocker = admitTestRequest(
      baseSpec({
        projectId: 'proj-rebind',
        worktreePath: '/tmp/wt-other',
        contentHash: 'other-hash',
      }),
    );
    await vi.waitFor(
      () => expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
      { timeout: 10_000 },
    );
    const wt = '/tmp/wt-rebind';
    const full = admitTestRequest(
      baseSpec({
        projectId: 'proj-rebind',
        worktreePath: wt,
        contentHash: 'pre',
      }),
    );
    const scoped = admitTestRequest(
      baseSpec({
        projectId: 'proj-rebind',
        worktreePath: wt,
        contentHash: 'pre',
        commands: ['npm run scoped'],
        runKind: 'scoped',
        baseSha: 'base-1',
      }),
    );

    expect(rebindWorktreeContentHash('proj-rebind', wt, 'pre', 'post')).toBe(2);
    expect(getTestRequestRunById(full.runId)?.content_hash).toBe('post');
    expect(getTestRequestRunById(scoped.runId)?.content_hash).toBe('post');
    expect(getTestRequestRunById(blocker.runId)?.content_hash).toBe(
      'other-hash',
    );

    const joined = admitTestRequest(
      baseSpec({
        projectId: 'proj-rebind',
        worktreePath: wt,
        contentHash: 'post',
      }),
    );
    expect(joined.runId).toBe(full.runId);
    expect(joined.unchangedReplay).toBe(false);

    resolvers[0]({ passed: true, output: '' });
    await blocker.result;
    await vi.waitFor(() => expect(resolvers.length).toBe(2), {
      timeout: 10_000,
    });
    // The equal-rank scoped run is granted ahead of the full run.
    resolvers[1]({ passed: true, output: '' });
    await vi.waitFor(() => expect(resolvers.length).toBe(3), {
      timeout: 10_000,
    });
    resolvers[2]({ passed: true, output: '' });
    const res = await full.result;
    expect(res.superseded).toBeUndefined();
    expect(settled).toContain('post');
    expect(settled).not.toContain('pre');

    testRequestLaneEvents.off('settled', onSettled);
  }, 40_000);
});

describe('pre-test autofix (under the merge hold)', () => {
  const savedHash = mockComputeHash.getMockImplementation();
  const savedProject = mockGetProjectById.getMockImplementation();
  afterEach(() => {
    mockComputeHash.mockReset();
    if (savedHash) mockComputeHash.mockImplementation(savedHash);
    mockGetProjectById.mockReset();
    if (savedProject) mockGetProjectById.mockImplementation(savedProject);
    mockMerge.mockReset();
    mockLoadAutofixCmds.mockReset();
    mockLoadAutofixCmds.mockReturnValue([]);
    mockRunAutofix.mockReset();
  });

  function setup(mergeOutcome: string) {
    insertProject({
      id: 'proj-1',
      name: 'P',
      project_dir: '/tmp/p1',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
    mockGetProjectById.mockReturnValue({
      id: 'proj-1',
      projectDir: '/tmp/p1',
      baseBranch: 'dev',
    });
    mockMerge.mockResolvedValue({ outcome: mergeOutcome });
    mockLoadAutofixCmds.mockReturnValue(['npx prettier --write .']);
    mockRunAutofix.mockReset();
    mockComputeHash.mockResolvedValue('post-autofix-hash');
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });
    db.prepare('DELETE FROM sessions WHERE session_id = ?').run('sess-af');
    insertSession({
      session_id: 'sess-af',
      task_id: null,
      task_url: null,
      project_context_url: null,
      project_id: 'proj-1',
      status: 'done',
      started_at: new Date().toISOString(),
    } as Parameters<typeof insertSession>[0]);
  }

  it('commits locally without pushing, rebinds the hash, and prefixes unfixable violations', async () => {
    setup('up_to_date');
    mockRunAutofix.mockResolvedValue({
      success: true,
      commitSha: 'abc123',
      summary: 'autofix committed abc123',
      unfixableViolations: 'E501 line too long',
    });
    const res = await runProjectTestRequest(
      baseSpec({ contentHash: 'pre-autofix-hash', sessionId: 'sess-af' }),
    );
    expect(mockRunAutofix).toHaveBeenCalledTimes(1);
    expect(mockRunAutofix.mock.calls[0][6]).toMatchObject({ noPush: true });
    expect(res.superseded).toBeUndefined();
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    expect(
      res.output.startsWith('[testRequestLane] pre-test autofix left'),
    ).toBe(true);
    expect(res.output).toContain('E501 line too long');
    expect(isMergeHeld('sess-af')).toBe(false);
  });

  it.each(['dirty_refused', 'conflict'])(
    'skips autofix on a %s merge outcome',
    async (outcome) => {
      setup(outcome);
      await runProjectTestRequest(
        baseSpec({ contentHash: `h-${outcome}`, sessionId: 'sess-af' }),
      );
      expect(mockRunAutofix).not.toHaveBeenCalled();
    },
  );

  it('does not run autofix for a run without a merge hold', async () => {
    setup('up_to_date');
    await runProjectTestRequest(
      baseSpec({ contentHash: 'h-gate', runOrigin: 'pr_gate' as never }),
    );
    expect(mockRunAutofix).not.toHaveBeenCalled();
  });

  it('releases the merge hold when autofix throws', async () => {
    setup('up_to_date');
    mockRunAutofix.mockRejectedValue(new Error('boom'));
    mockComputeHash.mockResolvedValue('h-throw');
    await runProjectTestRequest(
      baseSpec({ contentHash: 'h-throw', sessionId: 'sess-af' }),
    );
    expect(isMergeHeld('sess-af')).toBe(false);
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
  });
});

describe('admitTestRequest task linkage', () => {
  function persisted(runId: string) {
    return db
      .prepare(
        `SELECT task_id, priority_group FROM test_request_runs WHERE id = ?`,
      )
      .get(runId) as { task_id: string | null; priority_group: string | null };
  }

  it.each([
    ['session_request', 'task-s', 'sess-1'],
    ['pr_gate', 'task-p', null],
  ] as const)(
    'persists task_id and priority_group for a %s spec',
    (producer, taskId, sessionId) => {
      mockRunTestCommands.mockImplementation(() => new Promise(() => {}));
      const admission = admitTestRequest(
        baseSpec({
          contentHash: `hash-${producer}`,
          producer,
          taskId,
          sessionId,
        }),
      );
      admission.result.catch(() => {});
      expect(persisted(admission.runId)).toEqual({
        task_id: taskId,
        priority_group: 'priority',
      });
    },
  );

  it('persists null task_id for a spec with no resolvable task and ranks Priority', () => {
    mockRunTestCommands.mockImplementation(() => new Promise(() => {}));
    const admission = admitTestRequest(baseSpec({ contentHash: 'hash-none' }));
    admission.result.catch(() => {});
    expect(persisted(admission.runId)).toEqual({
      task_id: null,
      priority_group: 'priority',
    });
  });
});

describe('admitTestRequest ranks against the active milestone board', () => {
  const PROJECT = 'proj-rank';
  const OLD = 'ms-old';
  const ACTIVE = 'ms-active';
  const BLOCKER = 'notion:aaaaaaaa-0000-0000-0000-000000000001';
  const DEPENDENT = 'notion:aaaaaaaa-0000-0000-0000-000000000002';
  const PLAIN = 'notion:aaaaaaaa-0000-0000-0000-000000000003';
  const OLD_ONLY = 'notion:aaaaaaaa-0000-0000-0000-000000000004';

  function task(
    id: string,
    status: string,
    dependsOn: string[] = [],
  ): NotionTask {
    return {
      id,
      title: id,
      status,
      type: '💻 Code',
      dependsOn,
      notionUrl: '',
      priority: '🟡 Medium',
    };
  }

  function rankRow(runId: string) {
    return db
      .prepare(
        `SELECT task_id, priority_group FROM test_request_runs WHERE id = ?`,
      )
      .get(runId) as { task_id: string | null; priority_group: string | null };
  }

  beforeEach(() => {
    db.prepare('DELETE FROM milestones').run();
    db.prepare('DELETE FROM task_execution_flags').run();
    db.prepare(`DELETE FROM task_cache WHERE task_id LIKE 'board:%'`).run();
    insertProject({
      id: PROJECT,
      name: 'Rank',
      project_dir: '/tmp/proj-rank',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
      auto_launch_milestone_id: ACTIVE,
    });
    // The wrapped first milestone (display_order 0) is ProjectConfig.boardId.
    insertMilestone({
      id: OLD,
      project_id: PROJECT,
      name: 'M1',
      source_id: 'src-old',
      canonical_short_id: 'M1',
      display_order: 0,
      wrapped_at: 1,
    });
    insertMilestone({
      id: ACTIVE,
      project_id: PROJECT,
      name: 'M9',
      source_id: 'src-active',
      canonical_short_id: 'M9',
      display_order: 8,
    });
    upsertTaskCache(
      `board:${OLD}`,
      JSON.stringify([task(OLD_ONLY, '🗂️ Ready')]),
    );
    upsertTaskCache(
      `board:${ACTIVE}`,
      JSON.stringify([
        task(BLOCKER, '🗂️ Ready'),
        task(DEPENDENT, '🔲 Backlog', [BLOCKER]),
        task(PLAIN, '🗂️ Ready'),
      ]),
    );
  });

  it('persists blocker for a task that blocks another on the active board', () => {
    mockRunTestCommands.mockImplementation(() => new Promise(() => {}));
    const admission = admitTestRequest(
      baseSpec({ projectId: PROJECT, contentHash: 'h-b', taskId: BLOCKER }),
    );
    admission.result.catch(() => {});
    expect(rankRow(admission.runId)).toEqual({
      task_id: BLOCKER,
      priority_group: 'blocker',
    });
  });

  it('persists urgent for a task flagged urgent', () => {
    setTaskUrgent(PLAIN, PROJECT, true, 'human');
    mockRunTestCommands.mockImplementation(() => new Promise(() => {}));
    const admission = admitTestRequest(
      baseSpec({ projectId: PROJECT, contentHash: 'h-u', taskId: PLAIN }),
    );
    admission.result.catch(() => {});
    expect(rankRow(admission.runId).priority_group).toBe('urgent');
  });

  it('grants a later-requested blocker run before an earlier priority run', async () => {
    typedSetSetting('test_request_max_concurrent', 1);
    const resolvers: Array<(v: { passed: boolean; output: string }) => void> =
      [];
    mockRunTestCommands.mockImplementation(
      () => new Promise((resolve) => resolvers.push(resolve)),
    );
    const holder = admitTestRequest(
      baseSpec({
        projectId: PROJECT,
        worktreePath: '/tmp/wt-hold',
        contentHash: 'h-hold',
      }),
    );
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
    );
    const plain = admitTestRequest(
      baseSpec({
        projectId: PROJECT,
        worktreePath: '/tmp/wt-plain',
        contentHash: 'h-plain',
        taskId: PLAIN,
      }),
    );
    const blocker = admitTestRequest(
      baseSpec({
        projectId: PROJECT,
        worktreePath: '/tmp/wt-blocker',
        contentHash: 'h-blocker',
        taskId: BLOCKER,
      }),
    );
    plain.result.catch(() => {});
    blocker.result.catch(() => {});

    resolvers[0]({ passed: true, output: '' });
    await holder.result;
    await vi.waitFor(() => expect(resolvers.length).toBe(2));
    expect(getTestRequestRunById(blocker.runId)?.state).toBe('running');
    expect(getTestRequestRunById(plain.runId)?.state).toBe('queued');
  });

  it('ranks a task only on the wrapped first milestone as Priority and warns once', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    mockRunTestCommands.mockImplementation(() => new Promise(() => {}));
    const admission = admitTestRequest(
      baseSpec({ projectId: PROJECT, contentHash: 'h-o', taskId: OLD_ONLY }),
    );
    admission.result.catch(() => {});
    expect(rankRow(admission.runId).priority_group).toBe('priority');
    const unranked = warn.mock.calls.filter((c) =>
      String(c[0]).includes('not on ranked boards'),
    );
    expect(unranked).toHaveLength(1);
    expect(String(unranked[0][0])).toContain(`board:${ACTIVE}`);
    warn.mockRestore();
  });
});

describe('resolveAutoLaunchMilestoneId', () => {
  it('prefers autoLaunchMilestoneId', () => {
    expect(
      resolveAutoLaunchMilestoneId({
        autoLaunchMilestoneId: 'm-active',
        boards: [{ id: 'm-old', sourceId: 's', name: 'M1' }],
      }),
    ).toBe('m-active');
  });

  it('falls back to the first board with a sourceId', () => {
    expect(
      resolveAutoLaunchMilestoneId({
        autoLaunchMilestoneId: null,
        boards: [
          { id: 'm-yaml', sourceId: '', name: 'Y' },
          { id: 'm-1', sourceId: 's1', name: 'M1' },
        ],
      }),
    ).toBe('m-1');
  });

  it('returns null with no milestone to poll', () => {
    expect(
      resolveAutoLaunchMilestoneId({ autoLaunchMilestoneId: null, boards: [] }),
    ).toBeNull();
  });
});

describe('operator cancel', () => {
  function abortableRunTestCommands() {
    mockRunTestCommands.mockImplementation(
      (
        _wt: string,
        _cmds: string[],
        _timeout: number,
        _log: unknown,
        opts?: { signal?: AbortSignal },
      ) =>
        new Promise((resolve) => {
          opts?.signal?.addEventListener('abort', () =>
            resolve({ passed: false, output: 'aborted', cancelled: true }),
          );
        }),
    );
  }

  it('cancelling a running run settles it failed/cancelled, releases the slot, and grants the next waiter', async () => {
    typedSetSetting('test_request_max_concurrent', 1);
    abortableRunTestCommands();
    const first = admitTestRequest(
      baseSpec({ contentHash: 'c-run-1', worktreePath: '/tmp/wt-c1' }),
    );
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
    );
    const second = admitTestRequest(
      baseSpec({ contentHash: 'c-run-2', worktreePath: '/tmp/wt-c2' }),
    );
    expect(second.status).toBe('queued');
    mockRunTestCommands.mockResolvedValueOnce({ passed: true, output: 'ok' });

    expect(cancelTestRequestRun(first.runId, 'device-1')).toBe('aborted');
    const result = await first.result;

    expect(result.cancelled).toBe(true);
    expect(result.cancelledBy).toBe('device-1');
    const row = getTestRequestRunById(first.runId);
    expect(row?.state).toBe('failed');
    expect(row?.failure_reason).toBe('cancelled');
    expect((await second.result).passed).toBe(true);
    expect(
      db
        .prepare(
          `SELECT actor_id, actor_type FROM audit_log WHERE event_type = 'test_run_cancelled'`,
        )
        .all(),
    ).toEqual([{ actor_id: 'device-1', actor_type: 'operator' }]);
    expect(cancelTestRequestRun(first.runId, 'device-1')).toBe('settled');
  });

  it('cancelling a queued run settles it cancelled (not superseded) and the waiter receives cancelled', async () => {
    typedSetSetting('test_request_max_concurrent', 1);
    abortableRunTestCommands();
    const first = admitTestRequest(
      baseSpec({ contentHash: 'q-run-1', worktreePath: '/tmp/wt-q1' }),
    );
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
    );
    const queued = admitTestRequest(
      baseSpec({ contentHash: 'q-run-2', worktreePath: '/tmp/wt-q2' }),
    );

    expect(cancelTestRequestRun(queued.runId, 'device-2')).toBe('withdrawn');
    const result = await queued.result;

    expect(result.cancelled).toBe(true);
    expect(result.cancelledBy).toBe('device-2');
    expect(result.superseded).toBeUndefined();
    const row = getTestRequestRunById(queued.runId);
    expect(row?.failure_reason).toBe('cancelled');
    expect(row?.superseded_by).toBeNull();
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    cancelTestRequestRun(first.runId, 'device-2');
    await first.result;
  });

  it('every caller joined to a cancelled run receives cancelled', async () => {
    abortableRunTestCommands();
    const spec = baseSpec({ contentHash: 'j-run', worktreePath: '/tmp/wt-j' });
    const a = admitTestRequest(spec);
    const b = admitTestRequest(spec);
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
    );

    cancelTestRequestRun(a.runId, 'device-3');
    const [ra, rb] = await Promise.all([a.result, b.result]);

    expect(rb.runId).toBe(ra.runId);
    expect(rb.joined).toBe(true);
    expect(ra.cancelled).toBe(true);
    expect(rb.cancelled).toBe(true);
  });

  it('a cancelled run is never replayed and never triggers the test.request hold', async () => {
    abortableRunTestCommands();
    const spec = baseSpec({ contentHash: 'r-run', worktreePath: '/tmp/wt-r' });
    const first = admitTestRequest(spec);
    await vi.waitFor(() =>
      expect(mockRunTestCommands).toHaveBeenCalledTimes(1),
    );
    cancelTestRequestRun(first.runId, 'device-4');
    await first.result;

    expect(getLatestTestRequestRun('proj-1', 'r-run')).toBeUndefined();
    expect(
      checkTestRequestHold({
        projectId: 'proj-1',
        sessionId: null,
        contentHash: 'r-run',
        runKind: 'full',
        baseSha: null,
      }),
    ).toEqual({ held: false });

    mockRunTestCommands.mockResolvedValueOnce({ passed: true, output: 'ok' });
    const again = await runProjectTestRequest(spec);
    expect(again.unchangedReplay).toBe(false);
    expect(again.passed).toBe(true);
  });

  it('reports not_found for an unknown run', () => {
    expect(cancelTestRequestRun('nope', 'device-5')).toBe('not_found');
  });
});

describe('test_memory_headroom_low audit events', () => {
  const PROJECT = 'proj-headroom';
  const headroomRows = () =>
    db
      .prepare(
        `SELECT payload FROM audit_log
         WHERE event_type = 'test_memory_headroom_low' AND project_id = ?`,
      )
      .all(PROJECT) as { payload: string }[];

  beforeEach(() => {
    db.prepare(`DELETE FROM audit_log WHERE event_type = ?`).run(
      'test_memory_headroom_low',
    );
    insertProject({
      id: PROJECT,
      name: 'Headroom',
      project_dir: '/tmp/headroom',
      context_url: null,
      github_repo: null,
      task_source: 'notion',
    });
  });

  const run = (
    hash: string,
    command: string,
    peakRssMb: number,
    extra: Record<string, unknown> = {},
  ) => {
    mockRunTestCommands.mockResolvedValue({
      passed: true,
      output: 'ok',
      commandStats: [{ command, durationMs: 10, peakRssMb }],
      ...extra,
    });
    return runProjectTestRequest(
      baseSpec({ projectId: PROJECT, contentHash: hash, maxRssMb: 5120 }),
    );
  };

  it('writes one event with the payload fields for a crossing passing run', async () => {
    const r = await run('hr-1', 'uv run task test', 4700);
    const rows = headroomRows();
    expect(rows).toHaveLength(1);
    const p = JSON.parse(rows[0].payload);
    expect(p).toMatchObject({
      runId: r.runId,
      command: 'uv run task test',
      peakRssMb: 4700,
      maxRssMb: 5120,
      runKind: 'full',
      contentHash: 'hr-1',
    });
    expect(p.fraction).toBeCloseTo(0.918, 3);
  });

  it('dedupes per (project, command) per UTC day; a different command still writes', async () => {
    await run('hr-2', 'uv run task test', 4700);
    await run('hr-3', 'uv run task test', 4800);
    expect(headroomRows()).toHaveLength(1);
    await run('hr-4', 'other cmd', 4800);
    expect(headroomRows()).toHaveLength(2);
  });

  it('writes nothing for an oom_killed run', async () => {
    await run('hr-5', 'uv run task test', 5100, { oomKilled: true });
    expect(headroomRows()).toHaveLength(0);
  });
});
