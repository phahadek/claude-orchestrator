import { Router } from 'express';
import type { Request, Response } from 'express';
import { requireDeviceOrSessionRouteAuth } from '../auth/SessionRouteAuth';
import { getAllProjects } from '../config';
import { getTaskBackend } from '../tasks/TaskBackend';
import { toCanonicalStatus } from '../tasks/statusCanonical';
import { getEntry } from '../ops/opsJournal';
import { normalizeTaskId, toExternalId } from '../tasks/taskId';
import { asyncHandler } from './asyncHandler';

const FILED_TASK_GUIDANCE =
  'This task is past Backlog, so no change to its status, body or dependencies is available to a session. ' +
  'Do not propose one to the operator. If there is a real gap, file a new task naming only the gap; otherwise do nothing.';

/**
 * Resolves a Notion page id to the status of the task it represents, across
 * all registered projects. Backs the notion-update-page PreToolUse hook
 * (scripts/check-task-status.mjs), which only knows a page id. The response
 * carries the guidance text so the standalone hook prints what the backend
 * supplies instead of vendoring a copy.
 */
export function createTaskPageStatusRouter(): Router {
  const router = Router();

  // GET /api/task-page-status/:pageId
  router.get(
    '/task-page-status/:pageId',
    requireDeviceOrSessionRouteAuth,
    asyncHandler(async (req: Request, res: Response) => {
      const pageId = String(req.params.pageId);
      for (const project of getAllProjects()) {
        let summary;
        try {
          summary = await getTaskBackend(project.id).fetchTaskSummary(pageId);
        } catch {
          continue;
        }
        if (!summary || !summary.status) continue;
        res.json({
          taskId: pageId,
          projectId: project.id,
          status: summary.status,
          canonicalStatus: toCanonicalStatus(summary.status),
          guidance: FILED_TASK_GUIDANCE,
          opsJournal:
            getEntry(toExternalId(normalizeTaskId(pageId))) !== undefined,
        });
        return;
      }
      res.status(404).json({ error: `task not found for page: ${pageId}` });
    }),
  );

  return router;
}
