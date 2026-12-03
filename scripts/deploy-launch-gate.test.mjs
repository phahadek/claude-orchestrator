import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK = fileURLToPath(
  new URL('./deploy-launch-gate.mjs', import.meta.url),
);
const LAUNCH = 'curl -X POST http://127.0.0.1:3000/api/deploy/launch -d {}';

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'deploy-gate-'));
});
after(() => rmSync(dir, { recursive: true, force: true }));

const user = (content) => ({
  type: 'user',
  message: { role: 'user', content },
});
const command = (name) => user(`<command-name>/${name}</command-name>`);
const toolResult = user([
  { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
]);

let n = 0;
function run(entries, cmd) {
  let path = join(dir, 'missing.jsonl');
  if (entries) {
    path = join(dir, `t${n++}.jsonl`);
    writeFileSync(
      path,
      entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
    );
  }
  return spawnSync('node', [HOOK], {
    input: JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: cmd },
      transcript_path: path,
    }),
    encoding: 'utf-8',
  });
}

describe('deploy-launch-gate', () => {
  it('denies a launch unless the operator invoked /deploy', () => {
    const denied = run([command('ops'), toolResult], LAUNCH);
    assert.equal(denied.status, 2);
    assert.match(denied.stderr, /Deploys are launched by the operator/);
    assert.equal(run([user('deploy it')], LAUNCH).status, 2);
    assert.equal(run([command('deploy'), toolResult], LAUNCH).status, 0);
  });

  it('allows unrelated commands without reading the transcript', () => {
    const t = [command('ops')];
    assert.equal(run(t, 'git status').status, 0);
    assert.equal(
      run(t, 'curl http://127.0.0.1:3000/api/deploy/status').status,
      0,
    );
    assert.equal(run(null, 'git status').status, 0);
  });

  it('denies a launch when the transcript is unreadable', () => {
    const r = run(null, LAUNCH);
    assert.equal(r.status, 2);
    assert.ok(r.stderr.length > 0);
  });
});
