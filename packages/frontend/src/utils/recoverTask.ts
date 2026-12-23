import { authedFetch } from '../api/projects';

export async function recoverTask(
  taskId: string,
  projectId: string,
  operatorNote?: string,
): Promise<void> {
  const url = `/api/tasks/${encodeURIComponent(taskId)}/recover?projectId=${encodeURIComponent(projectId)}`;
  await authedFetch(
    url,
    operatorNote !== undefined
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ operatorNote }),
        }
      : { method: 'POST' },
  );
}
