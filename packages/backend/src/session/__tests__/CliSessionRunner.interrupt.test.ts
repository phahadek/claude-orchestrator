import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { Readable, Writable } from 'stream';

vi.mock('../../config', () => ({
  config: { claudePath: '/fake/claude' },
  BASH_MAX_OUTPUT_LENGTH: 30000,
  BASH_DEFAULT_TIMEOUT_MS: 300000,
  PLANNING_DISALLOWED_TOOLS: [],
  SCHEDULING_DISALLOWED_TOOLS: [],
}));

let lastProc: ReturnType<typeof makeMockProc> | null = null;

function makeMockProc() {
  const stdout = new Readable({ read() {} });
  const stderr = new Readable({ read() {} });
  const stdin = new Writable({
    write(_c, _e, cb) {
      cb();
    },
  });
  return Object.assign(new EventEmitter(), {
    stdout,
    stderr,
    stdin: Object.assign(stdin, { writable: true, end: vi.fn() }),
    pid: 4242,
    exitCode: null as number | null,
  });
}

vi.mock('child_process', () => ({
  spawn: vi.fn(() => {
    lastProc = makeMockProc();
    return lastProc;
  }),
  execSync: vi.fn(() => ''),
}));

vi.mock('../planningScratchDir', () => ({
  createScratchDir: vi.fn(),
  removeScratchDir: vi.fn(),
  getScratchDir: vi.fn(),
}));

import { CliSessionRunner } from '../CliSessionRunner';

const SESSION_ID = 'aaaabbbb-cccc-dddd-eeee-ffffffffffff';
const defaultOptions = {
  worktreePath: '/fake/worktree',
  model: undefined as string | undefined,
  allowedTools: ['Bash'],
};

beforeEach(() => {
  lastProc = null;
});

describe('CliSessionRunner.interrupt', () => {
  it('writes exactly one control_request interrupt line and returns true', async () => {
    const runner = new CliSessionRunner(SESSION_ID);
    void runner.run('hello', undefined, defaultOptions, () => {});
    await Promise.resolve();
    const writeSpy = vi.spyOn(lastProc!.stdin, 'write');

    expect(runner.interrupt()).toBe(true);

    expect(writeSpy).toHaveBeenCalledTimes(1);
    const line = writeSpy.mock.calls[0][0] as string;
    expect(line.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(line);
    expect(parsed.type).toBe('control_request');
    expect(parsed.request).toEqual({ subtype: 'interrupt' });
    expect(typeof parsed.request_id).toBe('string');
  });

  it('returns false when stdin is not writable', async () => {
    const runner = new CliSessionRunner(SESSION_ID);
    void runner.run('hello', undefined, defaultOptions, () => {});
    await Promise.resolve();
    lastProc!.stdin.writable = false;
    const writeSpy = vi.spyOn(lastProc!.stdin, 'write');

    expect(runner.interrupt()).toBe(false);
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('returns false when the process was never started', () => {
    expect(new CliSessionRunner(SESSION_ID).interrupt()).toBe(false);
  });
});
