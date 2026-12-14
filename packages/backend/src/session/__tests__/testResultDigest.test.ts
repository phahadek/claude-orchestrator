import { describe, it, expect } from 'vitest';
import {
  appendAwaitingDispositionInstruction,
  appendSlowTestNotice,
  buildTestResultDigest,
  buildTestResultDigestFromOutcomes,
} from '../testResultDigest';

function outcomes(failed: number, incomplete: boolean) {
  return {
    incomplete,
    failingTests: Array.from({ length: failed }, (_, i) => ({
      test_id: `t${i}`,
      name: `n${i}`,
    })),
    totals: { passed: 10, failed, skipped: 0, errors: 0, total: 10 + failed },
  };
}
const runFailure = {
  failedCommand: 'uv run task test-static',
  outputTail: 'FAILED tests/test_mock_boundary_audit.py::x',
};

describe('buildTestResultDigestFromOutcomes runFailure', () => {
  it('renders command and tail when incomplete with 0 failed', () => {
    const d = buildTestResultDigestFromOutcomes(outcomes(0, true), {
      runFailure,
    });
    expect(d).toContain('uv run task test-static');
    expect(d).toContain('FAILED tests/test_mock_boundary_audit.py::x');
  });

  it('renders the block when complete with 0 failed', () => {
    const d = buildTestResultDigestFromOutcomes(outcomes(0, false), {
      runFailure,
    });
    expect(d).toContain('Failure outside the structured report');
  });

  it('is unchanged when failures are attributed and report is complete', () => {
    const base = buildTestResultDigestFromOutcomes(outcomes(2, false));
    expect(
      buildTestResultDigestFromOutcomes(outcomes(2, false), { runFailure }),
    ).toBe(base);
  });

  it('is unchanged without runFailure', () => {
    expect(buildTestResultDigestFromOutcomes(outcomes(0, true))).not.toContain(
      'Failure outside',
    );
  });
});

describe('buildTestResultDigestFromOutcomes timeout/oom', () => {
  it('states the timeout, command, duration and budget', () => {
    const d = buildTestResultDigestFromOutcomes(outcomes(0, false), {
      runFailure: {
        ...runFailure,
        kind: 'timeout',
        durationMs: 1_227_284,
        limit: 1200,
      },
    });
    expect(d).toContain('timed out');
    expect(d).toContain('uv run task test-static');
    expect(d).toContain('1227s');
    expect(d).toContain('test_timeout_sec of 1200s');
    expect(d).not.toContain('exited non-zero');
  });

  it('replaces the time-budget headline with the suspected-hang message', () => {
    const d = buildTestResultDigestFromOutcomes(outcomes(0, false), {
      runFailure: {
        ...runFailure,
        kind: 'timeout',
        durationMs: 300_136,
        limit: 300,
        suspectedHangMessage:
          '**Likely hang:** killed after 300s, p90 69s (n=23). A test.override cannot excuse a timeout.',
      },
    });
    expect(d).toContain('Likely hang');
    expect(d).toContain('n=23');
    expect(d).toContain('cannot excuse a timeout');
    expect(d).not.toContain('not a test verdict');
  });

  it('states the OOM kill against test_max_rss_mb', () => {
    const d = buildTestResultDigestFromOutcomes(outcomes(0, false), {
      runFailure: { ...runFailure, kind: 'oom', durationMs: 5000, limit: 2048 },
    });
    expect(d).toContain('OOM-killed');
    expect(d).toContain('test_max_rss_mb of 2048 MB');
  });
});

describe('appendSlowTestNotice', () => {
  it('says the run did not complete instead of contended for an incomplete verdict', () => {
    const d = appendSlowTestNotice(
      'digest',
      { status: 'incomplete', flagged: [] },
      60,
    );
    expect(d).toContain('Slow-test check skipped (run did not complete)');
    expect(d).not.toContain('contended run');
  });

  it('still says contended for a contended verdict', () => {
    expect(
      appendSlowTestNotice('digest', { status: 'contended', flagged: [] }, 60),
    ).toContain('(contended run)');
  });
});

describe('appendAwaitingDispositionInstruction', () => {
  it('appends the wait instruction only when the marker is present', () => {
    const withMarker = appendAwaitingDispositionInstruction('digest', true);
    expect(withMarker).toContain('digest');
    expect(withMarker).toContain('**Wait:**');
    expect(withMarker).not.toContain('outside your diff');
    expect(withMarker).not.toMatch(/unrelated to your change(?!;)/);
    expect(withMarker).not.toMatch(/not (yours|your (change|diff))/i);
    expect(withMarker).toContain('treat them as possibly yours');
    expect(withMarker).toContain('woken at most once');
    expect(withMarker).not.toMatch(/flaky[_.]confirm/);
    expect(appendAwaitingDispositionInstruction('digest', false)).toBe(
      'digest',
    );
  });
});

function structuredResult(
  tests: { id: string; name: string; outcome: string; durationMs: number }[],
): string {
  return JSON.stringify({ suites: [{ tests }] });
}

describe('buildTestResultDigest', () => {
  it('renders pass/fail counts and failing test ids/names', () => {
    const json = structuredResult([
      { id: 't1', name: 'adds numbers', outcome: 'passed', durationMs: 5 },
      { id: 't2', name: 'subtracts numbers', outcome: 'failed', durationMs: 7 },
    ]);
    const digest = buildTestResultDigest(json);
    expect(digest).toContain('1 passed, 1 failed');
    expect(digest).toContain('`t2`');
    expect(digest).toContain('subtracts numbers');
  });

  it('caps and elides when failure count exceeds the display threshold', () => {
    const tests = Array.from({ length: 25 }, (_, i) => ({
      id: `t${i}`,
      name: `test ${i}`,
      outcome: 'failed',
      durationMs: 1,
    }));
    const digest = buildTestResultDigest(structuredResult(tests), {
      maxFailuresShown: 20,
    });
    expect(digest).toContain('25 failed');
    expect(digest).toContain('`t0`');
    expect(digest).not.toContain('`t20`');
    expect(digest).toContain('...5 more failing tests elided.');
  });

  it('returns null for unparseable structured_result', () => {
    expect(buildTestResultDigest('not json')).toBeNull();
  });

  it('returns null when there are no tests to render', () => {
    expect(buildTestResultDigest(JSON.stringify({ suites: [] }))).toBeNull();
  });
});
