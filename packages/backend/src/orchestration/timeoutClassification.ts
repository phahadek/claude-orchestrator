import { getPassingCommandDurationBaseline } from '../db/queries';

const SUSPECTED_HANG_FACTOR = 3;

export interface TimeoutBaseline {
  n: number;
  p90Ms: number;
}

export function classifyTimeout(input: {
  killedCommand: string;
  killedDurationMs: number;
  baseline: TimeoutBaseline | null;
}): 'suspected_hang' | 'budget' {
  return input.baseline !== null &&
    input.killedDurationMs >= SUSPECTED_HANG_FACTOR * input.baseline.p90Ms
    ? 'suspected_hang'
    : 'budget';
}

export interface SuspectedHangFacts {
  command: string;
  durationMs: number;
  limitSec: number;
  baseline: TimeoutBaseline;
  concurrentRunCount: number | null;
  foreignConcurrentRunCount: number | null;
}

/** Looks up the project's passing baseline and returns facts only when the timeout classifies as a suspected hang. */
export function resolveSuspectedHang(input: {
  projectId: string;
  command: string | null | undefined;
  durationMs: number | null | undefined;
  limitSec: number;
  concurrentRunCount?: number | null;
  foreignConcurrentRunCount?: number | null;
}): SuspectedHangFacts | null {
  if (!input.command || typeof input.durationMs !== 'number') return null;
  const baseline = getPassingCommandDurationBaseline(
    input.projectId,
    input.command,
  );
  if (
    classifyTimeout({
      killedCommand: input.command,
      killedDurationMs: input.durationMs,
      baseline,
    }) !== 'suspected_hang' ||
    !baseline
  ) {
    return null;
  }
  return {
    command: input.command,
    durationMs: input.durationMs,
    limitSec: input.limitSec,
    baseline,
    concurrentRunCount: input.concurrentRunCount ?? null,
    foreignConcurrentRunCount: input.foreignConcurrentRunCount ?? null,
  };
}

/** Session-facing explanation shared by the verify-stage message and the test digest. */
export function buildSuspectedHangMessage(f: SuspectedHangFacts): string {
  const conc =
    f.concurrentRunCount === null && f.foreignConcurrentRunCount === null
      ? 'unknown'
      : `${f.concurrentRunCount ?? 0} same-project, ${f.foreignConcurrentRunCount ?? 0} other-project`;
  return [
    `**Likely hang in this change:** \`${f.command}\` was killed after ${Math.round(f.durationMs / 1000)}s against a time limit of ${f.limitSec}s. This project's passing runs of that command have a p90 of ${Math.round(f.baseline.p90Ms / 1000)}s (n=${f.baseline.n}), so this run took at least ${Math.round(f.durationMs / f.baseline.p90Ms)}x the p90 — far beyond contention slowdown.`,
    `Concurrent runs at admission: ${conc} (reported for context; they do not excuse a run this far over baseline).`,
    'A test.override cannot excuse a timeout. Find the test that never finishes (an infinite loop or a never-resolving wait introduced by your change), fix it, and re-run.',
  ].join('\n\n');
}

/** durationMs of `command` (or the last command) from a run's persisted command_stats JSON. */
export function parseRunCommandDurationMs(
  commandStats: string | null | undefined,
  command: string | null | undefined,
): number | null {
  if (!commandStats) return null;
  try {
    const stats = JSON.parse(commandStats) as
      | { command?: string; durationMs?: number }[]
      | null;
    if (!Array.isArray(stats)) return null;
    const hit =
      stats.find((s) => s.command === command) ?? stats[stats.length - 1];
    return typeof hit?.durationMs === 'number' ? hit.durationMs : null;
  } catch {
    return null;
  }
}
