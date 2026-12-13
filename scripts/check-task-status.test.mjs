import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOOK = fileURLToPath(new URL('./check-task-status.mjs', import.meta.url));
const GUIDANCE = 'past Backlog, so no change is available';

const PAGES = {
  ready: '🗂️ Ready',
  progress: '🔄 In Progress',
  review: '👀 In Review',
  done: '✅ Done',
  backlog: '🔲 Backlog',
  journal: '🗂️ Ready',
  nojournal: '🗂️ Ready',
};

let server;
let port;

before(async () => {
  server = createServer((req, res) => {
    const id = decodeURIComponent(req.url.split('/').pop());
    if (id === 'boom') {
      res.statusCode = 500;
      res.end('{}');
      return;
    }
    if (!(id in PAGES)) {
      res.statusCode = 404;
      res.end('{}');
      return;
    }
    res.setHeader('content-type', 'application/json');
    const body = { status: PAGES[id], guidance: GUIDANCE };
    if (id === 'journal') body.opsJournal = true;
    if (id === 'nojournal') body.opsJournal = false;
    res.end(JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});

after(() => server.close());

function runHook(
  toolInput,
  { backendPort = port, toolName = 'mcp__notion__notion-update-page' } = {},
) {
  return new Promise((resolve) => {
    const child = spawn('node', [HOOK], {
      env: {
        ...process.env,
        ORCHESTRATOR_DEVICE_TOKEN: 'tok',
        ORCHESTRATOR_BACKEND_HOST: '127.0.0.1',
        ORCHESTRATOR_BACKEND_PORT: String(backendPort),
      },
    });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stderr }));
    child.stdin.end(
      JSON.stringify({
        tool_name: toolName,
        tool_input: toolInput,
      }),
    );
  });
}

describe('check-task-status.mjs notion-update-page', () => {
  for (const id of ['ready', 'progress', 'review', 'done']) {
    it(`blocks a task at ${PAGES[id]}`, async () => {
      const { code, stderr } = await runHook({ page_id: id });
      assert.equal(code, 2);
      assert.ok(stderr.includes(GUIDANCE));
    });
  }

  it('allows a non-Backlog task with an ops journal row', async () => {
    assert.equal((await runHook({ page_id: 'journal' })).code, 0);
  });

  it('blocks a non-Backlog task when opsJournal is false', async () => {
    const { code, stderr } = await runHook({ page_id: 'nojournal' });
    assert.equal(code, 2);
    assert.ok(stderr.includes(GUIDANCE));
  });

  it('blocks notion-create-pages with a non-Backlog Status', async () => {
    const { code } = await runHook(
      { pages: [{ properties: { Status: '🗂️ Ready' } }] },
      { toolName: 'mcp__notion__notion-create-pages' },
    );
    assert.equal(code, 2);
  });

  it('allows a Backlog task', async () => {
    assert.equal((await runHook({ page_id: 'backlog' })).code, 0);
  });

  it('allows a non-task page (404)', async () => {
    assert.equal((await runHook({ page_id: 'other' })).code, 0);
  });

  it('allows when the lookup fails (500)', async () => {
    assert.equal((await runHook({ page_id: 'boom' })).code, 0);
  });

  it('allows when the backend is unreachable', async () => {
    assert.equal(
      (await runHook({ page_id: 'ready' }, { backendPort: 1 })).code,
      0,
    );
  });
});
