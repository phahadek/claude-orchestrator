import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import {
  pauseReasonFromCanonical,
  serializePauseReasonSet,
} from '../../db/pauseReason';

// ── Module mocks ──────────────────────────────────────────────────────────────

const mockGetPRByNumber = vi.fn();
const mockGetSession = vi.fn();
const mockSetPRReviewResult = vi.fn();
const mockSetLastReviewedSha = vi.fn();
const mockSetPreReviewStage = vi.fn();
const mockSetPauseReason = vi.fn();
const mockClearPauseReasonEntry = vi.fn();
const mockGetLatestTestRequestRun = vi.fn().mockReturnValue(undefined);
const mockDeleteTestRequestRunsForContentHash = vi.fn();
const mockHasAnalyzeResultForSha = vi.fn().mockReturnValue(false);
const mockUpsertAnalyzeResult = vi.fn();
const mockGetAnalyzeResult = vi.fn().mockReturnValue(null);
const mockDeleteAnalyzeResult = vi.fn();
const mockGetTestRequestRunById = vi.fn().mockReturnValue(undefined);
let lastRunOutput = '';
const mockUpdateTestRequestRunState = vi.fn();
const mockAddAutofixSha = vi.fn();
const mockGetAnalyzeContentCacheResult = vi.fn().mockReturnValue(undefined);
const mockInsertAnalyzeContentCacheResult = vi.fn();
const mockGetFailingTestIdsForRun = vi.fn().mockReturnValue([]);
const mockGetUnexcusedFailingTestIdsForRun = vi.fn().mockReturnValue([]);
const mockInsertExcusedVerifyCoverageRun = vi.fn();
const mockGetSetting = vi.fn().mockReturnValue(null);
const mockGetPassingCommandDurationBaseline = vi.fn().mockReturnValue(null);

vi.mock('../../db/queries', () => ({
  getPassingCommandDurationBaseline: (...args: unknown[]) =>
    mockGetPassingCommandDurationBaseline(...args),
  getSetting: (...args: unknown[]) => mockGetSetting(...args),
  getPRByNumber: (...args: unknown[]) => mockGetPRByNumber(...args),
  getSession: (...args: unknown[]) => mockGetSession(...args),
  setPRReviewResult: (...args: unknown[]) => mockSetPRReviewResult(...args),
  setLastReviewedSha: (...args: unknown[]) => mockSetLastReviewedSha(...args),
  setPreReviewStage: (...args: unknown[]) => mockSetPreReviewStage(...args),
  setPauseReason: (...args: unknown[]) => mockSetPauseReason(...args),
  clearPauseReasonEntry: (...args: unknown[]) =>
    mockClearPauseReasonEntry(...args),
  getLatestTestRequestRun: (...args: unknown[]) =>
    mockGetLatestTestRequestRun(...args),
  deleteTestRequestRunsForContentHash: (...args: unknown[]) =>
    mockDeleteTestRequestRunsForContentHash(...args),
  hasAnalyzeResultForSha: (...args: unknown[]) =>
    mockHasAnalyzeResultForSha(...args),
  upsertAnalyzeResult: (...args: unknown[]) => mockUpsertAnalyzeResult(...args),
  getAnalyzeResult: (...args: unknown[]) => mockGetAnalyzeResult(...args),
  deleteAnalyzeResult: (...args: unknown[]) => mockDeleteAnalyzeResult(...args),
  getTestRequestRunById: (...args: unknown[]) => {
    const row = mockGetTestRequestRunById(...args);
    lastRunOutput = row?.output ?? '';
    return row;
  },
  getTestRequestRunOutput: () => lastRunOutput,
  updateTestRequestRunState: (...args: unknown[]) =>
    mockUpdateTestRequestRunState(...args),
  getAnalyzeContentCacheResult: (...args: unknown[]) =>
    mockGetAnalyzeContentCacheResult(...args),
  insertAnalyzeContentCacheResult: (...args: unknown[]) =>
    mockInsertAnalyzeContentCacheResult(...args),
  addAutofixSha: (...args: unknown[]) => mockAddAutofixSha(...args),
  incrementFlakeRecoveryAttempts: vi.fn(),
  resetFlakeRecoveryAttempts: vi.fn(),
  getFailingTestIdsForRun: (...args: unknown[]) =>
    mockGetFailingTestIdsForRun(...args),
  getUnexcusedFailingTestIdsForRun: (...args: unknown[]) =>
    mockGetUnexcusedFailingTestIdsForRun(...args),
}));

const mockComputeTriggerContentHash = vi.fn().mockResolvedValue(null);
const mockComputeWholeTreeContentHash = vi
  .fn()
  .mockResolvedValue('worktree-content-hash');
vi.mock('../../session/analyzeGating', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../session/analyzeGating')>();
  return {
    ...actual,
    computeTriggerContentHash: (...args: unknown[]) =>
      mockComputeTriggerContentHash(...args),
    computeWholeTreeContentHash: (...args: unknown[]) =>
      mockComputeWholeTreeContentHash(...args),
  };
});

const mockRunProjectTestRequest = vi
  .fn()
  .mockResolvedValue({ passed: true, output: '' });
const mockAdmitTestRequest = vi.fn().mockReturnValue({
  runId: 'run-enqueued',
  status: 'running',
  position: 0,
  queueDepth: 0,
  reused: false,
  unchangedReplay: false,
  result: Promise.resolve({ passed: true, output: '' }),
});
vi.mock('../../orchestration/testRequestLane', () => ({
  runProjectTestRequest: (...args: unknown[]) =>
    mockRunProjectTestRequest(...args),
  admitTestRequest: (...args: unknown[]) => mockAdmitTestRequest(...args),
  commandsCovered: (required: string[], have: string[] | null) =>
    !!have &&
    required.every((c) => have.map((h) => h.trim()).includes(c.trim())),
  insertExcusedVerifyCoverageRun: (...args: unknown[]) =>
    mockInsertExcusedVerifyCoverageRun(...args),
  LaneDbLockError: class LaneDbLockError extends Error {},
}));

/**
 * The verify stage (and the tests stage) both go through
 * PreReviewPipeline.runThroughTestLane, i.e. admitTestRequest directly, not
 * the runProjectTestRequest wrapper — so a test that wants to control what
 * the lane hands back sets this admission shape, not a bare
 * TestCommandResult. Sets mockAdmitTestRequest unconditionally (every call,
 * any spec) — use only where a test doesn't also need the tests stage's own
 * lane call to behave differently (see the runKind-discriminated
 * .mockImplementation calls in the "tests record stage" describe block for
 * that case).
 */
function mockLaneResult(result: {
  passed: boolean;
  output: string;
  failedCommand?: string;
  timedOut?: boolean;
  isToolInfraFailure?: boolean;
  toolFailureReason?: string;
}): void {
  mockAdmitTestRequest.mockReturnValue({
    runId: 'run-enqueued',
    status: 'running',
    position: 0,
    queueDepth: 0,
    reused: false,
    unchangedReplay: false,
    result: Promise.resolve(result),
  });
}

const mockRunVerifyAsGate = vi.fn().mockResolvedValue({ passed: true });
vi.mock('../../orchestration/verifyRunner', () => ({
  runVerifyAsGate: (...args: unknown[]) => mockRunVerifyAsGate(...args),
  // Real (pure, side-effect-free) implementation — buildVerifyStage's lane
  // path calls this unconditionally to compute truncatedOutput, so it must
  // behave like the genuine tail-of-log helper rather than being undefined.
  tailOfLog: (output: string, chars = 750) =>
    output.length > chars ? output.slice(output.length - chars) : output,
}));

const mockFilterBaseAttributableFailuresForF2Gate = vi.fn().mockResolvedValue({
  result: { outcome: 'unfiltered', passed: false },
  guardBlocked: [],
});
const mockFilterVerifyFailureByBaseHealth = vi.fn().mockResolvedValue(null);
const mockRenderBaseAttributableFilterDigest = vi
  .fn()
  .mockReturnValue('digest');
vi.mock('../../orchestration/baseAttributableFilter', () => ({
  filterBaseAttributableFailuresForF2Gate: (...args: unknown[]) =>
    mockFilterBaseAttributableFailuresForF2Gate(...args),
  filterVerifyFailureByBaseHealth: (...args: unknown[]) =>
    mockFilterVerifyFailureByBaseHealth(...args),
  renderBaseAttributableFilterDigest: (...args: unknown[]) =>
    mockRenderBaseAttributableFilterDigest(...args),
}));

const mockValidateAndRepairGitConfig = vi
  .fn()
  .mockResolvedValue({ healthy: true, repaired: false, backupAvailable: true });
vi.mock('../../orchestration/gitConfigIntegrity', () => ({
  validateAndRepairGitConfig: (...args: unknown[]) =>
    mockValidateAndRepairGitConfig(...args),
}));

const mockLoadAutofixCommands = vi.fn().mockReturnValue([]);
const mockRunAutofix = vi
  .fn()
  .mockResolvedValue({ success: true, summary: 'ok', commitSha: null });
const mockGetChangedFiles = vi.fn().mockResolvedValue([]);
const mockGetHeadSha = vi.fn().mockResolvedValue('abc123def456');
vi.mock('../../session/autofix-runner', () => ({
  loadAutofixCommands: (...args: unknown[]) => mockLoadAutofixCommands(...args),
  runAutofix: (...args: unknown[]) => mockRunAutofix(...args),
  getChangedFiles: (...args: unknown[]) => mockGetChangedFiles(...args),
  getHeadSha: (...args: unknown[]) => mockGetHeadSha(...args),
}));

const mockRunTestCommands = vi
  .fn()
  .mockResolvedValue({ passed: true, output: '' });
vi.mock('../../session/test-runner', () => ({
  runTestCommands: (...args: unknown[]) => mockRunTestCommands(...args),
}));

const mockRunFilePollutionCheck = vi
  .fn()
  .mockResolvedValue({ revertCommitSha: null });
vi.mock('../../session/filePollutionCheck', () => ({
  runFilePollutionCheck: (...args: unknown[]) =>
    mockRunFilePollutionCheck(...args),
}));

const mockLoadOrchestratorConfig = vi.fn().mockReturnValue({
  verify: [],
  autofix: [],
  analyze: [],
  test: [],
  test_timeout_sec: 300,
  test_max_rss_mb: 0,
  test_fail_fast: true,
  analyze_timeout_sec: 300,
  analyze_max_rss_mb: 0,
  analyze_fail_fast: true,
  ci_check_name: [],
  allowed_tools: [],
  bash_rules: [],
  bootstrap_script: '',
});
vi.mock('../../session/orchestrator-config', () => ({
  resolvePreGrantCapabilities: vi.fn(() => []),
  loadOrchestratorConfig: (...args: unknown[]) =>
    mockLoadOrchestratorConfig(...args),
}));

const mockRecordEvent = vi.fn();
vi.mock('../../audit/AuditLog', () => ({
  recordEvent: (...args: unknown[]) => mockRecordEvent(...args),
}));

const mockResolveCombinedTree = vi.fn();
const mockCreateGateScratchTree = vi.fn();
const mockReadHeadOids = vi.fn();
vi.mock('../../orchestration/combinedTree', () => ({
  resolveCombinedTree: (...args: unknown[]) => mockResolveCombinedTree(...args),
  createGateScratchTree: (...args: unknown[]) =>
    mockCreateGateScratchTree(...args),
  readHeadOids: (...args: unknown[]) => mockReadHeadOids(...args),
}));

const mockSendConflictNudge = vi.fn().mockResolvedValue(undefined);
vi.mock('../conflictNudge', () => ({
  sendConflictNudge: (...args: unknown[]) => mockSendConflictNudge(...args),
}));

// ── Imports (after mocks) ─────────────────────────────────────────────────────

import { PreReviewPipeline } from '../PreReviewPipeline';
import { logger } from '../../logger';
import {
  acquireAnalyzePermit,
  __resetAnalyzeSemaphoreForTest,
} from '../analyzeSemaphore';
import type { ReviewJob } from '../types';
import { parseGateFailureDetail } from '../../orchestration/gateFailureDetail';

// ── Helpers ───────────────────────────────────────────────────────────────────

const PR_NUMBER = 42;
const REPO = 'org/repo';
const HEAD_SHA = 'abc123def456';
const WORKTREE = '/worktree/path';
const SESSION_ID = 'session-abc';

function makeProject() {
  return {
    id: 'proj-1',
    projectDir: '/project',
    contextUrl: 'https://notion.so/proj',
  } as any;
}

function makeJob(): ReviewJob {
  return {
    prNumber: PR_NUMBER,
    repo: REPO,
    taskId: 'task-1',
    taskUrl: 'https://notion.so/task',
    contextUrl: 'https://notion.so/proj',
  };
}

function makePRRow(overrides: Record<string, unknown> = {}) {
  return {
    pr_number: PR_NUMBER,
    repo: REPO,
    session_id: SESSION_ID,
    head_sha: HEAD_SHA,
    base_branch: 'dev',
    ...overrides,
  };
}

function makeSessionRow() {
  return { session_id: SESSION_ID, worktree_path: WORKTREE };
}

function makeSessionManager() {
  const sm = new EventEmitter() as any;
  sm.sendOrResume = vi.fn().mockResolvedValue(SESSION_ID);
  sm.addToRevertLock = vi.fn();
  sm.emit = vi.fn();
  return sm;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSetting.mockReturnValue(null);
  mockGetPassingCommandDurationBaseline.mockReturnValue(null);
  __resetAnalyzeSemaphoreForTest();
  mockGetPRByNumber.mockReturnValue(makePRRow());
  mockGetSession.mockReturnValue(makeSessionRow());
  mockRunVerifyAsGate.mockResolvedValue({ passed: true });
  mockFilterBaseAttributableFailuresForF2Gate.mockResolvedValue({
    result: { outcome: 'unfiltered', passed: false },
    guardBlocked: [],
  });
  mockFilterVerifyFailureByBaseHealth.mockResolvedValue(null);
  mockRenderBaseAttributableFilterDigest.mockReturnValue('digest');
  mockRunAutofix.mockResolvedValue({
    success: true,
    summary: 'ok',
    commitSha: null,
  });
  mockGetHeadSha.mockResolvedValue(HEAD_SHA);
  mockValidateAndRepairGitConfig.mockResolvedValue({
    healthy: true,
    repaired: false,
    backupAvailable: true,
  });
  mockRunTestCommands.mockResolvedValue({ passed: true, output: '' });
  mockRunProjectTestRequest.mockResolvedValue({ passed: true, output: '' });
  // vi.clearAllMocks() (above) clears call history but not a mock's
  // configured implementation/return value — a prior test's
  // .mockImplementation()/.mockReturnValue() on this mock would otherwise
  // leak into the next test. Reset to the harmless "always passes"
  // admission shape every test; individual tests override as needed.
  mockAdmitTestRequest.mockReturnValue({
    runId: 'run-enqueued',
    status: 'running',
    position: 0,
    queueDepth: 0,
    reused: false,
    unchangedReplay: false,
    result: Promise.resolve({ passed: true, output: '' }),
  });
  mockGetLatestTestRequestRun.mockReturnValue(undefined);
  mockGetTestRequestRunById.mockReturnValue(undefined);
  mockHasAnalyzeResultForSha.mockReturnValue(false);
  mockGetAnalyzeContentCacheResult.mockReturnValue(undefined);
  mockComputeTriggerContentHash.mockResolvedValue(null);
  mockComputeWholeTreeContentHash.mockResolvedValue('worktree-content-hash');
  mockGetChangedFiles.mockResolvedValue([]);
  mockLoadAutofixCommands.mockReturnValue([]);
  mockResolveCombinedTree.mockResolvedValue({
    status: 'error',
    detail: 'combined tree unavailable in this test',
  });
  mockReadHeadOids.mockResolvedValue({ headSha: HEAD_SHA, headTree: 'tree-H' });
  mockSendConflictNudge.mockResolvedValue(undefined);
  mockLoadOrchestratorConfig.mockReturnValue({
    verify: [],
    autofix: [],
    analyze: [],
    test: [],
    test_timeout_sec: 300,
    test_max_rss_mb: 0,
    test_fail_fast: true,
    analyze_timeout_sec: 300,
    analyze_max_rss_mb: 0,
    analyze_fail_fast: true,
    ci_check_name: [],
    allowed_tools: [],
    bash_rules: [],
    bootstrap_script: '',
  });
});

describe('PreReviewPipeline.run — all stages skipped when no config', () => {
  it('returns passed:true when all stages are no-ops', async () => {
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockSetPreReviewStage).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'awaiting_review',
    );
  });
});

describe('PreReviewPipeline.run — clears stale gate-owned pause on success', () => {
  it('clears pause_reason=analyze_failing to null and emits pr_pause_cleared', async () => {
    mockGetPRByNumber.mockReturnValue(
      makePRRow({ pause_reason: 'analyze_failing' }),
    );
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockClearPauseReasonEntry).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'analyze_failing',
    );
    expect(sm.emit).toHaveBeenCalledWith('message', {
      type: 'pr_pause_cleared',
      prNumber: PR_NUMBER,
      repo: REPO,
    });
  });

  it('clears pause_reason=pre_review_interrupted_exhausted on a fully passing pipeline', async () => {
    mockGetPRByNumber.mockReturnValue(
      makePRRow({ pause_reason: 'pre_review_interrupted_exhausted' }),
    );
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockClearPauseReasonEntry).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'pre_review_interrupted_exhausted',
    );
  });

  it('still passes with awaiting_review and logs a warning when the audit write throws SQLITE_BUSY', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    mockRecordEvent.mockImplementation(() => {
      throw new Error('database is locked');
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockSetPreReviewStage).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'awaiting_review',
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('audit write'),
    );
    warnSpy.mockRestore();
    mockRecordEvent.mockReset();
  });

  it('removes a stale gate entry even when a newer same-severity non-gate entry would win resolution', async () => {
    const raw = serializePauseReasonSet([
      { ...pauseReasonFromCanonical('analyze_failing'), set_at: 1000 },
      {
        ...pauseReasonFromCanonical('base_attributable_test_excluded'),
        set_at: 2000,
      },
    ]);
    mockGetPRByNumber.mockReturnValue(makePRRow({ pause_reason: raw }));
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockClearPauseReasonEntry).toHaveBeenCalledTimes(1);
    expect(mockClearPauseReasonEntry).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'analyze_failing',
    );
    expect(mockSetPauseReason).not.toHaveBeenCalled();
    expect(sm.emit).toHaveBeenCalledWith('message', {
      type: 'pr_pause_cleared',
      prNumber: PR_NUMBER,
      repo: REPO,
    });
  });

  it('removes every gate-owned entry when several are present', async () => {
    const raw = serializePauseReasonSet([
      { ...pauseReasonFromCanonical('analyze_failing'), set_at: 1000 },
      { ...pauseReasonFromCanonical('ci_failing'), set_at: 2000 },
    ]);
    mockGetPRByNumber.mockReturnValue(makePRRow({ pause_reason: raw }));
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockClearPauseReasonEntry).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'analyze_failing',
    );
    expect(mockClearPauseReasonEntry).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'ci_failing',
    );
  });

  it('clears pause_reason=autofix_git_infra_failure to null on success', async () => {
    mockGetPRByNumber.mockReturnValue(
      makePRRow({ pause_reason: 'autofix_git_infra_failure' }),
    );
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockClearPauseReasonEntry).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'autofix_git_infra_failure',
    );
  });

  it('preserves a non-gate pause (max_reviews) at success time', async () => {
    mockGetPRByNumber.mockReturnValue(
      makePRRow({ pause_reason: 'max_reviews' }),
    );
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockSetPauseReason).not.toHaveBeenCalled();
    expect(mockClearPauseReasonEntry).not.toHaveBeenCalled();
    expect(sm.emit).not.toHaveBeenCalledWith(
      'message',
      expect.objectContaining({ type: 'pr_pause_cleared' }),
    );
  });

  it('does not clear pause and keeps existing gate-failure behavior when a gate stage fails', async () => {
    mockGetPRByNumber.mockReturnValue(
      makePRRow({ pause_reason: 'analyze_failing' }),
    );
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: [],
      autofix: [],
      analyze: ['eslint .'],
      test: [],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    mockRunTestCommands.mockResolvedValue({
      passed: false,
      output: 'lint errors',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(mockSetPauseReason).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'analyze_failing',
    );
    expect(mockSetPauseReason).not.toHaveBeenCalledWith(PR_NUMBER, REPO, null);
  });
});

describe('PreReviewPipeline — autofix gate', () => {
  it('skips autofix when no commands configured', async () => {
    mockLoadAutofixCommands.mockReturnValue([]);
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockRunAutofix).not.toHaveBeenCalled();
  });

  it('runs autofix when commands configured and returns passed:true on success', async () => {
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: true,
      summary: 'fixed',
      commitSha: null,
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockRunAutofix).toHaveBeenCalledOnce();
  });

  it('gates on autofix failure: sets setPRReviewResult + setLastReviewedSha + blocked stage + sendOrResume', async () => {
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: false,
      summary: 'fix broke',
      commitSha: null,
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(mockSetPRReviewResult).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      expect.stringContaining('autofix_failed'),
    );
    expect(mockSetLastReviewedSha).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      HEAD_SHA,
    );
    expect(mockSetPreReviewStage).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'blocked_autofix',
    );
    expect(sm.sendOrResume).toHaveBeenCalledWith(
      SESSION_ID,
      expect.stringContaining('Autofix Gate Failure'),
    );
  });

  it('emits pipeline_stage_failed with stage=autofix on failure', async () => {
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: false,
      summary: 'broke',
      commitSha: null,
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(sm.emit).toHaveBeenCalledWith(
      'message',
      expect.objectContaining({
        type: 'pipeline_stage_failed',
        stage: 'autofix',
      }),
    );
  });

  it('records durable autofix_started/autofix_complete audit rows with project_id', async () => {
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: true,
      summary: 'fixed',
      commitSha: null,
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'autofix_started',
        project_id: 'proj-1',
        task_id: 'task-1',
      }),
    );
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'autofix_complete',
        project_id: 'proj-1',
        task_id: 'task-1',
        payload: expect.objectContaining({ success: true }),
      }),
    );
  });
});

describe('PreReviewPipeline — autofix no-diff retry short-circuit', () => {
  it('does not re-enter the failed gate when autofix produces no diff on retry against the exact tree that failed', async () => {
    mockGetPRByNumber.mockReturnValue(
      makePRRow({
        pre_review_stage: 'blocked_verify',
        pause_reason: 'ci_failing',
        review_result: JSON.stringify({
          verdict: 'verify_failed',
          summary: 'verify failed',
          failedHeadSha: HEAD_SHA,
        }),
      }),
    );
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: true,
      summary: 'autofix commands produced no diff',
      commitSha: null,
    });
    // The worktree HEAD at this run's start is byte-identical to the one
    // that failed — a true retry, not a push.
    mockGetHeadSha.mockResolvedValue(HEAD_SHA);
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(mockRunVerifyAsGate).not.toHaveBeenCalled();
    expect(sm.emit).not.toHaveBeenCalledWith(
      'message',
      expect.objectContaining({
        type: 'pipeline_stage_entered',
        stage: 'verify',
      }),
    );
    expect(mockRecordEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'pipeline_stage_failed',
        payload: expect.objectContaining({ stage: 'verify' }),
      }),
    );
    expect(mockSetPreReviewStage).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'blocked_verify',
    );
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'autofix_noop_retry_skipped',
        payload: expect.objectContaining({
          prNumber: PR_NUMBER,
          repo: REPO,
          stage: 'verify',
          head_sha: HEAD_SHA,
          failed_head_sha: HEAD_SHA,
        }),
      }),
    );
    expect(sm.emit).toHaveBeenCalledWith(
      'message',
      expect.objectContaining({
        type: 'autofix_noop_retry_skipped',
        prNumber: PR_NUMBER,
        repo: REPO,
        stage: 'verify',
        headSha: HEAD_SHA,
      }),
    );
    // Existing pause reason is left alone — untouched by this run.
    expect(mockSetPauseReason).not.toHaveBeenCalled();
  });

  it('re-runs verify when the worktree HEAD has advanced past the SHA that failed (a push landed, not a retry)', async () => {
    mockGetPRByNumber.mockReturnValue(
      makePRRow({
        pre_review_stage: 'blocked_verify',
        pause_reason: 'ci_failing',
        review_result: JSON.stringify({
          verdict: 'verify_failed',
          summary: 'verify failed',
          failedHeadSha: 'sha-that-failed',
        }),
      }),
    );
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: true,
      summary: 'autofix commands produced no diff',
      commitSha: null,
    });
    // A fix was pushed after the failure — the worktree HEAD has moved on.
    mockGetHeadSha.mockResolvedValue('sha-after-push');
    mockLaneResult({ passed: true, output: '' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockAdmitTestRequest).toHaveBeenCalledOnce();
    expect(sm.emit).toHaveBeenCalledWith(
      'message',
      expect.objectContaining({
        type: 'pipeline_stage_entered',
        stage: 'verify',
      }),
    );
    expect(mockRecordEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ event_type: 'autofix_noop_retry_skipped' }),
    );
  });

  it('re-runs verify when the prior gate failure predates failedHeadSha being recorded', async () => {
    mockGetPRByNumber.mockReturnValue(
      makePRRow({
        pre_review_stage: 'blocked_verify',
        pause_reason: 'ci_failing',
        review_result: JSON.stringify({
          verdict: 'verify_failed',
          summary: 'verify failed',
          // No failedHeadSha — a pre-fix row.
        }),
      }),
    );
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: true,
      summary: 'autofix commands produced no diff',
      commitSha: null,
    });
    mockGetHeadSha.mockResolvedValue(HEAD_SHA);
    mockLaneResult({ passed: true, output: '' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockAdmitTestRequest).toHaveBeenCalledOnce();
    expect(mockRecordEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ event_type: 'autofix_noop_retry_skipped' }),
    );
  });

  it('still re-enters the failed stage and can pass on retry when autofix commits a diff', async () => {
    mockGetPRByNumber.mockReturnValue(
      makePRRow({
        pre_review_stage: 'blocked_verify',
        pause_reason: 'ci_failing',
      }),
    );
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: true,
      summary: 'fixed',
      commitSha: 'deadbeef',
    });
    mockLaneResult({ passed: true, output: '' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockAdmitTestRequest).toHaveBeenCalledOnce();
    expect(sm.emit).toHaveBeenCalledWith(
      'message',
      expect.objectContaining({
        type: 'pipeline_stage_entered',
        stage: 'verify',
      }),
    );
  });
});

describe('PreReviewPipeline — autofix git infra failure (exit 128)', () => {
  it('invokes validateAndRepairGitConfig when runAutofix returns isGitInfraFailure', async () => {
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: false,
      isGitInfraFailure: true,
      gitFailureReason: 'fatal: bad config line 1 in /repo/.git/config',
      summary:
        'git add -A failed (exit 128): fatal: bad config line 1 in /repo/.git/config',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockValidateAndRepairGitConfig).toHaveBeenCalledWith(
      '/project',
      'proj-1',
    );
  });

  it('sets verdict=autofix_git_infra_failure, not autofix_failed', async () => {
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: false,
      isGitInfraFailure: true,
      gitFailureReason: 'fatal: bad config',
      summary: 'git add -A failed (exit 128): fatal: bad config',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockSetPRReviewResult).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      expect.stringContaining('autofix_git_infra_failure'),
    );
    expect(mockSetPRReviewResult).not.toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      expect.stringContaining('autofix_failed'),
    );
  });

  it('sets pause reason to autofix_git_infra_failure', async () => {
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: false,
      isGitInfraFailure: true,
      gitFailureReason: 'fatal: bad config',
      summary: 'git add -A failed (exit 128): fatal: bad config',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockSetPauseReason).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'autofix_git_infra_failure',
    );
  });

  it('sends an infra failure message to the session (not the standard autofix gate message)', async () => {
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: false,
      isGitInfraFailure: true,
      gitFailureReason: 'fatal: bad config',
      summary: 'git add -A failed (exit 128): fatal: bad config',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(sm.sendOrResume).toHaveBeenCalledWith(
      SESSION_ID,
      expect.stringContaining('Autofix Infrastructure Failure'),
    );
    expect(sm.sendOrResume).not.toHaveBeenCalledWith(
      SESSION_ID,
      expect.stringContaining('Autofix Gate Failure'),
    );
  });

  it('does not set autofix_failed verdict so classifyStalledPR never returns gate_failed', async () => {
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: false,
      isGitInfraFailure: true,
      gitFailureReason: 'fatal: bad config',
      summary: 'git add -A failed (exit 128): fatal: bad config',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    const resultJson = mockSetPRReviewResult.mock.calls[0]?.[2] as string;
    const parsed = JSON.parse(resultJson);
    expect(parsed.verdict).not.toBe('autofix_failed');
  });

  it('still produces autofix_failed for a non-128 failure (no regression)', async () => {
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: false,
      summary: 'git commit failed (exit 1)',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockSetPRReviewResult).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      expect.stringContaining('autofix_failed'),
    );
    expect(mockValidateAndRepairGitConfig).not.toHaveBeenCalled();
  });
});

describe('PreReviewPipeline — autofix tool infra failure (tool could not execute)', () => {
  it('sets verdict=autofix_tool_infra_failure, not autofix_failed', async () => {
    mockLoadAutofixCommands.mockReturnValue(['golangci-lint run']);
    mockRunAutofix.mockResolvedValue({
      success: false,
      isToolInfraFailure: true,
      toolFailureReason:
        'golangci-lint run: go.mod requires go >= 1.24 (running go 1.21.5)',
      summary:
        'golangci-lint run: go.mod requires go >= 1.24 (running go 1.21.5)',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockSetPRReviewResult).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      expect.stringContaining('autofix_tool_infra_failure'),
    );
    expect(mockSetPRReviewResult).not.toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      expect.stringContaining('autofix_failed'),
    );
  });

  it('sets pause reason to autofix_tool_infra_failure', async () => {
    mockLoadAutofixCommands.mockReturnValue(['golangci-lint run']);
    mockRunAutofix.mockResolvedValue({
      success: false,
      isToolInfraFailure: true,
      toolFailureReason: 'golangci-lint run: command not found',
      summary: 'golangci-lint run: command not found',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockSetPauseReason).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'autofix_tool_infra_failure',
    );
  });

  it('does not send a session nudge for a tool infra failure', async () => {
    mockLoadAutofixCommands.mockReturnValue(['golangci-lint run']);
    mockRunAutofix.mockResolvedValue({
      success: false,
      isToolInfraFailure: true,
      toolFailureReason: 'golangci-lint run: command not found',
      summary: 'golangci-lint run: command not found',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(sm.sendOrResume).not.toHaveBeenCalled();
  });

  it('does not invoke validateAndRepairGitConfig for a tool infra failure', async () => {
    mockLoadAutofixCommands.mockReturnValue(['golangci-lint run']);
    mockRunAutofix.mockResolvedValue({
      success: false,
      isToolInfraFailure: true,
      toolFailureReason: 'golangci-lint run: command not found',
      summary: 'golangci-lint run: command not found',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockValidateAndRepairGitConfig).not.toHaveBeenCalled();
  });

  it('still produces autofix_failed and nudges the session for a genuine (non-infra) autofix failure', async () => {
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: false,
      summary: 'autofix commands ran but produced no diff (failures: exit 2)',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockSetPRReviewResult).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      expect.stringContaining('autofix_failed'),
    );
    expect(sm.sendOrResume).toHaveBeenCalledWith(
      SESSION_ID,
      expect.stringContaining('Autofix Gate Failure'),
    );
  });
});

describe('PreReviewPipeline — verify gate', () => {
  it('skips verify when no worktreePath', async () => {
    mockGetSession.mockReturnValue({
      session_id: SESSION_ID,
      worktree_path: '',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockAdmitTestRequest).not.toHaveBeenCalled();
    expect(mockRunVerifyAsGate).not.toHaveBeenCalled();
  });

  it('runs verify through the test lane, with run_kind verify / producer pr_gate / run_origin pr_pipeline', async () => {
    mockLaneResult({ passed: true, output: '' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockAdmitTestRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        runKind: 'verify',
        producer: 'pr_gate',
        runOrigin: 'pr_pipeline',
        failFast: true,
      }),
    );
    expect(mockRunVerifyAsGate).not.toHaveBeenCalled();
  });

  it('gates on verify failure: canonical 5-step', async () => {
    mockLaneResult({
      passed: false,
      output: 'type error',
      failedCommand: 'tsc',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(mockSetPRReviewResult).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      expect.stringContaining('verify_failed'),
    );
    expect(mockSetLastReviewedSha).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      HEAD_SHA,
    );
    expect(sm.emit).toHaveBeenCalledWith(
      'message',
      expect.objectContaining({
        type: 'pipeline_stage_failed',
        stage: 'verify',
      }),
    );
    expect(mockSetPreReviewStage).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'blocked_verify',
    );
    expect(sm.sendOrResume).toHaveBeenCalledWith(
      SESSION_ID,
      expect.stringContaining('CI Failure'),
    );
    // A pre-review verify failure must write the ci_failing pause_reason
    // so the capability-based recovery check can match it.
    expect(mockSetPauseReason).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'ci_failing',
      'type error',
    );
  });

  it('stamps the worktree HEAD it failed on into review_result as failedHeadSha, round-trippable via parseGateFailureDetail', async () => {
    mockGetHeadSha.mockResolvedValue('worktree-head-at-failure');
    mockLaneResult({
      passed: false,
      output: 'type error',
      failedCommand: 'tsc',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    const [, , reviewResultJson] = vi.mocked(mockSetPRReviewResult).mock
      .calls[0];
    expect(parseGateFailureDetail(reviewResultJson as string)).toMatchObject({
      failedHeadSha: 'worktree-head-at-failure',
    });
  });

  it('charges the failure to the HEAD at gate entry when HEAD moves mid-run, and audits the move', async () => {
    mockGetHeadSha
      .mockResolvedValueOnce('head-A') // run start
      .mockResolvedValueOnce('head-A') // gate entry
      .mockResolvedValueOnce('head-B'); // post-failure
    mockLaneResult({
      passed: false,
      output: 'type error',
      failedCommand: 'tsc',
    });
    const pipeline = new PreReviewPipeline(makeSessionManager());

    await pipeline.run(makeJob(), makeProject());

    const [, , reviewResultJson] = vi.mocked(mockSetPRReviewResult).mock
      .calls[0];
    expect(parseGateFailureDetail(reviewResultJson as string)).toMatchObject({
      failedHeadSha: 'head-A',
    });
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'gate_head_moved_during_run',
        payload: {
          prNumber: PR_NUMBER,
          repo: REPO,
          stage: 'verify',
          entryHead: 'head-A',
          currentHead: 'head-B',
        },
      }),
    );
  });

  it('does not deliver a failure observed on a moved HEAD and re-enqueues on the current HEAD', async () => {
    mockGetHeadSha
      .mockResolvedValueOnce('head-A') // run start
      .mockResolvedValueOnce('head-A') // gate entry
      .mockResolvedValueOnce('head-B'); // post-failure
    mockLaneResult({
      passed: false,
      output: 'type error',
      failedCommand: 'tsc',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);
    const reenqueue = vi.fn().mockReturnValue('admitted');
    pipeline.setReenqueue(reenqueue);

    await pipeline.run(makeJob(), makeProject());

    expect(sm.sendOrResume).not.toHaveBeenCalled();
    expect(reenqueue).toHaveBeenCalledOnce();
    expect(reenqueue).toHaveBeenCalledWith(
      expect.objectContaining({ prNumber: PR_NUMBER, headSha: 'head-B' }),
    );
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event_type: 'gate_failure_superseded' }),
    );
  });

  it('supersedes without delivery when the current head is already queued', async () => {
    mockGetHeadSha
      .mockResolvedValueOnce('head-A')
      .mockResolvedValueOnce('head-A')
      .mockResolvedValueOnce('head-B');
    mockLaneResult({ passed: false, output: 'boom', failedCommand: 'tsc' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);
    pipeline.setReenqueue(vi.fn().mockReturnValue('already_queued'));

    await pipeline.run(makeJob(), makeProject());

    expect(sm.sendOrResume).not.toHaveBeenCalled();
    expect(
      mockRecordEvent.mock.calls.filter(
        (c) => c[0].event_type === 'gate_failure_superseded',
      ),
    ).toHaveLength(1);
  });

  it('emits no head-moved event when the HEAD read fails', async () => {
    mockGetHeadSha
      .mockResolvedValueOnce('head-A')
      .mockResolvedValueOnce('head-A')
      .mockRejectedValueOnce(new Error('spawn git ENOENT'));
    mockLaneResult({ passed: false, output: 'boom', failedCommand: 'tsc' });
    const pipeline = new PreReviewPipeline(makeSessionManager());

    await pipeline.run(makeJob(), makeProject());

    expect(mockRecordEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ event_type: 'gate_head_moved_during_run' }),
    );
  });

  it('re-enqueues once when the lane write stays SQLITE_BUSY, then lets the error through', async () => {
    const { LaneDbLockError } =
      await import('../../orchestration/testRequestLane');
    mockAdmitTestRequest.mockImplementation(() => {
      throw new LaneDbLockError('locked');
    });
    const pipeline = new PreReviewPipeline(makeSessionManager());
    const lockRetry = vi.fn().mockReturnValue(true);
    const reenqueue = vi.fn().mockReturnValue('admitted');
    pipeline.setLockRetry(lockRetry);
    pipeline.setReenqueue(reenqueue);

    await expect(pipeline.run(makeJob(), makeProject())).resolves.toEqual({
      passed: false,
    });
    expect(lockRetry).toHaveBeenCalledOnce();
    expect(mockSetPauseReason).not.toHaveBeenCalled();

    await expect(pipeline.run(makeJob(), makeProject())).rejects.toBeInstanceOf(
      LaneDbLockError,
    );
    expect(lockRetry).toHaveBeenCalledOnce();
    expect(reenqueue).not.toHaveBeenCalled();
    expect(mockSetPauseReason).toHaveBeenCalledWith(
      PR_NUMBER,
      expect.any(String),
      'pre_review_interrupted_exhausted',
      expect.any(String),
    );
    mockAdmitTestRequest.mockReset();
  });

  it('retries then pauses when the lane run itself rejects with LaneDbLockError from the execute path', async () => {
    const { LaneDbLockError } =
      await import('../../orchestration/testRequestLane');
    mockAdmitTestRequest.mockReturnValue({
      runId: 'run-exec-lock',
      status: 'running',
      position: 0,
      queueDepth: 0,
      reused: false,
      unchangedReplay: false,
      result: Promise.reject(new LaneDbLockError('settle failed run')),
    });
    const pipeline = new PreReviewPipeline(makeSessionManager());
    const lockRetry = vi.fn().mockReturnValue(true);
    pipeline.setLockRetry(lockRetry);

    await expect(pipeline.run(makeJob(), makeProject())).resolves.toEqual({
      passed: false,
    });
    expect(lockRetry).toHaveBeenCalledOnce();
    expect(mockSetPauseReason).not.toHaveBeenCalled();

    mockAdmitTestRequest.mockReturnValue({
      runId: 'run-exec-lock-2',
      status: 'running',
      position: 0,
      queueDepth: 0,
      reused: false,
      unchangedReplay: false,
      result: Promise.reject(new LaneDbLockError('settle failed run')),
    });
    await expect(pipeline.run(makeJob(), makeProject())).rejects.toBeInstanceOf(
      LaneDbLockError,
    );
    expect(mockSetPauseReason).toHaveBeenCalledWith(
      PR_NUMBER,
      expect.any(String),
      'pre_review_interrupted_exhausted',
      expect.any(String),
    );
    mockAdmitTestRequest.mockReset();
  });

  it('treats a refused lock retry as not retried and pauses the PR', async () => {
    const { LaneDbLockError } =
      await import('../../orchestration/testRequestLane');
    mockAdmitTestRequest.mockImplementation(() => {
      throw new LaneDbLockError('locked');
    });
    const pipeline = new PreReviewPipeline(makeSessionManager());
    pipeline.setLockRetry(vi.fn().mockReturnValue(false));

    await expect(pipeline.run(makeJob(), makeProject())).rejects.toBeInstanceOf(
      LaneDbLockError,
    );
    expect(mockSetPauseReason).toHaveBeenCalledWith(
      PR_NUMBER,
      expect.any(String),
      'pre_review_interrupted_exhausted',
      expect.any(String),
    );
    mockAdmitTestRequest.mockReset();
  });

  it('still delivers a moved-HEAD failure when no re-enqueue is wired or it is refused', async () => {
    const moved = () =>
      mockGetHeadSha
        .mockResolvedValueOnce('head-A')
        .mockResolvedValueOnce('head-A')
        .mockResolvedValueOnce('head-B');
    mockLaneResult({ passed: false, output: 'boom', failedCommand: 'tsc' });

    moved();
    const sm1 = makeSessionManager();
    await new PreReviewPipeline(sm1).run(makeJob(), makeProject());
    expect(sm1.sendOrResume).toHaveBeenCalledOnce();

    moved();
    const sm2 = makeSessionManager();
    const p2 = new PreReviewPipeline(sm2);
    p2.setReenqueue(vi.fn().mockReturnValue('refused'));
    await p2.run(makeJob(), makeProject());
    expect(sm2.sendOrResume).toHaveBeenCalledOnce();
  });

  it('caps consecutive supersedes and then delivers the failure', async () => {
    mockLaneResult({ passed: false, output: 'boom', failedCommand: 'tsc' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);
    const reenqueue = vi.fn().mockReturnValue('admitted');
    pipeline.setReenqueue(reenqueue);

    for (let i = 0; i < 4; i++) {
      mockGetHeadSha
        .mockResolvedValueOnce('head-A')
        .mockResolvedValueOnce('head-A')
        .mockResolvedValueOnce('head-B');
      await pipeline.run(makeJob(), makeProject());
    }

    expect(reenqueue).toHaveBeenCalledTimes(3);
    expect(sm.sendOrResume).toHaveBeenCalledOnce();
  });

  it('delivers the failure with its message when HEAD is unchanged', async () => {
    mockGetHeadSha.mockResolvedValue('head-A');
    mockLaneResult({ passed: false, output: 'boom', failedCommand: 'tsc' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);
    const reenqueue = vi.fn();
    pipeline.setReenqueue(reenqueue);

    await pipeline.run(makeJob(), makeProject());

    expect(sm.sendOrResume).toHaveBeenCalledOnce();
    expect(reenqueue).not.toHaveBeenCalled();
  });

  it('sends one cleared notice when a gate passes after a delivered failure', async () => {
    mockGetHeadSha.mockResolvedValue('head-A');
    mockLaneResult({ passed: false, output: 'boom', failedCommand: 'tsc' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);
    await pipeline.run(makeJob(), makeProject());
    expect(sm.sendOrResume).toHaveBeenCalledTimes(1);

    mockLaneResult({ passed: true, output: '' });
    await pipeline.run(makeJob(), makeProject());
    await pipeline.run(makeJob(), makeProject());

    expect(sm.sendOrResume).toHaveBeenCalledTimes(2);
    expect(vi.mocked(sm.sendOrResume).mock.calls[1][1]).toContain(
      'Gate Failure Cleared',
    );
  });

  it('does not audit a head move when HEAD is unchanged across the gate', async () => {
    mockGetHeadSha.mockResolvedValue('head-A');
    mockLaneResult({ passed: false, output: 'boom', failedCommand: 'tsc' });
    const pipeline = new PreReviewPipeline(makeSessionManager());

    await pipeline.run(makeJob(), makeProject());

    expect(mockRecordEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ event_type: 'gate_head_moved_during_run' }),
    );
  });

  it('falls back to the post-failure HEAD when the gate-entry read throws', async () => {
    mockGetHeadSha
      .mockResolvedValueOnce('head-A') // run start
      .mockRejectedValueOnce(new Error('git busy')) // gate entry
      .mockResolvedValueOnce('head-B'); // post-failure
    mockLaneResult({
      passed: false,
      output: 'type error',
      failedCommand: 'tsc',
    });
    const pipeline = new PreReviewPipeline(makeSessionManager());

    await pipeline.run(makeJob(), makeProject());

    const [, , reviewResultJson] = vi.mocked(mockSetPRReviewResult).mock
      .calls[0];
    expect(parseGateFailureDetail(reviewResultJson as string)).toMatchObject({
      failedHeadSha: 'head-B',
    });
  });

  it('re-runs the gate on the next run at the moved HEAD B after a failure charged to A', async () => {
    mockGetPRByNumber.mockReturnValue(
      makePRRow({
        pre_review_stage: 'blocked_verify',
        pause_reason: 'ci_failing',
        review_result: JSON.stringify({
          verdict: 'verify_failed',
          summary: 'verify failed',
          failedHeadSha: 'head-A',
        }),
      }),
    );
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: true,
      summary: 'autofix commands produced no diff',
      commitSha: null,
    });
    mockGetHeadSha.mockResolvedValue('head-B');
    mockLaneResult({ passed: true, output: '' });
    const pipeline = new PreReviewPipeline(makeSessionManager());

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockAdmitTestRequest).toHaveBeenCalledOnce();
    expect(mockRecordEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ event_type: 'autofix_noop_retry_skipped' }),
    );
  });

  it('passes when verify succeeds', async () => {
    mockLaneResult({ passed: true, output: '' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(sm.emit).toHaveBeenCalledWith(
      'message',
      expect.objectContaining({
        type: 'pipeline_stage_entered',
        stage: 'verify',
      }),
    );
    expect(sm.emit).toHaveBeenCalledWith(
      'message',
      expect.objectContaining({
        type: 'pipeline_stage_passed',
        stage: 'verify',
      }),
    );
  });

  it('passes verify when every failing test in the structured report is a confirmed base-attributable break', async () => {
    mockLaneResult({
      passed: false,
      failedCommand: 'pytest',
      output: '4 failed, 6686 passed',
    });
    // The pipeline hands the filter the run id, never the (transient)
    // structured_result blob — a replayed run with it nulled behaves the same.
    mockGetTestRequestRunById.mockReturnValue({
      id: 'run-enqueued',
      structured_result: null,
    });
    mockFilterVerifyFailureByBaseHealth.mockResolvedValue({
      outcome: 'filtered_pass',
      passed: true,
      excludedTests: [
        { test_id: 't1', name: 'test_a' },
        { test_id: 't2', name: 'test_b' },
        { test_id: 't3', name: 'test_c' },
        { test_id: 't4', name: 'test_d' },
      ],
      flakyExcludedTests: [],
      remainingTests: [],
      baseRun: null,
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(mockFilterVerifyFailureByBaseHealth).toHaveBeenCalledWith(
      makeProject(),
      'run-enqueued',
      null,
      { sessionId: SESSION_ID, worktreePath: expect.any(String) },
    );
    expect(result.passed).toBe(true);
    expect(mockSetPauseReason).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'base_attributable_test_excluded',
      expect.any(String),
    );
    expect(mockSetPRReviewResult).not.toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      expect.stringContaining('verify_failed'),
    );
  });

  it('still fails verify, reporting only the non-base-attributable remainder, when one failing test is not base-attributable', async () => {
    const structuredResult = {
      format: 'junit-xml',
      suites: [],
      totals: { passed: 10, failed: 2, skipped: 0, errors: 0 },
      durationMsTotal: 1000,
    };
    mockLaneResult({
      passed: false,
      failedCommand: 'pytest',
      output: '2 failed',
    });
    mockGetTestRequestRunById.mockReturnValue({
      id: 'run-enqueued',
      structured_result: JSON.stringify(structuredResult),
    });
    mockFilterVerifyFailureByBaseHealth.mockResolvedValue({
      outcome: 'filtered_partial',
      passed: false,
      excludedTests: [{ test_id: 't1', name: 'test_a' }],
      flakyExcludedTests: [],
      remainingTests: [{ test_id: 't2', name: 'test_b' }],
      baseRun: null,
    });
    mockRenderBaseAttributableFilterDigest.mockReturnValue(
      '1 failed (t2) — 1 additional excluded as base-attributable',
    );
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(mockSetPRReviewResult).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      expect.stringContaining('verify_failed'),
    );
    expect(sm.sendOrResume).toHaveBeenCalledWith(
      SESSION_ID,
      expect.stringContaining('t2'),
    );
    expect(sm.sendOrResume).not.toHaveBeenCalledWith(
      SESSION_ID,
      expect.stringContaining('t1'),
    );
  });

  it('leaves verify failure unfiltered when the failing command produced no structured report', async () => {
    mockLaneResult({
      passed: false,
      failedCommand: 'tsc',
      output: 'type error',
    });
    mockGetTestRequestRunById.mockReturnValue({
      id: 'run-enqueued',
      structured_result: null,
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(mockFilterVerifyFailureByBaseHealth).toHaveBeenCalledWith(
      makeProject(),
      'run-enqueued',
      null,
      { sessionId: SESSION_ID, worktreePath: expect.any(String) },
    );
    expect(result.passed).toBe(false);
    expect(mockSetPRReviewResult).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      expect.stringContaining('verify_failed'),
    );
    expect(mockSetPauseReason).not.toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'base_attributable_test_excluded',
      expect.any(String),
    );
  });

  it('fails closed (unfiltered) when the base-health probe is unavailable', async () => {
    const structuredResult = {
      format: 'junit-xml',
      suites: [],
      totals: { passed: 5, failed: 1, skipped: 0, errors: 0 },
      durationMsTotal: 500,
    };
    mockLaneResult({
      passed: false,
      failedCommand: 'pytest',
      output: '1 failed',
    });
    mockGetTestRequestRunById.mockReturnValue({
      id: 'run-enqueued',
      structured_result: JSON.stringify(structuredResult),
    });
    // filterVerifyFailureByBaseHealth returns 'unfiltered' when the base
    // probe outcome is unknown/inconclusive — fail closed, same as today.
    mockFilterVerifyFailureByBaseHealth.mockResolvedValue({
      outcome: 'unfiltered',
      passed: false,
      excludedTests: [],
      flakyExcludedTests: [],
      remainingTests: [],
      baseRun: null,
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(mockSetPRReviewResult).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      expect.stringContaining('verify_failed'),
    );
  });

  it('passes the gate run id to the filtered digest so the trace pointer renders', async () => {
    mockLaneResult({
      passed: false,
      failedCommand: 'pytest',
      output: '1 failed',
    });
    mockGetTestRequestRunById.mockReturnValue({
      id: 'run-enqueued',
      structured_result: JSON.stringify({
        format: 'junit-xml',
        suites: [],
        totals: { passed: 5, failed: 1, skipped: 0, errors: 0 },
        durationMsTotal: 500,
      }),
    });
    mockFilterVerifyFailureByBaseHealth.mockResolvedValue({
      outcome: 'partial',
      passed: false,
      excludedTests: [],
      flakyExcludedTests: [],
      remainingTests: [{ test_id: 't1', name: 'n1' }],
      baseRun: null,
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockRenderBaseAttributableFilterDigest).toHaveBeenCalled();
    expect(mockRenderBaseAttributableFilterDigest.mock.calls[0][3]).toBe(
      'run-enqueued',
    );
  });
});

describe('PreReviewPipeline — verify gate suspected-hang classification', () => {
  const OUT = 'vitest running...\n';
  const STATS = JSON.stringify([{ command: 'npm test', durationMs: 300136 }]);

  beforeEach(() => {
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: ['npm test'],
      autofix: [],
      analyze: [],
      test: [],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
      test_crash_signatures: ['node down'],
    });
    mockLaneResult({
      passed: false,
      output: OUT,
      failedCommand: 'npm test',
      timedOut: true,
    });
  });

  function timeoutRun(extra: Record<string, unknown> = {}) {
    mockGetTestRequestRunById.mockReturnValue({
      id: 'run-enqueued',
      failure_reason: 'timeout',
      failed_command: 'npm test',
      command_stats: STATS,
      concurrent_run_count: 0,
      foreign_concurrent_run_count: 0,
      output: OUT,
      structured_result: null,
      ...extra,
    });
  }

  it('routes a timeout at >= 3x the passing p90 to the session, not gate_timeout_infra_failure', async () => {
    mockGetPassingCommandDurationBaseline.mockReturnValue({
      n: 23,
      p90Ms: 68664,
    });
    timeoutRun();
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(mockSetPauseReason).not.toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'gate_timeout_infra_failure',
      expect.anything(),
    );
    expect(sm.sendOrResume).toHaveBeenCalledTimes(1);
    const [, message] = vi.mocked(sm.sendOrResume).mock.calls[0];
    expect(message).toContain('npm test');
    expect(message).toContain('300s');
    expect(message).toContain('n=23');
    expect(message).toContain('cannot excuse a timeout');
    expect(message).not.toContain(OUT);
  });

  it('keeps gate_timeout_infra_failure when there is no baseline', async () => {
    timeoutRun();
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockSetPauseReason).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'gate_timeout_infra_failure',
      expect.anything(),
    );
    expect(sm.sendOrResume).not.toHaveBeenCalled();
  });

  it('keeps gate_timeout_infra_failure when the kill is under 3x the p90', async () => {
    mockGetPassingCommandDurationBaseline.mockReturnValue({
      n: 23,
      p90Ms: 150000,
    });
    timeoutRun();
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockSetPauseReason).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'gate_timeout_infra_failure',
      expect.anything(),
    );
    expect(sm.sendOrResume).not.toHaveBeenCalled();
  });

  it('keeps a crash-signature timeout as worker_crash, not a suspected hang', async () => {
    mockGetPassingCommandDurationBaseline.mockReturnValue({
      n: 23,
      p90Ms: 68664,
    });
    timeoutRun({
      failure_reason: 'worker_crash',
      output: 'node down: Not properly terminated',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(sm.sendOrResume).toHaveBeenCalledTimes(1);
    const [, message] = vi.mocked(sm.sendOrResume).mock.calls[0];
    expect(message).not.toContain('Likely hang');
    expect(mockSetPauseReason).not.toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'gate_timeout_infra_failure',
      expect.anything(),
    );
  });
});

describe('PreReviewPipeline — verify gate worker_crash classification', () => {
  const CRASH_SIGNATURE = 'node down: Not properly terminated';
  const NODE_ID = 'tests/foo.py::test_bar';
  const CRASH_OUTPUT = [
    'collecting tests...',
    `[gw3] ${CRASH_SIGNATURE}`,
    `worker gw3 crashed while running '${NODE_ID}'`,
    'replacing crashed worker gw3',
  ].join('\n');

  beforeEach(() => {
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: ['pytest -n 2'],
      autofix: [],
      analyze: [],
      test: [],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
      test_crash_signatures: [CRASH_SIGNATURE],
    });
  });

  it('routes a timed-out verify run whose output matches a configured crash signature to the session — never gate_timeout_infra_failure — with exactly one capped message naming the matched line and node id, and no raw/tail output', async () => {
    mockLaneResult({
      passed: false,
      output: CRASH_OUTPUT,
      failedCommand: 'pytest -n 2',
      timedOut: true,
    });
    mockGetTestRequestRunById.mockReturnValue({
      failure_reason: 'worker_crash',
      output: CRASH_OUTPUT,
      structured_result: null,
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(mockSetPauseReason).not.toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'gate_timeout_infra_failure',
      expect.anything(),
    );
    expect(mockSetPauseReason).not.toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'gate_timeout_infra_failure',
    );
    expect(mockSetPRReviewResult).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      expect.not.stringContaining('gate_timeout_infra_failure'),
    );

    expect(sm.sendOrResume).toHaveBeenCalledTimes(1);
    const [, message] = vi.mocked(sm.sendOrResume).mock.calls[0];
    expect(message.length).toBeLessThanOrEqual(2000);
    expect(message).toContain(NODE_ID);
    expect(message).toContain(CRASH_SIGNATURE);
    expect(message).not.toContain('collecting tests...');
  });

  it('keeps an unmatched timeout as gate_timeout_infra_failure and never messages the session', async () => {
    const HANG_OUTPUT = 'pytest is still running...\n'.repeat(50);
    mockLaneResult({
      passed: false,
      output: HANG_OUTPUT,
      failedCommand: 'pytest -n 2',
      timedOut: true,
    });
    mockGetTestRequestRunById.mockReturnValue({
      failure_reason: 'timeout',
      output: HANG_OUTPUT,
      structured_result: null,
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(mockSetPauseReason).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'gate_timeout_infra_failure',
      expect.anything(),
    );
    expect(sm.sendOrResume).not.toHaveBeenCalled();
  });

  it('routes a non-timed-out environment_failure verify run as gate_timeout_infra_failure and never messages the session', async () => {
    const ENV_OUTPUT = '[vitest-worker]: Timeout calling "onTaskUpdate"';
    mockLaneResult({
      passed: false,
      output: ENV_OUTPUT,
      failedCommand: 'pytest -n 2',
    });
    mockGetTestRequestRunById.mockReturnValue({
      failure_reason: 'environment_failure',
      output: ENV_OUTPUT,
      structured_result: null,
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(mockSetPauseReason).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'gate_timeout_infra_failure',
      expect.anything(),
    );
    expect(sm.sendOrResume).not.toHaveBeenCalled();
  });
});

describe('PreReviewPipeline — verify gate superseded-run handling', () => {
  function lane(result: Record<string, unknown>) {
    return {
      runId: 'run-x',
      status: 'running',
      position: 0,
      queueDepth: 0,
      reused: false,
      unchangedReplay: false,
      result: Promise.resolve(result),
    };
  }
  const superseded = (by: string) =>
    lane({ passed: false, output: '', superseded: true, supersededBy: by });
  const runRow = (over: Record<string, unknown>) => ({
    state: 'passed',
    failure_reason: null,
    output: '',
    structured_result: null,
    superseded_by: null,
    failed_command: null,
    ...over,
  });

  beforeEach(() => {
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: ['npm run verify'],
      autofix: [],
      analyze: [],
      test: [],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    mockGetTestRequestRunById.mockReset();
    mockGetTestRequestRunById.mockReturnValue(undefined);
    mockAdmitTestRequest.mockReset();
  });

  afterEach(() => {
    mockAdmitTestRequest.mockReset();
    mockLaneResult({ passed: true, output: '' });
  });

  const expectNoTimeoutPause = () => {
    expect(mockSetPauseReason).not.toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'gate_timeout_infra_failure',
      expect.anything(),
    );
  };

  it('uses a passed superseding run as the verify verdict', async () => {
    mockAdmitTestRequest.mockReturnValue(superseded('run-new'));
    mockGetTestRequestRunById.mockImplementation((id: string) =>
      id === 'run-new' ? runRow({ state: 'passed' }) : undefined,
    );
    const result = await new PreReviewPipeline(makeSessionManager()).run(
      makeJob(),
      makeProject(),
    );
    expect(result.passed).toBe(true);
    expect(mockAdmitTestRequest).toHaveBeenCalledTimes(1);
    expectNoTimeoutPause();
  });

  it('fails verify with the failed command of a failed superseding run', async () => {
    mockAdmitTestRequest.mockReturnValue(superseded('run-new'));
    mockGetTestRequestRunById.mockImplementation((id: string) =>
      id === 'run-new'
        ? runRow({
            state: 'failed',
            failure_reason: 'generic',
            failed_command: 'npm run verify',
            output: 'boom',
          })
        : undefined,
    );
    const sm = makeSessionManager();
    const result = await new PreReviewPipeline(sm).run(
      makeJob(),
      makeProject(),
    );
    expect(result.passed).toBe(false);
    expect(sm.emit).toHaveBeenCalledWith(
      'message',
      expect.objectContaining({
        type: 'pipeline_stage_failed',
        stage: 'verify',
        failedCommand: 'npm run verify',
      }),
    );
    expectNoTimeoutPause();
  });

  it('hands the superseding run id (not the withdrawn one) to the verify base-attribution filter', async () => {
    mockAdmitTestRequest.mockReturnValue(superseded('run-new'));
    mockGetTestRequestRunById.mockImplementation((id: string) =>
      id === 'run-new'
        ? runRow({ id: 'run-new', state: 'failed', failure_reason: 'generic' })
        : undefined,
    );
    mockFilterVerifyFailureByBaseHealth.mockResolvedValue({
      outcome: 'filtered_pass',
      passed: true,
      excludedTests: [{ test_id: 't1', name: 'a' }],
      flakyExcludedTests: [],
      remainingTests: [],
      baseRun: null,
    });
    const result = await new PreReviewPipeline(makeSessionManager()).run(
      makeJob(),
      makeProject(),
    );
    expect(result.passed).toBe(true);
    expect(mockFilterVerifyFailureByBaseHealth).toHaveBeenCalledWith(
      makeProject(),
      'run-new',
      null,
      expect.anything(),
    );
    expect(mockFilterVerifyFailureByBaseHealth).not.toHaveBeenCalledWith(
      expect.anything(),
      'run-x',
      expect.anything(),
      expect.anything(),
    );
  });

  it('follows a chain of superseded runs to a passed verdict', async () => {
    mockAdmitTestRequest.mockReturnValue(superseded('run-a'));
    mockGetTestRequestRunById.mockImplementation((id: string) => {
      if (id === 'run-a')
        return runRow({
          state: 'failed',
          failure_reason: 'superseded',
          superseded_by: 'run-b',
        });
      if (id === 'run-b') return runRow({ state: 'passed' });
      return undefined;
    });
    const result = await new PreReviewPipeline(makeSessionManager()).run(
      makeJob(),
      makeProject(),
    );
    expect(result.passed).toBe(true);
    expectNoTimeoutPause();
  });

  it('re-admits against the current tree on head_moved', async () => {
    mockAdmitTestRequest
      .mockReturnValueOnce(superseded('head_moved'))
      .mockReturnValueOnce(lane({ passed: true, output: '' }));
    const result = await new PreReviewPipeline(makeSessionManager()).run(
      makeJob(),
      makeProject(),
    );
    expect(result.passed).toBe(true);
    expect(mockAdmitTestRequest).toHaveBeenCalledTimes(2);
    expectNoTimeoutPause();
  });

  it('does not pause or fail on repeated supersession, and stops after the admission budget', async () => {
    mockAdmitTestRequest.mockReturnValue(superseded('head_moved'));
    const sm = makeSessionManager();
    const result = await new PreReviewPipeline(sm).run(
      makeJob(),
      makeProject(),
    );
    expect(result.passed).toBe(false);
    expect(mockAdmitTestRequest).toHaveBeenCalledTimes(6);
    expectNoTimeoutPause();
    expect(mockSetPauseReason).not.toHaveBeenCalled();
    expect(sm.sendOrResume).not.toHaveBeenCalled();
    expect(sm.emit).not.toHaveBeenCalledWith(
      'message',
      expect.objectContaining({ type: 'pipeline_stage_failed' }),
    );
  });

  it.each(['pr_merged', 'pr_closed'])(
    'ends the stage with no pause or failure event when superseded by %s',
    async (marker) => {
      mockAdmitTestRequest.mockReturnValue(superseded(marker));
      const sm = makeSessionManager();
      const result = await new PreReviewPipeline(sm).run(
        makeJob(),
        makeProject(),
      );
      expect(result.passed).toBe(false);
      expect(mockAdmitTestRequest).toHaveBeenCalledTimes(1);
      expect(mockSetPauseReason).not.toHaveBeenCalled();
      expect(sm.sendOrResume).not.toHaveBeenCalled();
      expect(sm.emit).not.toHaveBeenCalledWith(
        'message',
        expect.objectContaining({ type: 'pipeline_stage_failed' }),
      );
    },
  );

  it('stops on a cancelled verify: no re-admission, no out-of-lane verify, test_cancelled pause, session told', async () => {
    mockAdmitTestRequest.mockReturnValue(
      lane({
        passed: false,
        output: '',
        cancelled: true,
        cancelledBy: 'dev-1',
      }),
    );
    const sm = makeSessionManager();
    const result = await new PreReviewPipeline(sm).run(
      makeJob(),
      makeProject(),
    );
    expect(result.passed).toBe(false);
    expect(mockAdmitTestRequest).toHaveBeenCalledTimes(1);
    expect(mockRunVerifyAsGate).not.toHaveBeenCalled();
    expect(mockSetPauseReason).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'test_cancelled',
      expect.any(String),
    );
    expectNoTimeoutPause();
    expect(sm.sendOrResume).toHaveBeenCalledWith(
      SESSION_ID,
      expect.stringContaining('operator cancelled'),
    );
    expect(sm.emit).not.toHaveBeenCalledWith(
      'message',
      expect.objectContaining({ type: 'pipeline_stage_failed' }),
    );
  });

  it('still pauses gate_timeout_infra_failure when the followed run timed out', async () => {
    mockAdmitTestRequest.mockReturnValue(superseded('run-new'));
    mockGetTestRequestRunById.mockImplementation((id: string) =>
      id === 'run-new'
        ? runRow({
            state: 'failed',
            failure_reason: 'timeout',
            failed_command: 'npm run verify',
            output: 'hung',
          })
        : undefined,
    );
    const result = await new PreReviewPipeline(makeSessionManager()).run(
      makeJob(),
      makeProject(),
    );
    expect(result.passed).toBe(false);
    expect(mockSetPauseReason).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'gate_timeout_infra_failure',
      expect.anything(),
    );
  });
});

describe('PreReviewPipeline — analyze gate (parity with autofix/verify)', () => {
  beforeEach(() => {
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: [],
      autofix: [],
      analyze: ['eslint .'],
      test: [],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
  });

  it('skips analyze when no commands configured', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: [],
      autofix: [],
      analyze: [],
      test: [],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockRunTestCommands).not.toHaveBeenCalled();
  });

  it('gates on analyze failure: canonical 5-step including setPRReviewResult + setLastReviewedSha (parity fix)', async () => {
    mockRunTestCommands.mockResolvedValue({
      passed: false,
      output: 'lint errors',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    // Parity: these were missing before the extraction
    expect(mockSetPRReviewResult).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      expect.stringContaining('analyze_failed'),
    );
    expect(mockSetLastReviewedSha).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      HEAD_SHA,
    );
    // blocked_analyze stage (new stage value)
    expect(mockSetPreReviewStage).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'blocked_analyze',
    );
    // pause_reason=analyze_failing (preserved from original)
    expect(mockSetPauseReason).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'analyze_failing',
    );
    // pipeline_stage_failed with stage=analyze
    expect(sm.emit).toHaveBeenCalledWith(
      'message',
      expect.objectContaining({
        type: 'pipeline_stage_failed',
        stage: 'analyze',
      }),
    );
    // sendOrResume with the failure message
    expect(sm.sendOrResume).toHaveBeenCalledWith(
      SESSION_ID,
      expect.stringContaining('Analyze Gate Failure'),
    );
  });

  it('buildStages orders autofix, analyze, verify, tests', () => {
    const pipeline = new PreReviewPipeline(makeSessionManager());
    const ids = (
      pipeline as unknown as { stages: { id: string }[] }
    ).stages.map((s) => s.id);
    expect(ids).toEqual(['autofix', 'analyze', 'verify', 'tests']);
  });

  it('admits no verify run to the test lane when analyze fails', async () => {
    mockRunTestCommands.mockResolvedValue({
      passed: false,
      output: 'lint errors',
    });
    mockLaneResult({ passed: true, output: '' });
    const pipeline = new PreReviewPipeline(makeSessionManager());

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(mockAdmitTestRequest).not.toHaveBeenCalled();
    expect(mockRunVerifyAsGate).not.toHaveBeenCalled();
  });

  it('autofix no-diff retry short-circuits a PR previously blocked at analyze without re-running it', async () => {
    mockGetPRByNumber.mockReturnValue(
      makePRRow({
        pre_review_stage: 'blocked_analyze',
        pause_reason: 'analyze_failing',
        review_result: JSON.stringify({
          verdict: 'analyze_failed',
          summary: 'analyze failed',
          failedHeadSha: HEAD_SHA,
        }),
      }),
    );
    mockLoadAutofixCommands.mockReturnValue(['npm run fix']);
    mockRunAutofix.mockResolvedValue({
      success: true,
      summary: 'autofix commands produced no diff',
      commitSha: null,
    });
    mockGetHeadSha.mockResolvedValue(HEAD_SHA);
    const pipeline = new PreReviewPipeline(makeSessionManager());

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(mockRunTestCommands).not.toHaveBeenCalled();
    expect(mockAdmitTestRequest).not.toHaveBeenCalled();
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'autofix_noop_retry_skipped',
        payload: expect.objectContaining({ stage: 'analyze' }),
      }),
    );
  });

  it('passes analyze and emits pipeline_stage_entered/passed events for analyze', async () => {
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(sm.emit).toHaveBeenCalledWith(
      'message',
      expect.objectContaining({
        type: 'pipeline_stage_entered',
        stage: 'analyze',
      }),
    );
    expect(sm.emit).toHaveBeenCalledWith(
      'message',
      expect.objectContaining({
        type: 'pipeline_stage_passed',
        stage: 'analyze',
      }),
    );
  });

  it('uses cached analyze result when sha was already analyzed', async () => {
    mockHasAnalyzeResultForSha.mockReturnValue(true);
    mockGetAnalyzeResult.mockReturnValue({ passed: 1, output: 'cached ok' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockRunTestCommands).not.toHaveBeenCalled();
  });

  it('marks is_transient when a failing command output matches a configured transient_output_patterns regex', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: [],
      autofix: [],
      analyze: [
        {
          command: 'npm audit',
          transient_output_patterns: ['ECONNRESET'],
        },
      ],
      test: [],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    mockRunTestCommands.mockResolvedValue({
      passed: false,
      output: 'npm ERR! ECONNRESET',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(mockUpsertAnalyzeResult).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      HEAD_SHA,
      false,
      'npm ERR! ECONNRESET',
      true,
    );
  });
});

describe('PreReviewPipeline — analyze gate path-trigger + content-hash cache', () => {
  it('skips a command with configured trigger_paths when no diff file matches', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: [],
      autofix: [],
      analyze: [
        {
          command: 'npm audit',
          trigger_paths: ['package.json', 'package-lock.json'],
        },
      ],
      test: [],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    mockGetChangedFiles.mockResolvedValue(['src/index.ts']);
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockRunTestCommands).not.toHaveBeenCalled();
    expect(mockUpsertAnalyzeResult).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      HEAD_SHA,
      true,
      expect.stringContaining('skipped'),
      expect.anything(),
    );
  });

  it('runs a command with configured trigger_paths when a diff file matches', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: [],
      autofix: [],
      analyze: [
        {
          command: 'npm audit',
          trigger_paths: ['package.json', 'package-lock.json'],
        },
      ],
      test: [],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    mockGetChangedFiles.mockResolvedValue(['package.json']);
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    expect(mockRunTestCommands).toHaveBeenCalledWith(
      WORKTREE,
      ['npm audit'],
      300,
      expect.any(Function),
      expect.objectContaining({ maxRssMb: 0, failFast: true }),
    );
  });

  it('runs a command with no trigger_paths on every diff (default behavior unchanged)', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: [],
      autofix: [],
      analyze: ['secret-scan .'],
      test: [],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    mockGetChangedFiles.mockResolvedValue(['docs/readme.md']);
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    // No trigger_paths configured -> no content-hash caching applied.
    expect(mockComputeTriggerContentHash).not.toHaveBeenCalled();
    expect(mockInsertAnalyzeContentCacheResult).not.toHaveBeenCalled();
  });

  it('reuses a content-cache hit across PRs with byte-identical trigger-path state — invokes the command at most once', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: [],
      autofix: [],
      analyze: [{ command: 'npm audit', trigger_paths: ['package.json'] }],
      test: [],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    mockGetChangedFiles.mockResolvedValue(['package.json']);
    mockComputeTriggerContentHash.mockResolvedValue('same-hash');
    mockGetAnalyzeContentCacheResult.mockReturnValue({
      command: 'npm audit',
      content_hash: 'same-hash',
      passed: 1,
      output: 'no vulnerabilities found',
      ran_at: '2026-01-01T00:00:00.000Z',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    // Cache hit: the underlying command is never invoked.
    expect(mockRunTestCommands).not.toHaveBeenCalled();
  });

  it('runs the command independently when trigger-path content differs (no false cache hit)', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: [],
      autofix: [],
      analyze: [{ command: 'npm audit', trigger_paths: ['package.json'] }],
      test: [],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    mockGetChangedFiles.mockResolvedValue(['package.json']);
    mockComputeTriggerContentHash.mockResolvedValue('different-hash');
    mockGetAnalyzeContentCacheResult.mockReturnValue(undefined);
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    expect(mockInsertAnalyzeContentCacheResult).toHaveBeenCalledWith(
      'npm audit',
      'different-hash',
      true,
      'ok',
    );
  });
});

describe('PreReviewPipeline — tests record stage (non-blocking)', () => {
  beforeEach(() => {
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: [],
      autofix: [],
      analyze: [],
      test: ['npm test'],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
  });

  it('records test result and continues to awaiting_review even when tests fail', async () => {
    // config.verify is [] in this describe block's beforeEach, but the
    // verify stage still calls admitTestRequest (via runThroughTestLane)
    // with an empty commands array (same as it always harmlessly did
    // against runVerifyAsGate) — distinguish that call from the tests
    // stage's own via runKind, since both land on this same mocked
    // function now that both stages go through admitTestRequest directly.
    mockAdmitTestRequest.mockImplementation((spec: { runKind?: string }) => ({
      runId: 'run-enqueued',
      status: 'running',
      position: 0,
      queueDepth: 0,
      reused: false,
      unchangedReplay: false,
      result:
        spec.runKind === 'verify'
          ? Promise.resolve({ passed: true, output: '' })
          : Promise.resolve({ passed: false, output: 'test failures' }),
    }));
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockAdmitTestRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj-1',
        contentHash: 'worktree-content-hash',
      }),
    );
    expect(mockSetPreReviewStage).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'awaiting_review',
    );
  });

  it('does not call setPreReviewStage(blocked_tests) — tests is non-blocking', async () => {
    mockAdmitTestRequest.mockImplementation((spec: { runKind?: string }) => ({
      runId: 'run-enqueued',
      status: 'running',
      position: 0,
      queueDepth: 0,
      reused: false,
      unchangedReplay: false,
      result:
        spec.runKind === 'verify'
          ? Promise.resolve({ passed: true, output: '' })
          : Promise.resolve({ passed: false, output: 'FAIL' }),
    }));
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    const calls = (mockSetPreReviewStage as ReturnType<typeof vi.fn>).mock
      .calls;
    const blockedCalls = calls.filter(
      ([, , stage]) => stage === 'blocked_tests',
    );
    expect(blockedCalls).toHaveLength(0);
  });

  describe('excused same-tree verify reuse', () => {
    const verifyRun = (over: Record<string, unknown> = {}) => ({
      id: 'verify-1',
      project_id: 'proj-1',
      content_hash: 'worktree-content-hash',
      state: 'failed',
      failure_reason: null,
      oom_killed: 0,
      commands: JSON.stringify(['npm test']),
      failed_command: 'npm test',
      ...over,
    });
    const setup = (run: Record<string, unknown> | undefined) => {
      mockGetLatestTestRequestRun.mockImplementation(
        (_p: string, _h: string, kind?: string) =>
          kind === 'verify' ? run : undefined,
      );
      mockGetFailingTestIdsForRun.mockReturnValue([{ test_id: 't1' }]);
      mockGetUnexcusedFailingTestIdsForRun.mockReturnValue([]);
      mockInsertExcusedVerifyCoverageRun.mockClear();
      mockAdmitTestRequest.mockClear();
    };
    const testsStageAdmitted = () =>
      mockAdmitTestRequest.mock.calls.some(
        ([spec]) => (spec as { commands: string[] }).commands[0] === 'npm test',
      );
    const runPipeline = () =>
      new PreReviewPipeline(makeSessionManager()).run(makeJob(), makeProject());

    afterEach(() => {
      mockGetLatestTestRequestRun.mockReset().mockReturnValue(undefined);
      mockGetFailingTestIdsForRun.mockReset().mockReturnValue([]);
      mockGetUnexcusedFailingTestIdsForRun.mockReset().mockReturnValue([]);
    });

    it('reuses a fully excused verify run and writes a coverage row', async () => {
      setup(verifyRun());
      await runPipeline();
      expect(testsStageAdmitted()).toBe(false);
      expect(mockInsertExcusedVerifyCoverageRun).toHaveBeenCalledWith(
        expect.objectContaining({
          contentHash: 'worktree-content-hash',
          source: expect.objectContaining({ id: 'verify-1' }),
        }),
      );
    });

    it('admits a fresh run when a failing test is unexcused', async () => {
      setup(verifyRun());
      mockGetUnexcusedFailingTestIdsForRun.mockReturnValue([{ test_id: 't1' }]);
      await runPipeline();
      expect(testsStageAdmitted()).toBe(true);
      expect(mockInsertExcusedVerifyCoverageRun).not.toHaveBeenCalled();
    });

    it('admits a fresh run when verify failed before the suite ran', async () => {
      setup(verifyRun({ failed_command: 'uv run pyright' }));
      await runPipeline();
      expect(testsStageAdmitted()).toBe(true);
    });

    it.each([
      ['superseded', { failure_reason: 'superseded' }],
      ['timeout', { failure_reason: 'timeout' }],
      ['oom_killed', { failure_reason: 'oom_killed', oom_killed: 1 }],
      ['non-covering commands', { commands: JSON.stringify(['lint']) }],
    ])('never reuses a %s verify run', async (_n, over) => {
      setup(verifyRun(over));
      await runPipeline();
      expect(testsStageAdmitted()).toBe(true);
      expect(mockInsertExcusedVerifyCoverageRun).not.toHaveBeenCalled();
    });
  });

  it('skips tests when the content hash already has a cached result', async () => {
    mockGetLatestTestRequestRun.mockReturnValue({
      id: 'run-1',
      project_id: 'proj-1',
      content_hash: 'worktree-content-hash',
      state: 'passed',
      output: 'ok',
      started_at: 1000,
      finished_at: 2000,
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockRunTestCommands).not.toHaveBeenCalled();
    // The tests stage's own content-cache check (getLatestTestRequestRun,
    // checked directly rather than through the lane's own settled-run
    // guard, which this unit test doesn't exercise since admitTestRequest
    // is mocked) short-circuits before ever calling the lane for the
    // 'full' test commands. The verify stage (config.verify: []) still
    // calls the lane with an empty commands array, same as it always
    // harmlessly did against runVerifyAsGate, so the assertion is scoped to
    // the tests stage's own commands rather than "never called at all".
    expect(mockAdmitTestRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ commands: ['npm test'] }),
    );
  });

  it('skips tests (content-cache hit) for a settled passed row in the post-sweep shape (structured_result nulled by the extraction drain, test_report_acquisition_attempted=1)', async () => {
    mockGetLatestTestRequestRun.mockReturnValue({
      id: 'run-post-sweep',
      project_id: 'proj-1',
      content_hash: 'worktree-content-hash',
      state: 'passed',
      output: 'ok',
      structured_result: null,
      test_report_acquisition_attempted: 1,
      started_at: 1000,
      finished_at: 2000,
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockRunTestCommands).not.toHaveBeenCalled();
    expect(mockRunProjectTestRequest).not.toHaveBeenCalled();
  });
});

describe('PreReviewPipeline — cross-kind verify/tests reuse now lives in the lane', () => {
  // config.test is a strict subset of config.verify's command set here,
  // matching the polimarket-analyser shape the retired special case was
  // grounded in (verify: pyright + test-static + test; test: test-static +
  // test) — but PreReviewPipeline itself no longer inspects that
  // relationship at all: both stages hand their own full, unfiltered
  // command set to admitTestRequest and let the lane's own coverage-reuse
  // layer (testRequestLane.ts, exercised by that module's own test suite)
  // decide whether a same-hash run of the other kind covers it.
  beforeEach(() => {
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: ['uv run pyright', 'uv run task test-static', 'uv run task test'],
      autofix: [],
      analyze: [],
      test: ['uv run task test-static', 'uv run task test'],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
  });

  it('tests stage always admits its own full command set through the lane — no in-process subset check gates it', async () => {
    // No settled run of either kind — this asserts the tests stage no
    // longer special-cases a passed verify row itself (that's the lane's
    // job now); it simply requests its own commands unconditionally.
    mockGetLatestTestRequestRun.mockReturnValue(undefined);
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockAdmitTestRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        commands: ['uv run task test-static', 'uv run task test'],
      }),
    );
  });

  it('tests stage still executes fresh (polimarket-shaped drift: test: carries a command verify: lacks)', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: ['uv run pyright', 'uv run task test-static', 'uv run task test'],
      autofix: [],
      analyze: [],
      test: ['uv run task test-static', 'uv run task test', 'uv run vitest'],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    mockGetLatestTestRequestRun.mockReturnValue(undefined);
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockAdmitTestRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        commands: [
          'uv run task test-static',
          'uv run task test',
          'uv run vitest',
        ],
      }),
    );
  });

  it('a failed verify at H blocks the pipeline before the tests stage — unchanged from today', async () => {
    // No pre-existing settled run of either kind — verify itself fails on
    // its live execution, which halts the pipeline (a gate failure) before
    // the (record-mode, non-blocking) tests stage is ever reached — same as
    // before this change.
    mockGetLatestTestRequestRun.mockReturnValue(undefined);
    mockAdmitTestRequest.mockImplementation((spec: { runKind?: string }) => ({
      runId: 'run-enqueued',
      status: 'running',
      position: 0,
      queueDepth: 0,
      reused: false,
      unchangedReplay: false,
      result:
        spec.runKind === 'verify'
          ? Promise.resolve({ passed: false, output: 'boom' })
          : Promise.resolve({ passed: true, output: '' }),
    }));
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(mockAdmitTestRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({
        commands: ['uv run task test-static', 'uv run task test'],
      }),
    );
  });

  it('verify stage hands its full, unfiltered command set to the lane even when a passed same-hash full run exists', async () => {
    mockGetLatestTestRequestRun.mockImplementation(
      (_projectId: string, _contentHash: string, runKind?: string) =>
        runKind === 'full'
          ? {
              id: 'full-run-1',
              project_id: 'proj-1',
              content_hash: 'worktree-content-hash',
              state: 'passed',
              output: 'ok',
              run_kind: 'full',
              started_at: 1000,
              finished_at: 2000,
            }
          : undefined,
    );
    mockLaneResult({ passed: true, output: '' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    // No in-process filtering of config.verify's commands — whether a
    // passed full run at this hash covers any of them is now entirely the
    // lane's own coverage-reuse decision (admitTestRequest is mocked here,
    // so this only asserts what PreReviewPipeline itself hands it).
    expect(mockAdmitTestRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        runKind: 'verify',
        commands: [
          'uv run pyright',
          'uv run task test-static',
          'uv run task test',
        ],
      }),
    );
  });

  it('verify resolves passed when the lane reports a coverage hit (unchangedReplay) from a covering session run', async () => {
    // Stands in for admitTestRequest's own in-flight/settled coverage join
    // (see testRequestLane.test.ts's 'admitTestRequest — coverage reuse'
    // suite for that mechanism itself) — from PreReviewPipeline's side, a
    // coverage hit is indistinguishable from any other lane result: it just
    // consumes whatever admitTestRequest hands back.
    mockAdmitTestRequest.mockReturnValue({
      runId: 'coverage-row-1',
      status: 'running',
      position: 0,
      queueDepth: 0,
      reused: false,
      unchangedReplay: true,
      result: Promise.resolve({
        passed: true,
        output: 'covered by session run',
        runId: 'coverage-row-1',
        joined: false,
        unchangedReplay: true,
      }),
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
  });

  it('verify does not reuse a settled failed covering run — a failing lane result still gates the pipeline', async () => {
    mockAdmitTestRequest.mockImplementation((spec: { runKind?: string }) => ({
      runId: 'run-enqueued',
      status: 'running',
      position: 0,
      queueDepth: 0,
      reused: false,
      unchangedReplay: false,
      result:
        spec.runKind === 'verify'
          ? Promise.resolve({ passed: false, output: 'covering run failed' })
          : Promise.resolve({ passed: true, output: '' }),
    }));
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(mockSetPreReviewStage).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'blocked_verify',
    );
  });
});

describe('PreReviewPipeline — stage transition sequence', () => {
  it('emits pipeline_stage_entered for verify when worktreePath is present', async () => {
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    const emittedTypes = (sm.emit as ReturnType<typeof vi.fn>).mock.calls
      .filter(([event]: [string]) => event === 'message')
      .map(([, msg]: [string, { type: string }]) => msg.type);

    // verify runs (skipIf only checks worktreePath, which is present)
    expect(emittedTypes).toContain('pipeline_stage_entered');
    expect(mockSetPreReviewStage).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'awaiting_review',
    );
  });

  it('emits pipeline_stage_entered when verify stage runs', async () => {
    mockLaneResult({ passed: true, output: '' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(sm.emit).toHaveBeenCalledWith(
      'message',
      expect.objectContaining({
        type: 'pipeline_stage_entered',
        stage: 'verify',
      }),
    );
    expect(sm.emit).toHaveBeenCalledWith(
      'message',
      expect.objectContaining({
        type: 'pipeline_stage_passed',
        stage: 'verify',
      }),
    );
  });

  it('emits pipeline_stage_failed and audit event on gate failure', async () => {
    mockLaneResult({
      passed: false,
      failedCommand: 'tsc',
      output: 'error',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(sm.emit).toHaveBeenCalledWith(
      'message',
      expect.objectContaining({
        type: 'pipeline_stage_failed',
        stage: 'verify',
      }),
    );
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'pipeline_stage_failed',
        project_id: 'proj-1',
      }),
    );
  });
});

describe('PreReviewPipeline — setPreReviewStage transitions', () => {
  it('sets running stage before each active stage', async () => {
    mockLaneResult({ passed: true, output: '' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    expect(mockSetPreReviewStage).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'verify',
    );
    expect(mockSetPreReviewStage).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      'awaiting_review',
    );
  });

  it('sets blocked_verify on verify failure, not awaiting_review', async () => {
    mockLaneResult({
      passed: false,
      failedCommand: 'tsc',
      output: '',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    await pipeline.run(makeJob(), makeProject());

    const stages = (
      mockSetPreReviewStage as ReturnType<typeof vi.fn>
    ).mock.calls.map(([, , s]) => s);
    expect(stages).toContain('blocked_verify');
    expect(stages).not.toContain('awaiting_review');
  });
});

// ── rerunFlakyAnalyze — analyze-gate verified-flaky actuation ────────────────

describe('PreReviewPipeline.rerunFlakyAnalyze', () => {
  it('audits + invalidates the existing analyze result row, then re-runs on the same SHA (no new commit, analyze-stage only)', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      analyze: ['eslint .'],
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
    });
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.rerunFlakyAnalyze(
      PR_NUMBER,
      REPO,
      HEAD_SHA,
      WORKTREE,
      makeProject(),
    );

    expect(result).toEqual({
      outcome: 'passed',
      passed: true,
      output: 'ok',
      transientSignals: [],
    });

    // Audited: invalidation happened, recorded before the re-run.
    expect(mockDeleteAnalyzeResult).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      HEAD_SHA,
    );
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'flake_recovery_analyze_invalidated',
        project_id: 'proj-1',
        payload: expect.objectContaining({
          prNumber: PR_NUMBER,
          sha: HEAD_SHA,
        }),
      }),
    );
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'flake_recovery_analyze_rerun',
        project_id: 'proj-1',
        payload: expect.objectContaining({
          prNumber: PR_NUMBER,
          sha: HEAD_SHA,
          outcome: 'passed',
        }),
      }),
    );

    // Re-run only the analyze commands on the same SHA — no test/CI re-run.
    expect(mockRunTestCommands).toHaveBeenCalledWith(
      WORKTREE,
      ['eslint .'],
      300,
      expect.any(Function),
      { maxRssMb: 0, failFast: true, env: process.env },
    );
    expect(mockUpsertAnalyzeResult).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      HEAD_SHA,
      true,
      'ok',
      false,
    );
  });

  it('returns null when the project has no analyze commands configured', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      analyze: [],
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.rerunFlakyAnalyze(
      PR_NUMBER,
      REPO,
      HEAD_SHA,
      WORKTREE,
      makeProject(),
    );

    expect(result).toBeNull();
    expect(mockDeleteAnalyzeResult).not.toHaveBeenCalled();
    expect(mockRunTestCommands).not.toHaveBeenCalled();
  });

  it('records inconclusive when head_sha drifted by the time the re-run completed', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      analyze: ['eslint .'],
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
    });
    mockRunTestCommands.mockResolvedValue({ passed: true, output: 'ok' });
    const sm = makeSessionManager();
    const github = {
      getPRState: vi
        .fn()
        .mockResolvedValue({ state: 'open', headSha: 'sha-new-push' }),
    } as any;
    const pipeline = new PreReviewPipeline(sm, github);

    const result = await pipeline.rerunFlakyAnalyze(
      PR_NUMBER,
      REPO,
      HEAD_SHA,
      WORKTREE,
      makeProject(),
    );

    expect(result).toEqual({
      outcome: 'inconclusive',
      passed: true,
      output: 'ok',
      transientSignals: [],
    });
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'flake_recovery_analyze_rerun',
        payload: expect.objectContaining({ outcome: 'inconclusive' }),
      }),
    );
  });

  it('marks is_transient when a failing command output matches a configured transient_output_patterns regex', async () => {
    mockLoadOrchestratorConfig.mockReturnValue({
      analyze: [
        {
          command: 'npm audit',
          transient_output_patterns: [
            'ECONNRESET',
            'registry\\.npmjs\\.org.*503',
          ],
        },
      ],
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
    });
    mockRunTestCommands.mockResolvedValue({
      passed: false,
      output: 'npm ERR! ECONNRESET',
    });
    const sm = makeSessionManager();
    const pipeline = new PreReviewPipeline(sm);

    const result = await pipeline.rerunFlakyAnalyze(
      PR_NUMBER,
      REPO,
      HEAD_SHA,
      WORKTREE,
      makeProject(),
    );

    expect(result?.passed).toBe(false);
    expect(mockUpsertAnalyzeResult).toHaveBeenCalledWith(
      PR_NUMBER,
      REPO,
      HEAD_SHA,
      false,
      'npm ERR! ECONNRESET',
      true,
    );
  });
});

describe('PreReviewPipeline — analyze_max_concurrent permit', () => {
  const tick = () => new Promise((r) => setTimeout(r, 15));
  function deferred<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }

  beforeEach(() => {
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: [],
      autofix: [],
      analyze: ['pyright'],
      test: [],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      analyze_timeout_sec: 300,
      analyze_max_rss_mb: 0,
      analyze_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
  });

  it('with the cap at 1, the second uncached analyze starts only after the first upsert', async () => {
    mockGetSetting.mockReturnValue('1');
    const first = deferred<{ passed: boolean; output: string }>();
    mockRunTestCommands
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ passed: true, output: '' });
    const pipeline = new PreReviewPipeline(makeSessionManager());

    const p1 = pipeline.run(makeJob(), makeProject());
    const p2 = pipeline.run(makeJob(), makeProject());
    await tick();
    expect(mockRunTestCommands).toHaveBeenCalledTimes(1);
    expect(mockUpsertAnalyzeResult).not.toHaveBeenCalled();

    first.resolve({ passed: true, output: '' });
    await Promise.all([p1, p2]);
    expect(mockRunTestCommands).toHaveBeenCalledTimes(2);
    const upsertOrder = mockUpsertAnalyzeResult.mock.invocationCallOrder[0];
    const secondRunOrder = mockRunTestCommands.mock.invocationCallOrder[1];
    expect(upsertOrder).toBeLessThan(secondRunOrder);
  });

  it('a cached analyze result completes without a permit while all permits are held', async () => {
    mockGetSetting.mockReturnValue('1');
    const release = await acquireAnalyzePermit();
    mockHasAnalyzeResultForSha.mockReturnValue(true);
    mockGetAnalyzeResult.mockReturnValue({ passed: 1, output: 'ok' });
    const pipeline = new PreReviewPipeline(makeSessionManager());

    const result = await pipeline.run(makeJob(), makeProject());
    expect(result.passed).toBe(true);
    expect(mockRunTestCommands).not.toHaveBeenCalled();
    release();
  });

  it('a timed-out command releases its permit so a later pipeline proceeds', async () => {
    mockGetSetting.mockReturnValue('1');
    mockGetPRByNumber.mockReturnValue(
      makePRRow({ flake_recovery_attempts: 99 }),
    );
    mockRunTestCommands
      .mockResolvedValueOnce({ passed: false, output: 'slow', timedOut: true })
      .mockResolvedValueOnce({ passed: false, output: 'big', oomKilled: true })
      .mockResolvedValueOnce({ passed: true, output: '' });
    const pipeline = new PreReviewPipeline(makeSessionManager());

    await Promise.all([
      pipeline.run(makeJob(), makeProject()),
      pipeline.run(makeJob(), makeProject()),
    ]);
    const third = await pipeline.run(makeJob(), makeProject());
    expect(mockRunTestCommands).toHaveBeenCalledTimes(3);
    expect(third.passed).toBe(true);
  });

  it('releases the permit when the stage throws', async () => {
    mockGetSetting.mockReturnValue('1');
    mockRunTestCommands.mockRejectedValueOnce(new Error('boom'));
    const pipeline = new PreReviewPipeline(makeSessionManager());
    await pipeline.run(makeJob(), makeProject()).catch(() => undefined);

    let granted = false;
    const p = acquireAnalyzePermit().then((r) => {
      granted = true;
      return r;
    });
    await tick();
    expect(granted).toBe(true);
    (await p)();
  });
});

describe('PreReviewPipeline — head ⊕ current base gate tree', () => {
  const COMBINED_HASH = 'combined-tree-hash';
  const SCRATCH = '/scratch/path';
  let dispose: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    dispose = vi.fn().mockResolvedValue(undefined);
    mockResolveCombinedTree.mockResolvedValue({
      status: 'ok',
      treeOid: 'tree-C',
      baseSha: 'basesha1234567',
      contentHash: COMBINED_HASH,
    });
    mockCreateGateScratchTree.mockResolvedValue({ path: SCRATCH, dispose });
  });

  function configure(overrides: Record<string, unknown>): void {
    mockLoadOrchestratorConfig.mockReturnValue({
      verify: [],
      autofix: [],
      analyze: [],
      test: [],
      test_timeout_sec: 300,
      test_max_rss_mb: 0,
      test_fail_fast: true,
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
      ...overrides,
    });
  }

  it('runs verify against the scratch tree and keys the run on the combined hash, then removes the scratch', async () => {
    configure({ verify: ['tsc'] });
    const pipeline = new PreReviewPipeline(makeSessionManager());

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(true);
    expect(mockAdmitTestRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        runKind: 'verify',
        contentHash: COMBINED_HASH,
        worktreePath: SCRATCH,
      }),
    );
    expect(mockComputeWholeTreeContentHash).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('removes the scratch tree when the gate fails, and tells the session the break is against current base', async () => {
    configure({ verify: ['tsc'] });
    mockLaneResult({
      passed: false,
      output: 'type error',
      failedCommand: 'tsc',
    });
    const pipeline = new PreReviewPipeline(makeSessionManager());

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(dispose).toHaveBeenCalledTimes(1);
    const [, , reviewResultJson] = vi.mocked(mockSetPRReviewResult).mock
      .calls[0];
    expect(String(reviewResultJson)).toContain('current dev');
  });

  it('nudges on a textual conflict and runs no test', async () => {
    configure({ verify: ['tsc'], test: ['npm test'] });
    mockResolveCombinedTree.mockResolvedValue({
      status: 'conflict',
      detail: 'CONFLICT',
    });
    const pipeline = new PreReviewPipeline(makeSessionManager());

    const result = await pipeline.run(makeJob(), makeProject());

    expect(result.passed).toBe(false);
    expect(mockSendConflictNudge).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ pr_number: PR_NUMBER }),
      'conflict',
    );
    expect(mockAdmitTestRequest).not.toHaveBeenCalled();
    expect(mockCreateGateScratchTree).not.toHaveBeenCalled();
  });

  it('resolves the tests content-cache skip by the combined hash', async () => {
    configure({ test: ['npm test'] });
    mockGetLatestTestRequestRun.mockReturnValue({
      id: 'cached',
      state: 'passed',
    });
    const pipeline = new PreReviewPipeline(makeSessionManager());

    await pipeline.run(makeJob(), makeProject());

    expect(mockGetLatestTestRequestRun).toHaveBeenCalledWith(
      'proj-1',
      COMBINED_HASH,
      'full',
    );
    expect(mockAdmitTestRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ commands: ['npm test'] }),
    );
  });

  it('runs the tests stage against the scratch tree under the combined hash', async () => {
    configure({ test: ['npm test'] });
    const pipeline = new PreReviewPipeline(makeSessionManager());

    await pipeline.run(makeJob(), makeProject());

    expect(mockAdmitTestRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        contentHash: COMBINED_HASH,
        worktreePath: SCRATCH,
        producer: 'pr_gate',
      }),
    );
  });
});
