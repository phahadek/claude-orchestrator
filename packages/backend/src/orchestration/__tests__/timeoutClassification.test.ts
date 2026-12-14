import { describe, it, expect } from 'vitest';
import {
  classifyTimeout,
  buildSuspectedHangMessage,
  parseRunCommandDurationMs,
} from '../timeoutClassification';
import { buildTestResultDigestFromOutcomes } from '../../session/testResultDigest';

const baseline = { n: 23, p90Ms: 68664 };

describe('classifyTimeout', () => {
  it('flags a kill at >= 3x the passing p90', () => {
    expect(
      classifyTimeout({
        killedCommand: 'npm test',
        killedDurationMs: 300136,
        baseline,
      }),
    ).toBe('suspected_hang');
  });

  it('stays budget under 3x the p90 or without a baseline', () => {
    expect(
      classifyTimeout({
        killedCommand: 'npm test',
        killedDurationMs: 150000,
        baseline,
      }),
    ).toBe('budget');
    expect(
      classifyTimeout({
        killedCommand: 'npm test',
        killedDurationMs: 300136,
        baseline: null,
      }),
    ).toBe('budget');
  });
});

describe('parseRunCommandDurationMs', () => {
  it('reads the matching command, falling back to the last', () => {
    const stats = JSON.stringify([
      { command: 'a', durationMs: 1 },
      { command: 'b', durationMs: 2 },
    ]);
    expect(parseRunCommandDurationMs(stats, 'a')).toBe(1);
    expect(parseRunCommandDurationMs(stats, 'zzz')).toBe(2);
    expect(parseRunCommandDurationMs(null, 'a')).toBeNull();
  });
});

describe('suspected hang digest', () => {
  it('replaces the time-budget headline with the hang facts', () => {
    const msg = buildSuspectedHangMessage({
      command: 'npm test',
      durationMs: 300136,
      limitSec: 300,
      baseline,
      concurrentRunCount: 0,
      foreignConcurrentRunCount: 0,
    });
    const digest = buildTestResultDigestFromOutcomes(
      {
        failingTests: [],
        totals: { passed: 5, failed: 0, skipped: 0, errors: 0, total: 5 },
        incomplete: true,
      },
      {
        runFailure: {
          failedCommand: 'npm test',
          outputTail: 'tail',
          kind: 'timeout',
          durationMs: 300136,
          limit: 300,
          suspectedHangMessage: msg,
        },
      },
    );
    expect(digest).toContain('300s');
    expect(digest).toContain('69s');
    expect(digest).toContain('n=23');
    expect(digest).toContain('cannot excuse a timeout');
    expect(digest).not.toContain('not a test verdict');
  });
});
