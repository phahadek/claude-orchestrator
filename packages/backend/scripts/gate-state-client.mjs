#!/usr/bin/env node
// Sanctioned session-side client for the /gate skill's read/disposition/record
// loop over the gate-state API (see packages/backend/src/routes/gateState.ts
// and packages/backend/src/gate/gateService.ts).
//
// Replaces the old gate-load.mjs (Notion task-body fetch) + gate-parse.mjs
// (body parsing): the skill no longer loads the whole Gate task body and
// hand-edits a dated run-note back into it. Instead it drives the backend's
// gate_item / gate_item_event tables directly through this client — readiness
// + a tiered pull of runnable items, one classification tier at a time, then
// a disposition recorded per item as a durable event. All routes are
// loopback-only and device-authed, exactly like groom-context-client.mjs.
//
// Usage:
//   node gate-state-client.mjs readiness --project <P> --milestone <M>
//   node gate-state-client.mjs next --project <P> --milestone <M> [--classification <C>] [--limit <N>]
//   node gate-state-client.mjs list --project <P> --milestone <M> [--state <s>] [--classification <c>] [--limit <n>] [--page <p>]
//   node gate-state-client.mjs owners --project <P> --milestone <M>
//   node gate-state-client.mjs item <gateItemId>
//   node gate-state-client.mjs event <gateItemId> <json-payload>
//   node gate-state-client.mjs approve <gateItemId> [operator]
//   node gate-state-client.mjs reopen <gateItemId> [reason] [operator]
//   node gate-state-client.mjs discard <gateItemId> <reason> [operator]
//   node gate-state-client.mjs defer <gateItemId> <evidence> [operator]
//   node gate-state-client.mjs reclassify <gateItemId> <classification> [operator]
//   node gate-state-client.mjs accrete <json-payload>
//   node gate-state-client.mjs carry-forward <gateItemId> <milestone>
//
// Example:
//   node gate-state-client.mjs event gi-42 \
//     '{"disposition":"pass","evidence":"manually clicked through checkout"}'
//   node gate-state-client.mjs reclassify gi-42 Read-Only
//   node gate-state-client.mjs accrete \
//     '{"project":"p1","taskId":"notion:t1","title":"Add retry","milestone":"M12",
//       "classification":"Read-Only","items":[{"text":"Click through checkout once"}]}'
//   node gate-state-client.mjs carry-forward gi-42 M13
//
// `carry-forward` is the item-level re-home for a deferred/pending gate item
// that has no single owning source task to accrete against (e.g. it was
// itself hand-carried forward from an earlier milestone) — it copies the
// item's full text/classification/sources (sources may be empty) to
// <milestone> as a fresh open item, leaving the original exactly as it was
// under the closing milestone. Idempotent by (project, milestone, text): a
// repeat call for the same item and target milestone returns the existing
// copy rather than minting a second one.
//
// `disposition` on an `event` payload is required and must be one of:
// pass, fail (requires `filedFollowon`), needs-setup (requires `evidence`),
// not-yet-triggerable (requires `evidence`). `noted`, `deferred`,
// `discarded` and disposition-less events are rejected with 400 on this
// path (the client marks its requests as gate-session requests). An
// operator-directed deferral goes through the `defer` verb instead, which
// posts `deferred` without the gate-session header (like `discard`).
//
// Env:
//   ORCHESTRATOR_BACKEND_HOST backend loopback host (default 127.0.0.1)
//   ORCHESTRATOR_BACKEND_PORT backend loopback port (default 3000; shared
//                             with the other sanctioned session clients)
//   ORCHESTRATOR_DEVICE_TOKEN device bearer token authorizing the request
//   ORCHESTRATOR_ROUTE_CREDENTIAL_FILE dispatched-session credential file,
//                             read only when ORCHESTRATOR_DEVICE_TOKEN is unset

import http from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * Resolves the bearer token: prefer the shared operator device token
 * (RC-session usage), falling back to a dispatched session's own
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

/**
 * Issues one loopback HTTP request against the gate-state API and resolves
 * with `{statusCode, body}`. Exported (rather than inlined per-verb) so tests
 * can exercise it directly without spawning a child process.
 */
export function requestGateState({
  host,
  port,
  token,
  method,
  path,
  payload,
  headers,
}) {
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: host ?? '127.0.0.1',
        port: Number(port),
        path,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...headers,
          ...(body
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
              }
            : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          resolve({ statusCode: res.statusCode ?? 500, body: data });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

export function fetchGateReadiness({ host, port, token, project, milestone }) {
  const query = new URLSearchParams({ project, milestone });
  return requestGateState({
    host,
    port,
    token,
    method: 'GET',
    path: `/api/gate/readiness?${query.toString()}`,
  });
}

export function fetchNextRunnableGateItems({
  host,
  port,
  token,
  project,
  milestone,
  classification,
  limit,
}) {
  const query = new URLSearchParams({ project, milestone });
  if (classification) query.set('classification', classification);
  if (limit !== undefined) query.set('limit', String(limit));
  return requestGateState({
    host,
    port,
    token,
    method: 'GET',
    path: `/api/gate/next?${query.toString()}`,
  });
}

export function listGateItems({
  host,
  port,
  token,
  project,
  milestone,
  state,
  classification,
  limit,
  page,
}) {
  const query = new URLSearchParams({ project, milestone });
  if (state) query.set('state', state);
  if (classification) query.set('classification', classification);
  if (limit !== undefined) query.set('limit', String(limit));
  if (page !== undefined) query.set('page', String(page));
  return requestGateState({
    host,
    port,
    token,
    method: 'GET',
    path: `/api/gate/items?${query.toString()}`,
  });
}

export function fetchGateItem({ host, port, token, gateItemId }) {
  return requestGateState({
    host,
    port,
    token,
    method: 'GET',
    path: `/api/gate/items/${encodeURIComponent(gateItemId)}`,
  });
}

export function appendGateItemEvent({ host, port, token, gateItemId, event }) {
  return requestGateState({
    host,
    port,
    token,
    method: 'POST',
    path: `/api/gate/items/${encodeURIComponent(gateItemId)}/events`,
    payload: event,
    headers: { 'X-Gate-Session': '1' },
  });
}

export function approveGateItem({ host, port, token, gateItemId, operator }) {
  return requestGateState({
    host,
    port,
    token,
    method: 'POST',
    path: `/api/gate/items/${encodeURIComponent(gateItemId)}/approve`,
    payload: operator === undefined ? {} : { operator },
  });
}

export function reopenGateItem({
  host,
  port,
  token,
  gateItemId,
  reason,
  operator,
}) {
  const payload = {};
  if (reason !== undefined) payload.reason = reason;
  if (operator !== undefined) payload.operator = operator;
  return requestGateState({
    host,
    port,
    token,
    method: 'POST',
    path: `/api/gate/items/${encodeURIComponent(gateItemId)}/reopen`,
    payload,
  });
}

export function discardGateItem({
  host,
  port,
  token,
  gateItemId,
  reason,
  operator,
}) {
  const payload = { reason };
  if (operator !== undefined) payload.operator = operator;
  return requestGateState({
    host,
    port,
    token,
    method: 'POST',
    path: `/api/gate/items/${encodeURIComponent(gateItemId)}/discard`,
    payload,
  });
}

export function deferGateItem({
  host,
  port,
  token,
  gateItemId,
  evidence,
  operator,
}) {
  const payload = { disposition: 'deferred', evidence };
  if (operator !== undefined) payload.operator = operator;
  return requestGateState({
    host,
    port,
    token,
    method: 'POST',
    path: `/api/gate/items/${encodeURIComponent(gateItemId)}/events`,
    payload,
  });
}

export function reclassifyGateItem({
  host,
  port,
  token,
  gateItemId,
  classification,
  operator,
}) {
  return requestGateState({
    host,
    port,
    token,
    method: 'POST',
    path: `/api/gate/items/${encodeURIComponent(gateItemId)}/classification`,
    payload:
      operator === undefined
        ? { classification }
        : { classification, operator },
  });
}

export function accreteGateContribution({ host, port, token, contribution }) {
  return requestGateState({
    host,
    port,
    token,
    method: 'POST',
    path: '/api/gate/accrete-contribution',
    payload: contribution,
  });
}

export function carryForwardGateItem({
  host,
  port,
  token,
  gateItemId,
  milestone,
}) {
  return requestGateState({
    host,
    port,
    token,
    method: 'POST',
    path: `/api/gate/items/${encodeURIComponent(gateItemId)}/carry-forward`,
    payload: { milestone },
  });
}

/**
 * One-read owner-done sweep: lists the milestone's needs-setup and fail items
 * with their named owner / filed follow-on task status, flagging `ownerDone`.
 * Resolves `{statusCode, body}` where body is a JSON array.
 */
export async function fetchOwnerSweep({
  host,
  port,
  token,
  project,
  milestone,
}) {
  const rows = [];
  for (const [kind, extra] of [
    ['needs-setup', { awaitingSetup: 'true' }],
    ['fail', { state: 'fail' }],
  ]) {
    for (let page = 1; ; page++) {
      const query = new URLSearchParams({
        project,
        milestone,
        limit: '100',
        page: String(page),
        ...extra,
      });
      const res = await requestGateState({
        host,
        port,
        token,
        method: 'GET',
        path: `/api/gate/items?${query.toString()}`,
      });
      if (res.statusCode >= 400) return res;
      const parsed = JSON.parse(res.body);
      for (const item of parsed.items) {
        if (!item.ownerStatus) continue;
        rows.push({
          id: item.id,
          kind,
          text: item.text,
          ownerDone: item.ownerDone === true,
          ownerStatus: item.ownerStatus,
        });
      }
      if (page * 100 >= parsed.total) break;
    }
  }
  return { statusCode: 200, body: JSON.stringify(rows, null, 2) };
}

function parseFlags(argv) {
  function option(name) {
    const i = argv.indexOf(name);
    if (i === -1 || i + 1 >= argv.length) return undefined;
    return argv[i + 1];
  }
  return {
    project: option('--project'),
    milestone: option('--milestone'),
    classification: option('--classification'),
    limit: option('--limit'),
    state: option('--state'),
    page: option('--page'),
  };
}

const USAGE =
  'usage:\n' +
  '  node gate-state-client.mjs readiness --project <P> --milestone <M>\n' +
  '  node gate-state-client.mjs next --project <P> --milestone <M> [--classification <C>] [--limit <N>]\n' +
  '  node gate-state-client.mjs list --project <P> --milestone <M> [--state <s>] [--classification <c>] [--limit <n>] [--page <p>]\n' +
  '  node gate-state-client.mjs owners --project <P> --milestone <M>\n' +
  '  node gate-state-client.mjs item <gateItemId>\n' +
  '  node gate-state-client.mjs event <gateItemId> <json-payload>\n' +
  '  node gate-state-client.mjs approve <gateItemId> [operator]\n' +
  '  node gate-state-client.mjs reopen <gateItemId> [reason] [operator]\n' +
  '  node gate-state-client.mjs discard <gateItemId> <reason> [operator]\n' +
  '  node gate-state-client.mjs defer <gateItemId> <evidence> [operator]\n' +
  '  node gate-state-client.mjs reclassify <gateItemId> <classification> [operator]\n' +
  '  node gate-state-client.mjs accrete <json-payload>\n' +
  '  node gate-state-client.mjs carry-forward <gateItemId> <milestone>';

async function main() {
  function fail(message) {
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }

  const [command, ...rest] = process.argv.slice(2);
  if (!command) {
    fail(USAGE);
    return;
  }

  const host = process.env.ORCHESTRATOR_BACKEND_HOST ?? '127.0.0.1';
  const port = process.env.ORCHESTRATOR_BACKEND_PORT ?? '3000';
  const token = resolveRouteToken();
  if (!token) {
    fail(
      'Neither ORCHESTRATOR_DEVICE_TOKEN nor a readable ORCHESTRATOR_ROUTE_CREDENTIAL_FILE ' +
        'is set — this script must be run with a device credential available.',
    );
    return;
  }

  try {
    let result;
    if (command === 'readiness') {
      const { project, milestone } = parseFlags(rest);
      if (!project || !milestone) return fail(USAGE);
      result = await fetchGateReadiness({
        host,
        port,
        token,
        project,
        milestone,
      });
    } else if (command === 'next') {
      const { project, milestone, classification, limit } = parseFlags(rest);
      if (!project || !milestone) return fail(USAGE);
      result = await fetchNextRunnableGateItems({
        host,
        port,
        token,
        project,
        milestone,
        classification,
        limit,
      });
    } else if (command === 'list') {
      const { project, milestone, state, classification, limit, page } =
        parseFlags(rest);
      if (!project || !milestone) return fail(USAGE);
      result = await listGateItems({
        host,
        port,
        token,
        project,
        milestone,
        state,
        classification,
        limit,
        page,
      });
    } else if (command === 'owners') {
      const { project, milestone } = parseFlags(rest);
      if (!project || !milestone) return fail(USAGE);
      result = await fetchOwnerSweep({ host, port, token, project, milestone });
    } else if (command === 'item') {
      const [gateItemId] = rest;
      if (!gateItemId) return fail(USAGE);
      result = await fetchGateItem({ host, port, token, gateItemId });
    } else if (command === 'event') {
      const [gateItemId, payloadJson] = rest;
      if (!gateItemId || payloadJson === undefined) return fail(USAGE);
      let event;
      try {
        event = JSON.parse(payloadJson);
      } catch {
        return fail(`invalid JSON payload: ${payloadJson}`);
      }
      result = await appendGateItemEvent({
        host,
        port,
        token,
        gateItemId,
        event,
      });
    } else if (command === 'approve') {
      const [gateItemId, operator] = rest;
      if (!gateItemId) return fail(USAGE);
      result = await approveGateItem({
        host,
        port,
        token,
        gateItemId,
        operator,
      });
    } else if (command === 'reopen') {
      const [gateItemId, reason, operator] = rest;
      if (!gateItemId) return fail(USAGE);
      result = await reopenGateItem({
        host,
        port,
        token,
        gateItemId,
        reason,
        operator,
      });
    } else if (command === 'discard') {
      const [gateItemId, reason, operator] = rest;
      if (!gateItemId || !reason) return fail(USAGE);
      result = await discardGateItem({
        host,
        port,
        token,
        gateItemId,
        reason,
        operator,
      });
    } else if (command === 'defer') {
      const [gateItemId, evidence, operator] = rest;
      if (!gateItemId || !evidence || !evidence.trim()) return fail(USAGE);
      result = await deferGateItem({
        host,
        port,
        token,
        gateItemId,
        evidence,
        operator,
      });
    } else if (command === 'reclassify') {
      const [gateItemId, classification, operator] = rest;
      if (!gateItemId || !classification) return fail(USAGE);
      result = await reclassifyGateItem({
        host,
        port,
        token,
        gateItemId,
        classification,
        operator,
      });
    } else if (command === 'accrete') {
      const [payloadJson] = rest;
      if (payloadJson === undefined) return fail(USAGE);
      let contribution;
      try {
        contribution = JSON.parse(payloadJson);
      } catch {
        return fail(`invalid JSON payload: ${payloadJson}`);
      }
      result = await accreteGateContribution({
        host,
        port,
        token,
        contribution,
      });
    } else if (command === 'carry-forward') {
      const [gateItemId, milestone] = rest;
      if (!gateItemId || !milestone) return fail(USAGE);
      result = await carryForwardGateItem({
        host,
        port,
        token,
        gateItemId,
        milestone,
      });
    } else {
      return fail(USAGE);
    }

    process.stdout.write(result.body + '\n');
    if (result.statusCode >= 400) process.exitCode = 1;
  } catch (err) {
    fail(`request failed: ${err.message}`);
  }
}

// Only run the CLI when this file is executed directly (`node
// gate-state-client.mjs ...`), not when imported by a test for the exported
// fetch/append/approve helpers.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main();
}
