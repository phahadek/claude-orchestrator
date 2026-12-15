/**
 * ops.prIntent is approve-terminal (see the approve route's ops.prIntent
 * branch and the stage-time group refusal in stagedIntents.ts) — it has no
 * separate apply step, the same as decision.pickOne, completeness.disposition,
 * review.dispute and test.request. The apply route carved out a 409 for those
 * four but not for ops.prIntent, so an operator's Apply click fell through to
 * applyIntent's `default:` case, threw a bare unknown-kind Error, and got
 * routed back to the staging session as a `provenance: 'auto'` pushback —
 * "the session's mistake to fix" — for an intent that was never malformed.
 * This covers the missing carve-out and its applyIntent defence-in-depth.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import { EventEmitter } from 'events';

vi.mock('../../db/db', async () => {
  const { setupTestDb } = await import('../../../test/helpers/setupTestDb.js');
  return { db: setupTestDb() };
});

vi.mock('../../tasks/TaskBackend', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../tasks/TaskBackend')>();
  return {
    ...actual,
    getTaskBackend: vi.fn().mockReturnValue({ type: 'yaml' }),
  };
});

import { db } from '../../db/db';
import {
  insertSession,
  getStagedIntent,
  setStagedIntentGroup,
  transitionStagedIntent,
  insertStagedIntent,
} from '../../db/queries';
import {
  createStagedIntentsRouter,
  setStagedIntentBroadcast,
  stageIntent,
  commitGroupIntents,
} from '../stagedIntents';
import type { SessionManager } from '../../session/SessionManager';
import { TERMINAL_ON_APPROVE_INTENT_KINDS } from '../../db/types';

const SESSION_ID = 'session-ops-pr-intent-apply';

function insertOpsSession(taskId: string): void {
  insertSession({
    session_id: SESSION_ID,
    task_id: taskId,
    task_url: 'https://notion.so/task-1',
    project_context_url: 'https://notion.so/ctx',
    status: 'idle',
    started_at: Date.now(),
    session_type: 'ops',
  });
}

function makeSessionManager(): SessionManager & EventEmitter {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    enqueueFeedback: vi.fn().mockResolvedValue(undefined),
    getLiveSession: vi.fn().mockReturnValue(undefined),
  }) as unknown as SessionManager & EventEmitter;
}

const VALID_PAYLOAD = {
  taskId: 'task-1',
  title: 'add retry to the poller',
  scope: 'src/ops/poller.ts and its test — add exponential backoff retry',
  reason: 'poller has been dropping events under transient network errors',
};

function stageOpsPrIntent() {
  return stageIntent('ops.prIntent', VALID_PAYLOAD, 'proj-1', null, SESSION_ID);
}

let lastSessionManager: SessionManager & EventEmitter;

function makeApp() {
  const sessionManager = makeSessionManager();
  lastSessionManager = sessionManager;
  const app = express();
  app.use(express.json());
  app.use('/api', createStagedIntentsRouter(undefined, sessionManager));
  return supertest(app);
}

beforeEach(() => {
  db.prepare('DELETE FROM staged_intent').run();
  db.prepare('DELETE FROM sessions').run();
  db.prepare('DELETE FROM audit_log').run();
  setStagedIntentBroadcast(() => {});
});

describe('ops.prIntent apply route — 409 carve-out', () => {
  it('returns 409 naming the approve route instead of falling through to applyIntent', async () => {
    insertOpsSession('task-1');
    const staged = stageOpsPrIntent();
    const agent = makeApp();

    const res = await agent.post(`/api/staged-intents/${staged.id}/apply`);

    expect(res.status).toBe(409);
    expect(String(res.body.error)).toContain('ops.prIntent');
    expect(String(res.body.error)).toContain('approval is terminal for it');
    expect(String(res.body.error)).toContain('/staged-intents/:id/approve');
  });

  it('leaves the intent state unchanged — never needs_revision — after the rejected apply call', async () => {
    insertOpsSession('task-1');
    const staged = stageOpsPrIntent();
    const agent = makeApp();

    const res = await agent.post(`/api/staged-intents/${staged.id}/apply`);
    expect(res.status).toBe(409);

    const row = getStagedIntent(staged.id);
    expect(row?.state).toBe('staged');
    expect(row?.state).not.toBe('needs_revision');
  });

  it('writes no staged_intent_disposition audit row with provenance "auto" for the rejected apply attempt', async () => {
    insertOpsSession('task-1');
    const staged = stageOpsPrIntent();
    const agent = makeApp();

    const res = await agent.post(`/api/staged-intents/${staged.id}/apply`);
    expect(res.status).toBe(409);

    const rows = db
      .prepare(
        `SELECT payload FROM audit_log WHERE event_type = 'staged_intent_disposition'`,
      )
      .all() as Array<{ payload: string }>;
    const autoPushbacksForThisIntent = rows
      .map(
        (r) =>
          JSON.parse(r.payload) as { intentId?: string; provenance?: string },
      )
      .filter((p) => p.intentId === staged.id && p.provenance === 'auto');
    expect(autoPushbacksForThisIntent).toEqual([]);
  });
});

describe('applyIntent defence-in-depth for a stray grouped ops.prIntent', () => {
  it('returns a typed "not operator-appliable" error instead of the generic unknown-kind throw', async () => {
    insertOpsSession('task-1');
    const staged = stageOpsPrIntent();
    // ops.prIntent refuses grouping at stage time; force one into a group to
    // exercise applyIntent's defence-in-depth directly, the way a stray row
    // from an unforeseen future path would reach the group-commit loop.
    setStagedIntentGroup(staged.id, 'group-stray-ops-pr-intent');
    transitionStagedIntent(staged.id, 'approved');

    const result = await commitGroupIntents('group-stray-ops-pr-intent', {
      override: false,
      reason: '',
      actorType: 'human',
    });

    expect(result.status).toBe(409);
    expect(String(result.body.error)).toContain('not operator-appliable');
    expect(String(result.body.error)).not.toContain('unknown intent kind');
  });
});

describe('ops.prIntent approve route — existing-behaviour regression guard', () => {
  it('still transitions straight to committed, exactly as before this fix', async () => {
    insertOpsSession('task-1');
    const staged = stageOpsPrIntent();
    const agent = makeApp();

    const res = await agent.post(`/api/staged-intents/${staged.id}/approve`);

    expect(res.status).toBe(200);
    expect(res.body.state).toBe('committed');
    const row = getStagedIntent(staged.id);
    expect(row?.state).toBe('committed');
  });

  it('enqueues exactly one ops-pr-intent-approved feedback item to the staging session', async () => {
    insertOpsSession('task-1');
    const staged = stageOpsPrIntent();
    const agent = makeApp();

    const res = await agent.post(`/api/staged-intents/${staged.id}/approve`);

    expect(res.status).toBe(200);
    const enqueue = lastSessionManager.enqueueFeedback as ReturnType<
      typeof vi.fn
    >;
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][0]).toBe(SESSION_ID);
    expect(enqueue.mock.calls[0][1]).toBe('ops-pr-intent-approved');
  });

  it('enqueues test-override-committed (not ops-pr-intent-approved) when a test.override is approved', async () => {
    insertOpsSession('task-1');
    const now = Date.now();
    insertStagedIntent({
      id: 'override-1',
      kind: 'test.override',
      payload: JSON.stringify({
        taskId: 'task-1',
        testIds: ['pkg.test_a'],
        evidence: {
          traceReads: 'r',
          targetedRunIds: ['run-1'],
          investigationNote: 'n',
        },
      }),
      payload_hash: 'hash-override',
      task_id: null,
      project_id: 'proj-1',
      session_id: SESSION_ID,
      group_id: null,
      milestone: null,
      state: 'staged',
      supersedes: null,
      annotation: null,
      decision_proposal: null,
      investigation: null,
      groom_proposal: null,
      advisory: null,
      disposition_reason: null,
      answer: null,
      applied_task_id: null,
      created_at: now,
      updated_at: now,
    });
    const agent = makeApp();

    const res = await agent.post(`/api/staged-intents/override-1/approve`);

    expect(res.status).toBe(200);
    expect(res.body.state).toBe('committed');
    const enqueue = lastSessionManager.enqueueFeedback as ReturnType<
      typeof vi.fn
    >;
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][1]).toBe('test-override-committed');
    expect(String(enqueue.mock.calls[0][2])).toContain('pkg.test_a');
    const audit = db
      .prepare(
        `SELECT payload FROM audit_log WHERE event_type = 'test_override_committed'`,
      )
      .all() as Array<{ payload: string }>;
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0].payload)).toEqual({
      intentId: 'override-1',
      taskId: 'task-1',
      testIds: ['pkg.test_a'],
    });
  });
});

describe('approve-terminal kinds all have a matching apply-route 409 carve-out', () => {
  // Drives the apply route directly for every kind in the single shared
  // TERMINAL_ON_APPROVE_INTENT_KINDS set (see db/types.ts) — the apply
  // route's rejection derives from that same set now, so a kind added there
  // without matching runtime behaviour fails this test immediately, instead
  // of drifting silently the way ops.prIntent's own omission once did.
  it('guards against a future approve-terminal kind repeating the ops.prIntent omission', async () => {
    insertOpsSession('task-1');
    const agent = makeApp();
    const now = Date.now();

    for (const kind of TERMINAL_ON_APPROVE_INTENT_KINDS) {
      const id = `guard-${kind}`;
      insertStagedIntent({
        id,
        kind,
        payload: '{}',
        payload_hash: 'hash',
        task_id: null,
        project_id: 'proj-1',
        session_id: SESSION_ID,
        group_id: null,
        milestone: null,
        state: 'staged',
        supersedes: null,
        annotation: null,
        decision_proposal: null,
        investigation: null,
        groom_proposal: null,
        advisory: null,
        disposition_reason: null,
        answer: null,
        applied_task_id: null,
        created_at: now,
        updated_at: now,
      });

      const res = await agent.post(`/api/staged-intents/${id}/apply`);

      expect(res.status).toBe(409);
      expect(String(res.body.error)).toContain(kind);
      expect(String(res.body.error)).toContain('approval is terminal for it');
      expect(String(res.body.error)).toContain('/staged-intents/:id/approve');
    }
  });
});
