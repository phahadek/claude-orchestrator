import { describe, it, expect, vi } from 'vitest';

vi.mock('../db', async () => {
  const Database = (await import('better-sqlite3')).default;
  const { runMigrations } = await import('../schema.js');
  const conn = new Database(':memory:');
  runMigrations(conn);
  return { db: conn };
});

import { db } from '../db';
import {
  insertTestRequestRun,
  getPassingCommandDurationBaseline,
} from '../queries';

let seq = 0;
function addRun(
  projectId: string,
  durations: Record<string, number>,
  opts: { state?: string; runKind?: string } = {},
): void {
  const id = `r-${++seq}`;
  insertTestRequestRun(id, projectId, `hash-${id}`, null, Date.now() + seq);
  db.prepare(
    `UPDATE test_request_runs SET state = ?, run_kind = ?, command_stats = ?, finished_at = ? WHERE id = ?`,
  ).run(
    opts.state ?? 'passed',
    opts.runKind ?? 'full',
    JSON.stringify(
      Object.entries(durations).map(([command, durationMs]) => ({
        command,
        durationMs,
        peakRssMb: null,
      })),
    ),
    Date.now() + seq,
    id,
  );
}

describe('getPassingCommandDurationBaseline', () => {
  it('returns null with fewer than 5 passing full runs', () => {
    for (let i = 0; i < 4; i++) addRun('p-few', { 'npm test': 1000 });
    expect(getPassingCommandDurationBaseline('p-few', 'npm test')).toBeNull();
  });

  it('computes p90 only from matching-command durations of passed full rows of the project', () => {
    for (let i = 1; i <= 10; i++) addRun('p-ok', { 'npm test': i * 1000 });
    addRun('p-ok', { 'npm test': 900000 }, { state: 'failed' });
    addRun('p-ok', { 'npm test': 900000 }, { runKind: 'scoped' });
    addRun('p-other', { 'npm test': 900000 });
    addRun('p-ok', { 'npm run lint': 900000 });
    expect(getPassingCommandDurationBaseline('p-ok', 'npm test')).toEqual({
      n: 10,
      p90Ms: 9000,
    });
  });

  it('honors the limit option to the most recent rows', () => {
    for (let i = 0; i < 6; i++) addRun('p-lim', { 'npm test': 500000 });
    for (let i = 0; i < 5; i++) addRun('p-lim', { 'npm test': 1000 });
    expect(
      getPassingCommandDurationBaseline('p-lim', 'npm test', { limit: 5 }),
    ).toEqual({ n: 5, p90Ms: 1000 });
  });
});
