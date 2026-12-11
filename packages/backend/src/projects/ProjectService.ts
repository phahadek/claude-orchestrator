import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import { randomUUID } from 'crypto';
import {
  insertProject,
  getProjectRowById,
  listProjectRows,
  updateProject,
  deleteProject,
  countProjects,
  insertMilestone,
  getMilestoneById,
  listMilestonesByProject,
  updateMilestone,
  deleteMilestone,
  type ProjectPatch,
  type MilestonePatch,
} from '../db/queries';
import type {
  MilestoneRow,
  ProjectRow,
  TaskSource,
  GitMode,
} from '../db/types';
import type { NonMilestoneSourceConfig } from '../tasks/TaskBackend';
import { recordEvent } from '../audit/AuditLog';
import { normalizePath } from '../config';
import { registerProjectService } from './projectServiceRegistry';
import { logger } from '../logger';
import { extractMilestoneToken } from './milestoneToken';
import {
  registerMilestoneInManifest,
  updateMilestoneBoardInManifest,
} from '../groom/groomLoad';

export interface ProjectMilestone {
  id: string;
  projectId: string;
  name: string;
  sourceId: string | null;
  canonicalShortId: string | null;
  displayOrder: number;
  /** Set once /milestone-wrap closes out this milestone. Null = active or in-planning. */
  wrappedAt: number | null;
  /** Nullable per-milestone override of the project's milestoneBranching; null falls through to the project setting. */
  milestoneBranching: 'two_tier' | 'flat' | null;
  createdAt: number;
  updatedAt: number;
}

export interface Project {
  id: string;
  name: string;
  projectDir: string;
  contextUrl: string | null;
  githubRepo: string | null;
  taskSource: TaskSource;
  gitMode: GitMode;
  autoLaunchEnabled: boolean;
  autoLaunchMilestoneId: string | null;
  autoMergeEnabled: boolean;
  codeAutoApproveEnabled: boolean;
  milestoneBranching: 'two_tier' | 'flat' | null;
  nonMilestoneSourceConfig: NonMilestoneSourceConfig | null;
  taskSourceConfig: string | null;
  dataResidencyConfirmed: boolean;
  baseBranch: string;
  /** True once this project reads architecture from the arch_unit store instead of Notion. */
  archStoreAdopted: boolean;
  createdAt: number;
  updatedAt: number;
  milestones: ProjectMilestone[];
}

export interface CreateProjectInput {
  id: string;
  name: string;
  projectDir: string;
  contextUrl?: string | null;
  githubRepo?: string | null;
  taskSource?: TaskSource;
  taskSourceConfig?: string | null;
  gitMode?: GitMode;
  autoLaunchEnabled?: boolean;
  autoLaunchMilestoneId?: string | null;
  autoMergeEnabled?: boolean;
  dataResidencyConfirmed?: boolean;
  baseBranch?: string;
}

export interface CreateMilestoneInput {
  id: string;
  projectId: string;
  name: string;
  sourceId?: string | null;
  canonicalShortId?: string | null;
  displayOrder?: number;
}

function rowToMilestone(row: MilestoneRow): ProjectMilestone {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    sourceId: row.source_id,
    canonicalShortId: row.canonical_short_id,
    displayOrder: row.display_order,
    wrappedAt: row.wrapped_at,
    milestoneBranching: row.milestone_branching,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToProject(row: ProjectRow, milestones: MilestoneRow[]): Project {
  let nonMilestoneSourceConfig: NonMilestoneSourceConfig | null = null;
  if (row.non_milestone_source_config) {
    try {
      nonMilestoneSourceConfig = JSON.parse(
        row.non_milestone_source_config,
      ) as NonMilestoneSourceConfig;
    } catch {
      // ignore malformed JSON
    }
  }
  return {
    id: row.id,
    name: row.name,
    projectDir: row.project_dir,
    contextUrl: row.context_url,
    githubRepo: row.github_repo,
    taskSource: row.task_source,
    gitMode: row.git_mode ?? 'github',
    autoLaunchEnabled: row.auto_launch_enabled === 1,
    autoLaunchMilestoneId: row.auto_launch_milestone_id,
    autoMergeEnabled: row.auto_merge_enabled === 1,
    codeAutoApproveEnabled: (row.code_auto_approve_enabled ?? 0) === 1,
    milestoneBranching: row.milestone_branching ?? null,
    nonMilestoneSourceConfig,
    taskSourceConfig: row.task_source_config ?? null,
    dataResidencyConfirmed: (row.data_residency_confirmed ?? 0) === 1,
    baseBranch: row.base_branch ?? 'dev',
    archStoreAdopted: (row.arch_store_adopted ?? 0) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    milestones: milestones.map(rowToMilestone),
  };
}

export function getProjectRepos(project: {
  githubRepo?: string | null;
}): string[] {
  const raw = project.githubRepo;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as string[];
  } catch {
    // bare string
  }
  return [raw];
}

/**
 * Projects a newly-created/reconciled milestone row into the project's
 * grooming manifest (groomLoad.ts's `registerMilestoneInManifest`) — the
 * manifest's `board` is the row's `source_id`, and its `neighbours` is the
 * preceding milestone by `display_order` (the manifest already stores
 * neighbours this way for every registered milestone). A no-op when the
 * milestone has no `sourceId`/`canonicalShortId` to project, or the project
 * has no config dir/manifest — the write side mirrors createMilestone's own
 * no-op tolerance, never throws into the create/reconcile path.
 */
function registerMilestoneInGroomingManifest(
  projectId: string,
  milestone: ProjectMilestone,
): void {
  if (!milestone.sourceId || !milestone.canonicalShortId) return;
  const project = getProjectRowById(projectId);
  if (!project) return;

  const ordered = listMilestonesByProject(projectId);
  const idx = ordered.findIndex((r) => r.id === milestone.id);
  const preceding = idx > 0 ? ordered[idx - 1] : null;
  const neighbour =
    preceding?.canonical_short_id && preceding.source_id
      ? {
          canonicalShortId: preceding.canonical_short_id,
          board: preceding.source_id,
        }
      : null;

  try {
    registerMilestoneInManifest(project.project_dir, {
      canonicalShortId: milestone.canonicalShortId,
      board: milestone.sourceId,
      neighbour,
    });
  } catch (err) {
    logger.warn(
      `[ProjectService] failed to register milestone ${milestone.canonicalShortId} in grooming manifest: ${String(err)}`,
    );
  }
}

function syncManifestAfterMilestoneUpdate(
  before: MilestoneRow,
  after: MilestoneRow,
  patch: MilestonePatch,
): void {
  if (
    patch.canonical_short_id !== undefined &&
    patch.canonical_short_id !== before.canonical_short_id
  ) {
    logger.warn(
      `[ProjectService] milestone ${before.id} canonical_short_id changed ${before.canonical_short_id} -> ${patch.canonical_short_id}; grooming manifest keys are not renamed`,
    );
  }
  if (
    patch.source_id === undefined ||
    patch.source_id === before.source_id ||
    !patch.source_id ||
    !after.canonical_short_id
  ) {
    return;
  }
  const project = getProjectRowById(after.project_id);
  if (!project) return;
  try {
    updateMilestoneBoardInManifest(project.project_dir, {
      canonicalShortId: after.canonical_short_id,
      oldBoard: before.source_id,
      newBoard: patch.source_id,
    });
  } catch (err) {
    logger.warn(
      `[ProjectService] failed to update milestone ${after.canonical_short_id} board in grooming manifest: ${String(err)}`,
    );
  }
}

export const ProjectService = {
  list(): Project[] {
    const rows = listProjectRows();
    return rows.map((row) =>
      rowToProject(row, listMilestonesByProject(row.id)),
    );
  },

  count(): number {
    return countProjects();
  },

  getById(id: string): Project | undefined {
    const row = getProjectRowById(id);
    if (!row) return undefined;
    return rowToProject(row, listMilestonesByProject(id));
  },

  getByGithubRepo(githubRepo: string): Project | undefined {
    return this.list().find((p) => getProjectRepos(p).includes(githubRepo));
  },

  create(input: CreateProjectInput): Project {
    const row = insertProject({
      id: input.id,
      name: input.name,
      project_dir: normalizePath(input.projectDir),
      context_url: input.contextUrl ?? null,
      github_repo: input.githubRepo ?? null,
      task_source: input.taskSource ?? 'notion',
      task_source_config: input.taskSourceConfig ?? null,
      git_mode: input.gitMode ?? 'github',
      auto_launch_enabled: input.autoLaunchEnabled ? 1 : 0,
      auto_launch_milestone_id: input.autoLaunchMilestoneId ?? null,
      auto_merge_enabled: input.autoMergeEnabled ? 1 : 0,
      data_residency_confirmed: input.dataResidencyConfirmed ? 1 : 0,
      base_branch: input.baseBranch ?? 'dev',
    });
    return rowToProject(row, []);
  },

  update(id: string, patch: ProjectPatch): Project | undefined {
    const row = updateProject(id, patch);
    if (!row) return undefined;
    return rowToProject(row, listMilestonesByProject(id));
  },

  delete(id: string): boolean {
    return deleteProject(id);
  },

  listMilestones(projectId: string): ProjectMilestone[] {
    return listMilestonesByProject(projectId).map(rowToMilestone);
  },

  getMilestone(id: string): ProjectMilestone | undefined {
    const row = getMilestoneById(id);
    return row ? rowToMilestone(row) : undefined;
  },

  createMilestone(input: CreateMilestoneInput): ProjectMilestone {
    let canonicalShortId = input.canonicalShortId ?? null;
    if (canonicalShortId === null) {
      canonicalShortId = extractMilestoneToken(input.name) ?? null;
      if (canonicalShortId === null) {
        canonicalShortId = input.name;
        logger.warn(
          `[ProjectService] createMilestone: "${input.name}" has no leading M<n> token — using full name as canonical_short_id`,
        );
      }
    }
    const row = insertMilestone({
      id: input.id,
      project_id: input.projectId,
      name: input.name,
      source_id: input.sourceId ?? null,
      canonical_short_id: canonicalShortId,
      display_order: input.displayOrder ?? 0,
    });
    const milestone = rowToMilestone(row);
    registerMilestoneInGroomingManifest(input.projectId, milestone);
    return milestone;
  },

  updateMilestone(
    id: string,
    patch: MilestonePatch,
  ): ProjectMilestone | undefined {
    const before = getMilestoneById(id);
    const row = updateMilestone(id, patch);
    if (before && row) syncManifestAfterMilestoneUpdate(before, row, patch);
    return row ? rowToMilestone(row) : undefined;
  },

  deleteMilestone(id: string): boolean {
    return deleteMilestone(id);
  },

  /**
   * Reconcile tasks.yaml milestones into the DB milestones table for a yaml project.
   * Upsert-only: never deletes rows. For each yaml milestone in order:
   *   1. update the row whose source_id matches the yaml id
   *   2. adopt a source_id=null row whose name matches (backfill source_id, keep id)
   *   3. create a new row
   */
  reconcileYamlMilestones(projectId: string, projectDir: string): void {
    const filePath = path.join(projectDir, 'tasks.yaml');
    if (!fs.existsSync(filePath)) return;

    let yamlMilestones: { id: string; name: string }[];
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const parsed = yaml.load(raw) as {
        milestones?: { id: string; name: string }[];
      } | null;
      if (!parsed?.milestones || !Array.isArray(parsed.milestones)) return;
      yamlMilestones = parsed.milestones.filter(
        (m) => typeof m.id === 'string' && typeof m.name === 'string',
      );
    } catch (err) {
      logger.warn(
        `[ProjectService] reconcileYamlMilestones: failed to read ${filePath}: ${String(err)}`,
      );
      return;
    }

    const existing = listMilestonesByProject(projectId);

    for (let i = 0; i < yamlMilestones.length; i++) {
      const ym = yamlMilestones[i];
      const displayOrder = i;
      const canonicalShortId =
        extractMilestoneToken(ym.name) ?? ym.id ?? ym.name;

      const bySourceId = existing.find((r) => r.source_id === ym.id);
      if (bySourceId) {
        updateMilestone(bySourceId.id, {
          name: ym.name,
          canonical_short_id: canonicalShortId,
          display_order: displayOrder,
        });
        continue;
      }

      const byName = existing.find(
        (r) => r.source_id === null && r.name === ym.name,
      );
      if (byName) {
        updateMilestone(byName.id, {
          name: ym.name,
          source_id: ym.id,
          canonical_short_id: canonicalShortId,
          display_order: displayOrder,
        });
        continue;
      }

      const row = insertMilestone({
        id: randomUUID(),
        project_id: projectId,
        name: ym.name,
        source_id: ym.id,
        canonical_short_id: canonicalShortId,
        display_order: displayOrder,
      });
      registerMilestoneInGroomingManifest(projectId, rowToMilestone(row));
    }
  },

  setDataResidencyConfirmed(
    projectId: string,
    newValue: boolean,
  ): Project | undefined {
    const existing = getProjectRowById(projectId);
    if (!existing) return undefined;
    const previousValue = (existing.data_residency_confirmed ?? 0) === 1;
    const row = updateProject(projectId, {
      data_residency_confirmed: newValue ? 1 : 0,
    });
    if (!row) return undefined;
    recordEvent({
      event_type: 'data_residency_flag_toggled',
      actor_type: 'human',
      project_id: projectId,
      payload: { projectId, previousValue, newValue },
    });
    return rowToProject(row, listMilestonesByProject(projectId));
  },

  /**
   * Flips the project's dual-read source. A whole project migrates at once —
   * no per-page split-brain between the arch_unit store and Notion.
   */
  setArchStoreAdopted(
    projectId: string,
    newValue: boolean,
  ): Project | undefined {
    const existing = getProjectRowById(projectId);
    if (!existing) return undefined;
    const previousValue = (existing.arch_store_adopted ?? 0) === 1;
    const row = updateProject(projectId, {
      arch_store_adopted: newValue ? 1 : 0,
    });
    if (!row) return undefined;
    recordEvent({
      event_type: 'arch_store_adopted_toggled',
      actor_type: 'human',
      project_id: projectId,
      payload: { projectId, previousValue, newValue },
    });
    return rowToProject(row, listMilestonesByProject(projectId));
  },
};

registerProjectService({ ProjectService, getProjectRepos });

export type { ProjectPatch, MilestonePatch };
