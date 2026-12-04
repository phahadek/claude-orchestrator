#!/usr/bin/env node
/**
 * ops-client.mjs — backend-route client for the /ops skill (Flow step 2 + journal writes).
 *
 * Replaces the vendored ops-load.mjs (on-disk context-bundle.json/ops-worklist.json/
 * ops-state.json under config/projects/<dir>/.ops-cache/<milestone>/) and
 * ops-journal-set.mjs (in-place file writer) with calls to the backend's own
 * ops_journal DB via HTTP:
 *
 *   - GET  /api/ops-context?milestone=<id>&project=<id>   (context pages, board
 *     summary, classified worklist — same shape loadOpsContext assembles
 *     in-process; also seeds/reconciles ops_journal server-side, same as the
 *     old loader's job 3)
 *   - GET  /api/ops-journal?milestone=<id>                (current journal
 *     entries for the milestone, straight from ops_journal)
 *   - POST /api/ops-journal/:taskId/state                 (the one in-place
 *     field write the skill performs while working a task — state +
 *     optional resolution/disposition)
 *
 * Both routes are loopback-only and device-authed (mounted behind
 * requireDeviceAuth in packages/backend/src/server.ts). This client never
 * talks to Notion directly and writes nothing to disk — the DB is the only
 * store of record.
 *
 * Auth / addressing:
 *   ORCHESTRATOR_DEVICE_TOKEN            an enrolled device token — how an
 *                                        operator/RC session authenticates.
 *   ORCHESTRATOR_ROUTE_CREDENTIAL_FILE   a dispatched session's per-session
 *                                        route credential file, injected at
 *                                        spawn (see SessionRouteAuth.ts).
 *                                        Read only when ORCHESTRATOR_DEVICE_TOKEN
 *                                        is unset — a session authorizes only
 *                                        the operations its operator-granted
 *                                        Bash(node scripts/ops-client.mjs ...)
 *                                        capability named.
 *   ORCHESTRATOR_BACKEND_PORT   optional — default 3000 (matches
 *                                CONFIG_DEFAULTS.server.port)
 *   ORCHESTRATOR_BACKEND_HOST   optional — default 127.0.0.1 (loopback only;
 *                                the backend rejects non-loopback callers on
 *                                the enrollment bootstrap path anyway)
 *
 * Usage:
 *   node ops-client.mjs context --milestone <id> [--project <id>]
 *   node ops-client.mjs journal --milestone <id> [--project <id>]
 *   node ops-client.mjs usage
 *     (GET /api/plan-usage — {available, fiveHour?, weekly?, stale?, fetchedAt?})
 *   node ops-client.mjs set-state --task <id> --state <state> \
 *     [--resolution '<json>'] [--disposition pass|blocked-pending-fix|pass-with-caveat] \
 *     [--no-change-reason '<text>'] \
 *     [--reconciliation '{"description":"<text>","passed":<bool>}']
 *
 *   A non-Investigation task reaching `resolved` (other than from
 *   applied-pending-confirm) needs --no-change-reason or --reconciliation.
 *
 *   <state> ∈ pending | candidate | staged-proposal | applied-pending-confirm |
 *            blocked | incident-frozen | resolved
 *
 * Every subcommand prints the route's JSON response to stdout and exits 0, or
 * prints an error to stderr and exits non-zero.
 */

import { readFileSync } from 'node:fs';

/**
 * Resolves the bearer token: prefer the shared operator device token
 * (RC-session usage), falling back to the dispatched session's own
 * per-session route credential file when no device token is set.
 */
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

const args = process.argv.slice(2);
function option(name) {
  const i = args.indexOf(name);
  if (i === -1 || i + 1 >= args.length) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}
function fail(msg) {
  console.error(`ops-client: ${msg}`);
  process.exit(1);
}

const command = args.shift();
if (
  !command ||
  !['context', 'journal', 'set-state', 'usage'].includes(command)
) {
  console.error(
    'Usage: node ops-client.mjs <context|journal|set-state|usage> [options]\n' +
      'Run with no args to see full help at the top of the script.',
  );
  process.exit(1);
}

const host = process.env.ORCHESTRATOR_BACKEND_HOST ?? '127.0.0.1';
const port = process.env.ORCHESTRATOR_BACKEND_PORT ?? '3000';
const token = resolveRouteToken();
if (!token)
  fail(
    'Neither ORCHESTRATOR_DEVICE_TOKEN nor a readable ORCHESTRATOR_ROUTE_CREDENTIAL_FILE ' +
      'is set — /api/ops-context and /api/ops-journal are device-authed.',
  );

const baseUrl = `http://${host}:${port}`;

async function callApi(path, init = {}) {
  let res;
  try {
    res = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
  } catch (e) {
    fail(`request to ${path} failed: ${e.message}`);
  }
  let body;
  const text = await res.text();
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    fail(
      `non-JSON response from ${path} (status ${res.status}): ${text.slice(0, 500)}`,
    );
  }
  if (!res.ok) {
    fail(
      `${path} responded ${res.status}: ${body.error ?? JSON.stringify(body)}`,
    );
  }
  return body;
}

switch (command) {
  case 'context': {
    const milestone = option('--milestone');
    const project = option('--project');
    if (!milestone) fail('context requires --milestone <id>');
    const qs = new URLSearchParams({ milestone });
    if (project) qs.set('project', project);
    const result = await callApi(`/api/ops-context?${qs.toString()}`);
    console.log(JSON.stringify(result, null, 2));
    break;
  }
  case 'journal': {
    const milestone = option('--milestone');
    const project = option('--project');
    if (!milestone) fail('journal requires --milestone <id>');
    const qs = new URLSearchParams({ milestone });
    if (project) qs.set('project', project);
    const result = await callApi(`/api/ops-journal?${qs.toString()}`);
    console.log(JSON.stringify(result, null, 2));
    break;
  }
  case 'usage': {
    const result = await callApi('/api/plan-usage');
    console.log(JSON.stringify(result, null, 2));
    break;
  }
  case 'set-state': {
    const taskId = option('--task');
    const state = option('--state');
    const resolutionRaw = option('--resolution');
    const disposition = option('--disposition');
    const noChangeReason = option('--no-change-reason');
    const reconciliationRaw = option('--reconciliation');
    if (!taskId || !state)
      fail('set-state requires --task <id> --state <state>');
    let reconciliation;
    if (reconciliationRaw !== undefined) {
      try {
        reconciliation = JSON.parse(reconciliationRaw);
      } catch (e) {
        fail(`--reconciliation is not valid JSON: ${e.message}`);
      }
      if (
        reconciliation === null ||
        typeof reconciliation !== 'object' ||
        Array.isArray(reconciliation) ||
        typeof reconciliation.description !== 'string' ||
        typeof reconciliation.passed !== 'boolean'
      ) {
        fail(
          '--reconciliation must be an object {"description": <string>, "passed": <boolean>}',
        );
      }
    }
    let resolution;
    if (resolutionRaw !== undefined) {
      try {
        resolution = JSON.parse(resolutionRaw);
      } catch (e) {
        fail(`--resolution is not valid JSON: ${e.message}`);
      }
    }
    const payload = { state };
    if (resolution !== undefined) payload.resolution = resolution;
    if (disposition !== undefined) payload.disposition = disposition;
    if (noChangeReason !== undefined) payload.noChangeReason = noChangeReason;
    if (reconciliation !== undefined) payload.reconciliation = reconciliation;
    const result = await callApi(
      `/api/ops-journal/${encodeURIComponent(taskId)}/state`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
    console.error(
      `${taskId} -> ${state}${disposition ? ` [${disposition}]` : ''}`,
    );
    console.log(JSON.stringify(result, null, 2));
    break;
  }
}
