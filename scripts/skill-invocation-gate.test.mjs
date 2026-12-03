import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK = fileURLToPath(
  new URL('./skill-invocation-gate.mjs', import.meta.url),
);

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'skill-gate-'));
});
after(() => rmSync(dir, { recursive: true, force: true }));

const user = (content) => ({
  type: 'user',
  message: { role: 'user', content },
});
const command = (name) =>
  user(
    `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>`,
  );
const toolResult = user([
  { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
]);
const notification = user('<task-notification>done</task-notification>');
const reminder = user([
  { type: 'text', text: '<system-reminder>x</system-reminder>' },
]);
const assistant = {
  type: 'assistant',
  message: { role: 'assistant', content: 'hi' },
};

let n = 0;
function run(entries, skill) {
  const path = join(dir, `t${n++}.jsonl`);
  if (entries)
    writeFileSync(
      path,
      entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
    );
  return runWithPath(entries ? path : join(dir, 'missing.jsonl'), skill);
}
function runWithPath(path, skill) {
  return spawnSync('node', [HOOK], {
    input: JSON.stringify({
      tool_name: 'Skill',
      tool_input: { skill },
      transcript_path: path,
    }),
    encoding: 'utf-8',
  });
}

describe('skill-invocation-gate', () => {
  it('allows the skill the operator invoked and denies others', () => {
    const t = [command('ops'), assistant];
    assert.equal(run(t, 'ops').status, 0);
    const denied = run(t, 'deploy');
    assert.equal(denied.status, 2);
    assert.match(
      denied.stderr,
      /Skills run only when the operator invokes them/,
    );
  });

  it('denies any skill when the last user message is plain text', () => {
    assert.equal(run([command('ops'), user('please do it')], 'ops').status, 2);
  });

  it('ignores tool results, notifications and reminders after the command', () => {
    const t = [command('ops'), assistant, toolResult, notification, reminder];
    assert.equal(run(t, 'ops').status, 0);
    assert.equal(run(t, 'deploy').status, 2);
  });

  it('matches plugin-qualified names by bare name', () => {
    assert.equal(run([command('plug:ops')], 'ops').status, 0);
    assert.equal(run([command('ops')], 'plug:ops').status, 0);
  });

  it('denies when the transcript is missing', () => {
    const r = run(null, 'ops');
    assert.equal(r.status, 2);
    assert.ok(r.stderr.length > 0);
  });
});
