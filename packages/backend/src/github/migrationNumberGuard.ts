import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import { readBlobs } from '../orchestration/combinedTree';
import {
  fetchBaseBranch,
  mergeTreeOid,
} from '../orchestration/localBranchHelpers';
import { getAllProjects, getProjectByGithubRepo } from '../config';
import { logger } from '../logger';
import { setPauseReason } from '../db/queries';
import type { PullRequestRow } from '../db/types';
import { loadOrchestratorConfig } from '../session/orchestrator-config';
import type { SessionManager } from '../session/SessionManager';
import { emitTaskUpdated } from '../routes/tasks';
import type { GitHubClient } from './GitHubClient';

interface MigrationNumberCollision {
  prFile: string;
  number: number;
  baseFile: string;
}

export type MigrationCollisionResult =
  | { ok: true }
  | {
      ok: false;
      collisions: MigrationNumberCollision[];
      nextFree: number;
    };

export interface MigrationGuardConfig {
  dir: string;
  filenamePattern: RegExp;
}

type GuardGithub = Pick<GitHubClient, 'getPRFiles' | 'listFilePathsAtRef'>;

function numberedFilesUnderDir(
  paths: string[],
  cfg: MigrationGuardConfig,
): Array<{ path: string; number: number }> {
  const prefix = `${cfg.dir.replace(/^\/+|\/+$/g, '')}/`;
  const out: Array<{ path: string; number: number }> = [];
  for (const p of paths) {
    if (!p.startsWith(prefix)) continue;
    const name = p.slice(prefix.length);
    if (name.includes('/')) continue;
    const m = name.match(cfg.filenamePattern);
    if (!m || m[1] === undefined) continue;
    const n = Number.parseInt(m[1], 10);
    if (Number.isFinite(n)) out.push({ path: p, number: n });
  }
  return out;
}

/**
 * Throws if the PR's file list or the live base-branch tree can't be fetched —
 * callers must treat that as "do not merge" (fail closed): a duplicate number
 * on the base branch breaks every later deploy.
 */
export async function checkMigrationNumberCollision(
  github: GuardGithub,
  pr: { prNumber: number; repo: string; baseBranch: string },
  cfg: MigrationGuardConfig,
): Promise<MigrationCollisionResult> {
  const [prFiles, basePaths] = await Promise.all([
    github.getPRFiles(pr.repo, pr.prNumber),
    github.listFilePathsAtRef(pr.repo, pr.baseBranch),
  ]);

  const added = numberedFilesUnderDir(
    prFiles.filter((f) => f.status === 'added').map((f) => f.filename),
    cfg,
  );
  if (added.length === 0) return { ok: true };

  const baseFiles = numberedFilesUnderDir(basePaths, cfg);
  const baseByNumber = new Map<number, string>();
  for (const f of baseFiles) {
    if (!baseByNumber.has(f.number)) baseByNumber.set(f.number, f.path);
  }

  const collisions: MigrationNumberCollision[] = [];
  const seenInPr = new Map<number, string>();
  for (const f of added) {
    const baseFile = baseByNumber.get(f.number);
    if (baseFile !== undefined && baseFile !== f.path) {
      collisions.push({ prFile: f.path, number: f.number, baseFile });
      continue;
    }
    const sibling = seenInPr.get(f.number);
    if (sibling !== undefined) {
      collisions.push({ prFile: f.path, number: f.number, baseFile: sibling });
    } else {
      seenInPr.set(f.number, f.path);
    }
  }
  if (collisions.length === 0) return { ok: true };

  const nextFree = baseFiles.reduce((max, f) => Math.max(max, f.number), 0) + 1;
  return { ok: false, collisions, nextFree };
}

const execFileAsync = promisify(execFile);

interface AlembicRevision {
  revision: string;
  downRevisions: string[];
}

/** Text after `<name> [: annotation] =` on a line starting with `name`, or null. */
function valueAfter(source: string, name: string): string | null {
  let offset = 0;
  for (const line of source.split('\n')) {
    const lineStart = offset;
    offset += line.length + 1;
    if (!line.startsWith(name)) continue;
    const after = line.slice(name.length);
    if (!/^[\s:=]/.test(after)) continue;
    const eq = after.indexOf('=');
    if (eq < 0) continue;
    return source.slice(lineStart + name.length + eq + 1).trimStart();
  }
  return null;
}

/** Parses the module-level `revision` / `down_revision` of an Alembic file; null when it has no revision. */
export function parseAlembicRevision(source: string): AlembicRevision | null {
  const revRest = valueAfter(source, 'revision');
  const revision = revRest?.match(/^['"]([^'"\n]+)['"]/)?.[1];
  if (!revision) return null;

  const rest = valueAfter(source, 'down_revision');
  if (rest === null) return { revision, downRevisions: [] };
  let expr: string;
  const opener = rest[0];
  if (opener === '(' || opener === '[') {
    const close = rest.indexOf(opener === '(' ? ')' : ']');
    expr = close < 0 ? rest : rest.slice(0, close);
  } else {
    expr = rest.split('\n')[0];
  }
  const downRevisions = [...expr.matchAll(/'([^']+)'|"([^"]+)"/g)].map(
    (m) => m[1] ?? m[2],
  );
  return { revision, downRevisions };
}

export function alembicHeads(sources: string[]): string[] {
  const revs = sources
    .map(parseAlembicRevision)
    .filter((r): r is AlembicRevision => r !== null);
  const parents = new Set(revs.flatMap((r) => r.downRevisions));
  return revs.map((r) => r.revision).filter((r) => !parents.has(r));
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

async function alembicHeadsAtTree(
  repoDir: string,
  treeish: string,
  dir: string,
): Promise<string[]> {
  const cleanDir = dir.replace(/^\/+|\/+$/g, '');
  const out = await git(repoDir, [
    'ls-tree',
    '-z',
    treeish,
    '--',
    `${cleanDir}/`,
  ]);
  const oids: string[] = [];
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const [, type, oid] = rec.slice(0, tab).split(' ');
    if (type === 'blob' && rec.slice(tab + 1).endsWith('.py')) oids.push(oid);
  }
  if (oids.length === 0) return [];
  const blobs = await readBlobs(repoDir, oids);
  return alembicHeads(
    oids.map((oid) => {
      const b = blobs.get(oid);
      if (!b) throw new Error(`blob ${oid} missing from ${treeish}`);
      return b.toString('utf8');
    }),
  );
}

export type MigrationHeadForkResult =
  | { ok: true }
  | { ok: false; combinedHeads: string[]; baseHeads: string[] };

/**
 * Static graph check on head ⊕ current base, with no checkout and no test run.
 * Throws when the PR head or trees can't be read — callers fail closed. A
 * textual merge conflict is ok here: it is reported elsewhere.
 */
export async function checkAlembicHeadFork(
  repoDir: string,
  pr: { prNumber: number; baseBranch: string },
  dir: string,
): Promise<MigrationHeadForkResult> {
  await fetchBaseBranch(repoDir, pr.baseBranch);
  await git(repoDir, ['fetch', 'origin', `pull/${pr.prNumber}/head`]);
  const headSha = (
    await git(repoDir, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])
  ).trim();
  const baseSha = (
    await git(repoDir, [
      'rev-parse',
      '--verify',
      `origin/${pr.baseBranch}^{commit}`,
    ]).catch(() =>
      git(repoDir, ['rev-parse', '--verify', `${pr.baseBranch}^{commit}`]),
    )
  ).trim();
  const merged = await mergeTreeOid(repoDir, headSha, baseSha);
  if (merged.status === 'conflict') return { ok: true };
  if (merged.status === 'error') throw new Error(merged.detail);

  const [baseHeads, combinedHeads] = await Promise.all([
    alembicHeadsAtTree(repoDir, baseSha, dir),
    alembicHeadsAtTree(repoDir, merged.treeOid, dir),
  ]);
  if (combinedHeads.length > 1 && combinedHeads.length > baseHeads.length) {
    return { ok: false, combinedHeads, baseHeads };
  }
  return { ok: true };
}

export type MigrationGuardOutcome =
  | { ok: true }
  | { ok: false; kind: 'collision' | 'check_failed'; message: string };

/**
 * Merge-time entry point shared by AutoMerger and the operator merge route.
 * No-op (ok) for a project without a `migrations` config block. On a
 * collision it records the migration_number_collision pause and routes a
 * renumber request to the PR's session; with no session the pause alone is
 * left for the operator.
 */
export async function guardMigrationNumbersBeforeMerge(
  github: GuardGithub,
  sessions: Pick<SessionManager, 'enqueueFeedback'> | undefined,
  pr: PullRequestRow,
): Promise<MigrationGuardOutcome> {
  const project = getProjectByGithubRepo(pr.repo);
  if (!project) return { ok: true };
  const migrations = loadOrchestratorConfig(project.projectDir).migrations;
  if (!migrations) return { ok: true };

  if (migrations.filename_pattern !== undefined) {
    const numbers = await guardNumbers(
      github,
      sessions,
      pr,
      migrations.dir,
      migrations.filename_pattern,
    );
    if (!numbers.ok) return numbers;
  }
  if (migrations.graph === 'alembic') {
    return guardHeadFork(sessions, pr, project.projectDir, migrations.dir);
  }
  return { ok: true };
}

async function guardHeadFork(
  sessions: Pick<SessionManager, 'enqueueFeedback'> | undefined,
  pr: PullRequestRow,
  projectDir: string,
  dir: string,
): Promise<MigrationGuardOutcome> {
  const baseBranch = pr.base_branch ?? 'dev';
  let result: MigrationHeadForkResult;
  try {
    result = await checkAlembicHeadFork(
      projectDir,
      { prNumber: pr.pr_number, baseBranch },
      dir,
    );
  } catch (err) {
    const message = `migration-head check could not read ${pr.repo}@${baseBranch}: ${(err as Error).message}`;
    logger.warn(
      `[migrationNumberGuard] PR #${pr.pr_number}: ${message} — failing closed`,
    );
    return { ok: false, kind: 'check_failed', message };
  }
  if (result.ok) return { ok: true };

  const baseHead = result.baseHeads.join(', ');
  const detail = `Merging onto ${baseBranch} would leave ${result.combinedHeads.length} Alembic heads (${result.combinedHeads.join(', ')}); ${baseBranch} head is ${baseHead || 'none'}.`;
  setPauseReason(pr.pr_number, pr.repo, 'migration_head_fork', detail);
  if (pr.task_id) emitTaskUpdated(pr.task_id);
  logger.info(
    `[migrationNumberGuard] PR #${pr.pr_number}: migration head fork — ${detail}`,
  );

  if (pr.session_id && sessions) {
    const feedback =
      `PR #${pr.pr_number} cannot merge: ${detail} ` +
      `Merge ${baseBranch} into your branch and set your new migration's down_revision to ${baseHead}. Do not add a merge migration.`;
    try {
      await sessions.enqueueFeedback(
        pr.session_id,
        'migration-head-fork',
        feedback,
      );
    } catch (err) {
      logger.warn(
        `[migrationNumberGuard] PR #${pr.pr_number}: enqueueFeedback failed: ${(err as Error).message}`,
      );
    }
  }
  return { ok: false, kind: 'collision', message: detail };
}

async function guardNumbers(
  github: GuardGithub,
  sessions: Pick<SessionManager, 'enqueueFeedback'> | undefined,
  pr: PullRequestRow,
  dir: string,
  filenamePattern: string,
): Promise<MigrationGuardOutcome> {
  const baseBranch = pr.base_branch ?? 'dev';
  let result: MigrationCollisionResult;
  try {
    result = await checkMigrationNumberCollision(
      github,
      { prNumber: pr.pr_number, repo: pr.repo, baseBranch },
      {
        dir,
        // eslint-disable-next-line security/detect-non-literal-regexp -- pattern comes from the project's own .claude-orchestrator.yml config, already regex-validated by loadOrchestratorConfig.
        filenamePattern: new RegExp(filenamePattern),
      },
    );
  } catch (err) {
    const message = `migration-number check could not read ${pr.repo}@${baseBranch}: ${(err as Error).message}`;
    logger.warn(
      `[migrationNumberGuard] PR #${pr.pr_number}: ${message} — failing closed`,
    );
    return { ok: false, kind: 'check_failed', message };
  }
  if (result.ok) return { ok: true };

  const owners = result.collisions
    .map(
      (c) =>
        `${c.prFile} uses number ${c.number}, already owned by ${c.baseFile}`,
    )
    .join('; ');
  const detail = `${owners}. Next free number on ${baseBranch}: ${result.nextFree}.`;
  setPauseReason(pr.pr_number, pr.repo, 'migration_number_collision', detail);
  if (pr.task_id) emitTaskUpdated(pr.task_id);
  logger.info(
    `[migrationNumberGuard] PR #${pr.pr_number}: migration number collision — ${detail}`,
  );

  if (pr.session_id && sessions) {
    const feedback =
      `PR #${pr.pr_number} cannot merge: its new migration number collides with ${baseBranch}. ${detail} ` +
      `Rename to the next free number on the base branch and update every place the number appears in the file, then push.`;
    try {
      await sessions.enqueueFeedback(
        pr.session_id,
        'migration-collision',
        feedback,
      );
    } catch (err) {
      logger.warn(
        `[migrationNumberGuard] PR #${pr.pr_number}: enqueueFeedback failed: ${(err as Error).message}`,
      );
    }
  }
  return { ok: false, kind: 'collision', message: detail };
}

const CONVENTIONAL_MIGRATION_DIRS = [
  'migrations',
  'db/migrations',
  'src/migrations',
  'supabase/migrations',
  'packages/backend/migrations',
  'drizzle',
  'packages/backend/drizzle',
];

export interface UnguardedMigrationProject {
  projectId: string;
  dir: string;
}

/**
 * Projects whose checkout carries numbered migration files in a conventional
 * dir but declare no `migrations` block in their orchestrator config — the
 * merge-time guard is the sole authority on migration numbers (grooming no
 * longer reserves them), so such a project has no collision protection.
 */
export function findProjectsMissingMigrationGuard(): UnguardedMigrationProject[] {
  const out: UnguardedMigrationProject[] = [];
  for (const project of getAllProjects()) {
    if (loadOrchestratorConfig(project.projectDir).migrations) continue;
    for (const dir of CONVENTIONAL_MIGRATION_DIRS) {
      let names: string[];
      try {
        names = fs.readdirSync(path.join(project.projectDir, dir));
      } catch {
        continue;
      }
      if (names.some((n) => /^\d+[_-]/.test(n))) {
        out.push({ projectId: project.id, dir });
        break;
      }
    }
  }
  return out;
}

export function warnProjectsMissingMigrationGuard(): void {
  for (const p of findProjectsMissingMigrationGuard()) {
    logger.warn(
      `[migrationNumberGuard] project "${p.projectId}" has numbered migrations in "${p.dir}" but no ` +
        '`migrations: {dir, filename_pattern}` in its orchestrator config — the merge-time ' +
        'migration-number guard is disabled for it',
    );
  }
}
