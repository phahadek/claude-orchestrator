import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { mockDbQueries } from '../__tests__/helpers/mockDbQueries';

// ── Mocks (must come before imports of the modules under test) ──────────────

vi.mock('../db/queries.js', () =>
  mockDbQueries({
    setPRReviewResult: vi.fn(),
    getPRByNumber: vi.fn(),
    getSession: vi.fn().mockReturnValue(undefined),
    getPRBySessionId: vi.fn().mockReturnValue(undefined),
    getSetting: vi.fn().mockReturnValue(undefined),
    incrementReviewIteration: vi.fn(),
    updatePRDraftStatus: vi.fn(),
    setPendingPush: vi.fn(),
    setPauseReason: vi.fn(),
    clearPauseReasonEntry: vi.fn(),
    getLocalBranchBySession: vi.fn(),
    setLocalBranchPauseReason: vi.fn(),
    addAutofixSha: vi.fn(),
    consumeAutofixSha: vi.fn().mockReturnValue(false),
    deleteAllAutofixShasForPR: vi.fn(),
    getAllPendingReviewSyncs: vi.fn().mockReturnValue([]),
    insertPendingReviewSync: vi.fn(),
    deletePendingReviewSync: vi.fn(),
    getLatestTestRequestRun: vi.fn().mockReturnValue(undefined),
    deleteTestRequestRunsForContentHash: vi.fn(),
    setPreReviewStage: vi.fn(),
    setLastReviewedSha: vi.fn(),
    enqueueFeedbackItem: vi.fn(),
    upsertDepthReviewVerdict: vi.fn(),
    getDepthReviewVerdict: vi.fn().mockReturnValue(undefined),
    getTestRequestRunById: vi.fn().mockReturnValue(undefined),
  }),
);

vi.mock('../session/autofix-runner.js', () => ({
  loadAutofixCommands: vi.fn().mockReturnValue([]),
  runAutofix: vi.fn().mockResolvedValue({ success: true, summary: 'no diff' }),
}));

vi.mock('../session/filePollutionCheck.js', () => ({
  runFilePollutionCheck: vi
    .fn()
    .mockResolvedValue({ headSha: null, revertCommitSha: null }),
}));

vi.mock('../audit/AuditLog.js', () => ({
  recordEvent: vi.fn(),
}));

const projectFixture = {
  id: 'proj-1',
  name: 'Project 1',
  githubRepo: 'owner/repo',
  projectDir: '/tmp',
  contextUrl: 'https://notion.so/ctx',
  boardId: 'board-1',
  gitMode: 'github' as const,
  baseBranch: 'dev',
};

const localOnlyProjectFixture = {
  id: 'proj-local',
  name: 'Local Project',
  projectDir: '/repos/local',
  contextUrl: 'https://notion.so/ctx-local',
  boardId: 'board-local',
  gitMode: 'local-only' as const,
};

vi.mock('../config.js', () => ({
  getProjectByGithubRepo: vi.fn((repo: string) =>
    repo === 'owner/repo' ? projectFixture : undefined,
  ),
  getAllProjects: vi.fn(() => [projectFixture]),
  getProjectById: vi.fn((id: string) => {
    if (id === 'proj-1') return projectFixture;
    if (id === 'proj-local') return localOnlyProjectFixture;
    return undefined;
  }),
  runtimeSettings: { auto_review_concurrency: 1 },
}));

vi.mock('../orchestration/verifyRunner.js', () => ({
  runVerifyAsGate: vi.fn().mockResolvedValue({ passed: true }),
  tailOfLog: (s: string) => s,
}));

vi.mock('../session/analyzeGating.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../session/analyzeGating')>()),
  computeWholeTreeContentHash: vi.fn().mockResolvedValue(null),
}));

vi.mock('../orchestration/testRequestLane.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../orchestration/testRequestLane')
  >()),
  admitTestRequest: vi.fn(),
}));

vi.mock('../orchestration/baseAttributableFilter.js', () => ({
  filterVerifyFailureByBaseHealth: vi.fn().mockResolvedValue(null),
  renderBaseAttributableFilterDigest: vi.fn().mockReturnValue('digest'),
}));

vi.mock('../session/orchestrator-config.js', () => ({
  loadOrchestratorConfig: vi.fn().mockReturnValue({
    verify: [],
    autofix: [],
    ci_check_name: [],
    allowed_tools: [],
    bash_rules: [],
    bootstrap_script: '',
    test: [],
    test_timeout_sec: 60,
    test_max_rss_mb: 0,
    test_fail_fast: true,
  }),
}));

import { ReviewOrchestrator } from './ReviewOrchestrator';
import { PreReviewPipeline } from './PreReviewPipeline';
import { runtimeSettings } from '../config';
import {
  setPRReviewResult,
  getPRByNumber,
  getSession,
  getPRBySessionId,
  updatePRDraftStatus,
  setPauseReason,
  getLocalBranchBySession,
  setLocalBranchPauseReason,
  addAutofixSha,
  consumeAutofixSha as dbConsumeAutofixSha,
  getAllPendingReviewSyncs,
  setPreReviewStage,
  setPendingPush,
  clearPauseReasonEntry,
  setLastReviewedSha,
  enqueueFeedbackItem,
  upsertDepthReviewVerdict,
  getDepthReviewVerdict,
  getTestRequestRunById,
  incrementReviewIteration,
} from '../db/queries';
import { loadAutofixCommands, runAutofix } from '../session/autofix-runner';
import { runFilePollutionCheck } from '../session/filePollutionCheck';
import { recordEvent } from '../audit/AuditLog';
import { runVerifyAsGate } from '../orchestration/verifyRunner';
import { computeWholeTreeContentHash } from '../session/analyzeGating';
import { admitTestRequest } from '../orchestration/testRequestLane';
import { filterVerifyFailureByBaseHealth } from '../orchestration/baseAttributableFilter';
import { loadOrchestratorConfig } from '../session/orchestrator-config';
import type { PRReviewService } from './PRReviewService';
import { DEFAULT_RETRY_CAP } from '../orchestration/StalledPRReconciler';
import type { GitHubClient } from './GitHubClient';
import type { PullRequest } from './types';
import type { ReviewJob } from './types';
import type {
  DepthReviewService,
  DepthReviewResult,
} from './DepthReviewService';
import {
  pauseReasonFromCanonical,
  serializePauseReason,
  serializePauseReasonSet,
  isMergeBlockingPause,
} from '../db/pauseReason';

// ── Helpers ───────────────────────────────────────────────────────────────────

const baseFreshPR: PullRequest = {
  nodeId: 'node-1',
  id: 1,
  title: 'feat: test',
  body: null,
  url: 'https://github.com/owner/repo/pull/1',
  apiUrl: 'https://api.github.com/repos/owner/repo/pulls/1',
  headBranch: 'feature/test',
  headSha: 'sha-abc',
  baseBranch: 'dev',
  state: 'open',
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z',
  mergeableState: null,
  draft: false,
};

function makeMockGitHubClient(
  fetchPRResolveWith?: Partial<PullRequest>,
  diff = '',
): GitHubClient {
  return {
    markPRReady: vi.fn().mockResolvedValue(undefined),
    fetchPR: vi
      .fn()
      .mockResolvedValue({ ...baseFreshPR, ...fetchPRResolveWith }),
    fetchDiff: vi.fn().mockResolvedValue({ diff }),
  } as unknown as GitHubClient;
}

function makeMockNotionClient() {
  return {
    updateStatus: vi.fn().mockResolvedValue(undefined),
  };
}

function makeMockSessionManager() {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    send: vi.fn(),
    sendOrResume: vi.fn().mockResolvedValue('coding-session-id'),
    addToRevertLock: vi.fn(),
    enqueueFeedback: vi.fn().mockResolvedValue(undefined),
  });
}

function makeMockReviewService(resolveWith?: object): PRReviewService {
  const defaultResult = {
    prNumber: 1,
    repo: 'owner/repo',
    verdict: 'approved',
    dimensions: [],
    summary: 'All good.',
    reviewedAt: new Date().toISOString(),
  };
  return {
    reviewPR: vi.fn().mockResolvedValue(resolveWith ?? defaultResult),
    sendReReview: vi
      .fn()
      .mockResolvedValue({ ...defaultResult, summary: 'Fixed.' }),
    reReviewPR: vi.fn().mockResolvedValue(resolveWith ?? defaultResult),
  } as unknown as PRReviewService;
}

const baseJob: ReviewJob = {
  prNumber: 1,
  repo: 'owner/repo',
  taskId: 'task-abc',
  taskUrl: 'https://notion.so/task',
  contextUrl: 'https://notion.so/ctx',
};

const basePRRow = {
  id: 1,
  pr_number: 1,
  pr_url: 'https://github.com/owner/repo/pull/1',
  task_id: 'notion:task-abc',
  session_id: 'coding-session-id',
  repo: 'owner/repo',
  title: 'feat: test',
  body: null,
  head_branch: 'feature/test',
  base_branch: 'dev',
  state: 'open',
  draft: 0,
  review_result: null,
  review_at: null,
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z',
  synced_at: '2024-01-01T00:00:00Z',
  review_session_id: 'review-session-id',
  review_iteration: 0,
  head_sha: 'sha-abc',
  last_reviewed_sha: null,
  node_id: null,
  pre_review_stage: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  runtimeSettings.auto_review_concurrency = 1;
});

// ── Disabled orchestrator ─────────────────────────────────────────────────────

describe('ReviewOrchestrator — disabled', () => {
  it('does not enqueue when enabled === false', async () => {
    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, false);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 20));

    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
  });
});

// ── Missing taskId ────────────────────────────────────────────────────────────

describe('ReviewOrchestrator — missing taskId', () => {
  it('does not enqueue when job.taskId is empty', async () => {
    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', { ...baseJob, taskId: '' });
    await new Promise((r) => setTimeout(r, 20));

    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
  });
});

// ── Concurrency ───────────────────────────────────────────────────────────────

describe('ReviewOrchestrator — concurrency', () => {
  it('respects maxConcurrency=1 (second job waits for first to complete)', async () => {
    const sm = makeMockSessionManager();

    let resolveFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    let firstResolve!: () => void;
    const firstComplete = new Promise<void>((resolve) => {
      firstResolve = resolve;
    });

    const callOrder: number[] = [];
    const rs = {
      reviewPR: vi
        .fn()
        .mockImplementationOnce(async () => {
          callOrder.push(1);
          resolveFirst();
          await firstComplete;
          return {
            prNumber: 1,
            repo: 'owner/repo',
            verdict: 'approved',
            dimensions: [],
            summary: 'ok',
            reviewedAt: '',
          };
        })
        .mockImplementationOnce(async () => {
          callOrder.push(2);
          return {
            prNumber: 2,
            repo: 'owner/repo',
            verdict: 'approved',
            dimensions: [],
            summary: 'ok',
            reviewedAt: '',
          };
        }),
      sendReReview: vi.fn(),
      reReviewPR: vi.fn(),
    } as unknown as PRReviewService;

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', { ...baseJob, prNumber: 1 });
    sm.emit('pr_opened', { ...baseJob, prNumber: 2 });

    // Wait for first job to start
    await firstStarted;
    // Second job should not have started yet
    expect(callOrder).toEqual([1]);

    // Let first complete
    firstResolve();
    await new Promise((r) => setTimeout(r, 30));

    // Now second should have run
    expect(callOrder).toEqual([1, 2]);
  });
});

// ── pr_review_complete broadcast ──────────────────────────────────────────────

describe('ReviewOrchestrator — pr_review_complete broadcast', () => {
  it('broadcasts pr_review_complete after review completes', async () => {
    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'Looks good.',
      reviewedAt: new Date().toISOString(),
    });

    new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    const reviewComplete = messages.find(
      (m: any) => m.type === 'pr_review_complete',
    );
    expect(reviewComplete).toMatchObject({
      type: 'pr_review_complete',
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      summary: 'Looks good.',
    });
  });
});

// ── Feedback routing ──────────────────────────────────────────────────────────

describe('ReviewOrchestrator — feedback routing on needs_changes', () => {
  it('sends feedback to coding session when verdict is needs_changes', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'needs_changes',
      dimensions: [
        {
          name: 'Diff vs Context spec',
          passed: false,
          notes: 'Missing export.',
        },
      ],
      summary: 'One dimension failed.',
      reviewedAt: new Date().toISOString(),
    });

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    // Feedback now goes through the durable inbox (enqueueFeedback) rather
    // than a direct sendOrResume — see ReviewOrchestrator.ts's "Route
    // feedback to coding session via the inbox" comment.
    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    const [sessionId, source, message] = vi.mocked(sm.enqueueFeedback).mock
      .calls[0];
    expect(sessionId).toBe('coding-session-id');
    expect(source).toBe('ai-reviewer');
    expect(message).toContain('Review Feedback');
    expect(message).toContain('Needs changes');
    expect(message).toContain('Missing export.');
  });

  it('routes to review_escalated instead of coding-session feedback when the verdict sets escalate', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'needs_changes',
      dimensions: [],
      summary: 'Policy violation.',
      reviewedAt: new Date().toISOString(),
      escalate: true,
      escalationReason: 'Touches a protected file per project review rules.',
    });

    const messages: unknown[] = [];
    sm.on('message', (m: unknown) => messages.push(m));

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(sm.sendOrResume)).not.toHaveBeenCalled();
    expect(vi.mocked(setPauseReason)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'review_rules_escalation',
    );
    expect(
      messages.some(
        (m) =>
          (m as { type: string }).type === 'review_escalated' &&
          (m as { message: string }).message ===
            'Touches a protected file per project review rules.',
      ),
    ).toBe(true);
  });

  it('review_rules-escalated needs_changes still enqueues feedback to the session with an escalation-hold line', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'needs_changes',
      dimensions: [],
      summary: 'OQ7 invariant undecided.',
      reviewedAt: new Date().toISOString(),
      escalate: true,
      escalationReason: 'Needs operator decision on OQ7.',
    });

    const messages: unknown[] = [];
    sm.on('message', (m: unknown) => messages.push(m));

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setPauseReason)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'review_rules_escalation',
    );
    expect(
      messages.some((m) => (m as { type: string }).type === 'review_escalated'),
    ).toBe(true);
    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledTimes(1);
    const [sessionId, source, body] = vi.mocked(sm.enqueueFeedback).mock
      .calls[0];
    expect(sessionId).toBe('coding-session-id');
    expect(source).toBe('ai-reviewer');
    expect(body).toContain('OQ7 invariant undecided.');
    expect(body).toContain('escalated to the operator');
    expect(body).toContain('Needs operator decision on OQ7.');
  });

  it('review_rules-escalated approved result does not route feedback or clear the pause', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'ok',
      reviewedAt: new Date().toISOString(),
      escalate: true,
      escalationReason: 'Needs operator.',
    });
    const depth = { reviewPR: vi.fn() };

    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(depth as unknown as DepthReviewService);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(depth.reviewPR).not.toHaveBeenCalled();
    expect(vi.mocked(sm.enqueueFeedback)).not.toHaveBeenCalled();
    expect(vi.mocked(clearPauseReasonEntry)).not.toHaveBeenCalled();
  });

  const floorReason =
    'Baseline escalation floor: diff touches CI/workflow config path(s): .github/workflows/ci.yml';

  it('floor-only needs_changes sets the floor pause with detail and still routes feedback with a sign-off line', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'needs_changes',
      dimensions: [],
      summary: 'Missing export.',
      reviewedAt: new Date().toISOString(),
      escalate: true,
      escalationReason: floorReason,
      baselineEscalationFloor: true,
      escalatedBeforeFloor: false,
    });

    const messages: unknown[] = [];
    sm.on('message', (m: unknown) => messages.push(m));

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setPauseReason)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'baseline_escalation_floor',
      floorReason,
    );
    expect(
      messages.some((m) => (m as { type: string }).type === 'review_escalated'),
    ).toBe(true);
    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    const [sessionId, , message] = vi.mocked(sm.enqueueFeedback).mock.calls[0];
    expect(sessionId).toBe('coding-session-id');
    expect(message).toContain('Missing export.');
    expect(message).toContain('CI/workflow config');
    expect(message).toContain('operator sign-off');
  });

  it('floor-only approved sets the floor pause and dispatches depth review', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'Touches CI workflow config.',
      reviewedAt: new Date().toISOString(),
      escalate: true,
      escalationReason: floorReason,
      baselineEscalationFloor: true,
      escalatedBeforeFloor: false,
    });
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    const dispatch = vi
      .spyOn(orch as any, 'dispatchDepthReview')
      .mockResolvedValue(undefined);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setPauseReason)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'baseline_escalation_floor',
      floorReason,
    );
    expect(dispatch).toHaveBeenCalledOnce();
    expect(vi.mocked(sm.enqueueFeedback)).not.toHaveBeenCalled();
  });

  it('review_rules-only escalation keeps the pause and returns: hold-line feedback, no depth review', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'needs_changes',
      dimensions: [],
      summary: 'x',
      reviewedAt: new Date().toISOString(),
      escalate: true,
      escalationReason: 'rule',
    });
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    const dispatch = vi
      .spyOn(orch as any, 'dispatchDepthReview')
      .mockResolvedValue(undefined);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setPauseReason)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'review_rules_escalation',
    );
    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('floor-only approved + passing depth review: only depth_review_pending is cleared and the floor entry survives the remerge', async () => {
    const floorEntry = pauseReasonFromCanonical(
      'baseline_escalation_floor',
      floorReason,
    );
    const pendingEntry = pauseReasonFromCanonical('depth_review_pending');
    const row = {
      ...basePRRow,
      pause_reason: serializePauseReasonSet([floorEntry, pendingEntry]),
    };
    vi.mocked(getPRByNumber).mockReturnValue(row as any);
    vi.mocked(getDepthReviewVerdict).mockReturnValue(undefined);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'ok',
      reviewedAt: new Date().toISOString(),
      escalate: true,
      escalationReason: floorReason,
      baselineEscalationFloor: true,
      escalatedBeforeFloor: false,
    });
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(
      makeMockDepthReviewService(
        vi.fn().mockResolvedValue(makeDepthResult({})),
      ),
    );
    const autoMerger = { attempt: vi.fn() };
    orch.setAutoMerger(autoMerger as any);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(clearPauseReasonEntry)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(clearPauseReasonEntry)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_pending',
    );
    expect(vi.mocked(setPauseReason)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      null,
    );
    expect(autoMerger.attempt).toHaveBeenCalledWith(1, 'owner/repo');
    // What survives is still merge-blocking, so attempt() performs no merge.
    expect(isMergeBlockingPause(serializePauseReasonSet([floorEntry]))).toBe(
      true,
    );
  });

  it('floor-only approved + failing depth review escalates via the depth_review_escalation source, leaving the floor entry untouched', async () => {
    const floorEntry = pauseReasonFromCanonical(
      'baseline_escalation_floor',
      floorReason,
    );
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      pause_reason: serializePauseReasonSet([floorEntry]),
    } as any);
    vi.mocked(getDepthReviewVerdict).mockReturnValue(undefined);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'ok',
      reviewedAt: new Date().toISOString(),
      escalate: true,
      escalationReason: floorReason,
      baselineEscalationFloor: true,
      escalatedBeforeFloor: false,
    });
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(
      makeMockDepthReviewService(
        vi.fn().mockResolvedValue(
          makeDepthResult({
            verdict: 'fail',
            dimensions: [{ name: 'Security', passed: false, notes: 'Bad.' }],
            summary: 'Defect.',
            hasNonSizeFailure: true,
          }),
        ),
      ),
    );
    orch.setAutoMerger({ attempt: vi.fn() } as any);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    // Stacking of the two entries is covered at the DB level in
    // queries.pauseReason.test.ts; here the floor must never be cleared.
    expect(vi.mocked(setPauseReason)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      null,
    );
    expect(vi.mocked(clearPauseReasonEntry)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      'baseline_escalation_floor',
    );
  });

  it('floor combined with a review_rules escalation routes feedback with the hold line', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'needs_changes',
      dimensions: [],
      summary: 'x',
      reviewedAt: new Date().toISOString(),
      escalate: true,
      escalationReason: `rule | ${floorReason}`,
      baselineEscalationFloor: true,
      escalatedBeforeFloor: true,
    });
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sm.enqueueFeedback).mock.calls[0][2]).toContain(
      'escalated to the operator',
    );
  });

  it('does not send feedback when verdict is approved', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(sm.sendOrResume)).not.toHaveBeenCalled();
  });

  it('does not record verdict_routing_failed when sendOrResume resolves normally', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'needs_changes',
      dimensions: [
        { name: 'Diff vs Context spec', passed: false, notes: 'ok' },
      ],
      summary: 'Needs changes.',
      reviewedAt: new Date().toISOString(),
    });

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(recordEvent)).not.toHaveBeenCalledWith(
      expect.objectContaining({ event_type: 'verdict_routing_failed' }),
    );
  });

  it('skips routing and records verdict_routing_failed when session_id is null', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      session_id: null,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'needs_changes',
      dimensions: [
        { name: 'Diff vs Context spec', passed: false, notes: 'ok' },
      ],
      summary: 'Needs changes.',
      reviewedAt: new Date().toISOString(),
    });

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(sm.sendOrResume)).not.toHaveBeenCalled();
    expect(vi.mocked(recordEvent)).toHaveBeenCalledWith(
      expect.objectContaining({ event_type: 'verdict_routing_failed' }),
    );
    expect(vi.mocked(setPauseReason)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'verdict_routing_failed',
    );
  });
});

// ── Depth review dispatch ──────────────────────────────────────────────────────

function makeMockDepthReviewService(
  runDepthReview: DepthReviewService['runDepthReview'],
): DepthReviewService {
  return { runDepthReview } as unknown as DepthReviewService;
}

function makeDepthResult(
  overrides: Partial<DepthReviewResult>,
): DepthReviewResult {
  return {
    verdict: 'pass',
    dimensions: [],
    summary: 'Nothing found.',
    hasNonSizeFailure: false,
    sizeOnlyFailure: false,
    sessionId: 'depth-session-id',
    ...overrides,
  };
}

describe('ReviewOrchestrator — depth review dispatch gating', () => {
  it('dispatches the depth-review pass when the conformance verdict is approved', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(makeDepthResult({}));
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(runDepthReview).toHaveBeenCalledOnce();
    const [prNumber, repo, , projectId, contextUrl, taskId] =
      runDepthReview.mock.calls[0];
    expect(prNumber).toBe(1);
    expect(repo).toBe('owner/repo');
    expect(projectId).toBe('proj-1');
    expect(contextUrl).toBe('https://notion.so/ctx');
    expect(taskId).toBe('notion:task-abc');
  });

  it('skips the depth-review pass and records one skipped event when the PR is no longer open at verdict time', async () => {
    vi.mocked(recordEvent).mockClear();
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    vi.mocked(rs.reviewPR).mockImplementation(async () => {
      vi.mocked(getPRByNumber).mockReturnValue({
        ...basePRRow,
        state: 'merged',
      } as any);
      return {
        prNumber: 1,
        repo: 'owner/repo',
        verdict: 'approved',
        dimensions: [],
        summary: 'All good.',
        reviewedAt: new Date().toISOString(),
      } as any;
    });
    const runDepthReview = vi.fn().mockResolvedValue(makeDepthResult({}));
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(runDepthReview).not.toHaveBeenCalled();
    const skipped = vi
      .mocked(recordEvent)
      .mock.calls.filter(
        ([e]) => e.event_type === 'depth_review_skipped_pr_not_open',
      );
    expect(skipped).toHaveLength(1);
  });

  it('never dispatches the depth-review pass when the conformance verdict is needs_changes', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'needs_changes',
      dimensions: [
        { name: 'Diff vs Context spec', passed: false, notes: 'ok' },
      ],
      summary: 'Needs changes.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(makeDepthResult({}));
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(runDepthReview).not.toHaveBeenCalled();
  });

  it('never dispatches the depth-review pass when the conformance verdict is incomplete', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'incomplete',
      dimensions: [],
      summary: 'Could not assess.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(makeDepthResult({}));
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(runDepthReview).not.toHaveBeenCalled();
  });

  it('never dispatches the depth-review pass when the conformance verdict was escalated by review_rules', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'Touches CI workflow config.',
      reviewedAt: new Date().toISOString(),
      escalate: true,
      escalationReason: 'Baseline escalation floor: diff touches CI config.',
      baselineEscalationFloor: true,
      escalatedBeforeFloor: true,
    });
    const runDepthReview = vi.fn().mockResolvedValue(makeDepthResult({}));
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(runDepthReview).not.toHaveBeenCalled();
  });
});

describe('ReviewOrchestrator — depth review finding routing', () => {
  function failingDepth() {
    return vi.fn().mockResolvedValue(
      makeDepthResult({
        verdict: 'fail',
        dimensions: [{ name: 'Security', passed: false, notes: 'Bad.' }],
        summary: 'Found a security defect.',
        hasNonSizeFailure: true,
      }),
    );
  }

  it('discards a depth finding that finishes after the PR head moved on', async () => {
    vi.mocked(getPRByNumber)
      .mockReturnValueOnce({ ...basePRRow, head_sha: 'sha-old' } as any)
      .mockReturnValue({ ...basePRRow, head_sha: 'sha-new' } as any);
    vi.mocked(setPRReviewResult).mockClear();
    const sm = makeMockSessionManager();
    const orch = new ReviewOrchestrator(
      makeMockReviewService(),
      sm as any,
      true,
    );
    orch.setDepthReviewService(makeMockDepthReviewService(failingDepth()));

    await orch.runDepthReviewAfterPushApproval(baseJob, 'proj-1');

    expect(vi.mocked(setPRReviewResult)).not.toHaveBeenCalled();
    expect(vi.mocked(sm.enqueueFeedback)).not.toHaveBeenCalled();
  });

  it('still routes the finding when persisting the needs_changes verdict throws', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(setPRReviewResult).mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    const sm = makeMockSessionManager();
    const orch = new ReviewOrchestrator(
      makeMockReviewService(),
      sm as any,
      true,
    );
    orch.setDepthReviewService(makeMockDepthReviewService(failingDepth()));

    await orch.runDepthReviewAfterPushApproval(baseJob, 'proj-1');

    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
  });

  it('three consecutive non-size depth failures on three different head SHAs never set depth_review_escalation', async () => {
    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const runDepthReview = vi.fn().mockResolvedValue(
      makeDepthResult({
        verdict: 'fail',
        dimensions: [{ name: 'Security', passed: false, notes: 'Bad.' }],
        summary: 'Found a security defect.',
        hasNonSizeFailure: true,
      }),
    );
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    for (const sha of ['sha-1', 'sha-2', 'sha-3']) {
      vi.mocked(getPRByNumber).mockReturnValue({
        ...basePRRow,
        head_sha: sha,
      } as any);
      await orch.runDepthReviewAfterPushApproval(baseJob, 'proj-1');
    }

    expect(runDepthReview).toHaveBeenCalledTimes(3);
    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledTimes(3);
    expect(vi.mocked(setPauseReason)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_escalation',
      expect.anything(),
    );
  });

  it('routes a security/concurrency/reliability/data-integrity finding to the implementing session (enqueueFeedback), not escalate — PR #1630 regression', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getDepthReviewVerdict).mockReturnValue(undefined);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(
      makeDepthResult({
        verdict: 'fail',
        dimensions: [
          {
            name: 'Security',
            passed: false,
            notes: 'Unsanitized input reaches a shell command.',
          },
          {
            name: 'Data integrity & parsing correctness',
            passed: false,
            notes: 'Duplicated label mapping.',
          },
        ],
        summary: 'Found real defects beyond spec-conformance.',
        hasNonSizeFailure: true,
      }),
    );
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    const messages: unknown[] = [];
    sm.on('message', (m: unknown) => messages.push(m));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    // The PR must not be left parked on manual_action with no feedback sent.
    expect(vi.mocked(setPauseReason)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_escalation',
      expect.anything(),
    );
    expect(
      messages.some((m) => (m as { type: string }).type === 'review_escalated'),
    ).toBe(false);
    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    const [sessionId, source, message] = vi.mocked(sm.enqueueFeedback).mock
      .calls[0];
    expect(sessionId).toBe('coding-session-id');
    expect(source).toBe('ai-reviewer');
    expect(message).toContain('Unsanitized input reaches a shell command.');
    expect(message).toContain('Duplicated label mapping.');
    expect(message).toContain('Security');
    expect(message).toContain('Data integrity & parsing correctness');
  });

  it('escalates AND does not route when a PR with no linked session has a non-size finding, and the pause reason states routing was impossible', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      session_id: null,
    } as any);
    vi.mocked(getDepthReviewVerdict).mockReturnValue(undefined);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(
      makeDepthResult({
        verdict: 'fail',
        dimensions: [{ name: 'Security', passed: false, notes: 'Bad.' }],
        summary: 'Found a security defect.',
        hasNonSizeFailure: true,
      }),
    );
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(setPauseReason)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_escalation',
      expect.stringContaining('no linked session'),
    );
    expect(vi.mocked(sm.enqueueFeedback)).not.toHaveBeenCalled();
  });

  it.each([
    ['CI/workflow config', '.github/workflows/ci.yml'],
    ['auth', 'src/auth/login.ts'],
    ['secrets', 'src/config/credentials.ts'],
  ])(
    'still escalates a non-size finding touching a baseline-floor path (%s)',
    async (_category, path) => {
      vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
      vi.mocked(getDepthReviewVerdict).mockReturnValue(undefined);

      const sm = makeMockSessionManager();
      const rs = makeMockReviewService({
        prNumber: 1,
        repo: 'owner/repo',
        verdict: 'approved',
        dimensions: [],
        summary: 'All good.',
        reviewedAt: new Date().toISOString(),
      });
      const runDepthReview = vi.fn().mockResolvedValue(
        makeDepthResult({
          verdict: 'fail',
          dimensions: [{ name: 'Security', passed: false, notes: 'Bad.' }],
          summary: 'Found a security defect.',
          hasNonSizeFailure: true,
        }),
      );
      const gc = makeMockGitHubClient(
        {},
        `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+x\n`,
      );
      const orch = new ReviewOrchestrator(rs, sm as any, true, gc);
      orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

      const messages: unknown[] = [];
      sm.on('message', (m: unknown) => messages.push(m));

      sm.emit('pr_opened', baseJob);
      await new Promise((r) => setTimeout(r, 40));

      expect(vi.mocked(setPauseReason)).toHaveBeenCalledWith(
        1,
        'owner/repo',
        'depth_review_escalation',
        expect.stringContaining('baseline floor'),
      );
      expect(
        messages.some(
          (m) => (m as { type: string }).type === 'review_escalated',
        ),
      ).toBe(true);
      // Escalate AND route: the session still gets the finding's text.
      expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    },
  );

  it('does not escalate a repeated finding on an unchanged head SHA — the regular max_review_iterations bound applies instead', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    // Two prior routes already recorded against this same head_sha.
    vi.mocked(getDepthReviewVerdict).mockReturnValue({
      pr_number: 1,
      repo: 'owner/repo',
      head_sha: 'sha-abc',
      verdict: 'fail',
      dimensions: '[]',
      summary: 'prior',
      depth_session_id: 'depth-session-prior',
      recorded_at: new Date().toISOString(),
      route_count: 2,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(
      makeDepthResult({
        verdict: 'fail',
        dimensions: [{ name: 'Security', passed: false, notes: 'Still bad.' }],
        summary: 'Found a security defect, again.',
        hasNonSizeFailure: true,
      }),
    );
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    const messages: unknown[] = [];
    sm.on('message', (m: unknown) => messages.push(m));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(setPauseReason)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_escalation',
      expect.anything(),
    );
    expect(
      messages.some((m) => (m as { type: string }).type === 'review_escalated'),
    ).toBe(false);
    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
  });

  it('does not bound re-routing when the head SHA changed since the prior route', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getDepthReviewVerdict).mockReturnValue({
      pr_number: 1,
      repo: 'owner/repo',
      head_sha: 'sha-old',
      verdict: 'fail',
      dimensions: '[]',
      summary: 'prior',
      depth_session_id: 'depth-session-prior',
      recorded_at: new Date().toISOString(),
      route_count: 5,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(
      makeDepthResult({
        verdict: 'fail',
        dimensions: [
          {
            name: 'Security',
            passed: false,
            notes: 'New commit, new finding.',
          },
        ],
        summary: 'Found a security defect.',
        hasNonSizeFailure: true,
      }),
    );
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(setPauseReason)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_escalation',
      expect.anything(),
    );
    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
  });

  it('writes a depth-sourced needs_changes verdict, clears depth_review_pending and routes formatReviewFeedback output (no re-merge attempt)', async () => {
    const depthReviewPendingRow = {
      ...basePRRow,
      pause_reason: serializePauseReason(
        pauseReasonFromCanonical('depth_review_pending'),
      ),
    };
    vi.mocked(getPRByNumber).mockReturnValue(depthReviewPendingRow as any);
    vi.mocked(getDepthReviewVerdict).mockReturnValue(undefined);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(
      makeDepthResult({
        verdict: 'fail',
        dimensions: [{ name: 'Security', passed: false, notes: 'Bad.' }],
        summary: 'Found a security defect.',
        hasNonSizeFailure: true,
      }),
    );
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));
    const autoMerger = { attempt: vi.fn() };
    orch.setAutoMerger(autoMerger as any);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    const stored = JSON.parse(
      vi.mocked(setPRReviewResult).mock.calls.at(-1)![2] as string,
    );
    expect(stored).toMatchObject({
      verdict: 'needs_changes',
      source: 'depth',
      dimensions: [{ name: 'Security', passed: false, notes: 'Bad.' }],
    });
    expect(vi.mocked(clearPauseReasonEntry)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_pending',
    );
    expect(vi.mocked(setPauseReason)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_escalation',
      expect.anything(),
    );
    expect(vi.mocked(sm.enqueueFeedback).mock.calls[0][2]).toContain(
      'review.dispute',
    );
    expect(autoMerger.attempt).not.toHaveBeenCalled();
  });

  it('routes a size-proportionality-only finding to enqueueFeedback (auto-fix), not escalate', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(
      makeDepthResult({
        verdict: 'fail',
        dimensions: [
          {
            name: 'Size proportionality',
            passed: false,
            notes: 'Diff is far larger than the task scope demands.',
          },
        ],
        summary: 'Scope creep detected.',
        sizeOnlyFailure: true,
      }),
    );
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    const [sessionId, source, message] = vi.mocked(sm.enqueueFeedback).mock
      .calls[0];
    expect(sessionId).toBe('coding-session-id');
    expect(source).toBe('ai-reviewer');
    expect(message).toContain(
      'Diff is far larger than the task scope demands.',
    );
    expect(vi.mocked(setPauseReason)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_escalation',
    );
  });

  it('is a silent no-op when every depth-review dimension passes', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(makeDepthResult({}));
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(sm.enqueueFeedback)).not.toHaveBeenCalled();
    expect(vi.mocked(setPauseReason)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_escalation',
    );
  });
});

describe('ReviewOrchestrator — depth review verdict persistence', () => {
  it('writes a durable verdict row and records an audit event when a depth review completes', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(
      makeDepthResult({
        verdict: 'fail',
        dimensions: [
          {
            name: 'Security',
            passed: false,
            notes: 'Unsanitized input reaches a shell command.',
          },
        ],
        summary: 'Found a security defect.',
        hasNonSizeFailure: true,
        sessionId: 'depth-session-42',
      }),
    );
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(upsertDepthReviewVerdict)).toHaveBeenCalledWith({
      pr_number: 1,
      repo: 'owner/repo',
      head_sha: 'sha-abc',
      verdict: 'fail',
      dimensions: JSON.stringify([
        {
          name: 'Security',
          passed: false,
          notes: 'Unsanitized input reaches a shell command.',
        },
      ]),
      summary: 'Found a security defect.',
      depth_session_id: 'depth-session-42',
      route_count: 0,
    });
    expect(vi.mocked(recordEvent)).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'depth_review_completed',
        task_id: 'notion:task-abc',
        payload: expect.objectContaining({
          pr_number: 1,
          repo: 'owner/repo',
          verdict: 'fail',
        }),
      }),
    );
  });

  it('overwrites review_result with a depth-sourced needs_changes on a non-size depth failure', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(
      makeDepthResult({
        verdict: 'fail',
        dimensions: [{ name: 'Security', passed: false, notes: 'Bad.' }],
        summary: 'Found a defect.',
        hasNonSizeFailure: true,
      }),
    );
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(setPRReviewResult)).toHaveBeenCalledTimes(1);
    expect(
      JSON.parse(vi.mocked(setPRReviewResult).mock.calls[0][2] as string),
    ).toMatchObject({ verdict: 'needs_changes', source: 'depth' });
  });

  it('fails open on a depth-verdict storage error — routing to the session still occurs', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(upsertDepthReviewVerdict).mockImplementationOnce(() => {
      throw new Error('disk full');
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(
      makeDepthResult({
        verdict: 'fail',
        dimensions: [
          {
            name: 'Security',
            passed: false,
            notes: 'Unsanitized input reaches a shell command.',
          },
        ],
        summary: 'Found a security defect.',
        hasNonSizeFailure: true,
      }),
    );
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    const messages: unknown[] = [];
    sm.on('message', (m: unknown) => messages.push(m));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    expect(
      messages.some((m) => (m as { type: string }).type === 'review_escalated'),
    ).toBe(false);
  });
});

describe('ReviewOrchestrator — depth review fails open', () => {
  it('does not escalate or block merge when the depth pass errors', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    // DepthReviewService itself fails open (returns null) on error/timeout —
    // model that contract directly rather than a rejected promise, since a
    // rejection would only be caught by ReviewOrchestrator's own .catch()
    // logging, not surfaced as an escalation either way.
    const runDepthReview = vi.fn().mockResolvedValue(null);
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    const messages: unknown[] = [];
    sm.on('message', (m: unknown) => messages.push(m));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    // Conformance approval alone was already sufficient — pr_review_complete
    // fired regardless of the depth pass's outcome.
    expect(
      messages.some(
        (m) => (m as { type: string }).type === 'pr_review_complete',
      ),
    ).toBe(true);
    expect(vi.mocked(setPauseReason)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_escalation',
    );
    expect(
      messages.some((m) => (m as { type: string }).type === 'review_escalated'),
    ).toBe(false);
    expect(vi.mocked(sm.enqueueFeedback)).not.toHaveBeenCalled();
  });

  it('does not escalate or block merge when no depth-review service is wired', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    // No setDepthReviewService() call — mirrors production behavior before
    // server.ts wiring, and every existing test in this suite.
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(setPauseReason)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_escalation',
    );
    expect(vi.mocked(sm.enqueueFeedback)).not.toHaveBeenCalled();
  });
});

describe('ReviewOrchestrator — depth review hold: clears depth_review_pending and re-drives merge', () => {
  const depthReviewPendingRow = {
    ...basePRRow,
    pause_reason: serializePauseReason(
      pauseReasonFromCanonical('depth_review_pending'),
    ),
  };

  it('clears depth_review_pending from a set that also contains test_report_acquisition_failed, leaving a non-merge-blocking surviving set', async () => {
    const testReportEntry = {
      ...pauseReasonFromCanonical('test_report_acquisition_failed'),
      set_at: Date.now(),
    };
    const depthReviewEntry = {
      ...pauseReasonFromCanonical('depth_review_pending'),
      set_at: Date.now(),
    };
    const mixedSetRow = {
      ...basePRRow,
      pause_reason: serializePauseReasonSet([
        depthReviewEntry,
        testReportEntry,
      ]),
    };
    vi.mocked(getPRByNumber).mockReturnValue(mixedSetRow as any);
    vi.mocked(getDepthReviewVerdict).mockReturnValue(undefined);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(makeDepthResult({}));
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));
    const autoMerger = makeMockAutoMerger();
    orch.setAutoMerger(autoMerger as any);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(clearPauseReasonEntry)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_pending',
    );
    expect(vi.mocked(setPauseReason)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      null,
    );
    expect(autoMerger.attempt).toHaveBeenCalledWith(1, 'owner/repo');

    // Regression for the #1064 incident: the surviving set (with
    // depth_review_pending removed) is no longer merge-blocking.
    const survivingSet = serializePauseReasonSet([testReportEntry]);
    expect(isMergeBlockingPause(survivingSet)).toBe(false);
    expect(isMergeBlockingPause(mixedSetRow.pause_reason)).toBe(true);
  });

  it('leaves a set with no depth_review_pending entry untouched and still invokes AutoMerger.attempt', async () => {
    const testReportOnlyRow = {
      ...basePRRow,
      pause_reason: serializePauseReason(
        pauseReasonFromCanonical('test_report_acquisition_failed'),
      ),
    };
    vi.mocked(getPRByNumber).mockReturnValue(testReportOnlyRow as any);
    vi.mocked(getDepthReviewVerdict).mockReturnValue(undefined);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(makeDepthResult({}));
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));
    const autoMerger = makeMockAutoMerger();
    orch.setAutoMerger(autoMerger as any);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(clearPauseReasonEntry)).not.toHaveBeenCalled();
    expect(autoMerger.attempt).toHaveBeenCalledWith(1, 'owner/repo');
  });

  function makeMockAutoMerger() {
    return { attempt: vi.fn() };
  }

  it('routes hasNonSizeFailure to the session and keeps the hold — auto-merge is not re-attempted while the finding is outstanding', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(depthReviewPendingRow as any);
    vi.mocked(getDepthReviewVerdict).mockReturnValue(undefined);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(
      makeDepthResult({
        hasNonSizeFailure: true,
        dimensions: [
          { name: 'Security', passed: false, notes: 'Unsanitized input.' },
        ],
        summary: 'Found a security defect.',
      }),
    );
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));
    const autoMerger = makeMockAutoMerger();
    orch.setAutoMerger(autoMerger as any);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    expect(vi.mocked(setPauseReason)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      null,
    );
    expect(autoMerger.attempt).not.toHaveBeenCalled();
  });

  it('escalates a floor-touching hasNonSizeFailure and does not re-attempt the merge', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(depthReviewPendingRow as any);
    vi.mocked(getDepthReviewVerdict).mockReturnValue(undefined);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(
      makeDepthResult({
        hasNonSizeFailure: true,
        dimensions: [
          { name: 'Security', passed: false, notes: 'Unsanitized input.' },
        ],
        summary: 'Found a security defect.',
      }),
    );
    const gc = makeMockGitHubClient(
      {},
      'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml\n--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n@@ -0,0 +1 @@\n+x\n',
    );
    const orch = new ReviewOrchestrator(rs, sm as any, true, gc);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));
    const autoMerger = makeMockAutoMerger();
    orch.setAutoMerger(autoMerger as any);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(setPauseReason)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_escalation',
      expect.stringContaining('baseline floor'),
    );
    expect(autoMerger.attempt).not.toHaveBeenCalled();
  });

  it('clears the hold and re-attempts the merge on a null depth result (error/timeout fail-open)', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(depthReviewPendingRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(null);
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));
    const autoMerger = makeMockAutoMerger();
    orch.setAutoMerger(autoMerger as any);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(clearPauseReasonEntry)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_pending',
    );
    expect(autoMerger.attempt).toHaveBeenCalledWith(1, 'owner/repo');
  });

  it('clears the hold, calls enqueueFeedback, and sets no escalation on a sizeOnlyFailure result', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(depthReviewPendingRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(
      makeDepthResult({
        sizeOnlyFailure: true,
        dimensions: [
          {
            name: 'Size proportionality',
            passed: false,
            notes: 'Diff is far larger than the task scope demands.',
          },
        ],
        summary: 'Scope creep detected.',
      }),
    );
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));
    const autoMerger = makeMockAutoMerger();
    orch.setAutoMerger(autoMerger as any);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    expect(vi.mocked(setPauseReason)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_escalation',
    );
    expect(vi.mocked(clearPauseReasonEntry)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_pending',
    );
    expect(autoMerger.attempt).toHaveBeenCalledWith(1, 'owner/repo');
  });

  it('still clears the hold and re-attempts the merge when persisting the depth verdict throws (storage fail-open)', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(depthReviewPendingRow as any);
    vi.mocked(upsertDepthReviewVerdict).mockImplementationOnce(() => {
      throw new Error('disk full');
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn().mockResolvedValue(makeDepthResult({}));
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));
    const autoMerger = makeMockAutoMerger();
    orch.setAutoMerger(autoMerger as any);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(clearPauseReasonEntry)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_pending',
    );
    expect(autoMerger.attempt).toHaveBeenCalledWith(1, 'owner/repo');
  });

  it('clears the hold when dispatchDepthReview throws during the service call (stuck-hold regression)', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(depthReviewPendingRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });
    const runDepthReview = vi.fn(() => {
      throw new Error('unexpected synchronous failure');
    });
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));
    const autoMerger = makeMockAutoMerger();
    orch.setAutoMerger(autoMerger as any);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(clearPauseReasonEntry)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'depth_review_pending',
    );
    expect(autoMerger.attempt).toHaveBeenCalledWith(1, 'owner/repo');
  });

  it('clears the hold and re-attempts the merge when the depth pass exceeds the dispatch ceiling', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getPRByNumber).mockReturnValue(depthReviewPendingRow as any);

      const sm = makeMockSessionManager();
      const rs = makeMockReviewService({
        prNumber: 1,
        repo: 'owner/repo',
        verdict: 'approved',
        dimensions: [],
        summary: 'All good.',
        reviewedAt: new Date().toISOString(),
      });
      // A session that never returns — models a depth_review session that
      // never reaches a terminal status (the scenario the ceiling backstops).
      const runDepthReview = vi.fn(() => new Promise(() => {}));
      const orch = new ReviewOrchestrator(rs, sm as any, true);
      orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));
      const autoMerger = makeMockAutoMerger();
      orch.setAutoMerger(autoMerger as any);

      sm.emit('pr_opened', baseJob);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(20 * 60 * 1000);

      expect(vi.mocked(clearPauseReasonEntry)).toHaveBeenCalledWith(
        1,
        'owner/repo',
        'depth_review_pending',
      );
      expect(autoMerger.attempt).toHaveBeenCalledWith(1, 'owner/repo');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ReviewOrchestrator — runDepthReviewAfterPushApproval (push-triggered re-review dispatches a fresh depth pass)', () => {
  const depthReviewPendingRow = {
    ...basePRRow,
    pause_reason: serializePauseReason(
      pauseReasonFromCanonical('depth_review_pending'),
    ),
  };

  function makeMockAutoMerger() {
    return { attempt: vi.fn() };
  }

  it('runs a fresh depth-review pass on the new head SHA rather than trusting the stale hold', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(depthReviewPendingRow as any);
    vi.mocked(getDepthReviewVerdict).mockReturnValue(undefined);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const runDepthReview = vi.fn().mockResolvedValue(makeDepthResult({}));
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));
    const autoMerger = makeMockAutoMerger();
    orch.setAutoMerger(autoMerger as any);

    await orch.runDepthReviewAfterPushApproval(baseJob, 'proj-1');

    expect(runDepthReview).toHaveBeenCalledOnce();
    const [prNumber, repo] = runDepthReview.mock.calls[0];
    expect(prNumber).toBe(1);
    expect(repo).toBe('owner/repo');
    // A clean fresh pass discharges the stale hold and re-drives the merge —
    // the push's own re-verification, not a blind carry-over of the prior
    // (possibly stale) depth_review_pending state.
    expect(autoMerger.attempt).toHaveBeenCalledWith(1, 'owner/repo');
  });

  it('keeps the hold (does not re-attempt merge) when the fresh pass on the new commit still finds a non-size defect', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(depthReviewPendingRow as any);
    vi.mocked(getDepthReviewVerdict).mockReturnValue(undefined);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const runDepthReview = vi.fn().mockResolvedValue(
      makeDepthResult({
        hasNonSizeFailure: true,
        dimensions: [
          { name: 'Security', passed: false, notes: 'Still unsanitized.' },
        ],
        summary: 'Still found a security defect.',
      }),
    );
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));
    const autoMerger = makeMockAutoMerger();
    orch.setAutoMerger(autoMerger as any);

    await orch.runDepthReviewAfterPushApproval(baseJob, 'proj-1');

    expect(runDepthReview).toHaveBeenCalledOnce();
    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    expect(autoMerger.attempt).not.toHaveBeenCalled();
  });

  it('is a no-op (never throws) when no depth-review service is wired', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(depthReviewPendingRow as any);
    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    await expect(
      orch.runDepthReviewAfterPushApproval(baseJob, 'proj-1'),
    ).resolves.toBeUndefined();
  });
});

// ── Push detection and re-review ──────────────────────────────────────────────
// Push-detected re-review is wired in server.ts, not ReviewOrchestrator.
// See packages/backend/src/server.ts for the push_detected listener and
// reReviewPR() tests in PRReviewService.test.ts.

describe('ReviewOrchestrator — human_merge_only docs PRs skip review', () => {
  it('runs no review session for a human_merge_only PR, though the pre-review analyze gate already ran', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      human_merge_only: 1,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(rs.reviewPR).not.toHaveBeenCalled();
    expect(vi.mocked(sm.sendOrResume)).not.toHaveBeenCalled();
  });

  it('still runs a review session for a non-human_merge_only PR (regression guard)', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      human_merge_only: 0,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(rs.reviewPR).toHaveBeenCalledOnce();
  });
});

describe('ReviewOrchestrator — push_detected triggers re-review', () => {
  // Tests removed: push_detected wiring moved to server.ts.
  // See packages/backend/src/server.ts and PRReviewService.test.ts for coverage.

  it('placeholder — push_detected handled in server.ts, not ReviewOrchestrator', () => {
    // The push_detected listener now lives in server.ts.
    // This describe block is kept for documentation purposes only.
    expect(true).toBe(true);
  });
});

// ── Iteration cap escalation ──────────────────────────────────────────────────

describe('ReviewOrchestrator — iteration cap escalation', () => {
  it('emits review_escalated and skips review when iteration cap is hit', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      review_iteration: 3,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();

    new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: 'review_escalated',
      prNumber: 1,
      repo: 'owner/repo',
    });
  });

  it('sets pause_reason = "max_reviews" when iteration cap escalation fires', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      review_iteration: 3,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setPauseReason)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'max_reviews',
    );
  });

  it('does not escalate when iteration is below cap', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      review_iteration: 2,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();

    new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledOnce();
    expect(
      messages.find((m: any) => m.type === 'review_escalated'),
    ).toBeUndefined();
  });

  it('enqueueReview with operatorRequested enters the pipeline at the cap without resetting the counter', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      review_iteration: 3,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    expect(orch.enqueueReview({ ...baseJob, operatorRequested: true })).toBe(
      true,
    );
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledOnce();
    expect(vi.mocked(setPauseReason)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      'max_reviews',
    );
    expect(vi.mocked(incrementReviewIteration)).not.toHaveBeenCalled();
  });

  it('enqueueReview without operatorRequested still stops at the cap', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      review_iteration: 3,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    orch.enqueueReview({ ...baseJob });
    await new Promise((r) => setTimeout(r, 40));

    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
    expect(vi.mocked(setPauseReason)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'max_reviews',
    );
  });

  it('operatorRequested skips the pre-review pipeline and dispatches a review at a blocked_verify gate, tagging the verdict as gate-bypassed', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      pre_review_stage: 'blocked_verify',
      head_sha: 'sha-abc',
    } as any);
    const runSpy = vi.spyOn(PreReviewPipeline.prototype, 'run');

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    orch.enqueueReview({ ...baseJob, operatorRequested: true });
    await new Promise((r) => setTimeout(r, 40));

    expect(runSpy).not.toHaveBeenCalled();
    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledOnce();
    expect(vi.mocked(rs.reviewPR).mock.calls[0][6]).toEqual({
      stage: 'blocked_verify',
      headSha: 'sha-abc',
    });
    expect(vi.mocked(setPreReviewStage)).not.toHaveBeenCalledWith(
      1,
      'owner/repo',
      null,
    );
    runSpy.mockRestore();
  });

  it('an automatic job keeps the pre-review pipeline', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({ ...basePRRow } as any);
    const runSpy = vi
      .spyOn(PreReviewPipeline.prototype, 'run')
      .mockResolvedValue({ passed: false });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    orch.enqueueReview({ ...baseJob });
    await new Promise((r) => setTimeout(r, 40));

    expect(runSpy).toHaveBeenCalledOnce();
    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
    runSpy.mockRestore();
  });

  it('emits review_not_dispatched for an operator job on a closed PR, human_merge_only PR, and a spawn failure — but not for an automatic job', async () => {
    const run = async (
      row: object,
      job: Partial<ReviewJob>,
      rsOverride?: any,
    ) => {
      // admitJob refuses a closed PR up front, so the first read (admission)
      // sees it open and later reads see the PR close while queued.
      vi.mocked(getPRByNumber)
        .mockReset()
        .mockReturnValueOnce({ ...basePRRow } as any)
        .mockReturnValue({ ...basePRRow, ...row } as any);
      const sm = makeMockSessionManager();
      const rs = rsOverride ?? makeMockReviewService();
      const messages: any[] = [];
      sm.on('message', (m: object) => messages.push(m));
      const orch = new ReviewOrchestrator(rs, sm as any, true);
      orch.enqueueReview({ ...baseJob, ...job });
      await new Promise((r) => setTimeout(r, 40));
      return messages.filter((m) => m.type === 'review_not_dispatched');
    };

    const closed = await run({ state: 'closed' }, { operatorRequested: true });
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ prNumber: 1, repo: 'owner/repo' });
    expect(closed[0].reason).toContain('no longer open');

    const humanOnly = await run(
      { human_merge_only: 1 },
      { operatorRequested: true },
    );
    expect(humanOnly).toHaveLength(1);
    expect(humanOnly[0].reason).toContain('human-merge-only');

    const failingRs = {
      reviewPR: vi.fn().mockRejectedValue(new Error('spawn failed')),
    };
    const spawnFail = await run({}, { operatorRequested: true }, failingRs);
    expect(spawnFail).toHaveLength(1);
    expect(spawnFail[0].reason).toContain('spawn failed');

    const automatic = await run({ state: 'closed' }, {});
    expect(automatic).toHaveLength(0);
  });

  it('enqueueReview of the current head is admitted when last_reviewed_sha equals head_sha', () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      last_reviewed_sha: 'sha-abc',
      head_sha: 'sha-abc',
      review_result: JSON.stringify({ verdict: 'needs_changes' }),
    } as any);

    const orch = new ReviewOrchestrator(
      makeMockReviewService(),
      makeMockSessionManager() as any,
      true,
    );
    expect(
      orch.enqueueReview({
        ...baseJob,
        headSha: 'sha-abc',
        operatorRequested: true,
      }),
    ).toBe(true);
  });

  it('a needs_changes verdict from an operator-requested review enqueues ai-reviewer feedback', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      review_iteration: 3,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'needs_changes',
      dimensions: [{ name: 'Tests', passed: false, notes: 'Missing.' }],
      summary: 'Needs changes.',
      reviewedAt: new Date().toISOString(),
    });
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    orch.enqueueReview({ ...baseJob, operatorRequested: true });
    await new Promise((r) => setTimeout(r, 40));

    expect(sm.enqueueFeedback).toHaveBeenCalledWith(
      'coding-session-id',
      'ai-reviewer',
      expect.any(String),
      expect.anything(),
    );
  });

  it('an approved verdict from an operator-requested review dispatches depth review', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      review_iteration: 3,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const runDepthReview = vi.fn().mockResolvedValue(makeDepthResult({}));
    const orch = new ReviewOrchestrator(rs, sm as any, true);
    orch.setDepthReviewService(makeMockDepthReviewService(runDepthReview));

    orch.enqueueReview({ ...baseJob, operatorRequested: true });
    await new Promise((r) => setTimeout(r, 40));

    expect(runDepthReview).toHaveBeenCalledOnce();
  });

  it('an operator re-review resetting review_iteration to 0 does not exempt later automatic dispatches from the cap', async () => {
    // Simulates the operator-facing re-review route's resetReviewIteration
    // call: the counter is back at 0 (as if just reset), so the automatic
    // dispatcher should run this one normally...
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      review_iteration: 0,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledOnce();

    // ...but once further automatic needs_changes iterations bring the
    // counter back up to the cap, the loop is still bounded — the reset
    // only forgave iterations up to that point, it did not raise or
    // disable the cap itself.
    const maxIterations = 3;
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      review_iteration: maxIterations,
    } as any);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledOnce(); // still just the one call from before the cap was reached
    expect(
      messages.find((m: any) => m.type === 'review_escalated'),
    ).toMatchObject({
      type: 'review_escalated',
      prNumber: 1,
      repo: 'owner/repo',
    });
  });
});

// ── Incomplete verdict handling ───────────────────────────────────────────────

describe('ReviewOrchestrator — incomplete verdict', () => {
  it('broadcasts review_incomplete AND notifies implementing session when verdict is incomplete', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      session_id: 'coding-session-id',
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'incomplete',
      dimensions: [
        {
          name: 'Diff vs Acceptance Criteria',
          passed: false,
          notes: 'Could not read tests',
        },
      ],
      summary: 'Could not assess the PR.',
      reviewedAt: new Date().toISOString(),
    });

    new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    // Must broadcast review_incomplete (operator visibility)
    const incompleteMsg = messages.find(
      (m: any) => m.type === 'review_incomplete',
    );
    expect(incompleteMsg).toBeDefined();
    expect(incompleteMsg).toMatchObject({
      type: 'review_incomplete',
      prNumber: 1,
      repo: 'owner/repo',
    });

    // Must also notify the implementing session so it knows to push a clearer version
    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledWith(
      'coding-session-id',
      'ai-reviewer',
      expect.stringContaining('Incomplete'),
      { headSha: 'sha-abc' },
    );
  });

  it('does not call sendOrResume when incomplete verdict has no session_id', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      session_id: null,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'incomplete',
      dimensions: [],
      summary: 'Could not assess the PR.',
      reviewedAt: new Date().toISOString(),
    });

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(sm.sendOrResume)).not.toHaveBeenCalled();
  });

  it('does not claim manual intervention is needed while automatic retries remain', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      session_id: 'coding-session-id',
      stalled_pr_retry_count: 0,
      reconcile_exhausted: 0,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'incomplete',
      dimensions: [],
      summary: 'Could not assess the PR.',
      reviewedAt: new Date().toISOString(),
    });

    new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    const incompleteMsg = messages.find(
      (m: any) => m.type === 'review_incomplete',
    ) as any;
    expect(incompleteMsg).toBeDefined();
    expect(incompleteMsg.message).toMatch(/no manual intervention needed yet/i);
    expect(incompleteMsg.message).not.toMatch(/retries are exhausted/i);
  });

  it('claims manual intervention is needed once StalledPRReconciler retries are exhausted', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      session_id: 'coding-session-id',
      stalled_pr_retry_count: DEFAULT_RETRY_CAP,
      reconcile_exhausted: 0,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'incomplete',
      dimensions: [],
      summary: 'Could not assess the PR.',
      reviewedAt: new Date().toISOString(),
    });

    new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    const incompleteMsg = messages.find(
      (m: any) => m.type === 'review_incomplete',
    ) as any;
    expect(incompleteMsg).toBeDefined();
    expect(incompleteMsg.message).toMatch(/manual intervention needed/i);
  });
});

// ── Error handling (no timeout race) ─────────────────────────────────────────

describe('ReviewOrchestrator — error handling', () => {
  it('regression #180: needs_changes verdict is routed even when review resolves after the old 120s bound', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    let resolveReview!: (r: import('./PRReviewService').PRReviewResult) => void;
    const slowReview = new Promise<import('./PRReviewService').PRReviewResult>(
      (res) => {
        resolveReview = res;
      },
    );
    const rs = {
      reviewPR: vi.fn().mockReturnValue(slowReview),
      sendReReview: vi.fn(),
    } as unknown as PRReviewService;

    new ReviewOrchestrator(rs, sm as any, true);
    vi.mocked(sm.sendOrResume).mockResolvedValue('code-session');

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);

    // Resolve with needs_changes after the old 120s wall-clock would have fired
    resolveReview({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'needs_changes',
      dimensions: [{ name: 'Tests', passed: false, notes: 'Missing tests' }],
      summary: 'Please add tests',
      reviewedAt: new Date().toISOString(),
    });

    await new Promise((r) => setTimeout(r, 30));

    // PRReviewService is now the sole writer of the verdict (orchestrator removed
    // the redundant write). The mock reviewPR doesn't call setPRReviewResult itself,
    // so it should NOT be called here — orchestrator only broadcasts.
    expect(vi.mocked(setPRReviewResult)).not.toHaveBeenCalled();
    // Verdict must be routed to the coding session — not silently dropped
    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledWith(
      basePRRow.session_id,
      'ai-reviewer',
      expect.stringContaining('Review Feedback'),
      { headSha: basePRRow.head_sha },
    );
    const reviewComplete = messages.find(
      (m: any) => m.type === 'pr_review_complete',
    );
    expect(reviewComplete).toMatchObject({
      type: 'pr_review_complete',
      verdict: 'needs_changes',
    });
  });

  it('stores error verdict with dimensions: [] when executeReview catches an error', async () => {
    const sm = makeMockSessionManager();
    const rs = {
      reviewPR: vi.fn().mockRejectedValue(new Error('GitHub API unreachable')),
      sendReReview: vi.fn(),
    } as unknown as PRReviewService;

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setPRReviewResult)).toHaveBeenCalledOnce();
    const [, , resultJson] = vi.mocked(setPRReviewResult).mock.calls[0];
    const stored = JSON.parse(resultJson as string) as {
      verdict: string;
      dimensions: unknown;
    };
    expect(stored.verdict).toBe('error');
    expect(Array.isArray(stored.dimensions)).toBe(true);
  });

  it('catch block does NOT overwrite an already-persisted verdict with error', async () => {
    // Simulates the scenario where reviewPR threw after PRReviewService already
    // persisted the verdict — the orchestrator catch must not clobber it.
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      review_result: JSON.stringify({
        verdict: 'approved',
        summary: 'Pre-persisted.',
        dimensions: [],
      }),
    } as any);

    const sm = makeMockSessionManager();
    const rs = {
      reviewPR: vi
        .fn()
        .mockRejectedValue(new Error('unexpected post-persist error')),
      sendReReview: vi.fn(),
    } as unknown as PRReviewService;

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    // setPRReviewResult must NOT be called — the existing verdict is preserved
    expect(vi.mocked(setPRReviewResult)).not.toHaveBeenCalled();
  });
});

// ── Merge conflict dimension routing ─────────────────────────────────────────

describe('ReviewOrchestrator — merge conflict causes needs_changes', () => {
  it('routes feedback to coding session when all AI dims pass but conflict dim fails', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'needs_changes',
      dimensions: [
        {
          name: 'Title and description vs task Summary',
          passed: true,
          notes: 'ok',
        },
        { name: 'Diff vs Context spec', passed: true, notes: 'ok' },
        { name: 'Diff vs Acceptance Criteria', passed: true, notes: 'ok' },
        {
          name: 'Changed files vs Files/paths affected list',
          passed: true,
          notes: 'ok',
        },
        {
          name: 'Merge conflicts',
          passed: false,
          notes:
            'PR has merge conflicts with base branch. Rebase and resolve before re-review.',
        },
      ],
      summary: 'Merge conflicts detected.',
      reviewedAt: new Date().toISOString(),
    });

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    const [sessionId, , message] = vi.mocked(sm.enqueueFeedback).mock.calls[0];
    expect(sessionId).toBe('coding-session-id');
    expect(message).toContain('Merge conflicts');
  });
});

// ── Draft PR transition ───────────────────────────────────────────────────────
// Draft transition (markPRReady) is now handled inside PRReviewService.handleApprovedVerdict()
// which is called from reviewPR(). The orchestrator derives the draftTransitioned flag from
// the pre-review prRow to include draft: false in the broadcast when applicable.

describe('ReviewOrchestrator — draft PR transition on approved verdict', () => {
  it('broadcasts draft: false when approved verdict on a draft PR (transition delegated to PRReviewService)', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({ ...basePRRow, draft: 1 } as any);

    const sm = makeMockSessionManager();
    const gc = makeMockGitHubClient();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });

    new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    // markPRReady is no longer called by the orchestrator — it is handled by
    // PRReviewService.handleApprovedVerdict() inside reviewPR(). The orchestrator
    // reads the pre-review draft status and includes draft: false in the broadcast.
    expect(vi.mocked(gc.markPRReady)).not.toHaveBeenCalled();
    const reviewComplete = messages.find(
      (m: any) => m.type === 'pr_review_complete',
    );
    expect(reviewComplete).toMatchObject({
      type: 'pr_review_complete',
      verdict: 'approved',
      draft: false,
    });
  });

  it('does not include draft: false in broadcast when approved verdict on a non-draft PR', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({ ...basePRRow, draft: 0 } as any);

    const sm = makeMockSessionManager();
    const gc = makeMockGitHubClient();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });

    new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(gc.markPRReady)).not.toHaveBeenCalled();
    expect(vi.mocked(updatePRDraftStatus)).not.toHaveBeenCalled();
    // Non-draft: draft: false should not be in the broadcast
    expect((messages[0] as any).draft).toBeUndefined();
  });
});

// ── AC: Break 4 — auto findings routing on needs_changes ─────────────────────
// Required by task: Wire ReviewOrchestrator into server event flow
// Verifies that after a review with needs_changes, the orchestrator routes
// formatted findings to the originating coding session via sessionManager.send().

describe('Break 4 (AC) — auto findings routing: sessionManager.enqueueFeedback() called on needs_changes', () => {
  it('calls sessionManager.enqueueFeedback() with formatted findings when verdict is needs_changes', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'needs_changes',
      dimensions: [
        {
          name: 'Diff vs Acceptance Criteria',
          passed: false,
          notes: 'Unit tests missing.',
        },
      ],
      summary: 'Please add tests.',
      reviewedAt: new Date().toISOString(),
    });

    new ReviewOrchestrator(rs, sm as any, true);
    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    const [sessionId, , message] = vi.mocked(sm.enqueueFeedback).mock.calls[0];
    expect(sessionId).toBe('coding-session-id');
    expect(message).toContain('Review Feedback');
    expect(message).toContain('Unit tests missing.');
    expect(message).toContain('Please add tests.');
  });
});

// ── AC: Break 5 — re-review trigger on push ──────────────────────────────────
// Required by task: Wire ReviewOrchestrator into server event flow
// Verifies that push_detected increments review_iteration and sends re-review,
// and that the orchestrator escalates when the cap is exceeded.

describe('Break 5 (AC) — re-review trigger: re-review called on push_detected', () => {
  // 'calls reReviewPR on push_detected' test removed: push_detected is now wired
  // in server.ts, not ReviewOrchestrator. See PRReviewService.test.ts for reReviewPR coverage.

  it('emits review_escalated when review_iteration exceeds max_review_iterations', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      review_iteration: 3,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
    const escalated = messages.find((m: any) => m.type === 'review_escalated');
    expect(escalated).toBeDefined();
    expect(escalated).toMatchObject({
      type: 'review_escalated',
      prNumber: 1,
      repo: 'owner/repo',
    });
  });
});

// ── Notion status update on approved verdict ──────────────────────────────────
// Notion updateStatus is now delegated to PRReviewService.handleApprovedVerdict().
// The orchestrator no longer calls notionClient directly — see PRReviewService.test.ts.

describe('ReviewOrchestrator — Notion status update on approved verdict', () => {
  it('does NOT call notionClient.updateStatus directly when verdict is approved (delegated to PRReviewService)', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({ ...basePRRow, draft: 0 } as any);

    const sm = makeMockSessionManager();
    const nc = makeMockNotionClient();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'approved',
      dimensions: [],
      summary: 'All good.',
      reviewedAt: new Date().toISOString(),
    });

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    // The orchestrator no longer calls notionClient.updateStatus — this is now
    // handled inside PRReviewService.handleApprovedVerdict() called from reviewPR().
    expect(vi.mocked(nc.updateStatus)).not.toHaveBeenCalled();
  });

  it('does NOT call notionClient.updateStatus when verdict is not approved', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({ ...basePRRow, draft: 0 } as any);

    const sm = makeMockSessionManager();
    const nc = makeMockNotionClient();
    const rs = makeMockReviewService({
      prNumber: 1,
      repo: 'owner/repo',
      verdict: 'needs_changes',
      dimensions: [],
      summary: 'Please fix.',
      reviewedAt: new Date().toISOString(),
    });

    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(nc.updateStatus)).not.toHaveBeenCalled();
  });
});

// ── Autofix WS messages ───────────────────────────────────────────────────────

describe('ReviewOrchestrator — autofix WS messages', () => {
  it('emits autofix_started and autofix_complete before review when commands are configured', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({ success: true, summary: 'done' });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    const types = messages.map((m: any) => m.type as string);
    const autofixStartedIdx = types.indexOf('autofix_started');
    const autofixCompleteIdx = types.indexOf('autofix_complete');
    const reviewStartedIdx = types.indexOf('review_started');
    const prReviewCompleteIdx = types.indexOf('pr_review_complete');

    expect(autofixStartedIdx).toBeGreaterThanOrEqual(0);
    expect(autofixCompleteIdx).toBeGreaterThan(autofixStartedIdx);
    expect(reviewStartedIdx).toBeGreaterThan(autofixCompleteIdx);
    expect(prReviewCompleteIdx).toBeGreaterThan(reviewStartedIdx);
  });

  it('does NOT emit autofix_started when no autofix commands are configured', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(loadAutofixCommands).mockReturnValue([]);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(
      messages.find((m: any) => m.type === 'autofix_started'),
    ).toBeUndefined();
    expect(
      messages.find((m: any) => m.type === 'autofix_complete'),
    ).toBeUndefined();
  });

  it('emits review_started even when autofix is skipped (no commands)', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(loadAutofixCommands).mockReturnValue([]);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(
      messages.find((m: any) => m.type === 'review_started'),
    ).toBeDefined();
  });

  it('proceeds to review session even when autofix fails (fail open)', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: false,
      summary: 'lint failed',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledOnce();
  });

  it('autofix_complete carries success:false when runAutofix reports failure', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: false,
      summary: 'lint error',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    const completeMsg = messages.find(
      (m: any) => m.type === 'autofix_complete',
    ) as any;
    expect(completeMsg).toBeDefined();
    expect(completeMsg.success).toBe(false);
    expect(completeMsg.summary).toContain('lint error');
  });

  it('calls runAutofix on every executeReview invocation', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({ success: true, summary: 'done' });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    runtimeSettings.auto_review_concurrency = 2;
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', { ...baseJob, prNumber: 1 });
    sm.emit('pr_opened', { ...baseJob, prNumber: 2 });
    await new Promise((r) => setTimeout(r, 50));

    expect(vi.mocked(runAutofix)).toHaveBeenCalledTimes(2);
  });

  it("passes the PR's own base_branch to runAutofix, not the project's, for a two_tier PR", async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      base_branch: 'release/1.0',
    } as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({ success: true, summary: 'done' });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(runAutofix)).toHaveBeenCalledWith(
      '/fake/worktree',
      '/tmp',
      ['npm run lint'],
      expect.anything(),
      'release/1.0',
      expect.anything(),
      expect.any(Object),
    );
  });

  it("falls back to the project's base branch when the PR has no base_branch recorded", async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      base_branch: null,
    } as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({ success: true, summary: 'done' });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(runAutofix)).toHaveBeenCalledWith(
      '/fake/worktree',
      '/tmp',
      ['npm run lint'],
      expect.anything(),
      'dev',
      expect.anything(),
      expect.any(Object),
    );
  });

  it('calls sessionManager.addToRevertLock with touchedFiles after a successful autofix commit', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      commitSha: 'abc123',
      touchedFiles: ['src/foo.ts', 'CLAUDE.md'],
      summary: 'autofix committed abc123',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(sm.addToRevertLock)).toHaveBeenCalledWith(
      basePRRow.session_id,
      ['src/foo.ts', 'CLAUDE.md'],
    );
  });

  it('does NOT call sessionManager.addToRevertLock when autofix produces no commit', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      summary: 'autofix commands produced no diff',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(sm.addToRevertLock)).not.toHaveBeenCalled();
  });
});

// ── Autofix-only iteration suppression ───────────────────────────────────────
// AC: "Autofix-only iterations (where the coding session did not push) do not
// increment the iteration counter."
// Mechanism: executeReview() stores the autofix commit SHA after autofix pushes.
// The server.ts push_detected handler calls consumeAutofixSha() — if it matches,
// the push was autofix-only and the re-review (which would increment) is skipped.

describe('ReviewOrchestrator — consumeAutofixSha (autofix-only iteration detection)', () => {
  it('consumeAutofixSha returns false when no autofix commit was recorded', () => {
    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orchestrator = new ReviewOrchestrator(rs, sm as any, true);

    expect(orchestrator.consumeAutofixSha(1, 'owner/repo', 'any-sha')).toBe(
      false,
    );
  });

  it('consumeAutofixSha returns true after executeReview stores the autofix SHA', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      commitSha: 'autofix-sha-123',
      summary: '1 file changed',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orchestrator = new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    // Verify the SHA was registered in DB
    expect(vi.mocked(addAutofixSha)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'autofix-sha-123',
    );
    // DB mock returns true when asked for this SHA (consume once)
    vi.mocked(dbConsumeAutofixSha).mockReturnValueOnce(true);
    expect(
      orchestrator.consumeAutofixSha(1, 'owner/repo', 'autofix-sha-123'),
    ).toBe(true);
  });

  it('consumeAutofixSha returns false for a non-matching SHA', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      commitSha: 'autofix-sha-123',
      summary: '1 file changed',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orchestrator = new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(
      orchestrator.consumeAutofixSha(1, 'owner/repo', 'different-sha'),
    ).toBe(false);
  });

  it('consumeAutofixSha is consumed (returns false on second call)', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      commitSha: 'autofix-sha-abc',
      summary: 'done',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orchestrator = new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    // DB mock: first call returns true (row exists), second call returns false (already deleted)
    vi.mocked(dbConsumeAutofixSha)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);

    // First call consumes the entry
    expect(
      orchestrator.consumeAutofixSha(1, 'owner/repo', 'autofix-sha-abc'),
    ).toBe(true);
    // Second call returns false — the SHA was already consumed
    expect(
      orchestrator.consumeAutofixSha(1, 'owner/repo', 'autofix-sha-abc'),
    ).toBe(false);
  });

  it('does not store autofix SHA when autofix produces no commit', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    // No commitSha — autofix ran but produced no diff
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      summary: 'no diff',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orchestrator = new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(orchestrator.consumeAutofixSha(1, 'owner/repo', 'any-sha')).toBe(
      false,
    );
  });
});

// ── local_branch_submitted ────────────────────────────────────────────────────

const baseLocalBranchRow = {
  id: 10,
  project_id: 'proj-1',
  session_id: 'session-local-1',
  branch_name: 'feature/my-local-branch',
  base_branch: 'dev',
  status: 'open',
  review_result: null,
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z',
};

const baseSessionRow = {
  session_id: 'session-local-1',
  task_id: 'yaml:task-local-abc',
  task_url: null,
  project_context_url: null,
  project_id: 'proj-1',
  status: 'done',
  started_at: 1000,
  ended_at: null,
  pr_url: null,
  worktree_path: '/path/to/worktree',
  archived: 0,
  favorited: 0,
  session_type: 'standard',
  note: null,
  tags: null,
  total_input_tokens: 0,
  total_output_tokens: 0,
  task_name: null,
  metadata: null,
  review_result: null,
};

describe('ReviewOrchestrator — local_branch_submitted', () => {
  it('queues a review job when local_branch_submitted fires', async () => {
    vi.mocked(getLocalBranchBySession).mockReturnValue(
      baseLocalBranchRow as any,
    );
    vi.mocked(getSession).mockReturnValue(baseSessionRow as any);

    const rs = makeMockReviewService({
      prNumber: 10,
      repo: 'local/feature/my-local-branch',
      verdict: 'approved',
      dimensions: [],
      summary: 'LGTM',
      reviewedAt: new Date().toISOString(),
    });
    const sm = makeMockSessionManager();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('message', {
      type: 'local_branch_submitted',
      projectId: 'proj-1',
      sessionId: 'session-local-1',
      branchName: 'feature/my-local-branch',
      baseBranch: 'dev',
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledOnce();
    const [workItem] = vi.mocked(rs.reviewPR).mock.calls[0];
    expect(workItem).toMatchObject({
      type: 'local_branch',
      localBranchId: 10,
      branchName: 'feature/my-local-branch',
      baseBranch: 'dev',
    });
  });

  it('does not queue when local_branch_submitted fires but enabled === false', async () => {
    vi.mocked(getLocalBranchBySession).mockReturnValue(
      baseLocalBranchRow as any,
    );
    vi.mocked(getSession).mockReturnValue(baseSessionRow as any);

    const rs = makeMockReviewService();
    const sm = makeMockSessionManager();
    new ReviewOrchestrator(rs, sm as any, false);

    sm.emit('message', {
      type: 'local_branch_submitted',
      projectId: 'proj-1',
      sessionId: 'session-local-1',
      branchName: 'feature/my-local-branch',
      baseBranch: 'dev',
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
  });

  it('skips review when local_branch_submitted fires with no worktree_path', async () => {
    vi.mocked(getLocalBranchBySession).mockReturnValue(
      baseLocalBranchRow as any,
    );
    vi.mocked(getSession).mockReturnValue({
      ...baseSessionRow,
      worktree_path: null,
    } as any);

    const rs = makeMockReviewService();
    const sm = makeMockSessionManager();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('message', {
      type: 'local_branch_submitted',
      projectId: 'proj-1',
      sessionId: 'session-local-1',
      branchName: 'feature/my-local-branch',
      baseBranch: 'dev',
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
  });

  it('queues a review job when pr_opened fires (regression)', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const rs = makeMockReviewService();
    const sm = makeMockSessionManager();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledOnce();
    const [workItem] = vi.mocked(rs.reviewPR).mock.calls[0];
    expect(workItem).toMatchObject({
      type: 'pr',
      prNumber: 1,
      repo: 'owner/repo',
    });
    expect(vi.mocked(runVerifyAsGate)).not.toHaveBeenCalled();
  });
});

// ── Verify-as-gate for local-only projects ────────────────────────────────────

const verifyLocalBranchRow = {
  id: 5,
  project_id: 'proj-local',
  session_id: 'coding-session-local',
  branch_name: 'feature/my-task',
  base_branch: 'dev',
  status: 'open',
  review_result: null,
  pause_reason: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

const verifySessionRow = {
  session_id: 'coding-session-local',
  task_id: 'yaml:task-local',
  task_url: 'https://notion.so/task-local',
  project_context_url: 'https://notion.so/ctx-local',
  project_id: 'proj-local',
  status: 'done',
  started_at: 1000,
  ended_at: null,
  pr_url: null,
  worktree_path: '/repos/local/worktree',
  archived: 0,
  favorited: 0,
  session_type: 'standard',
  note: null,
  tags: null,
  total_input_tokens: 0,
  total_output_tokens: 0,
  task_name: null,
  metadata: null,
  review_result: null,
};

describe('ReviewOrchestrator — verify-as-gate: local-only, empty verify list', () => {
  it('proceeds to review when verify list is empty (no-op)', async () => {
    vi.mocked(getSession).mockReturnValue(verifySessionRow as any);
    vi.mocked(getLocalBranchBySession).mockReturnValue(
      verifyLocalBranchRow as any,
    );
    vi.mocked(loadOrchestratorConfig).mockReturnValue({
      verify: [],
      autofix: [],
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    vi.mocked(runVerifyAsGate).mockResolvedValue({ passed: true });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('message', {
      type: 'local_branch_submitted',
      projectId: 'proj-local',
      sessionId: 'coding-session-local',
      branchName: 'feature/my-task',
      baseBranch: 'dev',
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setLocalBranchPauseReason)).not.toHaveBeenCalled();
    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalled();
  });
});

describe('ReviewOrchestrator — verify-as-gate: local-only, all verify commands pass', () => {
  it('proceeds to review when all verify commands pass', async () => {
    vi.mocked(getSession).mockReturnValue(verifySessionRow as any);
    vi.mocked(getLocalBranchBySession).mockReturnValue(
      verifyLocalBranchRow as any,
    );
    vi.mocked(loadOrchestratorConfig).mockReturnValue({
      verify: ['npm run lint', 'npm test'],
      autofix: [],
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    vi.mocked(runVerifyAsGate).mockResolvedValue({ passed: true });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('message', {
      type: 'local_branch_submitted',
      projectId: 'proj-local',
      sessionId: 'coding-session-local',
      branchName: 'feature/my-task',
      baseBranch: 'dev',
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setLocalBranchPauseReason)).not.toHaveBeenCalled();
    expect(vi.mocked(runVerifyAsGate)).toHaveBeenCalledWith(
      expect.any(String),
      ['npm run lint', 'npm test'],
      undefined,
      expect.any(Object),
    );
    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalled();
  });
});

describe('ReviewOrchestrator — verify-as-gate: local-only, first verify command fails', () => {
  it('sets ci_failing pause on local_branches row and sends structured feedback', async () => {
    vi.mocked(getSession).mockReturnValue(verifySessionRow as any);
    vi.mocked(getLocalBranchBySession).mockReturnValue(
      verifyLocalBranchRow as any,
    );
    vi.mocked(loadOrchestratorConfig).mockReturnValue({
      verify: ['npm run lint'],
      autofix: [],
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    vi.mocked(runVerifyAsGate).mockResolvedValue({
      passed: false,
      failedCommand: 'npm run lint',
      truncatedOutput: 'error: lint failed on line 42',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('message', {
      type: 'local_branch_submitted',
      projectId: 'proj-local',
      sessionId: 'coding-session-local',
      branchName: 'feature/my-task',
      baseBranch: 'dev',
    });
    await new Promise((r) => setTimeout(r, 30));

    // Must set ci_failing pause on the local_branches row
    expect(vi.mocked(setLocalBranchPauseReason)).toHaveBeenCalledWith(
      5,
      'ci_failing',
    );

    // Must send structured CI failure feedback to coding session
    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    const [sessionId, , message] = vi.mocked(sm.enqueueFeedback).mock.calls[0];
    expect(sessionId).toBe('coding-session-local');
    expect(message).toContain('npm run lint');
    expect(message).toContain('error: lint failed on line 42');
    expect(message).toMatch(/investigate the failures and push a fix/i);

    // Must NOT spawn review
    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
  });

  it('skips review when local_branch row not found (onMessage guard)', async () => {
    vi.mocked(getSession).mockReturnValue(verifySessionRow as any);
    vi.mocked(getLocalBranchBySession).mockReturnValue(undefined);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('message', {
      type: 'local_branch_submitted',
      projectId: 'proj-local',
      sessionId: 'coding-session-local',
      branchName: 'feature/my-task',
      baseBranch: 'dev',
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setLocalBranchPauseReason)).not.toHaveBeenCalled();
    expect(vi.mocked(sm.send)).not.toHaveBeenCalled();
    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
  });
});

describe('ReviewOrchestrator — verify-as-gate: base-attributable filtering', () => {
  it('proceeds to review when every failing test in the structured report is a confirmed base-attributable break', async () => {
    vi.mocked(getSession).mockReturnValue(verifySessionRow as any);
    vi.mocked(getLocalBranchBySession).mockReturnValue(
      verifyLocalBranchRow as any,
    );
    vi.mocked(loadOrchestratorConfig).mockReturnValue({
      verify: ['pytest'],
      autofix: [],
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    const structuredResult = {
      format: 'junit-xml',
      suites: [],
      totals: { passed: 6686, failed: 4, skipped: 0, errors: 0 },
      durationMsTotal: 1000,
    };
    vi.mocked(runVerifyAsGate).mockResolvedValue({
      passed: false,
      failedCommand: 'pytest',
      truncatedOutput: '4 failed, 6686 passed',
      structuredResult,
    });
    vi.mocked(filterVerifyFailureByBaseHealth).mockResolvedValue({
      outcome: 'filtered_pass',
      passed: true,
      excludedTests: [
        { test_id: 't1', name: 'a' },
        { test_id: 't2', name: 'b' },
        { test_id: 't3', name: 'c' },
        { test_id: 't4', name: 'd' },
      ],
      flakyExcludedTests: [],
      remainingTests: [],
      baseRun: null,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('message', {
      type: 'local_branch_submitted',
      projectId: 'proj-local',
      sessionId: 'coding-session-local',
      branchName: 'feature/my-task',
      baseBranch: 'dev',
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setLocalBranchPauseReason)).toHaveBeenCalledWith(
      5,
      'base_attributable_test_excluded',
      expect.any(String),
    );
    expect(vi.mocked(sm.enqueueFeedback)).not.toHaveBeenCalled();
    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalled();
  });

  it('still blocks with only the non-base-attributable remainder when one failing test is not base-attributable', async () => {
    vi.mocked(getSession).mockReturnValue(verifySessionRow as any);
    vi.mocked(getLocalBranchBySession).mockReturnValue(
      verifyLocalBranchRow as any,
    );
    vi.mocked(loadOrchestratorConfig).mockReturnValue({
      verify: ['pytest'],
      autofix: [],
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    const structuredResult = {
      format: 'junit-xml',
      suites: [],
      totals: { passed: 10, failed: 2, skipped: 0, errors: 0 },
      durationMsTotal: 1000,
    };
    vi.mocked(runVerifyAsGate).mockResolvedValue({
      passed: false,
      failedCommand: 'pytest',
      truncatedOutput: '2 failed',
      structuredResult,
    });
    vi.mocked(filterVerifyFailureByBaseHealth).mockResolvedValue({
      outcome: 'filtered_partial',
      passed: false,
      excludedTests: [{ test_id: 't1', name: 'a' }],
      flakyExcludedTests: [],
      remainingTests: [{ test_id: 't2', name: 'b' }],
      baseRun: null,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('message', {
      type: 'local_branch_submitted',
      projectId: 'proj-local',
      sessionId: 'coding-session-local',
      branchName: 'feature/my-task',
      baseBranch: 'dev',
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setLocalBranchPauseReason)).toHaveBeenCalledWith(
      5,
      'ci_failing',
    );
    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    const [, , message] = vi.mocked(sm.enqueueFeedback).mock.calls[0];
    expect(message).toContain('digest');
    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
  });

  it('leaves verify failure unfiltered when the failing command produced no structured report', async () => {
    vi.mocked(getSession).mockReturnValue(verifySessionRow as any);
    vi.mocked(getLocalBranchBySession).mockReturnValue(
      verifyLocalBranchRow as any,
    );
    vi.mocked(loadOrchestratorConfig).mockReturnValue({
      verify: ['npm run lint'],
      autofix: [],
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    vi.mocked(runVerifyAsGate).mockResolvedValue({
      passed: false,
      failedCommand: 'npm run lint',
      truncatedOutput: 'error: lint failed on line 42',
      structuredResult: null,
    });
    vi.mocked(filterVerifyFailureByBaseHealth).mockResolvedValue(null);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('message', {
      type: 'local_branch_submitted',
      projectId: 'proj-local',
      sessionId: 'coding-session-local',
      branchName: 'feature/my-task',
      baseBranch: 'dev',
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setLocalBranchPauseReason)).toHaveBeenCalledWith(
      5,
      'ci_failing',
    );
    const [, , message] = vi.mocked(sm.enqueueFeedback).mock.calls[0];
    expect(message).toContain('npm run lint');
    expect(message).toContain('error: lint failed on line 42');
    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
  });
});

describe('ReviewOrchestrator — verify-as-gate: verify runs AFTER autofix (ordering check)', () => {
  it('calls runVerifyAsGate with the worktreePath from the submitted job', async () => {
    vi.mocked(getLocalBranchBySession).mockReturnValue(
      verifyLocalBranchRow as any,
    );
    vi.mocked(loadOrchestratorConfig).mockReturnValue({
      verify: ['npm run lint'],
      autofix: [],
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    vi.mocked(runVerifyAsGate).mockResolvedValue({ passed: true });
    vi.mocked(getSession).mockReturnValue({
      ...verifySessionRow,
      worktree_path: '/repos/local/worktree-42',
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('message', {
      type: 'local_branch_submitted',
      projectId: 'proj-local',
      sessionId: 'coding-session-local',
      branchName: 'feature/my-task',
      baseBranch: 'dev',
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(runVerifyAsGate)).toHaveBeenCalledWith(
      '/repos/local/worktree-42',
      expect.any(Array),
      undefined,
      expect.any(Object),
    );
  });
});

// ── verify-gate autofix-first path ───────────────────────────────────────────

describe('ReviewOrchestrator — verify-gate autofix-first', () => {
  const autofixVerifyLocalBranchRow = {
    id: 20,
    project_id: 'proj-local',
    session_id: 'coding-session-local',
    branch_name: 'feature/my-task',
    base_branch: 'dev',
    status: 'open',
    review_result: null,
    pause_reason: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };

  const autofixVerifySessionRow = {
    session_id: 'coding-session-local',
    task_id: 'yaml:task-local',
    task_url: null,
    project_context_url: null,
    project_id: 'proj-local',
    status: 'done',
    started_at: 1000,
    ended_at: null,
    pr_url: null,
    worktree_path: '/repos/local/worktree',
    archived: 0,
    favorited: 0,
    session_type: 'standard',
    note: null,
    tags: null,
    total_input_tokens: 0,
    total_output_tokens: 0,
    task_name: null,
    metadata: null,
    review_result: null,
  };

  function emitLocalBranch(sm: ReturnType<typeof makeMockSessionManager>) {
    sm.emit('message', {
      type: 'local_branch_submitted',
      projectId: 'proj-local',
      sessionId: 'coding-session-local',
      branchName: 'feature/my-task',
      baseBranch: 'dev',
    });
  }

  it('proceeds to AI review when autofix produces a commit and re-verify passes', async () => {
    vi.mocked(getSession).mockReturnValue(autofixVerifySessionRow as any);
    vi.mocked(getLocalBranchBySession).mockReturnValue(
      autofixVerifyLocalBranchRow as any,
    );
    vi.mocked(loadOrchestratorConfig).mockReturnValue({
      verify: ['npm run lint'],
      autofix: ['npm run format:write'],
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run format:write']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      commitSha: 'fix-sha-1',
      summary: 'formatted',
    });
    // First call: verify fails; second call (after autofix): passes
    vi.mocked(runVerifyAsGate)
      .mockResolvedValueOnce({
        passed: false,
        failedCommand: 'npm run lint',
        truncatedOutput: 'lint error',
      })
      .mockResolvedValueOnce({ passed: true });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    emitLocalBranch(sm);
    await new Promise((r) => setTimeout(r, 30));

    // Must NOT send CI failure feedback
    expect(vi.mocked(sm.send)).not.toHaveBeenCalled();
    expect(vi.mocked(setLocalBranchPauseReason)).not.toHaveBeenCalled();
    // Must proceed to review
    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledOnce();
    // Must write audit entry
    expect(vi.mocked(recordEvent)).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'autofix_for_ci_failure',
        actor_type: 'system',
        payload: expect.objectContaining({
          commit_sha: 'fix-sha-1',
          source: 'verify',
        }),
      }),
    );
  });

  it('sends original verify-failure feedback when autofix commits but re-verify still fails', async () => {
    vi.mocked(getSession).mockReturnValue(autofixVerifySessionRow as any);
    vi.mocked(getLocalBranchBySession).mockReturnValue(
      autofixVerifyLocalBranchRow as any,
    );
    vi.mocked(loadOrchestratorConfig).mockReturnValue({
      verify: ['npm run lint'],
      autofix: ['npm run format:write'],
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run format:write']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      commitSha: 'fix-sha-2',
      summary: 'formatted',
    });
    // Both verify calls fail
    vi.mocked(runVerifyAsGate).mockResolvedValue({
      passed: false,
      failedCommand: 'npm run lint',
      truncatedOutput: 'still failing',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    emitLocalBranch(sm);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setLocalBranchPauseReason)).toHaveBeenCalledWith(
      20,
      'ci_failing',
    );
    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    const [sessionId, , message] = vi.mocked(sm.enqueueFeedback).mock.calls[0];
    expect(sessionId).toBe('coding-session-local');
    expect(message).toContain('npm run lint');
    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
  });

  it('sends original verify-failure feedback when autofix produces no diff', async () => {
    vi.mocked(getSession).mockReturnValue(autofixVerifySessionRow as any);
    vi.mocked(getLocalBranchBySession).mockReturnValue(
      autofixVerifyLocalBranchRow as any,
    );
    vi.mocked(loadOrchestratorConfig).mockReturnValue({
      verify: ['npm run lint'],
      autofix: ['npm run format:write'],
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
    });
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run format:write']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      summary: 'no diff',
    });
    vi.mocked(runVerifyAsGate).mockResolvedValue({
      passed: false,
      failedCommand: 'npm run lint',
      truncatedOutput: 'lint error',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    emitLocalBranch(sm);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setLocalBranchPauseReason)).toHaveBeenCalledWith(
      20,
      'ci_failing',
    );
    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    const [, , message] = vi.mocked(sm.enqueueFeedback).mock.calls[0];
    expect(message).toContain('npm run lint');
    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
    expect(vi.mocked(recordEvent)).not.toHaveBeenCalled();
  });
});

// ── registerRevertSync / pendingSyncs mutex ───────────────────────────────────

describe('ReviewOrchestrator — registerRevertSync pendingSyncs mutex', () => {
  beforeEach(() => {
    vi.mocked(loadAutofixCommands).mockReturnValue([]);
    vi.mocked(runVerifyAsGate).mockResolvedValue({ passed: true });
    vi.mocked(getSession).mockReturnValue(undefined);
  });

  it('executeReview awaits a pending sync before calling reviewService.reviewPR', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      review_iteration: 0,
    } as any);

    const sm = makeMockSessionManager();
    const callOrder: string[] = [];

    let resolveSyncPromise!: () => void;
    const syncPromise = new Promise<void>((r) => {
      resolveSyncPromise = r;
    });

    const rs: PRReviewService = {
      reviewPR: vi.fn().mockImplementation(async () => {
        callOrder.push('reviewPR');
        return {
          prNumber: 1,
          repo: 'owner/repo',
          verdict: 'approved',
          dimensions: [],
          summary: 'ok',
          reviewedAt: new Date().toISOString(),
        };
      }),
    } as unknown as PRReviewService;

    const orch = new ReviewOrchestrator(rs, sm as any, true);

    // Register a slow sync for this PR before opening the review
    orch.registerRevertSync(1, 'owner/repo', syncPromise);
    callOrder.push('syncRegistered');

    // Open the review — executeReview should block on the sync
    sm.emit('pr_opened', baseJob);

    // Give drain() time to start executeReview (but syncPromise is not resolved)
    await new Promise((r) => setTimeout(r, 30));
    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();

    // Now resolve the sync
    callOrder.push('syncResolved');
    resolveSyncPromise();

    // Give executeReview time to proceed past the await
    await new Promise((r) => setTimeout(r, 30));
    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledOnce();

    expect(callOrder.indexOf('syncResolved')).toBeLessThan(
      callOrder.indexOf('reviewPR'),
    );
  });

  it('listens for revert_sync_registered event from SessionManager and stores the sync', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      review_iteration: 0,
    } as any);

    const sm = makeMockSessionManager();

    let syncResolved = false;
    let resolveSyncPromise!: () => void;
    const syncPromise = new Promise<void>((r) => {
      resolveSyncPromise = r;
    }).then(() => {
      syncResolved = true;
    });

    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    // Simulate what SessionManager.registerRevertSync emits
    sm.emit('revert_sync_registered', {
      prNumber: 1,
      repo: 'owner/repo',
      syncPromise,
    });

    // Open the review
    sm.emit('pr_opened', baseJob);

    // Sync not yet resolved — review should not have started
    await new Promise((r) => setTimeout(r, 30));
    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
    expect(syncResolved).toBe(false);

    // Resolve the sync
    resolveSyncPromise();
    await new Promise((r) => setTimeout(r, 30));

    expect(syncResolved).toBe(true);
    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledOnce();
  });

  it('does not block a second review after the sync has been consumed', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      review_iteration: 0,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    // Register a sync that is already resolved
    orch.registerRevertSync(1, 'owner/repo', Promise.resolve());

    // First review — consumes the sync
    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));
    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledTimes(1);

    vi.mocked(rs.reviewPR as ReturnType<typeof vi.fn>).mockClear();
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      review_iteration: 0,
    } as any);

    // Second review — no pending sync; should proceed immediately
    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));
    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledTimes(1);
  });
});

// ── Autofix → file pollution check wiring ────────────────────────────────────

describe('ReviewOrchestrator — file pollution check after autofix', () => {
  beforeEach(() => {
    vi.mocked(runVerifyAsGate).mockResolvedValue({ passed: true });
    vi.mocked(getSession).mockReturnValue(undefined);
  });

  function makeGitHubClient(): GitHubClient {
    return {
      markPRReady: vi.fn().mockResolvedValue(undefined),
      fetchPR: vi.fn().mockResolvedValue({ ...baseFreshPR }),
    } as unknown as GitHubClient;
  }

  it('invokes runFilePollutionCheck after autofix produces a commitSha', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run format:write']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      commitSha: 'autofix-sha-abc',
      touchedFiles: ['src/foo.ts', 'CLAUDE.md'],
      summary: 'formatted',
    });

    const sm = makeMockSessionManager();
    const gc = makeGitHubClient();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true, gc);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 50));

    expect(vi.mocked(runFilePollutionCheck)).toHaveBeenCalledOnce();
    expect(vi.mocked(runFilePollutionCheck)).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: 'owner/repo',
        prNumber: 1,
        baseBranch: 'dev',
        worktreePath: '/fake/worktree',
      }),
    );
  });

  it('does NOT invoke runFilePollutionCheck when autofix produces no commit', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run format:write']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      summary: 'no diff',
      // no commitSha
    });

    const sm = makeMockSessionManager();
    const gc = makeGitHubClient();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true, gc);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 50));

    expect(vi.mocked(runFilePollutionCheck)).not.toHaveBeenCalled();
  });

  it('proceeds to reviewPR even when runFilePollutionCheck finds no banned files', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run format:write']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      commitSha: 'autofix-sha-clean',
      touchedFiles: ['src/foo.ts'],
      summary: 'formatted',
    });
    vi.mocked(runFilePollutionCheck).mockResolvedValue({
      headSha: 'autofix-sha-clean',
      revertCommitSha: null, // no banned files
    });

    const sm = makeMockSessionManager();
    const gc = makeGitHubClient();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true, gc);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 50));

    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledOnce();
  });

  it('calls runFilePollutionCheck before reviewPR (ordering)', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run format:write']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      commitSha: 'autofix-sha-order',
      summary: 'formatted',
    });

    const callOrder: string[] = [];
    vi.mocked(runFilePollutionCheck).mockImplementation(async () => {
      callOrder.push('pollutionCheck');
      return { headSha: null, revertCommitSha: null };
    });

    const sm = makeMockSessionManager();
    const gc = makeGitHubClient();
    const rs: PRReviewService = {
      reviewPR: vi.fn().mockImplementation(async () => {
        callOrder.push('reviewPR');
        return {
          prNumber: 1,
          repo: 'owner/repo',
          verdict: 'approved',
          dimensions: [],
          summary: 'ok',
          reviewedAt: new Date().toISOString(),
        };
      }),
    } as unknown as PRReviewService;
    new ReviewOrchestrator(rs, sm as any, true, gc);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 50));

    expect(callOrder.indexOf('pollutionCheck')).toBeLessThan(
      callOrder.indexOf('reviewPR'),
    );
  });

  it('does NOT invoke runFilePollutionCheck when no GitHub client is configured', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run format:write']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      commitSha: 'autofix-sha-nogithub',
      summary: 'formatted',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    // No GitHub client passed
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 50));

    expect(vi.mocked(runFilePollutionCheck)).not.toHaveBeenCalled();
  });

  it('calls sessionManager.addToRevertLock when pollution check reverts files', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run format:write']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      commitSha: 'autofix-sha-revert',
      summary: 'formatted',
    });
    vi.mocked(runFilePollutionCheck).mockImplementation(async (opts) => {
      opts.onReverted?.(['CLAUDE.md']);
      return { headSha: 'autofix-sha-revert', revertCommitSha: 'revert-sha-1' };
    });

    const sm = makeMockSessionManager();
    const gc = makeGitHubClient();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true, gc);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 50));

    expect(vi.mocked(sm.addToRevertLock)).toHaveBeenCalledWith(
      basePRRow.session_id,
      ['CLAUDE.md'],
    );
  });
});

// ── runAutofixPipeline (shared helper) ───────────────────────────────────────
// AC: The extracted helper is invoked by both executeReview and server.ts
// push_detected. These tests exercise the helper directly so its contract is
// independently verified.

describe('ReviewOrchestrator — runAutofixPipeline helper', () => {
  function makeGitHubClient() {
    return {
      markPRReady: vi.fn().mockResolvedValue(undefined),
      fetchPR: vi.fn().mockResolvedValue({ ...baseFreshPR }),
    } as unknown as GitHubClient;
  }

  it('emits autofix_started and autofix_complete in order when commands are configured', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({ success: true, summary: 'done' });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    await orch.runAutofixPipeline(1, 'owner/repo', 'task-xyz');

    const types = messages.map((m: any) => m.type as string);
    const startIdx = types.indexOf('autofix_started');
    const completeIdx = types.indexOf('autofix_complete');
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(completeIdx).toBeGreaterThan(startIdx);
  });

  it('reports isReviewInFlight true while runAutofixPipeline is executing, false once it settles', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    let sawInFlight = false;
    vi.mocked(runAutofix).mockImplementationOnce(async () => {
      sawInFlight = orch.isReviewInFlight(1, 'owner/repo');
      return { success: true, summary: 'done' };
    });

    expect(orch.isReviewInFlight(1, 'owner/repo')).toBe(false);

    await orch.runAutofixPipeline(1, 'owner/repo', 'task-xyz');

    expect(sawInFlight).toBe(true);
    expect(orch.isReviewInFlight(1, 'owner/repo')).toBe(false);
  });

  it('does nothing when no autofix commands are configured', async () => {
    vi.mocked(loadAutofixCommands).mockReturnValue([]);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    await orch.runAutofixPipeline(1, 'owner/repo', null);

    expect(messages).toHaveLength(0);
    expect(vi.mocked(runAutofix)).not.toHaveBeenCalled();
  });

  it('does nothing when no project is found for the repo', async () => {
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    // 'unknown/repo' returns undefined from getProjectByGithubRepo mock
    await orch.runAutofixPipeline(1, 'unknown/repo', null);

    expect(messages).toHaveLength(0);
    expect(vi.mocked(runAutofix)).not.toHaveBeenCalled();
  });

  it('calls runFilePollutionCheck after autofix commits (ordering)', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run format:write']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      commitSha: 'autofix-sha-direct',
      summary: 'formatted',
    });

    const callOrder: string[] = [];
    vi.mocked(runFilePollutionCheck).mockImplementation(async () => {
      callOrder.push('pollutionCheck');
      return { headSha: null, revertCommitSha: null };
    });

    const sm = makeMockSessionManager();
    const gc = makeGitHubClient();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true, gc);

    await orch.runAutofixPipeline(1, 'owner/repo', 'task-direct');

    expect(vi.mocked(runAutofix)).toHaveBeenCalledOnce();
    expect(callOrder).toContain('pollutionCheck');
  });

  it('registers autofix commit SHA via addAutofixSha so consumeAutofixSha can match it', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      commitSha: 'pipeline-sha-42',
      summary: 'done',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    await orch.runAutofixPipeline(1, 'owner/repo', null);

    expect(vi.mocked(addAutofixSha)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'pipeline-sha-42',
    );

    // consumeAutofixSha delegates to DB — simulate a match
    vi.mocked(dbConsumeAutofixSha).mockReturnValue(true);
    expect(orch.consumeAutofixSha(1, 'owner/repo', 'pipeline-sha-42')).toBe(
      true,
    );
    expect(vi.mocked(dbConsumeAutofixSha)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'pipeline-sha-42',
    );
  });

  it('registers revert commit SHA from runFilePollutionCheck via addAutofixSha', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      commitSha: 'autofix-sha-abc',
      summary: 'done',
    });
    vi.mocked(runFilePollutionCheck).mockResolvedValue({
      headSha: 'autofix-sha-abc',
      revertCommitSha: 'revert-sha-xyz',
    });

    const mockGithub = makeMockGitHubClient();
    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true, mockGithub);

    await orch.runAutofixPipeline(1, 'owner/repo', null);

    expect(vi.mocked(addAutofixSha)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'autofix-sha-abc',
    );
    expect(vi.mocked(addAutofixSha)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'revert-sha-xyz',
    );
  });

  it('consumeAutofixSha returns true for revert SHA registered by runFilePollutionCheck', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      commitSha: 'autofix-sha-abc',
      summary: 'done',
    });
    vi.mocked(runFilePollutionCheck).mockResolvedValue({
      headSha: 'autofix-sha-abc',
      revertCommitSha: 'revert-sha-xyz',
    });

    const mockGithub = makeMockGitHubClient();
    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true, mockGithub);

    await orch.runAutofixPipeline(1, 'owner/repo', null);

    // Simulate DB having the revert SHA registered
    vi.mocked(dbConsumeAutofixSha).mockReturnValueOnce(true);
    expect(orch.consumeAutofixSha(1, 'owner/repo', 'revert-sha-xyz')).toBe(
      true,
    );
  });

  it('consumeAutofixSha reads from DB — a fresh instance (simulating restart) still returns true for a registered SHA', () => {
    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();

    // Simulate SHA registered in DB before the restart
    vi.mocked(dbConsumeAutofixSha).mockReturnValueOnce(true);

    // Fresh ReviewOrchestrator instance (no in-memory state from previous instance)
    const freshOrch = new ReviewOrchestrator(rs, sm as any, true);

    expect(
      freshOrch.consumeAutofixSha(1, 'owner/repo', 'pre-restart-sha'),
    ).toBe(true);
    expect(vi.mocked(dbConsumeAutofixSha)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'pre-restart-sha',
    );
  });

  it('fails open — proceeds with autofix_complete(success:false) when runAutofix throws', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockRejectedValue(new Error('disk full'));

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    await orch.runAutofixPipeline(1, 'owner/repo', null);

    const complete = messages.find(
      (m: any) => m.type === 'autofix_complete',
    ) as any;
    expect(complete).toBeDefined();
    expect(complete.success).toBe(false);
    expect(complete.summary).toContain('disk full');
  });
});

// ── executeReview: gate failure short-circuits ────────────────────────────────

describe('ReviewOrchestrator — executeReview gate failures', () => {
  it('verify failure: no reviewPR call; sendOrResume called with CI failure payload', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue([]);
    vi.mocked(runVerifyAsGate).mockResolvedValue({
      passed: false,
      failedCommand: 'npm test',
      truncatedOutput: 'FAIL src/foo.test.ts',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, 1, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
    expect(vi.mocked(sm.sendOrResume)).toHaveBeenCalledWith(
      basePRRow.session_id,
      expect.stringContaining('verify gate'),
    );
  });

  it('verify failure: persists verify_failed verdict before routing', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue([]);
    vi.mocked(runVerifyAsGate).mockResolvedValue({
      passed: false,
      failedCommand: 'npm run build',
      truncatedOutput: 'tsc error',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, 1, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setPRReviewResult)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      expect.stringContaining('"verify_failed"'),
    );
  });

  it('verify failure: broadcasts pipeline_stage_failed with stage=verify', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue([]);
    vi.mocked(runVerifyAsGate).mockResolvedValue({
      passed: false,
      failedCommand: 'npm run build',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, 1, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    const blocked = messages.find(
      (m: any) => m.type === 'pipeline_stage_failed',
    );
    expect(blocked).toMatchObject({
      type: 'pipeline_stage_failed',
      prNumber: 1,
      repo: 'owner/repo',
      stage: 'verify',
    });
  });

  it('verify failure: does not increment review_iteration', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue([]);
    vi.mocked(runVerifyAsGate).mockResolvedValue({
      passed: false,
      failedCommand: 'npm run build',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, 1, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    const { incrementReviewIteration } = await import('../db/queries');
    expect(vi.mocked(incrementReviewIteration)).not.toHaveBeenCalled();
  });

  it('autofix failure: no reviewPR call; sendOrResume called with autofix failure message', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: false,
      summary: 'git commit failed (exit 1)',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, 1, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
    expect(vi.mocked(sm.sendOrResume)).toHaveBeenCalledWith(
      basePRRow.session_id,
      expect.stringContaining('Autofix Gate Failure'),
    );
  });

  it('autofix failure: persists autofix_failed verdict before routing', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: false,
      summary: 'ruff check failed',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, 1, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setPRReviewResult)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      expect.stringContaining('"autofix_failed"'),
    );
  });

  it('autofix failure: broadcasts pipeline_stage_failed with stage=autofix', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: false,
      summary: 'ruff check failed',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, 1, true);

    const messages: object[] = [];
    sm.on('message', (msg: object) => messages.push(msg));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    const blocked = messages.find(
      (m: any) => m.type === 'pipeline_stage_failed',
    );
    expect(blocked).toMatchObject({
      type: 'pipeline_stage_failed',
      prNumber: 1,
      repo: 'owner/repo',
      stage: 'autofix',
    });
  });

  it('autofix failure: does not increment review_iteration', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: false,
      summary: 'ruff check failed',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, 1, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    const { incrementReviewIteration } = await import('../db/queries');
    expect(vi.mocked(incrementReviewIteration)).not.toHaveBeenCalled();
  });

  it('both gates pass: review session spawns as before', async () => {
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    // autofix succeeds
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      summary: 'clean',
    });
    // verify passes
    vi.mocked(runVerifyAsGate).mockResolvedValue({ passed: true });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, 1, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledOnce();
  });
});

// ── reviewLocalBranch: sendOrResume + verdict_routing_failed ─────────────────

describe('ReviewOrchestrator — reviewLocalBranch: sendOrResume + audit logging', () => {
  const localBranchRow = {
    id: 30,
    project_id: 'proj-local',
    session_id: 'coding-session-local',
    branch_name: 'feature/audit-test',
    base_branch: 'dev',
    status: 'open',
    review_result: null,
    pause_reason: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };

  const localSessionRow = {
    session_id: 'coding-session-local',
    task_id: 'yaml:task-local',
    task_url: null,
    project_context_url: null,
    project_id: 'proj-local',
    status: 'done',
    started_at: 1000,
    ended_at: null,
    pr_url: null,
    worktree_path: '/repos/local/worktree',
    archived: 0,
    favorited: 0,
    session_type: 'standard',
    note: null,
    tags: null,
    total_input_tokens: 0,
    total_output_tokens: 0,
    task_name: null,
    metadata: null,
    review_result: null,
  };

  function emitLocalBranch(sm: ReturnType<typeof makeMockSessionManager>) {
    sm.emit('message', {
      type: 'local_branch_submitted',
      projectId: 'proj-local',
      sessionId: 'coding-session-local',
      branchName: 'feature/audit-test',
      baseBranch: 'dev',
    });
  }

  it('calls sendOrResume with session id and feedback when verdict is needs_changes', async () => {
    vi.mocked(getLocalBranchBySession).mockReturnValue(localBranchRow as any);
    vi.mocked(getSession).mockReturnValue(localSessionRow as any);
    vi.mocked(runVerifyAsGate).mockResolvedValue({ passed: true });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 30,
      repo: 'local/feature/audit-test',
      verdict: 'needs_changes',
      dimensions: [
        {
          name: 'Diff vs Context spec',
          passed: false,
          notes: 'Missing implementation.',
        },
      ],
      summary: 'Needs work.',
      reviewedAt: new Date().toISOString(),
    });
    new ReviewOrchestrator(rs, sm as any, true);

    emitLocalBranch(sm);
    await new Promise((r) => setTimeout(r, 30));

    // Local-branch feedback delivery goes through the standalone
    // enqueueFeedbackItem (db/queries), not sm.sendOrResume — see
    // ReviewOrchestrator.ts's reviewLocalBranch needs_changes handling.
    expect(vi.mocked(enqueueFeedbackItem)).toHaveBeenCalledOnce();
    const [sessionId, source, message] =
      vi.mocked(enqueueFeedbackItem).mock.calls[0];
    expect(sessionId).toBe('coding-session-local');
    expect(source).toBe('ai-reviewer');
    expect(message).toContain('Review Feedback');
    expect(message).toContain('Missing implementation.');
  });

  it('floor-only needs_changes sets the floor pause on the local branch and still enqueues feedback with a sign-off line', async () => {
    vi.mocked(getLocalBranchBySession).mockReturnValue(localBranchRow as any);
    vi.mocked(getSession).mockReturnValue(localSessionRow as any);
    vi.mocked(runVerifyAsGate).mockResolvedValue({ passed: true });

    const floorReason =
      'Baseline escalation floor: diff touches auth path(s): src/auth.ts';
    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 30,
      repo: 'local/feature/audit-test',
      verdict: 'needs_changes',
      dimensions: [
        { name: 'Diff vs Context spec', passed: false, notes: 'Missing.' },
      ],
      summary: 'Needs work.',
      reviewedAt: new Date().toISOString(),
      escalate: true,
      escalationReason: floorReason,
      baselineEscalationFloor: true,
      escalatedBeforeFloor: false,
    });
    new ReviewOrchestrator(rs, sm as any, true);

    emitLocalBranch(sm);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setLocalBranchPauseReason)).toHaveBeenCalledWith(
      localBranchRow.id,
      'baseline_escalation_floor',
      floorReason,
    );
    expect(vi.mocked(enqueueFeedbackItem)).toHaveBeenCalledOnce();
    const [sessionId, , message] = vi.mocked(enqueueFeedbackItem).mock.calls[0];
    expect(sessionId).toBe('coding-session-local');
    expect(message).toContain('Missing.');
    expect(message).toContain('auth');
    expect(message).toContain('operator sign-off');
  });

  it('review_rules-escalated needs_changes sets the local pause and enqueues feedback with the hold line', async () => {
    vi.mocked(getLocalBranchBySession).mockReturnValue(localBranchRow as any);
    vi.mocked(getSession).mockReturnValue(localSessionRow as any);
    vi.mocked(runVerifyAsGate).mockResolvedValue({ passed: true });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 30,
      repo: 'local/feature/audit-test',
      verdict: 'needs_changes',
      dimensions: [
        { name: 'Diff vs Context spec', passed: false, notes: 'Missing.' },
      ],
      summary: 'Needs work.',
      reviewedAt: new Date().toISOString(),
      escalate: true,
      escalationReason: 'Operator must decide OQ7.',
    });
    new ReviewOrchestrator(rs, sm as any, true);

    emitLocalBranch(sm);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setLocalBranchPauseReason)).toHaveBeenCalledWith(
      localBranchRow.id,
      'review_rules_escalation',
    );
    expect(vi.mocked(enqueueFeedbackItem)).toHaveBeenCalledOnce();
    const [, , message] = vi.mocked(enqueueFeedbackItem).mock.calls[0];
    expect(message).toContain('Missing.');
    expect(message).toContain('escalated to the operator');
    expect(message).toContain('Operator must decide OQ7.');
  });

  it('does not record verdict_routing_failed when sendOrResume resolves in local branch path', async () => {
    vi.mocked(getLocalBranchBySession).mockReturnValue(localBranchRow as any);
    vi.mocked(getSession).mockReturnValue(localSessionRow as any);
    vi.mocked(runVerifyAsGate).mockResolvedValue({ passed: true });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService({
      prNumber: 30,
      repo: 'local/feature/audit-test',
      verdict: 'needs_changes',
      dimensions: [
        { name: 'Diff vs Context spec', passed: false, notes: 'ok' },
      ],
      summary: 'Needs work.',
      reviewedAt: new Date().toISOString(),
    });
    new ReviewOrchestrator(rs, sm as any, true);

    emitLocalBranch(sm);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(enqueueFeedbackItem)).toHaveBeenCalledOnce();
    expect(vi.mocked(recordEvent)).not.toHaveBeenCalledWith(
      expect.objectContaining({ event_type: 'verdict_routing_failed' }),
    );
  });

  it('exception from sendOrResume does not bubble out of reviewLocalBranch', async () => {
    vi.mocked(getLocalBranchBySession).mockReturnValue(localBranchRow as any);
    vi.mocked(getSession).mockReturnValue(localSessionRow as any);
    vi.mocked(runVerifyAsGate).mockResolvedValue({ passed: true });

    const sm = makeMockSessionManager();
    vi.mocked(sm.sendOrResume).mockRejectedValue(
      new Error('fatal spawn error'),
    );

    const rs = makeMockReviewService({
      prNumber: 30,
      repo: 'local/feature/audit-test',
      verdict: 'needs_changes',
      dimensions: [],
      summary: 'Needs work.',
      reviewedAt: new Date().toISOString(),
    });
    new ReviewOrchestrator(rs, sm as any, true);

    // Should not throw — errors are caught internally
    await expect(
      new Promise<void>((resolve) => {
        emitLocalBranch(sm);
        setTimeout(resolve, 30);
      }),
    ).resolves.toBeUndefined();
  });
});

// ── Concurrent drain pool ─────────────────────────────────────────────────────

describe('ReviewOrchestrator — concurrent drain pool', () => {
  beforeEach(() => {
    vi.mocked(loadAutofixCommands).mockReturnValue([]);
    vi.mocked(runVerifyAsGate).mockResolvedValue({ passed: true });
    vi.mocked(getSession).mockReturnValue(undefined);
  });

  it('dispatches two independent PRs concurrently when maxConcurrency=2', async () => {
    const started: number[] = [];
    let resolveFirst!: () => void;
    const firstDone = new Promise<void>((r) => {
      resolveFirst = r;
    });

    const rs = {
      reviewPR: vi
        .fn()
        .mockImplementationOnce(async () => {
          started.push(1);
          await firstDone;
          return {
            prNumber: 1,
            repo: 'owner/repo',
            verdict: 'approved',
            dimensions: [],
            summary: 'ok',
            reviewedAt: '',
          };
        })
        .mockImplementationOnce(async () => {
          started.push(2);
          return {
            prNumber: 2,
            repo: 'owner/repo',
            verdict: 'approved',
            dimensions: [],
            summary: 'ok',
            reviewedAt: '',
          };
        }),
      sendReReview: vi.fn(),
      reReviewPR: vi.fn(),
    } as unknown as PRReviewService;

    const sm = makeMockSessionManager();
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    runtimeSettings.auto_review_concurrency = 2;
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', { ...baseJob, prNumber: 1 });
    sm.emit('pr_opened', { ...baseJob, prNumber: 2 });

    // Both reviews should start without waiting for the first to finish
    await new Promise((r) => setTimeout(r, 30));
    expect(started).toEqual([1, 2]);

    resolveFirst();
    await new Promise((r) => setTimeout(r, 10));
  });

  it('a slow review for one PR does not stall an independent PR review', async () => {
    const started: number[] = [];
    let resolveFirst!: () => void;
    const firstDone = new Promise<void>((r) => {
      resolveFirst = r;
    });

    const rs = {
      reviewPR: vi
        .fn()
        .mockImplementationOnce(async () => {
          started.push(1);
          await firstDone; // blocks indefinitely until we release
          return {
            prNumber: 1,
            repo: 'owner/repo',
            verdict: 'approved',
            dimensions: [],
            summary: 'ok',
            reviewedAt: '',
          };
        })
        .mockImplementationOnce(async () => {
          started.push(2);
          return {
            prNumber: 2,
            repo: 'owner/repo',
            verdict: 'approved',
            dimensions: [],
            summary: 'ok',
            reviewedAt: '',
          };
        }),
      sendReReview: vi.fn(),
      reReviewPR: vi.fn(),
    } as unknown as PRReviewService;

    const sm = makeMockSessionManager();
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    runtimeSettings.auto_review_concurrency = 20;
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', { ...baseJob, prNumber: 1 });
    sm.emit('pr_opened', { ...baseJob, prNumber: 2 });

    // PR 2 should complete even though PR 1 is stuck
    await new Promise((r) => setTimeout(r, 30));
    expect(started).toContain(2);

    resolveFirst();
    await new Promise((r) => setTimeout(r, 10));
  });

  it('per-PR serialization: two jobs for the same PR do not run concurrently', async () => {
    const started: string[] = [];
    let resolveFirst!: () => void;
    const firstDone = new Promise<void>((r) => {
      resolveFirst = r;
    });

    const rs = {
      reviewPR: vi
        .fn()
        .mockImplementationOnce(async () => {
          started.push('first');
          await firstDone;
          return {
            prNumber: 1,
            repo: 'owner/repo',
            verdict: 'approved',
            dimensions: [],
            summary: 'ok',
            reviewedAt: '',
          };
        })
        .mockImplementationOnce(async () => {
          started.push('second');
          return {
            prNumber: 1,
            repo: 'owner/repo',
            verdict: 'approved',
            dimensions: [],
            summary: 'ok',
            reviewedAt: '',
          };
        }),
      sendReReview: vi.fn(),
      reReviewPR: vi.fn(),
    } as unknown as PRReviewService;

    const sm = makeMockSessionManager();
    // Two genuinely distinct pushes (different head SHAs) for the same PR —
    // the admission gate only coalesces same-PR/same-head duplicates, so
    // these two must both queue and then serialize via prKey blocking.
    vi.mocked(getPRByNumber)
      .mockReturnValueOnce({ ...basePRRow, head_sha: 'sha-abc' } as any)
      .mockReturnValueOnce({ ...basePRRow, head_sha: 'sha-def' } as any);
    runtimeSettings.auto_review_concurrency = 20;
    new ReviewOrchestrator(rs, sm as any, true);

    // Queue two jobs for the SAME PR. headSha must be forced back to
    // undefined here rather than inherited from the shared `baseJob`
    // fixture: admitJob() mutates job.headSha in place once resolved (so
    // the queue/in-flight bookkeeping has it to compare against), and many
    // other tests in this file emit `baseJob` directly (by reference, not
    // spread) — so by the time this test runs, baseJob.headSha may already
    // be permanently set to a stale value from an earlier test. Left as
    // inherited, both jobs would resolve to the same already-mutated
    // headSha instead of the two distinct ones getPRByNumber is mocked to
    // return below, making admitJob's same-head dedup treat job 2 as a
    // duplicate of job 1 and silently drop it before it ever reaches the
    // queue.
    sm.emit('pr_opened', { ...baseJob, prNumber: 1, headSha: undefined });
    sm.emit('pr_opened', { ...baseJob, prNumber: 1, headSha: undefined });

    // Only the first should be running; the second is blocked
    await new Promise((r) => setTimeout(r, 30));
    expect(started).toEqual(['first']);

    // Release the first; the second should now start
    resolveFirst();
    await new Promise((r) => setTimeout(r, 30));
    expect(started).toEqual(['first', 'second']);
  });

  it('coalesces two onPrOpened calls for the same PR and head within one drain cycle', async () => {
    const started: number[] = [];
    let resolveFirst!: () => void;
    const firstDone = new Promise<void>((r) => {
      resolveFirst = r;
    });

    const rs = {
      reviewPR: vi.fn().mockImplementationOnce(async () => {
        started.push(1);
        await firstDone;
        return {
          prNumber: 1,
          repo: 'owner/repo',
          verdict: 'approved',
          dimensions: [],
          summary: 'ok',
          reviewedAt: '',
        };
      }),
      sendReReview: vi.fn(),
      reReviewPR: vi.fn(),
    } as unknown as PRReviewService;

    const sm = makeMockSessionManager();
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    runtimeSettings.auto_review_concurrency = 20;
    new ReviewOrchestrator(rs, sm as any, true);

    // Two pr_opened calls for the same PR and the same head SHA, emitted
    // before drain() has a chance to run (synchronous back-to-back emits) —
    // simulates SessionManager forwarding pr_opened multiple times for a
    // resumed session that re-detects the same PR.
    sm.emit('pr_opened', { ...baseJob, prNumber: 1 });
    sm.emit('pr_opened', { ...baseJob, prNumber: 1 });

    await new Promise((r) => setTimeout(r, 30));

    // Only one review ever ran — the duplicate was coalesced, not queued.
    expect(started).toEqual([1]);
    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recordEvent)).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'review_job_coalesced',
        payload: expect.objectContaining({
          pr_number: 1,
          repo: 'owner/repo',
          reason: 'already_queued',
        }),
      }),
    );

    resolveFirst();
    await new Promise((r) => setTimeout(r, 10));
  });

  it('runtimeSettings.auto_review_concurrency=N runs exactly N jobs concurrently', async () => {
    const started: number[] = [];
    const resolvers: Array<() => void> = [];
    const blockers = [0, 1, 2].map(
      (i) =>
        new Promise<void>((resolve) => {
          resolvers[i] = resolve;
        }),
    );

    const rs = {
      reviewPR: vi
        .fn()
        .mockImplementationOnce(async () => {
          started.push(1);
          await blockers[0];
          return {
            prNumber: 1,
            repo: 'owner/repo',
            verdict: 'approved',
            dimensions: [],
            summary: 'ok',
            reviewedAt: '',
          };
        })
        .mockImplementationOnce(async () => {
          started.push(2);
          await blockers[1];
          return {
            prNumber: 2,
            repo: 'owner/repo',
            verdict: 'approved',
            dimensions: [],
            summary: 'ok',
            reviewedAt: '',
          };
        })
        .mockImplementationOnce(async () => {
          started.push(3);
          await blockers[2];
          return {
            prNumber: 3,
            repo: 'owner/repo',
            verdict: 'approved',
            dimensions: [],
            summary: 'ok',
            reviewedAt: '',
          };
        }),
      sendReReview: vi.fn(),
      reReviewPR: vi.fn(),
    } as unknown as PRReviewService;

    const sm = makeMockSessionManager();
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    runtimeSettings.auto_review_concurrency = 2;
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', { ...baseJob, prNumber: 1 });
    sm.emit('pr_opened', { ...baseJob, prNumber: 2 });
    sm.emit('pr_opened', { ...baseJob, prNumber: 3 });

    await new Promise((r) => setTimeout(r, 30));
    // Only 2 of the 3 should be running (concurrency=2)
    expect(started).toEqual([1, 2]);

    resolvers[0]();
    await new Promise((r) => setTimeout(r, 30));
    // After first completes, third should start
    expect(started).toEqual([1, 2, 3]);

    resolvers[1]();
    resolvers[2]();
    await new Promise((r) => setTimeout(r, 10));
  });

  it('increasing runtimeSettings.auto_review_concurrency mid-queue dispatches additional jobs on next drain', async () => {
    const started: number[] = [];
    const resolvers: Array<() => void> = [];
    const blockers = [0, 1].map(
      (i) =>
        new Promise<void>((resolve) => {
          resolvers[i] = resolve;
        }),
    );

    const rs = {
      reviewPR: vi
        .fn()
        .mockImplementationOnce(async () => {
          started.push(1);
          await blockers[0];
          return {
            prNumber: 1,
            repo: 'owner/repo',
            verdict: 'approved',
            dimensions: [],
            summary: 'ok',
            reviewedAt: '',
          };
        })
        .mockImplementationOnce(async () => {
          started.push(2);
          await blockers[1];
          return {
            prNumber: 2,
            repo: 'owner/repo',
            verdict: 'approved',
            dimensions: [],
            summary: 'ok',
            reviewedAt: '',
          };
        }),
      sendReReview: vi.fn(),
      reReviewPR: vi.fn(),
    } as unknown as PRReviewService;

    const sm = makeMockSessionManager();
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);
    // Start with concurrency=1 so only PR 1 runs
    runtimeSettings.auto_review_concurrency = 1;
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', { ...baseJob, prNumber: 1 });
    sm.emit('pr_opened', { ...baseJob, prNumber: 2 });

    await new Promise((r) => setTimeout(r, 30));
    expect(started).toEqual([1]); // only 1 running

    // Increase concurrency — drain should dispatch PR 2 immediately
    runtimeSettings.auto_review_concurrency = 2;
    await orch.drain();

    await new Promise((r) => setTimeout(r, 30));
    expect(started).toEqual([1, 2]); // both running now

    resolvers[0]();
    resolvers[1]();
    await new Promise((r) => setTimeout(r, 10));
  });
});

// ── Stall detector ────────────────────────────────────────────────────────────

describe('ReviewOrchestrator — stall detector', () => {
  it('destroy() stops the stall detector interval', () => {
    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    // Pass tiny intervals so we don't hold real timers open
    const orch = new ReviewOrchestrator(
      rs,
      sm as any,
      true,
      undefined,
      60_000,
      30 * 60_000,
    );
    expect((orch as any).stallDetectorInterval).not.toBeNull();
    orch.destroy();
    expect((orch as any).stallDetectorInterval).toBeNull();
    // Second destroy() is a no-op
    orch.destroy();
    expect((orch as any).stallDetectorInterval).toBeNull();
  });

  it('stall detector force-clears a stuck slot and unblocks the queue', async () => {
    vi.useFakeTimers();
    try {
      // Reset all persistent mock implementations from earlier tests before setting up fresh ones.
      vi.resetAllMocks();

      vi.mocked(getPRByNumber).mockReturnValue({
        ...basePRRow,
        session_id: null, // no session → worktreePath stays '' → runTestPipeline skipped
      } as any);
      vi.mocked(loadAutofixCommands).mockReturnValue([]);
      vi.mocked(loadOrchestratorConfig).mockReturnValue({
        verify: [],
        test: [],
        test_timeout_sec: 60,
        test_max_rss_mb: 0,
        test_fail_fast: true,
      } as any);
      vi.mocked(getAllPendingReviewSyncs).mockReturnValue([]);

      let resolveStuck!: () => void;
      const stuckDone = new Promise<void>((r) => {
        resolveStuck = r;
      });

      const rs = {
        reviewPR: vi
          .fn()
          .mockImplementationOnce(async () => {
            await stuckDone; // PR 1 blocks until explicitly released
            return {
              prNumber: 1,
              repo: 'owner/repo',
              verdict: 'approved',
              dimensions: [],
              summary: 'ok',
              reviewedAt: '',
            };
          })
          .mockImplementationOnce(async () => {
            return {
              prNumber: 2,
              repo: 'owner/repo',
              verdict: 'approved',
              dimensions: [],
              summary: 'ok',
              reviewedAt: '',
            };
          }),
        sendReReview: vi.fn(),
        reReviewPR: vi.fn(),
      } as unknown as PRReviewService;

      const sm = makeMockSessionManager();

      // concurrency=1 (from runtimeSettings), stall check every 200 ms, stall threshold 500 ms
      const orch = new ReviewOrchestrator(
        rs,
        sm as any,
        true,
        undefined,
        200,
        500,
      );

      // Start PR 1 (fills the single concurrency slot and blocks)
      sm.emit('pr_opened', { ...baseJob, prNumber: 1 });
      // Queue PR 2 (blocked because concurrency is full)
      sm.emit('pr_opened', { ...baseJob, prNumber: 2 });

      // Allow event-loop microtasks to settle so PR 1 actually starts
      await Promise.resolve();
      await Promise.resolve();

      expect((orch as any).running).toBe(1);
      expect((orch as any).queue.length).toBe(1);

      // Advance past the stall threshold — detector should fire and clear PR 1's slot
      await vi.advanceTimersByTimeAsync(700);

      // Stall detector clears the stuck PR 1 slot
      expect((orch as any).inFlightPRKeys.size).toBe(0);
      expect((orch as any).inFlightStartTimes.size).toBe(0);

      // Drain was called; allow PR 2 to start (needs microtask flushes)
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // PR 2 should have been started (reviewPR called a second time)
      expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledTimes(2);

      resolveStuck();
      orch.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not clear an in-flight PR whose recorded lane run is still queued', async () => {
    vi.useFakeTimers();
    try {
      vi.resetAllMocks();

      vi.mocked(getPRByNumber).mockReturnValue({
        ...basePRRow,
        session_id: null,
      } as any);
      vi.mocked(loadAutofixCommands).mockReturnValue([]);
      vi.mocked(loadOrchestratorConfig).mockReturnValue({
        verify: [],
        test: [],
        test_timeout_sec: 60,
        test_max_rss_mb: 0,
        test_fail_fast: true,
      } as any);
      vi.mocked(getAllPendingReviewSyncs).mockReturnValue([]);
      // The PR's tests stage admitted a lane run that's still queued behind
      // other projects' test-lane pressure.
      vi.mocked(getTestRequestRunById).mockReturnValue({
        id: 'lane-run-1',
        state: 'queued',
      } as any);

      let resolveStuck!: () => void;
      const stuckDone = new Promise<void>((r) => {
        resolveStuck = r;
      });

      const rs = {
        reviewPR: vi.fn().mockImplementationOnce(async () => {
          await stuckDone;
          return {
            prNumber: 1,
            repo: 'owner/repo',
            verdict: 'approved',
            dimensions: [],
            summary: 'ok',
            reviewedAt: '',
          };
        }),
        sendReReview: vi.fn(),
        reReviewPR: vi.fn(),
      } as unknown as PRReviewService;

      const sm = makeMockSessionManager();

      const orch = new ReviewOrchestrator(
        rs,
        sm as any,
        true,
        undefined,
        200,
        500,
      );

      sm.emit('pr_opened', { ...baseJob, prNumber: 1 });
      await Promise.resolve();
      await Promise.resolve();
      expect((orch as any).running).toBe(1);

      // Record the admitted lane run against PR 1's in-flight entry, the
      // way PreReviewPipeline.runThroughTestLane's broadcast does.
      sm.emit('message', {
        type: 'pr_gate_lane_run_admitted',
        prNumber: 1,
        repo: 'owner/repo',
        runId: 'lane-run-1',
      });

      // Advance well past the stall threshold — the detector must skip
      // clearing PR 1's slot because its recorded lane run is still queued.
      await vi.advanceTimersByTimeAsync(700);

      expect((orch as any).inFlightPRKeys.has('1:owner/repo')).toBe(true);
      expect((orch as any).inFlightStartTimes.size).toBe(1);
      expect((orch as any).running).toBe(1);
      expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledTimes(1);

      resolveStuck();
      orch.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('running never goes negative when the original job releases after a force-clear', async () => {
    vi.useFakeTimers();
    try {
      vi.resetAllMocks();

      vi.mocked(getPRByNumber).mockReturnValue({
        ...basePRRow,
        session_id: null,
      } as any);
      vi.mocked(loadAutofixCommands).mockReturnValue([]);
      vi.mocked(loadOrchestratorConfig).mockReturnValue({
        verify: [],
        test: [],
        test_timeout_sec: 60,
        test_max_rss_mb: 0,
        test_fail_fast: true,
      } as any);
      vi.mocked(getAllPendingReviewSyncs).mockReturnValue([]);
      vi.mocked(getTestRequestRunById).mockReturnValue(undefined);

      let resolveStuck!: () => void;
      const stuckDone = new Promise<void>((r) => {
        resolveStuck = r;
      });

      const rs = {
        reviewPR: vi.fn().mockImplementationOnce(async () => {
          await stuckDone;
          return {
            prNumber: 1,
            repo: 'owner/repo',
            verdict: 'approved',
            dimensions: [],
            summary: 'ok',
            reviewedAt: '',
          };
        }),
        sendReReview: vi.fn(),
        reReviewPR: vi.fn(),
      } as unknown as PRReviewService;

      const sm = makeMockSessionManager();

      const orch = new ReviewOrchestrator(
        rs,
        sm as any,
        true,
        undefined,
        200,
        500,
      );

      sm.emit('pr_opened', { ...baseJob, prNumber: 1 });
      await Promise.resolve();
      await Promise.resolve();
      expect((orch as any).running).toBe(1);

      // Stall detector force-clears PR 1's slot.
      await vi.advanceTimersByTimeAsync(700);
      expect((orch as any).running).toBe(0);

      // The original stuck job now finishes and runs its own finally block —
      // its own running-- must not push the count negative on top of the
      // stall detector's decrement.
      resolveStuck();
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect((orch as any).running).toBe(0);

      orch.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── Pipeline stage events ─────────────────────────────────────────────────────

describe('ReviewOrchestrator — pipeline stage events and persistence', () => {
  it('emits pipeline_stage_entered / passed events for verify and persists stage when worktree is available', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      session_id: 'coding-session-id',
    } as any);
    vi.mocked(getSession).mockReturnValue({
      session_id: 'coding-session-id',
      worktree_path: '/wt/task',
    } as any);
    vi.mocked(runVerifyAsGate).mockResolvedValue({ passed: true });
    vi.mocked(loadOrchestratorConfig).mockReturnValue({
      verify: ['npx tsc --noEmit'],
      autofix: [],
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
      test: [],
      test_timeout_sec: 60,
      test_max_rss_mb: 0,
      test_fail_fast: true,
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    const emitted: string[] = [];
    sm.on('message', (msg: { type: string }) => emitted.push(msg.type));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 50));

    expect(emitted).toContain('pipeline_stage_entered');
    expect(emitted).toContain('pipeline_stage_passed');
    expect(vi.mocked(setPreReviewStage)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'verify',
    );
  });

  it('emits pipeline_stage_entered / passed events for tests and sets awaiting_review stage when tests are configured', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      session_id: 'coding-session-id',
      head_sha: 'sha-abc',
    } as any);
    vi.mocked(getSession).mockReturnValue({
      session_id: 'coding-session-id',
      worktree_path: '/wt/task',
    } as any);
    vi.mocked(runVerifyAsGate).mockResolvedValue({ passed: true });
    vi.mocked(loadOrchestratorConfig).mockReturnValue({
      verify: [],
      autofix: [],
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
      test: ['npm test'],
      test_timeout_sec: 60,
      test_max_rss_mb: 0,
      test_fail_fast: true,
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    const emitted: string[] = [];
    sm.on('message', (msg: { type: string }) => emitted.push(msg.type));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 50));

    expect(emitted).toContain('pipeline_stage_entered');
    expect(emitted).toContain('pipeline_stage_passed');
    expect(vi.mocked(setPreReviewStage)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'tests',
    );
    expect(vi.mocked(setPreReviewStage)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'awaiting_review',
    );
  });

  it('clears pre_review_stage to null before emitting review_started', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({ ...basePRRow } as any);
    vi.mocked(getSession).mockReturnValue(undefined);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 50));

    const setPreReviewStageCalls = vi.mocked(setPreReviewStage).mock.calls;
    const nullCall = setPreReviewStageCalls.find(
      ([, , stage]) => stage === null,
    );
    expect(nullCall).toBeDefined();
  });

  it('persists blocked_verify stage on verify gate failure', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      session_id: 'coding-session-id',
    } as any);
    vi.mocked(getSession).mockReturnValue({
      session_id: 'coding-session-id',
      worktree_path: '/wt/task',
    } as any);
    vi.mocked(runVerifyAsGate).mockResolvedValue({
      passed: false,
      failedCommand: 'npx tsc --noEmit',
      truncatedOutput: 'error TS2345',
    });
    vi.mocked(loadOrchestratorConfig).mockReturnValue({
      verify: ['npx tsc --noEmit'],
      autofix: [],
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
      test: [],
      test_timeout_sec: 60,
      test_max_rss_mb: 0,
      test_fail_fast: true,
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 50));

    expect(vi.mocked(setPreReviewStage)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'blocked_verify',
    );
  });
});

// ── Gate-failure: pending_push consumption and last_reviewed_sha ──────────────

describe('ReviewOrchestrator — gate-failure sets last_reviewed_sha', () => {
  it('sets last_reviewed_sha to head_sha when autofix gate fails', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      head_sha: 'sha-gate-autofix',
      last_reviewed_sha: null,
      pending_push: 0,
      session_id: 'coding-session-id',
    } as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: false,
      summary: 'lint error',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setLastReviewedSha)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'sha-gate-autofix',
    );
  });

  it('sets last_reviewed_sha to head_sha when verify gate fails', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      head_sha: 'sha-gate-verify',
      last_reviewed_sha: null,
      pending_push: 0,
      session_id: 'coding-session-id',
    } as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(runVerifyAsGate).mockResolvedValue({
      passed: false,
      failedCommand: 'npm run build',
      truncatedOutput: 'build error',
    });
    vi.mocked(loadOrchestratorConfig).mockReturnValue({
      verify: ['npm run build'],
      autofix: [],
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
      test: [],
      test_timeout_sec: 60,
      test_max_rss_mb: 0,
      test_fail_fast: true,
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setLastReviewedSha)).toHaveBeenCalledWith(
      1,
      'owner/repo',
      'sha-gate-verify',
    );
  });
});

describe('ReviewOrchestrator — gate-failure consumes pending_push', () => {
  it('consumes pending_push=1 and emits push_detected when autofix gate fails', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      head_sha: 'sha-new',
      last_reviewed_sha: null,
      pending_push: 1,
      session_id: 'coding-session-id',
    } as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: false,
      summary: 'lint error',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    const pushDetectedEvents: object[] = [];
    sm.on('push_detected', (e: object) => pushDetectedEvents.push(e));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setPendingPush)).toHaveBeenCalledWith(1, 'owner/repo', 0);
    expect(pushDetectedEvents).toHaveLength(1);
    expect(pushDetectedEvents[0]).toMatchObject({
      sessionId: 'coding-session-id',
    });
  });

  it('consumes pending_push=1 and emits push_detected when verify gate fails', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      head_sha: 'sha-new',
      last_reviewed_sha: null,
      pending_push: 1,
      session_id: 'coding-session-id',
    } as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(runVerifyAsGate).mockResolvedValue({
      passed: false,
      failedCommand: 'npm test',
      truncatedOutput: 'test error',
    });
    vi.mocked(loadOrchestratorConfig).mockReturnValue({
      verify: ['npm test'],
      autofix: [],
      ci_check_name: [],
      allowed_tools: [],
      bash_rules: [],
      bootstrap_script: '',
      test: [],
      test_timeout_sec: 60,
      test_max_rss_mb: 0,
      test_fail_fast: true,
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    const pushDetectedEvents: object[] = [];
    sm.on('push_detected', (e: object) => pushDetectedEvents.push(e));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(setPendingPush)).toHaveBeenCalledWith(1, 'owner/repo', 0);
    expect(pushDetectedEvents).toHaveLength(1);
    expect(pushDetectedEvents[0]).toMatchObject({
      sessionId: 'coding-session-id',
    });
  });

  it('does not emit push_detected when pending_push=0 after autofix gate fails', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      head_sha: 'sha-new',
      last_reviewed_sha: null,
      pending_push: 0,
      session_id: 'coding-session-id',
    } as any);
    vi.mocked(getSession).mockReturnValue({
      worktree_path: '/fake/worktree',
    } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run lint']);
    vi.mocked(runAutofix).mockResolvedValue({
      success: false,
      summary: 'lint error',
    });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    const pushDetectedEvents: object[] = [];
    sm.on('push_detected', (e: object) => pushDetectedEvents.push(e));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(pushDetectedEvents).toHaveLength(0);
  });
});

// ── enqueueReview and isReviewInFlight ────────────────────────────────────────

describe('ReviewOrchestrator — enqueueReview and isReviewInFlight', () => {
  it('enqueueReview skips when orchestrator is disabled', async () => {
    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, false);

    const queued = orch.enqueueReview({ ...baseJob });
    await new Promise((r) => setTimeout(r, 20));

    expect(queued).toBe(false);
    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
  });

  it('enqueueReview skips when taskId is empty', async () => {
    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    const queued = orch.enqueueReview({ ...baseJob, taskId: '' });
    await new Promise((r) => setTimeout(r, 20));

    expect(queued).toBe(false);
    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
  });

  it('enqueueReview queues and drains → reviewPR called, and reports the job was queued', async () => {
    // Reset mocks that prior tests in the full suite may have left in a non-default state
    vi.mocked(loadAutofixCommands).mockReturnValue([]);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      summary: 'no diff',
    });
    vi.mocked(runVerifyAsGate).mockResolvedValue({ passed: true });

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const orch = new ReviewOrchestrator(rs, sm as any, true);
    const queued = orch.enqueueReview({ ...baseJob });

    expect(queued).toBe(true);

    await new Promise((r) => setTimeout(r, 50));

    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalled();
  });

  it('isReviewInFlight returns false when no review is running', () => {
    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    expect(orch.isReviewInFlight(1, 'owner/repo')).toBe(false);
  });

  it('isReviewInFlight returns true while review is executing', async () => {
    const sm = makeMockSessionManager();
    let holdReview!: () => void;
    const reviewBlocked = new Promise<never>((_, reject) => {
      holdReview = () => reject(new Error('done'));
    });
    const rs = {
      reviewPR: vi.fn().mockImplementation(() => reviewBlocked),
    } as unknown as PRReviewService;
    vi.mocked(getPRByNumber).mockReturnValue(basePRRow as any);

    const orch = new ReviewOrchestrator(rs, sm as any, true);
    sm.emit('pr_opened', { ...baseJob, prNumber: 1 });

    await vi.waitFor(() =>
      expect(orch.isReviewInFlight(1, 'owner/repo')).toBe(true),
    );
    holdReview();
  });

  it('during-review pending_push consumption (consumePendingPushIfSet) is unchanged after enqueueReview added', async () => {
    // Regression: adding enqueueReview must not disrupt the existing
    // ReviewOrchestrator.ts:650-653 path that re-emits push_detected
    // when a push arrives while a review is running.
    const sm = makeMockSessionManager();
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      pending_push: 1,
      session_id: 'coding-session-id',
    } as any);

    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    const pushEvents: object[] = [];
    sm.on('push_detected', (e: object) => pushEvents.push(e));

    sm.emit('pr_opened', baseJob);
    await new Promise((r) => setTimeout(r, 30));

    expect(pushEvents).toHaveLength(1);
    expect(vi.mocked(setPendingPush)).toHaveBeenCalledWith(1, 'owner/repo', 0);
  });
});

// ── onSessionEnded session_type gate — admits ops alongside standard ────────

describe('ReviewOrchestrator — onSessionEnded session_type gate', () => {
  const needsChangesResult = JSON.stringify({ verdict: 'needs_changes' });

  it.each(['standard', 'ops'] as const)(
    'triggers a re-review for a %s session ended with a needs_changes verdict',
    async (sessionType) => {
      vi.mocked(getSession).mockReturnValue({
        session_id: 'source-session-id',
        session_type: sessionType,
        task_url: 'https://notion.so/task',
      } as any);
      vi.mocked(getPRBySessionId).mockReturnValue({
        ...basePRRow,
        review_result: needsChangesResult,
        review_iteration: 0,
      } as any);
      vi.mocked(getPRByNumber).mockReturnValue({
        ...basePRRow,
        review_result: needsChangesResult,
        review_iteration: 0,
      } as any);

      const sm = makeMockSessionManager();
      const rs = makeMockReviewService();
      new ReviewOrchestrator(rs, sm as any, true);

      sm.emit('message', {
        type: 'session_ended',
        sessionId: 'source-session-id',
      });
      await new Promise((r) => setTimeout(r, 30));

      expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledOnce();
    },
  );

  it('does not trigger a re-review for a review-typed session', async () => {
    vi.mocked(getSession).mockReturnValue({
      session_id: 'source-session-id',
      session_type: 'review',
      task_url: 'https://notion.so/task',
    } as any);
    vi.mocked(getPRBySessionId).mockReturnValue({
      ...basePRRow,
      review_result: needsChangesResult,
      review_iteration: 0,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('message', {
      type: 'session_ended',
      sessionId: 'source-session-id',
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
  });
});

// ── PR-not-open admission gate ──────────────────────────────────────────────

describe('ReviewOrchestrator — PR-not-open admission gate', () => {
  const needsChangesResult2 = JSON.stringify({ verdict: 'needs_changes' });

  it('onSessionEnded does not enqueue a re-review when the PR row is merged', async () => {
    vi.mocked(getSession).mockReturnValue({
      session_id: 'source-session-id',
      session_type: 'standard',
      task_url: 'https://notion.so/task',
    } as any);
    vi.mocked(getPRBySessionId).mockReturnValue({
      ...basePRRow,
      state: 'merged',
      review_result: needsChangesResult2,
      review_iteration: 0,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('message', {
      type: 'session_ended',
      sessionId: 'source-session-id',
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
  });

  it.each(['merged', 'closed'] as const)(
    'enqueueReview for a %s PR returns false and records exactly one review_job_skipped_pr_not_open audit row',
    async (state) => {
      vi.mocked(getPRByNumber).mockReturnValue({
        ...basePRRow,
        state,
      } as any);

      const sm = makeMockSessionManager();
      const rs = makeMockReviewService();
      const orch = new ReviewOrchestrator(rs, sm as any, true);

      const queued = orch.enqueueReview({ ...baseJob });
      await new Promise((r) => setTimeout(r, 20));

      expect(queued).toBe(false);
      expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
      const skippedEvents = vi
        .mocked(recordEvent)
        .mock.calls.filter(
          ([evt]) => evt.event_type === 'review_job_skipped_pr_not_open',
        );
      expect(skippedEvents).toHaveLength(1);
      expect(skippedEvents[0][0].payload).toMatchObject({
        pr_number: baseJob.prNumber,
        repo: baseJob.repo,
        state,
      });
    },
  );

  it('onPrOpened for a merged PR returns false and records exactly one review_job_skipped_pr_not_open audit row', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      state: 'merged',
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', { ...baseJob });
    await new Promise((r) => setTimeout(r, 20));

    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
    const skippedEvents = vi
      .mocked(recordEvent)
      .mock.calls.filter(
        ([evt]) => evt.event_type === 'review_job_skipped_pr_not_open',
      );
    expect(skippedEvents).toHaveLength(1);
  });

  it('executeReview returns before the pre-review pipeline runs when the PR flipped to merged after enqueue', async () => {
    // First admission sees the PR open (so enqueueReview succeeds); by the
    // time executeReview's own re-read happens, the row has flipped to merged.
    vi.mocked(getPRByNumber)
      .mockReturnValueOnce({ ...basePRRow, state: 'open' } as any)
      .mockReturnValue({ ...basePRRow, state: 'merged' } as any);
    vi.mocked(loadAutofixCommands).mockReturnValue([]);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    const orch = new ReviewOrchestrator(rs, sm as any, true);

    const queued = orch.enqueueReview({ ...baseJob });
    expect(queued).toBe(true);

    await new Promise((r) => setTimeout(r, 50));

    expect(vi.mocked(loadAutofixCommands)).not.toHaveBeenCalled();
    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
  });

  it('regression: an open PR with needs_changes and an ended session still enqueues a re-review', async () => {
    vi.mocked(getSession).mockReturnValue({
      session_id: 'source-session-id',
      session_type: 'standard',
      task_url: 'https://notion.so/task',
    } as any);
    vi.mocked(getPRBySessionId).mockReturnValue({
      ...basePRRow,
      state: 'open',
      review_result: needsChangesResult2,
      review_iteration: 0,
    } as any);
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      state: 'open',
      review_result: needsChangesResult2,
      review_iteration: 0,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('message', {
      type: 'session_ended',
      sessionId: 'source-session-id',
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledOnce();
  });
});

describe('ReviewOrchestrator — head-already-reviewed admission gate', () => {
  const approvedResult = JSON.stringify({ verdict: 'approved' });

  it('refuses a pr_opened job whose headSha matches last_reviewed_sha with a recorded verdict', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      state: 'open',
      head_sha: 'sha-abc',
      last_reviewed_sha: 'sha-abc',
      review_result: approvedResult,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', { ...baseJob, headSha: 'sha-abc' });
    await new Promise((r) => setTimeout(r, 20));

    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
    const coalesced = vi
      .mocked(recordEvent)
      .mock.calls.filter(
        ([evt]) =>
          evt.event_type === 'review_job_coalesced' &&
          (evt.payload as any).reason === 'head_already_reviewed',
      );
    expect(coalesced).toHaveLength(1);
    expect(coalesced[0][0].payload).toMatchObject({
      pr_number: baseJob.prNumber,
      repo: baseJob.repo,
      head_sha: 'sha-abc',
      previous_verdict: 'approved',
    });
  });

  it('admits a pr_opened job whose headSha differs from last_reviewed_sha (a real push)', async () => {
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      state: 'open',
      head_sha: 'sha-new',
      last_reviewed_sha: 'sha-abc',
      review_result: approvedResult,
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('pr_opened', { ...baseJob, headSha: 'sha-new' });
    await new Promise((r) => setTimeout(r, 20));

    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalledOnce();
  });

  it('blocks onSessionEnded re-review when head is unchanged since the last needs_changes verdict', async () => {
    const needsChangesResult = JSON.stringify({ verdict: 'needs_changes' });
    vi.mocked(getPRByNumber).mockReturnValue({
      ...basePRRow,
      state: 'open',
      head_sha: 'sha-abc',
      last_reviewed_sha: 'sha-abc',
      review_result: needsChangesResult,
      review_iteration: 0,
    } as any);
    vi.mocked(getPRBySessionId).mockReturnValue({
      ...basePRRow,
      state: 'open',
      head_sha: 'sha-abc',
      last_reviewed_sha: 'sha-abc',
      review_result: needsChangesResult,
      review_iteration: 0,
    } as any);
    vi.mocked(getSession).mockReturnValue({
      session_id: 'source-session-id',
      session_type: 'standard',
      task_url: 'https://notion.so/task',
    } as any);

    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);

    sm.emit('message', {
      type: 'session_ended',
      sessionId: 'source-session-id',
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
  });
});

describe('ReviewOrchestrator — local-branch verify through the test lane', () => {
  const laneConfig = {
    verify: ['npm run lint'],
    autofix: [],
    ci_check_name: [],
    allowed_tools: [],
    bash_rules: [],
    bootstrap_script: '',
    test_timeout_sec: 123,
    test_max_rss_mb: 456,
  };

  function admission(result: object, runId = 'run-1') {
    return { runId, result: Promise.resolve({ runId, ...result }) } as any;
  }

  async function submit() {
    vi.mocked(getSession).mockReturnValue(verifySessionRow as any);
    vi.mocked(getLocalBranchBySession).mockReturnValue(
      verifyLocalBranchRow as any,
    );
    const sm = makeMockSessionManager();
    const rs = makeMockReviewService();
    new ReviewOrchestrator(rs, sm as any, true);
    sm.emit('message', {
      type: 'local_branch_submitted',
      projectId: 'proj-local',
      sessionId: 'coding-session-local',
      branchName: 'feature/my-task',
      baseBranch: 'dev',
    });
    await new Promise((r) => setTimeout(r, 30));
    return { sm, rs };
  }

  beforeEach(() => {
    vi.mocked(computeWholeTreeContentHash).mockResolvedValue('hash-1');
    vi.mocked(loadOrchestratorConfig).mockReturnValue(laneConfig as any);
    vi.mocked(admitTestRequest).mockReset();
    vi.mocked(loadAutofixCommands).mockReturnValue([]);
  });

  afterEach(() => {
    vi.mocked(computeWholeTreeContentHash).mockResolvedValue(null);
    vi.mocked(loadAutofixCommands).mockReturnValue([]);
  });

  it('admits a verify run with the project limits and does not call runVerifyAsGate', async () => {
    vi.mocked(admitTestRequest).mockReturnValue(
      admission({ passed: true, output: '' }),
    );
    const { rs } = await submit();

    expect(vi.mocked(runVerifyAsGate)).not.toHaveBeenCalled();
    expect(vi.mocked(admitTestRequest)).toHaveBeenCalledWith(
      expect.objectContaining({
        runKind: 'verify',
        producer: 'pr_gate',
        sessionId: null,
        commands: ['npm run lint'],
        timeoutSec: 123,
        maxRssMb: 456,
        contentHash: 'hash-1',
      }),
    );
    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalled();
  });

  it('pauses with ci_failing and feedback when the lane run fails, filtering by runId', async () => {
    vi.mocked(admitTestRequest).mockReturnValue(
      admission(
        { passed: false, failedCommand: 'npm run lint', output: 'lint boom' },
        'run-fail',
      ),
    );
    const { sm, rs } = await submit();

    expect(vi.mocked(filterVerifyFailureByBaseHealth)).toHaveBeenCalledWith(
      expect.anything(),
      'run-fail',
      null,
      expect.any(Object),
    );
    expect(vi.mocked(setLocalBranchPauseReason)).toHaveBeenCalledWith(
      5,
      'ci_failing',
    );
    expect(vi.mocked(sm.enqueueFeedback)).toHaveBeenCalledOnce();
    expect(vi.mocked(rs.reviewPR)).not.toHaveBeenCalled();
  });

  it('re-verifies through the lane after a successful autofix', async () => {
    vi.mocked(loadAutofixCommands).mockReturnValue(['npm run fix'] as any);
    vi.mocked(runAutofix).mockResolvedValue({
      success: true,
      summary: 'fixed',
      commitSha: 'fix-sha',
    } as any);
    vi.mocked(admitTestRequest)
      .mockReturnValueOnce(
        admission({
          passed: false,
          failedCommand: 'npm run lint',
          output: 'x',
        }),
      )
      .mockReturnValueOnce(admission({ passed: true, output: '' }, 'run-2'));
    const { rs } = await submit();

    expect(vi.mocked(admitTestRequest)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(setLocalBranchPauseReason)).not.toHaveBeenCalled();
    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalled();
  });

  it('follows a superseded result to the superseding run verdict', async () => {
    vi.mocked(admitTestRequest).mockReturnValue(
      admission({ superseded: true, supersededBy: 'run-next' }),
    );
    vi.mocked(getTestRequestRunById).mockReturnValue({
      id: 'run-next',
      state: 'passed',
      output: '',
      failure_reason: null,
    } as any);
    const { rs } = await submit();

    expect(vi.mocked(admitTestRequest)).toHaveBeenCalledOnce();
    expect(vi.mocked(setLocalBranchPauseReason)).not.toHaveBeenCalled();
    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalled();
  });

  it('re-hashes and re-admits on head_moved, never treating supersession as pass/fail', async () => {
    vi.mocked(admitTestRequest)
      .mockReturnValueOnce(
        admission({ superseded: true, supersededBy: 'head_moved' }),
      )
      .mockReturnValueOnce(admission({ passed: true, output: '' }, 'run-2'));
    const { rs } = await submit();

    expect(vi.mocked(admitTestRequest)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(computeWholeTreeContentHash)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalled();
  });

  it('falls back to runVerifyAsGate with limits when the content hash cannot be computed', async () => {
    vi.mocked(computeWholeTreeContentHash).mockResolvedValue(null);
    vi.mocked(runVerifyAsGate).mockResolvedValue({ passed: true });
    const { rs } = await submit();

    expect(vi.mocked(admitTestRequest)).not.toHaveBeenCalled();
    expect(vi.mocked(runVerifyAsGate)).toHaveBeenCalledWith(
      expect.any(String),
      ['npm run lint'],
      undefined,
      expect.objectContaining({ timeoutSec: 123, maxRssMb: 456 }),
    );
    expect(vi.mocked(rs.reviewPR)).toHaveBeenCalled();
  });
});
