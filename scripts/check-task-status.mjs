#!/usr/bin/env node
// Claude Code PreToolUse hook: enforce Task Writing Guidelines status rules on
// Notion writes. v1 is create-only enforcement (resolved decision on the M8
// task): block notion-create-pages calls that set Status != "🔲 Backlog".
// notion-update-page calls are blocked when the target page is a task whose
// Status (looked up by page id via GET /api/task-page-status/:pageId) is not
// "🔲 Backlog"; non-task pages and failed lookups are allowed. The guidance
// text comes from the backend response.
//
// Exit 0 = allow. Exit 2 = block (stderr is fed back to the session so it can
// self-correct). Fail-open by design: any parse/shape error exits 0 so
// non-task tool calls are never blocked.
//
// Global location: ~/.claude/scripts/check-task-status.mjs (copy).
// Source: scripts/check-task-status.mjs in the claude-orchestrator repo.

import { readFileSync } from 'node:fs';

const BACKLOG = '🔲 Backlog';
const FALLBACK_GUIDANCE =
  'This task is past Backlog, so no change to its status, body or dependencies is available to a session. ' +
  'Do not propose one to the operator. If there is a real gap, file a new task naming only the gap; otherwise do nothing.';

let raw = '';
try {
  for await (const chunk of process.stdin) raw += chunk;
} catch {
  process.exit(0);
}

let input;
try {
  input = JSON.parse(raw);
} catch {
  process.exit(0);
}

const toolName = typeof input?.tool_name === 'string' ? input.tool_name : '';
const args = input?.tool_input;

if (toolName.endsWith('notion-create-pages')) {
  const pages = Array.isArray(args?.pages) ? args.pages : [];
  for (const p of pages) {
    const status = p?.properties?.Status;
    if (
      typeof status === 'string' &&
      status.trim() !== '' &&
      status !== BACKLOG
    ) {
      const name =
        p?.properties?.['Task Name'] ?? p?.properties?.title ?? '<untitled>';
      console.error(
        `Task creation blocked: Status='${status}' on page '${name}'. ` +
          `Per the Task Writing Guidelines, new tasks must be created at '${BACKLOG}'. ` +
          `Re-issue the call with Status='${BACKLOG}' (or omit Status entirely) and ` +
          `run the grooming process before promoting to Ready.`,
      );
      process.exit(2);
    }
  }
}

if (toolName.endsWith('notion-update-page')) {
  const pageId = args?.page_id ?? args?.pageId ?? args?.id;
  if (typeof pageId === 'string' && pageId.trim() !== '') {
    const info = await lookupTaskPage(pageId.trim());
    if (
      info &&
      info.opsJournal !== true &&
      typeof info.status === 'string' &&
      info.status !== BACKLOG
    ) {
      console.error(
        `Update blocked: page ${pageId} is a filed task at Status='${info.status}'. ` +
          (typeof info.guidance === 'string' && info.guidance
            ? info.guidance
            : FALLBACK_GUIDANCE),
      );
      process.exit(2);
    }
  }
}

process.exit(0);

// Resolves a page id to its task status via the backend. Returns null (allow)
// for non-task pages (404), missing auth, and any failed lookup.
async function lookupTaskPage(pageId) {
  const token = resolveRouteToken();
  if (!token) return null;
  const host = process.env.ORCHESTRATOR_BACKEND_HOST || '127.0.0.1';
  const port = process.env.ORCHESTRATOR_BACKEND_PORT || '3000';
  try {
    const res = await fetch(
      `http://${host}:${port}/api/task-page-status/${encodeURIComponent(pageId)}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function resolveRouteToken() {
  if (process.env.ORCHESTRATOR_DEVICE_TOKEN) {
    return process.env.ORCHESTRATOR_DEVICE_TOKEN;
  }
  const credFile = process.env.ORCHESTRATOR_ROUTE_CREDENTIAL_FILE;
  if (!credFile) return undefined;
  try {
    return readFileSync(credFile, 'utf-8').trim();
  } catch {
    return undefined;
  }
}
