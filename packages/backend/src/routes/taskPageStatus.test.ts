import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

vi.mock('../db/db.js', async () => {
  const { setupTestDb } = await import('../../test/helpers/setupTestDb.js');
  return { db: setupTestDb() };
});

const mockFetchTaskSummary = vi.fn(
  async () => null as { title: string; type: string; status: string } | null,
);

vi.mock('../tasks/TaskBackend', () => ({
  getTaskBackend: vi.fn(() => ({ fetchTaskSummary: mockFetchTaskSummary })),
}));

vi.mock('../config', () => ({
  getAllProjects: vi.fn(() => [{ id: 'proj-1' }]),
}));

import { db } from '../db/db';
import { createTaskPageStatusRouter } from './taskPageStatus';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', createTaskPageStatusRouter());
  return app;
}

beforeEach(() => {
  db.prepare('DELETE FROM devices').run();
  mockFetchTaskSummary.mockReset();
});

describe('GET /api/task-page-status/:pageId', () => {
  it('returns the status of a known task with the guidance text', async () => {
    mockFetchTaskSummary.mockResolvedValue({
      title: 'T',
      type: '💻 Code',
      status: '🗂️ Ready',
    });
    const res = await request(makeApp()).get('/api/task-page-status/page-1');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('🗂️ Ready');
    expect(res.body.projectId).toBe('proj-1');
    expect(res.body.guidance).toContain('past Backlog');
  });

  describe('opsJournal flag', () => {
    const UUID = '43522f91-52f3-8125-aaaa-bbbbccccdddd';

    beforeEach(() => {
      db.prepare('DELETE FROM ops_journal').run();
      mockFetchTaskSummary.mockResolvedValue({
        title: 'T',
        type: '🔧 Operational',
        status: '🗂️ Ready',
      });
    });

    function seedJournal() {
      db.prepare(
        `INSERT INTO ops_journal (task_id, project, milestone, state, updated_at)
         VALUES (?, 'proj-1', 'M9', 'pending', ?)`,
      ).run(UUID, new Date().toISOString());
    }

    it('is true for a task with an ops_journal row', async () => {
      seedJournal();
      const res = await request(makeApp()).get(`/api/task-page-status/${UUID}`);
      expect(res.body.opsJournal).toBe(true);
    });

    it('is false without an ops_journal row', async () => {
      const res = await request(makeApp()).get(`/api/task-page-status/${UUID}`);
      expect(res.body.opsJournal).toBe(false);
    });

    it('is true when the request uses the hyphenless page id', async () => {
      seedJournal();
      const res = await request(makeApp()).get(
        `/api/task-page-status/${UUID.replace(/-/g, '')}`,
      );
      expect(res.body.opsJournal).toBe(true);
    });
  });

  it('returns 404 for an unknown page id', async () => {
    mockFetchTaskSummary.mockResolvedValue(null);
    const res = await request(makeApp()).get('/api/task-page-status/nope');
    expect(res.status).toBe(404);
  });

  it('requires device or session route auth when devices are enrolled', async () => {
    const { insertDevice } = await import('../db/queries.js');
    insertDevice({
      id: 'dev-1',
      name: 'test device',
      user_agent: null,
      last_ip: null,
      enrolled_at: Date.now(),
      token: 'tok-1',
    } as never);
    const res = await request(makeApp()).get('/api/task-page-status/page-1');
    expect(res.status).toBe(401);
  });
});
