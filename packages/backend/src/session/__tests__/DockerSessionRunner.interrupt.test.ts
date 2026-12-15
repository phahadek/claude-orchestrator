import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { Readable, Writable } from 'stream';

vi.mock('../../config', () => ({
  config: { claudePath: '/fake/claude' },
  PLANNING_DISALLOWED_TOOLS: [],
  SCHEDULING_DISALLOWED_TOOLS: [],
}));

let lastProc: ReturnType<typeof makeMockProc> | null = null;

function makeMockProc() {
  const stdin = new Writable({
    write(_c, _e, cb) {
      cb();
    },
  });
  return Object.assign(new EventEmitter(), {
    stdout: new Readable({ read() {} }),
    stderr: new Readable({ read() {} }),
    stdin: Object.assign(stdin, { writable: true, end: vi.fn() }),
    pid: 4242,
    exitCode: null as number | null,
    kill: vi.fn(),
  });
}

vi.mock('child_process', () => ({
  spawn: vi.fn(() => {
    lastProc = makeMockProc();
    return lastProc;
  }),
  execSync: vi.fn(() => ''),
}));

import { DockerSessionRunner } from '../DockerSessionRunner';

const SESSION_ID = 'aaaabbbb-cccc-dddd-eeee-ffffffffffff';
const defaultOptions = {
  worktreePath: '/fake/worktree',
  model: undefined as string | undefined,
  allowedTools: ['Bash'],
};

beforeEach(() => {
  lastProc = null;
});

describe('DockerSessionRunner.interrupt', () => {
  it('writes exactly one control_request interrupt line and returns true', async () => {
    const runner = new DockerSessionRunner(SESSION_ID);
    void runner.run('hello', undefined, defaultOptions, () => {});
    await Promise.resolve();
    await Promise.resolve();
    const writeSpy = vi.spyOn(lastProc!.stdin, 'write');

    expect(runner.interrupt()).toBe(true);

    expect(writeSpy).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(writeSpy.mock.calls[0][0] as string);
    expect(parsed.type).toBe('control_request');
    expect(parsed.request).toEqual({ subtype: 'interrupt' });
  });

  it('returns false when stdin is not writable', async () => {
    const runner = new DockerSessionRunner(SESSION_ID);
    void runner.run('hello', undefined, defaultOptions, () => {});
    await Promise.resolve();
    await Promise.resolve();
    lastProc!.stdin.writable = false;
    const writeSpy = vi.spyOn(lastProc!.stdin, 'write');

    expect(runner.interrupt()).toBe(false);
    expect(writeSpy).not.toHaveBeenCalled();
  });
});
