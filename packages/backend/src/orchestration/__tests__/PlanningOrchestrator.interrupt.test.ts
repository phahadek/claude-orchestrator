import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'events';

vi.mock('../../db/db', async () => {
  const { setupTestDb } = await import('../../../test/helpers/setupTestDb.js');
  return { db: setupTestDb() };
});

vi.mock('../../tasks/TaskBackend', () => ({
  getTaskBackend: vi.fn(),
}));

import { db } from '../../db/db';
import { insertSession } from '../../db/queries';
import { PlanningOrchestrator } from '../PlanningOrchestrator';
import type { SessionManager } from '../../session/SessionManager';

const SESSION_ID = 'design-session-1';

function makeSessionManager(interrupted: boolean) {
  return Object.assign(new EventEmitter(), {
    enqueueFeedback: vi.fn().mockResolvedValue(undefined),
    endSession: vi.fn(),
    getLiveSession: vi.fn().mockReturnValue(undefined),
    wasTurnInterrupted: vi.fn().mockReturnValue(interrupted),
  }) as unknown as SessionManager & {
    enqueueFeedback: ReturnType<typeof vi.fn>;
  };
}

beforeEach(() => {
  db.prepare('DELETE FROM staged_intent').run();
  db.prepare('DELETE FROM sessions').run();
  insertSession({
    session_id: SESSION_ID,
    task_id: 'task-1',
    task_url: 'https://notion.so/task-1',
    project_context_url: 'https://notion.so/ctx',
    status: 'idle',
    started_at: Date.now(),
    session_type: 'design',
    project_id: null,
  });
});

async function park(sm: SessionManager): Promise<void> {
  sm.emit('message', {
    type: 'session_ended',
    sessionId: SESSION_ID,
    status: 'idle',
  });
  await new Promise((r) => setTimeout(r, 20));
}

describe('PlanningOrchestrator — operator-interrupted turn', () => {
  it('sends no terminal nudge when the turn was interrupted', async () => {
    const sm = makeSessionManager(true);
    new PlanningOrchestrator(sm);
    await park(sm);
    expect(sm.enqueueFeedback).not.toHaveBeenCalled();
  });

  it('takes no action on the turn-boundary result event of an interrupted turn', async () => {
    const sm = makeSessionManager(true);
    new PlanningOrchestrator(sm);
    sm.emit('message', {
      type: 'session_event',
      sessionId: SESSION_ID,
      eventType: 'result',
      content: '{}',
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(sm.wasTurnInterrupted).toHaveBeenCalledWith(SESSION_ID);
    expect(sm.enqueueFeedback).not.toHaveBeenCalled();
  });

  it('still nudges a non-interrupted turn in the same state', async () => {
    const sm = makeSessionManager(false);
    new PlanningOrchestrator(sm);
    await park(sm);
    expect(sm.enqueueFeedback).toHaveBeenCalled();
  });
});
