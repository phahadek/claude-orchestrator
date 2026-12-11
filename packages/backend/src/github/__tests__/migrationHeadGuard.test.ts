import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../config', () => ({
  getProjectByGithubRepo: vi.fn(),
  getAllProjects: vi.fn(),
}));
vi.mock('../../db/queries', () => ({ setPauseReason: vi.fn() }));
vi.mock('../../session/orchestrator-config', () => ({
  loadOrchestratorConfig: vi.fn(),
}));
vi.mock('../../routes/tasks', () => ({ emitTaskUpdated: vi.fn() }));

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getProjectByGithubRepo } from '../../config';
import { setPauseReason } from '../../db/queries';
import { loadOrchestratorConfig } from '../../session/orchestrator-config';
import {
  alembicHeads,
  checkAlembicHeadFork,
  guardMigrationNumbersBeforeMerge,
  parseAlembicRevision,
} from '../migrationNumberGuard';
import type { PullRequestRow } from '../../db/types';

const DIR = 'versions';

function rev(id: string, down: string | null | string[]): string {
  const d =
    down === null
      ? 'None'
      : Array.isArray(down)
        ? `(${down.map((x) => `"${x}"`).join(', ')})`
        : `"${down}"`;
  return `revision = "${id}"\ndown_revision = ${d}\n`;
}

describe('parseAlembicRevision', () => {
  it('parses annotated tuple and None forms', () => {
    const src = [
      '"""msg"""',
      'revision: str = "c"',
      'down_revision: str | Sequence[str] | None = ("a", "b")',
      'branch_labels: str | Sequence[str] | None = None',
    ].join('\n');
    expect(parseAlembicRevision(src)).toEqual({
      revision: 'c',
      downRevisions: ['a', 'b'],
    });
    expect(
      parseAlembicRevision("revision = 'a'\ndown_revision = None\n"),
    ).toEqual({ revision: 'a', downRevisions: [] });
    expect(
      parseAlembicRevision(
        "revision: str = 'a'\ndown_revision: Union[str, None] = None\n",
      ),
    ).toEqual({ revision: 'a', downRevisions: [] });
  });

  it('parses a multi-line list and ignores files without a revision', () => {
    expect(
      parseAlembicRevision(
        'revision = "c"\ndown_revision = [\n  "a",\n  "b",\n]\n',
      )?.downRevisions,
    ).toEqual(['a', 'b']);
    expect(parseAlembicRevision('x = 1\n')).toBeNull();
  });

  it('computes heads', () => {
    expect(
      alembicHeads([rev('a', null), rev('b', 'a'), rev('c', 'a')]).sort(),
    ).toEqual(['b', 'c']);
    expect(
      alembicHeads([
        rev('a', null),
        rev('b', 'a'),
        rev('c', 'a'),
        rev('m', ['b', 'c']),
      ]),
    ).toEqual(['m']);
  });
});

describe('alembic head fork guard (real git)', () => {
  let root: string;
  let work: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  function commitFiles(files: Record<string, string>, msg: string) {
    for (const [name, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true });
      fs.writeFileSync(path.join(work, name), body);
    }
    git(work, 'add', '-A');
    git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', msg);
  }

  function openPr(n: number, files: Record<string, string>) {
    git(work, 'checkout', '-b', `pr${n}`, 'dev');
    commitFiles(files, `pr${n}`);
    git(work, 'push', 'origin', `pr${n}:refs/pull/${n}/head`);
    git(work, 'checkout', 'dev');
  }

  function advanceBase(files: Record<string, string>) {
    commitFiles(files, 'base');
    git(work, 'push', 'origin', 'dev');
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'head-guard-'));
    git(root, 'init', '--bare', 'origin.git');
    git(root, 'clone', 'origin.git', 'work');
    work = path.join(root, 'work');
    git(work, 'checkout', '-b', 'dev');
    commitFiles({ [`${DIR}/a.py`]: rev('A', null) }, 'init');
    git(work, 'push', 'origin', 'dev');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const run = (n: number) =>
    checkAlembicHeadFork(work, { prNumber: n, baseBranch: 'dev' }, DIR);

  it('refuses when the base gained a sibling head after the PR was written', async () => {
    openPr(7, { [`${DIR}/b.py`]: rev('B', 'A') });
    advanceBase({ [`${DIR}/c.py`]: rev('C', 'A') });
    const res = await run(7);
    expect(res).toMatchObject({ ok: false, baseHeads: ['C'] });
    if (!res.ok) expect(res.combinedHeads.sort()).toEqual(['B', 'C']);
  });

  it('allows a revision on the live base head', async () => {
    advanceBase({ [`${DIR}/c.py`]: rev('C', 'A') });
    openPr(8, { [`${DIR}/b.py`]: rev('B', 'C') });
    expect(await run(8)).toEqual({ ok: true });
  });

  it('allows a merge revision over an existing fork', async () => {
    advanceBase({
      [`${DIR}/b.py`]: rev('B', 'A'),
      [`${DIR}/c.py`]: rev('C', 'A'),
    });
    openPr(9, { [`${DIR}/m.py`]: rev('M', ['B', 'C']) });
    expect(await run(9)).toEqual({ ok: true });
  });

  it('does not report a textual merge conflict', async () => {
    openPr(10, { [`${DIR}/a.py`]: rev('A', 'X') });
    advanceBase({ [`${DIR}/a.py`]: rev('A', 'Y') });
    expect(await run(10)).toEqual({ ok: true });
  });

  it('throws (fail closed) when the PR head cannot be fetched', async () => {
    await expect(run(404)).rejects.toThrow();
  });

  describe('guardMigrationNumbersBeforeMerge', () => {
    const row = (n: number) =>
      ({
        pr_number: n,
        repo: 'o/r',
        base_branch: 'dev',
        task_id: 't1',
        session_id: 's1',
      }) as unknown as PullRequestRow;
    const github = { getPRFiles: vi.fn(), listFilePathsAtRef: vi.fn() };

    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(getProjectByGithubRepo).mockImplementation(
        () => ({ id: 'p', projectDir: work }) as never,
      );
      vi.mocked(loadOrchestratorConfig).mockReturnValue({
        migrations: { dir: DIR, graph: 'alembic' },
      } as never);
    });

    it('pauses, sends feedback naming the base head, and declines', async () => {
      openPr(7, { [`${DIR}/b.py`]: rev('B', 'A') });
      advanceBase({ [`${DIR}/c.py`]: rev('C', 'A') });
      const sessions = {
        enqueueFeedback: vi.fn().mockResolvedValue(undefined),
      };
      const res = await guardMigrationNumbersBeforeMerge(
        github as never,
        sessions as never,
        row(7),
      );
      expect(res).toMatchObject({ ok: false, kind: 'collision' });
      expect(setPauseReason).toHaveBeenCalledWith(
        7,
        'o/r',
        'migration_head_fork',
        expect.stringContaining('dev head is C'),
      );
      expect(sessions.enqueueFeedback).toHaveBeenCalledWith(
        's1',
        'migration-head-fork',
        expect.stringContaining(
          'down_revision to C. Do not add a merge migration',
        ),
      );
      expect(github.getPRFiles).not.toHaveBeenCalled();
    });

    it('allows a PR on the live base head', async () => {
      advanceBase({ [`${DIR}/c.py`]: rev('C', 'A') });
      openPr(8, { [`${DIR}/b.py`]: rev('B', 'C') });
      expect(
        await guardMigrationNumbersBeforeMerge(
          github as never,
          undefined,
          row(8),
        ),
      ).toEqual({ ok: true });
      expect(setPauseReason).not.toHaveBeenCalled();
    });

    it('returns check_failed without pausing when the PR head cannot be fetched', async () => {
      const res = await guardMigrationNumbersBeforeMerge(
        github as never,
        undefined,
        row(404),
      );
      expect(res).toMatchObject({ ok: false, kind: 'check_failed' });
      expect(setPauseReason).not.toHaveBeenCalled();
    });
  });
});
