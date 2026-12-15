/**
 * SessionManager.interrupt(): live running sessions only. Anything else emits
 * session_action_failed, records an audit event, and writes nothing to any
 * process.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockDbQueries } from '../__tests__/helpers/mockDbQueries';

vi.mock('../db/queries.js', () =>
  mockDbQueries({
    getSession: vi.fn(),
  }),
);

vi.mock('../audit/AuditLog.js', () => ({ recordEvent: vi.fn() }));

vi.mock('../security/scrubSecrets.js', () => ({
  scrubSecrets: (s: string) => s,
}));

vi.mock('./AgentSession.js', () => ({
  AgentSession: vi.fn(),
  parseNotionPageIdDashed: vi.fn((s: string) => s),
}));

vi.mock('../tasks/taskId.js', () => ({
  formatTaskId: vi.fn((src: string, id: string) => `${src}:${id}`),
  normalizeBoardId: vi.fn((id: string) => id),
}));

vi.mock('./ContextBuilder.js', () => ({ buildSessionContext: vi.fn() }));

vi.mock('./orchestrator-claudemd.js', () => ({
  buildReviewClaudeMd: vi.fn().mockReturnValue(''),
}));

vi.mock('./branchModel.js', () => ({
  resolveStartingPoint: vi.fn(),
  ensureMilestoneBranch: vi.fn(),
  deriveBranchSlug: vi.fn(),
  resolveResumeBranchSlug: vi.fn(),
}));

vi.mock('./orchestrator-config.js', () => ({
  loadOrchestratorConfig: vi.fn().mockReturnValue({}),
}));

vi.mock('./WorktreeSetupError.js', () => ({
  WorktreeSetupError: class extends Error {},
}));

vi.mock('./CliSessionRunner.js', () => ({
  CliSessionRunner: vi.fn(),
  PreSpawnConfigError: class PreSpawnConfigError extends Error {},
}));

vi.mock('./ApiSessionRunner.js', () => ({ ApiSessionRunner: vi.fn() }));

vi.mock('./DockerSessionRunner.js', () => ({
  DockerSessionRunner: vi.fn(),
  reapOrphanContainers: vi.fn(),
}));

vi.mock('../config/corporateMode.js', () => ({
  getCorporateMode: vi.fn().mockReturnValue(false),
}));

vi.mock('../config.js', () => ({
  config: { projects: [] },
  getProjectById: vi.fn().mockReturnValue(null),
  normalizePath: (p: string) => p,
  runtimeSettings: { session_mode: 'cli', code_session_model: null },
}));

vi.mock('./sessionRecovery.js', () => ({ recoverSession: vi.fn() }));

vi.mock('./eventKind.js', () => ({ eventKind: vi.fn() }));

vi.mock('../tasks/TaskBackend.js', () => ({
  getTaskBackend: vi.fn().mockReturnValue({ updateStatus: vi.fn() }),
}));

vi.mock('../tasks/TaskStatusEngine.js', () => ({
  deriveDisplayStatusFromDb: vi.fn(),
}));

vi.mock('../routes/tasks.js', () => ({ emitTaskUpdated: vi.fn() }));

vi.mock('../notion/NotionClient.js', () => ({ parseSection: vi.fn() }));

vi.mock('../github/reviewUtils.js', () => ({
  formatReviewFeedback: vi.fn(),
  formatApprovedVerdictMessage: vi.fn(),
}));

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { SessionManager } from './SessionManager';
import { getSession } from '../db/queries';
import { recordEvent } from '../audit/AuditLog';

const SESSION_ID = 'sess-interrupt';

function seedLive(
  sm: SessionManager,
  interrupt: () => boolean,
  hasEnded = false,
) {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(
    SESSION_ID,
    { hasEnded, interrupt },
  );
}

function collect(sm: SessionManager) {
  const msgs: Array<Record<string, unknown>> = [];
  sm.on('message', (m: Record<string, unknown>) => msgs.push(m));
  return msgs;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('SessionManager.interrupt()', () => {
  it('unknown session: emits session_action_failed, audits the refusal, touches no process', () => {
    vi.mocked(getSession).mockReturnValue(undefined as never);
    const sm = new SessionManager();
    const msgs = collect(sm);

    expect(sm.interrupt(SESSION_ID)).toBe(false);

    expect(msgs).toEqual([
      expect.objectContaining({
        type: 'session_action_failed',
        action: 'interrupt',
        reason: 'not_live',
      }),
    ]);
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'session_interrupted',
        actor_type: 'operator',
      }),
    );
  });

  it('ended session: refuses without calling the transport', () => {
    vi.mocked(getSession).mockReturnValue({ status: 'running' } as never);
    const interrupt = vi.fn(() => true);
    const sm = new SessionManager();
    seedLive(sm, interrupt, true);
    const msgs = collect(sm);

    expect(sm.interrupt(SESSION_ID)).toBe(false);

    expect(interrupt).not.toHaveBeenCalled();
    expect(msgs[0]).toMatchObject({ type: 'session_action_failed' });
    expect(recordEvent).toHaveBeenCalledOnce();
  });

  it('idle session: refuses without calling the transport', () => {
    vi.mocked(getSession).mockReturnValue({ status: 'idle' } as never);
    const interrupt = vi.fn(() => true);
    const sm = new SessionManager();
    seedLive(sm, interrupt);
    const msgs = collect(sm);

    expect(sm.interrupt(SESSION_ID)).toBe(false);

    expect(interrupt).not.toHaveBeenCalled();
    expect(msgs[0]).toMatchObject({ reason: 'not_running' });
    expect(recordEvent).toHaveBeenCalledOnce();
  });

  it('running session: hands the interrupt to the session and audits it', () => {
    vi.mocked(getSession).mockReturnValue({ status: 'running' } as never);
    const interrupt = vi.fn(() => true);
    const sm = new SessionManager();
    seedLive(sm, interrupt);
    const msgs = collect(sm);

    expect(sm.interrupt(SESSION_ID)).toBe(true);

    expect(interrupt).toHaveBeenCalledOnce();
    expect(msgs).toEqual([]);
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'session_interrupted',
        payload: expect.objectContaining({ outcome: 'delivered' }),
      }),
    );
  });
});
