/**
 * Apply-time twin of stagedIntents.stageTimeRedrive.test.ts: a provider
 * exception thrown by applyIntent used to reach the operator as a raw error
 * with the staged intent left dangling — no route back to the session that
 * staged it, forcing a human to hand-paste the provider error into a manual
 * pushback. routeApplyTimeFailure closes that gap by reusing
 * PlanningOrchestrator's existing pushback-disposition path (the same
 * enqueue-and-resume mechanics an operator pushback already drives) rather
 * than adding a parallel one.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config')>()),
  getProjectById: () => undefined,
}));
import { EventEmitter } from 'events';
import express from 'express';
import supertest from 'supertest';

const { mockGetTaskBackend } = vi.hoisted(() => ({
  mockGetTaskBackend: vi.fn(),
}));

vi.mock('../../tasks/TaskBackend', () => ({
  getTaskBackend: mockGetTaskBackend,
}));

const { mockRecordEvent } = vi.hoisted(() => ({
  mockRecordEvent: vi.fn(),
}));

vi.mock('../../audit/AuditLog', () => ({
  recordEvent: mockRecordEvent,
}));

vi.mock('../../db/db', async () => {
  const { setupTestDb } = await import('../../../test/helpers/setupTestDb.js');
  return { db: setupTestDb() };
});

import { db } from '../../db/db';
import {
  insertSession,
  getSession,
  getStagedIntent,
  setStagedIntentAppliedTaskId,
  transitionStagedIntent,
  listStagedIntentsByGroup,
} from '../../db/queries';
import {
  createStagedIntentsRouter,
  stageIntent,
  translateApplyError,
  routeApplyTimeFailure,
  commitGroupIntents,
  routeStageTimeBlock,
} from '../stagedIntents';
import { PlanningOrchestrator } from '../../orchestration/PlanningOrchestrator';
import { NotionApiError } from '../../notion/types';

function makeSessionManager() {
  const sm = new EventEmitter();
  return Object.assign(sm, {
    enqueueFeedback: vi.fn().mockResolvedValue(undefined),
    endSession: vi.fn(),
    getLiveSession: vi.fn().mockReturnValue(undefined),
  });
}

function makeApp(planningOrchestrator: PlanningOrchestrator) {
  const app = express();
  app.use(express.json());
  app.use('/api', createStagedIntentsRouter(planningOrchestrator));
  return app;
}

function seedPlanningSession(sessionId: string, taskId: string = 'task-1') {
  insertSession({
    session_id: sessionId,
    task_id: taskId,
    task_url: null,
    project_context_url: null,
    status: 'idle',
    started_at: 0,
    session_type: 'groom',
    note: null,
    tags: null,
    total_input_tokens: 0,
    total_output_tokens: 0,
    compaction_count: 0,
    context_occupancy_tokens: 0,
    task_name: null,
    metadata: null,
    review_result: null,
    pause_reason: null,
    last_error_detail: null,
    events_pruned_at: null,
    granted_capabilities: '[]',
  });
}

// task.setProperties — a standalone (ungrouped) Ready-path-agnostic kind —
// exercises the /apply route's redrive logic; task.setDependsOn cannot be
// used here since it is a Ready-path member and must always carry a
// groupId (see ReadyPathMissingGroupError), which forces it through the
// group commit route instead of standalone /apply.
function stagePropertiesIntent(sessionId: string | null, taskId: string) {
  return stageIntent(
    'task.setProperties',
    { taskId, patch: { title: 'Renamed' } },
    'proj-1',
    null,
    sessionId,
  );
}

beforeEach(() => {
  mockGetTaskBackend.mockReset();
  mockRecordEvent.mockReset();
  db.prepare('DELETE FROM staged_intent').run();
  db.prepare('DELETE FROM staged_intent_group').run();
  db.prepare('DELETE FROM sessions').run();
});

describe('apply-time redrive — routeApplyTimeFailure via POST /staged-intents/:id/apply', () => {
  it('enqueues a pushback to the originating session carrying the failure reason, and resumes it', async () => {
    mockGetTaskBackend.mockReturnValue({
      type: 'notion',
      setProperties: vi
        .fn()
        .mockRejectedValue(new Error('backend write failed')),
    });

    const sm = makeSessionManager();
    const planningOrchestrator = new PlanningOrchestrator(sm as any);
    seedPlanningSession('session-1');
    const intent = stagePropertiesIntent('session-1', 'notion:task-1');

    const app = makeApp(planningOrchestrator);
    const res = await supertest(app)
      .post(`/api/staged-intents/${intent.id}/apply`)
      .send({});

    expect(res.status).toBe(500);
    expect(sm.enqueueFeedback).toHaveBeenCalledTimes(1);
    const [sessionId, source, message] = sm.enqueueFeedback.mock.calls[0];
    expect(sessionId).toBe('session-1');
    // An apply-time failure is validator-driven (the session's mistake to
    // fix), not an operator judgement call — it must route with a distinct
    // source, never the operator-disposition label/prefix an operator
    // pushback carries.
    expect(source).toBe('validation-error');
    expect(source).not.toBe('operator-disposition');
    expect(message).toContain('backend write failed');
    expect(message).toContain('failed validation');
    // The feedback text ("sent back for revision") and the state the intent
    // actually lands in (needs_revision) must be asserted together — an
    // apply-time failure is always a pushback, so the two cannot drift apart.
    expect(message).toContain('sent back for revision');
    expect(getStagedIntent(intent.id)!.state).toBe('needs_revision');

    // A validator-driven rejection is machine attribution, not an operator
    // decision — the audit trail must record it as such.
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'staged_intent_disposition',
        actor_type: 'system',
        payload: expect.objectContaining({
          intentId: intent.id,
          disposition: 'pushback',
          provenance: 'auto',
        }),
      }),
    );
  });

  it('an auto-rejected member is hidden from the decision surface while its session is still active, and surfaced once the session ends without correcting it', async () => {
    mockGetTaskBackend.mockReturnValue({
      type: 'notion',
      setProperties: vi
        .fn()
        .mockRejectedValue(new Error('backend write failed')),
    });

    const sm = makeSessionManager();
    const planningOrchestrator = new PlanningOrchestrator(sm as any);
    seedPlanningSession('session-visibility');
    const intent = stagePropertiesIntent('session-visibility', 'notion:task-1');

    const app = makeApp(planningOrchestrator);
    await supertest(app)
      .post(`/api/staged-intents/${intent.id}/apply`)
      .send({});
    expect(getStagedIntent(intent.id)!.state).toBe('needs_revision');

    // Session still active (idle, not terminal) — the session still has a
    // turn coming to correct this by superseding it, so it stays out of the
    // operator's decision queue.
    const whileActive = await supertest(app).get(
      '/api/staged-intents?sessionId=session-visibility',
    );
    expect(
      whileActive.body.intents.map((i: { id: string }) => i.id),
    ).not.toContain(intent.id);

    // Session ends without correcting it — no further session-side fix is
    // coming, so it surfaces for the operator to decline.
    db.prepare('UPDATE sessions SET status = ? WHERE session_id = ?').run(
      'done',
      'session-visibility',
    );
    const afterEnded = await supertest(app).get(
      '/api/staged-intents?sessionId=session-visibility',
    );
    expect(afterEnded.body.intents.map((i: { id: string }) => i.id)).toContain(
      intent.id,
    );
  });

  it('a session superseding an auto-rejected group member unblocks the group commit guard — no operator action required', async () => {
    const setProperties = vi
      .fn()
      .mockRejectedValueOnce(new Error('backend write failed'))
      .mockResolvedValue(undefined);
    mockGetTaskBackend.mockReturnValue({ type: 'notion', setProperties });

    const sm = makeSessionManager();
    const planningOrchestrator = new PlanningOrchestrator(sm as any);
    seedPlanningSession('session-group-unblock', 'notion:task-group');
    const groupId = 'group-auto-reject-unblock';
    const intent = stageIntent(
      'task.setProperties',
      { taskId: 'notion:task-group', patch: { title: 'Renamed' } },
      'proj-1',
      groupId,
      'session-group-unblock',
    );

    const app = makeApp(planningOrchestrator);
    await supertest(app)
      .post(`/api/staged-intents/${intent.id}/approve`)
      .send({});

    // First attempt: the member is `approved`, so precheckGroupCommit lets
    // the commit through to applyIntent, which fails and auto-rejects the
    // member to needs_revision.
    const commitFails = await supertest(app)
      .post(`/api/staged-intents/group/${groupId}/commit`)
      .send({});
    expect(commitFails.status).toBe(500);
    expect(getStagedIntent(intent.id)!.state).toBe('needs_revision');

    // A retry now finds the member already blocked and refuses up front.
    const commitBlocked = await supertest(app)
      .post(`/api/staged-intents/group/${groupId}/commit`)
      .send({});
    expect(commitBlocked.status).toBe(409);
    expect(commitBlocked.body.blockingId).toBe(intent.id);

    // The staging session, not an operator, corrects the mistake by
    // superseding the auto-rejected member.
    const corrected = stageIntent(
      'task.setProperties',
      { taskId: 'notion:task-group', patch: { title: 'Renamed correctly' } },
      'proj-1',
      groupId,
      'session-group-unblock',
      null,
      null,
      intent.id,
    );
    expect(getStagedIntent(intent.id)!.state).toBe('superseded');
    await supertest(app)
      .post(`/api/staged-intents/${corrected.id}/approve`)
      .send({});

    const commitAfter = await supertest(app)
      .post(`/api/staged-intents/group/${groupId}/commit`)
      .send({});
    expect(commitAfter.status).toBe(200);
    expect(commitAfter.body.committed).toEqual([corrected.id]);
  });

  it('an apply-time failure lands in needs_revision and can be superseded by the staging session', async () => {
    mockGetTaskBackend.mockReturnValue({
      type: 'notion',
      setProperties: vi
        .fn()
        .mockRejectedValue(new Error('backend write failed')),
    });

    const sm = makeSessionManager();
    const planningOrchestrator = new PlanningOrchestrator(sm as any);
    seedPlanningSession('session-6', 'task-6');
    const intent = stagePropertiesIntent('session-6', 'notion:task-6');

    const app = makeApp(planningOrchestrator);
    await supertest(app)
      .post(`/api/staged-intents/${intent.id}/apply`)
      .send({});

    expect(getStagedIntent(intent.id)!.state).toBe('needs_revision');

    const corrected = stageIntent(
      'task.setProperties',
      { taskId: 'notion:task-6', patch: { title: 'Renamed again' } },
      'proj-1',
      null,
      'session-6',
      null,
      null,
      intent.id,
    );

    expect(getStagedIntent(corrected.id)!.supersedes).toBe(intent.id);
    expect(getStagedIntent(intent.id)!.state).toBe('superseded');
  });

  it('does not auto-retry the apply — the backend write is attempted exactly once, and the intent requires a fresh disposition', async () => {
    const setProperties = vi
      .fn()
      .mockRejectedValue(new Error('backend write failed'));
    mockGetTaskBackend.mockReturnValue({ type: 'notion', setProperties });

    const sm = makeSessionManager();
    const planningOrchestrator = new PlanningOrchestrator(sm as any);
    seedPlanningSession('session-2', 'task-2');
    const intent = stagePropertiesIntent('session-2', 'notion:task-2');

    const app = makeApp(planningOrchestrator);
    await supertest(app)
      .post(`/api/staged-intents/${intent.id}/apply`)
      .send({});

    expect(setProperties).toHaveBeenCalledTimes(1);

    // The intent is no longer live/appliable — a retry against the same id
    // 404s rather than re-invoking applyIntent.
    const retry = await supertest(app)
      .post(`/api/staged-intents/${intent.id}/apply`)
      .send({});
    expect(retry.status).toBe(404);
    expect(setProperties).toHaveBeenCalledTimes(1);
  });

  it('translates a Notion object_not_found into a message naming the unresolvable task id, not the raw sharing-permissions text', async () => {
    const notionError = new NotionApiError(
      404,
      '{"object":"error","status":404,"code":"object_not_found",' +
        '"message":"Could not find page with ID: 3a922f91-52f3-8151-9de8-e513f7b9de4d. ' +
        'Make sure the relevant pages and databases are shared with your integration."}',
    );
    mockGetTaskBackend.mockReturnValue({
      type: 'notion',
      setProperties: vi.fn().mockRejectedValue(notionError),
    });

    const sm = makeSessionManager();
    const planningOrchestrator = new PlanningOrchestrator(sm as any);
    seedPlanningSession('session-3', '3a922f91-52f3-8151-9de8-e513f7b9de4d');
    const intent = stagePropertiesIntent(
      'session-3',
      '3a922f91-52f3-8151-9de8-e513f7b9de4d',
    );

    const app = makeApp(planningOrchestrator);
    const res = await supertest(app)
      .post(`/api/staged-intents/${intent.id}/apply`)
      .send({});

    expect(res.body.error).toContain('3a922f91-52f3-8151-9de8-e513f7b9de4d');
    expect(res.body.error).not.toMatch(/shared with your integration/);

    const [, , message] = sm.enqueueFeedback.mock.calls[0];
    expect(message).toContain('3a922f91-52f3-8151-9de8-e513f7b9de4d');
    expect(message).not.toMatch(/shared with your integration/);
  });

  it('an apply-time failure whose originating session no longer exists surfaces to the operator instead of being dropped', async () => {
    mockGetTaskBackend.mockReturnValue({
      type: 'notion',
      setProperties: vi
        .fn()
        .mockRejectedValue(new Error('backend write failed')),
    });

    const sm = makeSessionManager();
    const planningOrchestrator = new PlanningOrchestrator(sm as any);
    // No seedPlanningSession call — 'session-dead' has no session row.
    const intent = stagePropertiesIntent('session-dead', 'notion:task-4');

    const app = makeApp(planningOrchestrator);
    const res = await supertest(app)
      .post(`/api/staged-intents/${intent.id}/apply`)
      .send({});

    expect(res.status).toBe(500);
    expect(res.body.error).toContain('backend write failed');
    expect(res.body.redrivenToSession).toBe(false);
    expect(sm.enqueueFeedback).not.toHaveBeenCalled();
    expect(getSession('session-dead')).toBeUndefined();
  });

  it('a successful apply is unaffected — no redrive on the happy path', async () => {
    const setProperties = vi.fn().mockResolvedValue(undefined);
    mockGetTaskBackend.mockReturnValue({ type: 'notion', setProperties });

    const sm = makeSessionManager();
    const planningOrchestrator = new PlanningOrchestrator(sm as any);
    seedPlanningSession('session-5', 'task-5');
    const intent = stagePropertiesIntent('session-5', 'notion:task-5');

    const app = makeApp(planningOrchestrator);
    const res = await supertest(app)
      .post(`/api/staged-intents/${intent.id}/apply`)
      .send({});

    expect(res.status).toBe(200);
    expect(setProperties).toHaveBeenCalledTimes(1);
    // The session may still get a coalesced approval acknowledgment, but
    // never a pushback — there was no failure to redrive.
    for (const call of sm.enqueueFeedback.mock.calls) {
      expect(call[2]).not.toMatch(/sent back for revision/);
    }
  });
});

// ── task.create supersede of an already-applied intent — non-idempotent
// apply's exposure under the supersede model ────────────────────────────────
//
// task.create's apply is not idempotent: each application mints a new task.
// The state machine's supersede/dedup logic assumes a still-staged/approved
// target hasn't taken effect yet — true for every other kind (each of their
// applies converges on the same end state, so a stale assumption costs
// nothing), but false for a create whose own apply raced a concurrent
// supersede of its row and never reached `committed`, even though the task it
// created is real. `applied_task_id` (set the instant the create's backend
// write succeeds, independent of that row's own state transition) is the
// fix's source of truth for "did this already happen" instead of `state`.
describe('task.create supersede of an already-applied intent', () => {
  it('a task.create superseding an intent whose apply already produced a task refuses instead of creating a second one', async () => {
    const createTask = vi.fn().mockResolvedValue('notion:task-original');
    mockGetTaskBackend.mockReturnValue({ type: 'notion', createTask });

    seedPlanningSession('session-create-1', 'task-parent-1');
    const original = stageIntent(
      'task.create',
      { title: 'New follow-on', body: 'x', databaseId: 'db-1' },
      'proj-1',
      null,
      'session-create-1',
    );

    // The race this fix closes: the original's create already ran (a real
    // task exists) but its own staged -> committed transition hasn't landed
    // yet, so the row still reads 'staged' — exactly the state an explicit
    // supersede is allowed to target.
    setStagedIntentAppliedTaskId(original.id, 'notion:task-original');

    const superseding = stageIntent(
      'task.create',
      { title: 'New follow-on (corrected)', body: 'y', databaseId: 'db-1' },
      'proj-1',
      null,
      'session-create-1',
      null,
      null,
      original.id,
    );
    expect(superseding.supersedes).toBe(original.id);
    expect(getStagedIntent(original.id)!.state).toBe('superseded');

    const sm = makeSessionManager();
    const planningOrchestrator = new PlanningOrchestrator(sm as any);
    const app = makeApp(planningOrchestrator);
    const res = await supertest(app)
      .post(`/api/staged-intents/${superseding.id}/apply`)
      .send({});

    expect(res.status).toBe(500);
    expect(res.body.error).toContain(original.id);
    expect(res.body.error).toContain('notion:task-original');
    expect(createTask).not.toHaveBeenCalled();
    expect(getStagedIntent(superseding.id)!.state).toBe('needs_revision');

    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'staged_intent_create_supersede_noop',
        actor_type: 'system',
        payload: expect.objectContaining({
          supersedingIntentId: superseding.id,
          supersededIntentId: original.id,
          resultId: 'notion:task-original',
        }),
      }),
    );
  });

  it('a task.create superseding an intent that has not applied yet still creates exactly one task, as today', async () => {
    const createTask = vi.fn().mockResolvedValue('notion:task-new');
    mockGetTaskBackend.mockReturnValue({ type: 'notion', createTask });

    seedPlanningSession('session-create-2', 'task-parent-2');
    const original = stageIntent(
      'task.create',
      { title: 'New follow-on', body: 'x', databaseId: 'db-1' },
      'proj-1',
      null,
      'session-create-2',
    );

    const superseding = stageIntent(
      'task.create',
      { title: 'New follow-on (corrected)', body: 'y', databaseId: 'db-1' },
      'proj-1',
      null,
      'session-create-2',
      null,
      null,
      original.id,
    );
    expect(getStagedIntent(original.id)!.state).toBe('superseded');

    const sm = makeSessionManager();
    const planningOrchestrator = new PlanningOrchestrator(sm as any);
    const app = makeApp(planningOrchestrator);
    const res = await supertest(app)
      .post(`/api/staged-intents/${superseding.id}/apply`)
      .send({});

    expect(res.status).toBe(200);
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(getStagedIntent(superseding.id)!.state).toBe('committed');
    expect(getStagedIntent(superseding.id)!.applied_task_id).toBe(
      'notion:task-new',
    );
  });

  it('supersede behaviour for a non-create kind is unchanged — applied_task_id is never consulted', async () => {
    const setProperties = vi.fn().mockResolvedValue(undefined);
    mockGetTaskBackend.mockReturnValue({ type: 'notion', setProperties });

    const sm = makeSessionManager();
    const planningOrchestrator = new PlanningOrchestrator(sm as any);
    seedPlanningSession('session-create-3', 'task-7');
    const original = stagePropertiesIntent('session-create-3', 'notion:task-7');

    const superseding = stageIntent(
      'task.setProperties',
      { taskId: 'notion:task-7', patch: { title: 'Renamed twice' } },
      'proj-1',
      null,
      'session-create-3',
      null,
      null,
      original.id,
    );

    const app = makeApp(planningOrchestrator);
    const res = await supertest(app)
      .post(`/api/staged-intents/${superseding.id}/apply`)
      .send({});

    expect(res.status).toBe(200);
    expect(setProperties).toHaveBeenCalledTimes(1);
    expect(getStagedIntent(superseding.id)!.state).toBe('committed');
    expect(getStagedIntent(superseding.id)!.applied_task_id ?? null).toBeNull();
  });
});

describe('translateApplyError', () => {
  it('renames a Notion object_not_found to the unresolvable task id rather than the sharing-permissions text', () => {
    const notionError = new NotionApiError(
      404,
      'Could not find page with ID: abc-123. Make sure the relevant pages and databases are shared with your integration.',
    );
    const message = translateApplyError(notionError, {
      id: 'intent-1',
      kind: 'task.setDependsOn',
      payload: { taskId: 'abc-123', dependsOn: [] },
      projectId: 'proj-1',
      createdAt: 0,
      sessionId: 'session-1',
      state: 'approved',
      supersedes: null,
      annotation: null,
      groupId: null,
      decisionProposal: null,
      groomProposal: null,
      advisory: null,
      dispositionReason: null,
      answer: null,
    });

    expect(message).toContain('abc-123');
    expect(message).not.toMatch(/shared with your integration/);
  });

  it('passes an unrelated error through unchanged', () => {
    const message = translateApplyError(new Error('backend write failed'), {
      id: 'intent-1',
      kind: 'task.setDependsOn',
      payload: { taskId: 'abc-123', dependsOn: [] },
      projectId: 'proj-1',
      createdAt: 0,
      sessionId: 'session-1',
      state: 'approved',
      supersedes: null,
      annotation: null,
      groupId: null,
      decisionProposal: null,
      groomProposal: null,
      advisory: null,
      dispositionReason: null,
      answer: null,
    });

    expect(message).toBe('backend write failed');
  });

  function makePatchBodySectionIntent(overrides: {
    sessionId: string;
    taskId: string;
    section: string;
    find: string;
    id: string;
  }) {
    return {
      id: overrides.id,
      kind: 'task.patchBodySection',
      payload: {
        taskId: overrides.taskId,
        section: overrides.section,
        operation: 'replace' as const,
        find: overrides.find,
        replaceWith: 'new text',
      },
      projectId: 'proj-1',
      createdAt: 0,
      sessionId: overrides.sessionId,
      state: 'approved' as const,
      supersedes: null,
      annotation: null,
      groupId: null,
      decisionProposal: null,
      groomProposal: null,
      advisory: null,
      dispositionReason: null,
      answer: null,
    };
  }

  it('surfaces a distinctly stronger re-fetch instruction on the 2nd consecutive identical patchBodySection mismatch in one session', () => {
    const notFoundError = new Error(
      '[NotionClient] patchBodySection: text to replace not found in section "Context" of task ' +
        'notion:task-1. Section text was: some text',
    );
    const intent = makePatchBodySectionIntent({
      sessionId: 'session-repeat-1',
      taskId: 'notion:task-1',
      section: 'Context',
      find: 'the exact phrase',
      id: 'intent-a',
    });

    const first = translateApplyError(notFoundError, intent);
    expect(first).not.toMatch(/re-fetch/i);

    const second = translateApplyError(notFoundError, {
      ...intent,
      id: 'intent-b',
    });
    expect(second).toMatch(/re-fetch/i);
    expect(second).toContain(
      'This is the same "text to replace not found" mismatch as the previous attempt',
    );
  });

  it('keeps surfacing the same stronger message on a 3rd-plus identical failure — no new escalation beyond the existing rejection', () => {
    const notFoundError = new Error(
      '[NotionClient] patchBodySection: text to replace not found in section "Context" of task ' +
        'notion:task-2. Section text was: some text',
    );
    const intent = makePatchBodySectionIntent({
      sessionId: 'session-repeat-2',
      taskId: 'notion:task-2',
      section: 'Context',
      find: 'another phrase',
      id: 'intent-c',
    });

    translateApplyError(notFoundError, intent);
    const second = translateApplyError(notFoundError, {
      ...intent,
      id: 'intent-d',
    });
    const third = translateApplyError(notFoundError, {
      ...intent,
      id: 'intent-e',
    });

    expect(second).toBe(third);
    expect(third).toMatch(/re-fetch/i);
  });

  it('does not strengthen the message when the session, task, section, or find text differs from the prior failure', () => {
    const notFoundError = new Error(
      '[NotionClient] patchBodySection: text to replace not found in section "Context" of task ' +
        'notion:task-3. Section text was: some text',
    );
    const base = makePatchBodySectionIntent({
      sessionId: 'session-repeat-3',
      taskId: 'notion:task-3',
      section: 'Context',
      find: 'phrase one',
      id: 'intent-f',
    });
    translateApplyError(notFoundError, base);

    const differentFind = makePatchBodySectionIntent({
      sessionId: 'session-repeat-3',
      taskId: 'notion:task-3',
      section: 'Context',
      find: 'phrase two',
      id: 'intent-g',
    });
    expect(translateApplyError(notFoundError, differentFind)).not.toMatch(
      /re-fetch/i,
    );
  });
});

// ── idempotent routeApplyTimeFailure — a losing concurrent group-commit
// invocation must not throw IllegalStagedIntentTransitionError ────────────
//
// commitGroupIntents' blocked-member guard reads state at entry, before
// either invocation writes, so two concurrent commits over the same failing
// member can both reach routeApplyTimeFailure with a stale pre-failure row.
// Re-issuing the same pushback transition on an already-blocked row used to
// throw out of the unguarded async route handler, destroying the structured
// commit report (committed/failedId/remaining) the throw bypasses.
describe('routeApplyTimeFailure — idempotent on an already-blocked row', () => {
  it('returns normally, not throwing, when the row is already at needs_revision', async () => {
    mockGetTaskBackend.mockReturnValue({
      type: 'notion',
      setProperties: vi.fn(),
    });
    seedPlanningSession('session-idem-1', 'notion:task-idem-1');
    const intent = stagePropertiesIntent(
      'session-idem-1',
      'notion:task-idem-1',
    );
    transitionStagedIntent(intent.id, 'needs_revision', {
      dispositionReason: 'prior failure',
    });
    const row = getStagedIntent(intent.id)!;

    const sm = makeSessionManager();
    const planningOrchestrator = new PlanningOrchestrator(sm as any);

    await expect(
      routeApplyTimeFailure(
        row,
        new Error('backend write failed'),
        planningOrchestrator,
      ),
    ).resolves.toEqual(
      expect.objectContaining({
        reason: expect.stringContaining('backend write failed'),
      }),
    );
    expect(getStagedIntent(intent.id)!.state).toBe('needs_revision');
  });

  it('returns normally, not throwing, when the row is already at pending_verification', async () => {
    mockGetTaskBackend.mockReturnValue({
      type: 'notion',
      setProperties: vi.fn(),
    });
    seedPlanningSession('session-idem-2', 'notion:task-idem-2');
    const intent = stagePropertiesIntent(
      'session-idem-2',
      'notion:task-idem-2',
    );
    transitionStagedIntent(intent.id, 'pending_verification');
    const row = getStagedIntent(intent.id)!;

    const sm = makeSessionManager();
    const planningOrchestrator = new PlanningOrchestrator(sm as any);

    await expect(
      routeApplyTimeFailure(
        row,
        new Error('backend write failed'),
        planningOrchestrator,
      ),
    ).resolves.toEqual(
      expect.objectContaining({
        reason: expect.stringContaining('backend write failed'),
      }),
    );
    expect(getStagedIntent(intent.id)!.state).toBe('pending_verification');
  });

  it('returns the same translated reason for the already-blocked case as the first-failure case', async () => {
    mockGetTaskBackend.mockReturnValue({
      type: 'notion',
      setProperties: vi.fn(),
    });
    seedPlanningSession('session-idem-3', 'notion:task-idem-3');
    const intent = stagePropertiesIntent(
      'session-idem-3',
      'notion:task-idem-3',
    );
    // Captured before either call transitions the row — the same stale
    // snapshot a losing concurrent invocation would be holding.
    const staleRow = getStagedIntent(intent.id)!;
    const err = new Error('backend write failed');

    const sm = makeSessionManager();
    const planningOrchestrator = new PlanningOrchestrator(sm as any);

    const first = await routeApplyTimeFailure(
      staleRow,
      err,
      planningOrchestrator,
    );
    expect(getStagedIntent(intent.id)!.state).toBe('needs_revision');

    const second = await routeApplyTimeFailure(
      staleRow,
      err,
      planningOrchestrator,
    );
    expect(second.reason).toBe(first.reason);
  });

  it('the first-failure path still transitions to needs_revision and records exactly one staged_intent_disposition event', async () => {
    mockGetTaskBackend.mockReturnValue({
      type: 'notion',
      setProperties: vi.fn(),
    });
    seedPlanningSession('session-idem-4', 'notion:task-idem-4');
    const intent = stagePropertiesIntent(
      'session-idem-4',
      'notion:task-idem-4',
    );
    const row = getStagedIntent(intent.id)!;
    const sm = makeSessionManager();
    const planningOrchestrator = new PlanningOrchestrator(sm as any);
    mockRecordEvent.mockClear();

    await routeApplyTimeFailure(
      row,
      new Error('backend write failed'),
      planningOrchestrator,
    );

    expect(getStagedIntent(intent.id)!.state).toBe('needs_revision');
    const dispositionEvents = mockRecordEvent.mock.calls.filter(
      ([evt]) => evt.event_type === 'staged_intent_disposition',
    );
    expect(dispositionEvents).toHaveLength(1);
  });

  it('two concurrent commitGroupIntents calls over the same failing member both return a structured result instead of one throwing', async () => {
    const setProperties = vi
      .fn()
      .mockRejectedValue(new Error('backend write failed'));
    mockGetTaskBackend.mockReturnValue({ type: 'notion', setProperties });

    const sm = makeSessionManager();
    const planningOrchestrator = new PlanningOrchestrator(sm as any);
    seedPlanningSession('session-race', 'notion:task-race');
    const groupId = 'group-race';
    const intent = stageIntent(
      'task.setProperties',
      { taskId: 'notion:task-race', patch: { title: 'Renamed' } },
      'proj-1',
      groupId,
      'session-race',
    );
    transitionStagedIntent(intent.id, 'approved');

    // Fired without awaiting between them: both invocations run their
    // synchronous entry checks (blocked-member guard, live-member filter)
    // against the same unmodified row before either reaches its first
    // `await applyIntent(...)` and yields — reproducing the race two
    // concurrent group-commit requests would hit.
    const [result1, result2] = await Promise.all([
      commitGroupIntents(
        groupId,
        { override: false, reason: '', actorType: 'human' },
        planningOrchestrator,
        sm as any,
      ),
      commitGroupIntents(
        groupId,
        { override: false, reason: '', actorType: 'human' },
        planningOrchestrator,
        sm as any,
      ),
    ]);

    for (const result of [result1, result2]) {
      expect(result.status).toBe(500);
      expect(result.body.committed).toEqual([]);
      expect(result.body.failedId).toBe(intent.id);
      expect(result.body.remaining).toEqual([]);
    }
    expect(getStagedIntent(intent.id)!.state).toBe('needs_revision');
  });
});

describe('commitGroupIntents — transient Notion apply failure keeps the group approved and re-commits server-side', () => {
  const commitOpts = {
    override: false,
    reason: '',
    actorType: 'human' as const,
  };

  function stageTwoMemberGroup(groupId: string) {
    seedPlanningSession(`session-${groupId}`, `notion:t-${groupId}`);
    const first = stageIntent(
      'task.setProperties',
      { taskId: `notion:t-${groupId}`, patch: { title: 'A' } },
      'proj-1',
      groupId,
      `session-${groupId}`,
    );
    const second = stageIntent(
      'task.archive',
      { taskId: `notion:t-${groupId}` },
      'proj-1',
      groupId,
      `session-${groupId}`,
    );
    transitionStagedIntent(first.id, 'approved');
    transitionStagedIntent(second.id, 'approved');
    return { first, second };
  }

  function backendFailingSecond(error: Error, failCount: number) {
    let failures = 0;
    const archive = vi.fn(async () => {
      if (failures < failCount) {
        failures += 1;
        throw error;
      }
    });
    mockGetTaskBackend.mockReturnValue({
      type: 'notion',
      setProperties: vi.fn().mockResolvedValue(undefined),
      archive,
    });
    return archive;
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a 409 on one member leaves the rest approved with the annotation and sends no pushback', async () => {
    backendFailingSecond(new NotionApiError(409, 'conflict_error'), 99);
    const sm = makeSessionManager();
    const po = new PlanningOrchestrator(sm as any);
    const { first, second } = stageTwoMemberGroup('g-transient');

    const result = await commitGroupIntents(
      'g-transient',
      commitOpts,
      po,
      sm as any,
    );

    expect(result.status).toBe(503);
    expect(result.body.retryable).toBe(true);
    expect(result.body.failedId).toBe(second.id);
    expect(result.body.committed).toEqual([first.id]);
    expect(getStagedIntent(first.id)!.state).toBe('committed');
    const failed = getStagedIntent(second.id)!;
    expect(failed.state).toBe('approved');
    expect(JSON.parse(failed.annotation!).transientApplyFailure).toMatchObject({
      status: 409,
      attempt: 1,
    });
    expect(sm.enqueueFeedback).not.toHaveBeenCalled();
  });

  it('the scheduled retry commits the remaining members and audits with the original actor type', async () => {
    backendFailingSecond(new NotionApiError(409, 'conflict_error'), 1);
    const sm = makeSessionManager();
    const po = new PlanningOrchestrator(sm as any);
    const { second } = stageTwoMemberGroup('g-retry-ok');

    await commitGroupIntents('g-retry-ok', commitOpts, po, sm as any);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(getStagedIntent(second.id)!.state).toBe('committed');
    expect(mockRecordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'staged_intent_group_committed',
        actor_type: 'human',
        payload: expect.objectContaining({ outcome: 'committed' }),
      }),
    );
  });

  it('after three failed retries the failed member is routed back as routeApplyTimeFailure does', async () => {
    const archive = backendFailingSecond(
      new NotionApiError(503, 'unavailable'),
      99,
    );
    const sm = makeSessionManager();
    const po = new PlanningOrchestrator(sm as any);
    const { second } = stageTwoMemberGroup('g-exhaust');

    await commitGroupIntents('g-exhaust', commitOpts, po, sm as any);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getStagedIntent(second.id)!.state).toBe('approved');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(getStagedIntent(second.id)!.state).toBe('approved');
    expect(sm.enqueueFeedback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15 * 60_000);

    expect(getStagedIntent(second.id)!.state).toBe('needs_revision');
    expect(sm.enqueueFeedback).toHaveBeenCalledTimes(1);
    expect(archive).toHaveBeenCalledTimes(4);
  });

  it('a non-transient NotionApiError 400 is routed back immediately', async () => {
    backendFailingSecond(new NotionApiError(400, 'validation_error'), 99);
    const sm = makeSessionManager();
    const po = new PlanningOrchestrator(sm as any);
    const { second } = stageTwoMemberGroup('g-400');

    const result = await commitGroupIntents('g-400', commitOpts, po, sm as any);

    expect(result.status).toBe(500);
    expect(getStagedIntent(second.id)!.state).toBe('needs_revision');
    expect(sm.enqueueFeedback).toHaveBeenCalledTimes(1);
  });

  it('a manual re-commit cancels the pending retry timer, so only one retry chain runs', async () => {
    const archive = backendFailingSecond(
      new NotionApiError(409, 'conflict_error'),
      99,
    );
    const sm = makeSessionManager();
    const po = new PlanningOrchestrator(sm as any);
    stageTwoMemberGroup('g-dedupe');

    await commitGroupIntents('g-dedupe', commitOpts, po, sm as any);
    await commitGroupIntents('g-dedupe', commitOpts, po, sm as any);
    expect(archive).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(archive).toHaveBeenCalledTimes(3);
  });

  it('preserves existing annotation content when recording the transient failure', async () => {
    backendFailingSecond(new NotionApiError(429, 'rate_limited'), 99);
    const sm = makeSessionManager();
    const po = new PlanningOrchestrator(sm as any);
    const { second } = stageTwoMemberGroup('g-annot');
    db.prepare('UPDATE staged_intent SET annotation = ? WHERE id = ?').run(
      JSON.stringify({ keep: 'me' }),
      second.id,
    );

    await commitGroupIntents('g-annot', commitOpts, po, sm as any);

    const annotation = JSON.parse(getStagedIntent(second.id)!.annotation!);
    expect(annotation.keep).toBe('me');
    expect(annotation.transientApplyFailure.status).toBe(429);
  });

  it('a retry for a group whose members were withdrawn meanwhile commits nothing and does not throw', async () => {
    const archive = backendFailingSecond(
      new NotionApiError(409, 'conflict_error'),
      99,
    );
    const sm = makeSessionManager();
    const po = new PlanningOrchestrator(sm as any);
    const { second } = stageTwoMemberGroup('g-withdrawn');

    await commitGroupIntents('g-withdrawn', commitOpts, po, sm as any);
    transitionStagedIntent(second.id, 'withdrawn');
    const callsBefore = archive.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(archive.mock.calls.length).toBe(callsBefore);
    expect(getStagedIntent(second.id)!.state).toBe('withdrawn');
  });
});

/**
 * Sibling coverage for the commit-time precheck routing added alongside
 * routeApplyTimeFailure/routeStageTimeBlock's own redrive paths: it shares
 * routeStageTimeBlock's MAX_AUTO_REVISE_ROUNDS budget (keyed by groupId),
 * not a fresh one, so a stage-time block already consumed for a group counts
 * against a commit-time block discovered for the same group right after.
 */
describe("commit-time precheck routing shares routeStageTimeBlock's auto-revise budget", () => {
  it('a group that already consumed a round at stage time escalates immediately on its next commit-time block instead of getting a fresh budget', async () => {
    mockGetTaskBackend.mockReturnValue({
      type: 'notion',
      fetchTaskPage: vi
        .fn()
        .mockResolvedValue('## Open Questions\n- Still unresolved?\n'),
      updateStatus: vi.fn().mockResolvedValue(undefined),
      setDependsOn: vi.fn().mockResolvedValue(undefined),
    });
    const sm = makeSessionManager();
    const groupId = 'group-shared-budget';
    const taskId = 'notion:task-shared-budget';

    // Round 1 — a stage-time block for this group, routed via
    // routeStageTimeBlock (the same budget the commit-time path shares).
    const staged = stageIntent(
      'task.setStatus',
      {
        taskId,
        status: 'Ready',
        groomingGate: {
          type: '💻 Code',
          size_check: { decision: 'n/a' },
          type_check: { decision: 'none' },
          seam_check: { decision: 'n/a' },
        },
      },
      'proj-1',
      groupId,
      'session-shared',
    );
    const checked = await routeStageTimeBlock(staged, sm as any);
    expect(checked.state).toBe('needs_revision');
    expect(sm.enqueueFeedback).toHaveBeenCalledTimes(1);

    // Clear the hidden member so it doesn't trip commitGroupIntents' own
    // blocked-member guard (a separate 409 this task doesn't touch).
    db.prepare('DELETE FROM staged_intent WHERE id = ?').run(checked.id);

    // Round 2 — a fresh pair of members for the same group, blocked at
    // commit time by the grooming promotion gate (missing size_check).
    stageIntent(
      'task.setDependsOn',
      { taskId, dependsOn: [] },
      'proj-1',
      groupId,
      'session-shared',
    );
    stageIntent(
      'task.setStatus',
      {
        taskId,
        status: 'Ready',
        groomingGate: { type: '💻 Code', type_check: { decision: 'none' } },
      },
      'proj-1',
      groupId,
      'session-shared',
    );
    for (const row of listStagedIntentsByGroup(groupId)) {
      transitionStagedIntent(row.id, 'approved');
    }

    const result = await commitGroupIntents(
      groupId,
      { override: false, reason: '', actorType: 'human' },
      undefined,
      sm as any,
    );

    expect(result.status).toBe(409);
    // The group's budget was already spent by the stage-time block above —
    // this 2nd consecutive failure for the same groupId escalates instead
    // of enqueueing a 2nd feedback message.
    expect(sm.enqueueFeedback).toHaveBeenCalledTimes(1);
  });
});
