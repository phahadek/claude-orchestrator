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

import { db } from '../db/db.js';
import { createTaskPageStatusRouter } from './taskPageStatus.js';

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
