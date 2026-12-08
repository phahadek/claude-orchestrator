import fs from 'fs';
import { logger } from '../logger';
import { claudeCredentialsPath } from '../config/credentialsPath';
import type { Scheduler } from './Scheduler';
import type { ServerMessage, PlanUsage, UsageWindow } from '../ws/types';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const POLL_INTERVAL_MS = 60_000;
const BACKOFF_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 15 * 60_000;

const UNAVAILABLE: PlanUsage = { available: false };

interface OauthCredentials {
  claudeAiOauth?: {
    accessToken?: string;
    expiresAt?: number;
  };
}

interface UsageLimit {
  kind: string;
  percent: number;
  severity: string;
  resets_at: string;
}

interface UsageResponse {
  five_hour?: { utilization: number; resets_at: string };
  seven_day?: { utilization: number; resets_at: string };
  limits?: UsageLimit[];
}

/**
 * Outcome of a single fetch attempt. `definitive-unavailable` means the
 * account is genuinely not usage-tracked (401/403, or creds legitimately
 * absent) and should clear the UI immediately. `transient` means the failure
 * is likely momentary (network error, timeout, 5xx, other non-2xx, malformed
 * body, token-refresh race) and the last-known-good snapshot should be
 * retained instead of flickering the bars away.
 */
type FetchResult =
  | { kind: 'ok'; usage: PlanUsage }
  | { kind: 'rate-limited'; retryAfterMs: number }
  | { kind: 'transient'; status?: number }
  | { kind: 'definitive-unavailable' }
  | { kind: 'skipped' };

/**
 * Polls the Claude subscription plan-usage endpoint every 60s, re-reading the
 * OAuth token from ~/.claude/.credentials.json on each tick (the CLI keeps it
 * refreshed as it spawns sessions — this poller never refreshes it itself).
 * The endpoint rate-limits to roughly one call per 5 min: on 429 polling backs
 * off (5 min doubling to 15 min, reset by a 200). Any non-200 retains the
 * last-known-good snapshot (stale, with its original fetchedAt) while a
 * window's resetsAt is still in the future; only a definitive signal (401/403,
 * or creds legitimately absent) clears it immediately.
 */
export class PlanUsagePoller {
  private cache: PlanUsage = UNAVAILABLE;
  private lastGood: PlanUsage | null = null;
  private backoffUntil = 0;
  private backoffMs = BACKOFF_MS;
  private lastLoggedStatus: number | undefined;

  constructor(private readonly broadcast: (msg: ServerMessage) => void) {}

  getCache(): PlanUsage {
    return this.cache;
  }

  register(scheduler: Scheduler): void {
    scheduler.register({
      name: 'plan_usage_poller',
      intervalMs: POLL_INTERVAL_MS,
      runOnBoot: true,
      concurrency: 'skip-if-running',
      run: async () => {
        await this.poll();
      },
      onError: (err) =>
        logger.warn(`[PlanUsagePoller] poll error: ${(err as Error).message}`),
    });
  }

  async poll(): Promise<void> {
    const result: FetchResult =
      Date.now() < this.backoffUntil
        ? { kind: 'skipped' }
        : await this.fetchUsage();
    const next = this.resolve(result);
    const changed = JSON.stringify(next) !== JSON.stringify(this.cache);
    this.cache = next;
    if (changed) {
      this.broadcast({ type: 'plan_usage', usage: next });
    }
  }

  private resolve(result: FetchResult): PlanUsage {
    if (result.kind === 'ok') {
      this.backoffMs = BACKOFF_MS;
      this.backoffUntil = 0;
      this.lastLoggedStatus = undefined;
      this.lastGood = result.usage;
      return result.usage;
    }

    if (result.kind === 'definitive-unavailable') {
      this.backoffMs = BACKOFF_MS;
      this.backoffUntil = 0;
      this.lastLoggedStatus = undefined;
      this.lastGood = null;
      return UNAVAILABLE;
    }

    if (result.kind === 'rate-limited') {
      this.logStatus(429);
      const waitMs = Math.max(result.retryAfterMs, this.backoffMs);
      this.backoffUntil = Date.now() + waitMs;
      this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    } else if (result.kind === 'transient' && result.status !== undefined) {
      this.logStatus(result.status);
    }

    return this.retained();
  }

  private logStatus(status: number): void {
    if (this.lastLoggedStatus === status) return;
    this.lastLoggedStatus = status;
    logger.warn(`[PlanUsagePoller] usage endpoint responded ${status}`);
  }

  /** Last good snapshot, stale, minus windows whose reset has passed. */
  private retained(): PlanUsage {
    if (!this.lastGood) return UNAVAILABLE;
    const now = Date.now();
    const live = (w?: UsageWindow): UsageWindow | undefined =>
      w && Date.parse(w.resetsAt) > now ? w : undefined;
    const fiveHour = live(this.lastGood.fiveHour);
    const weekly = live(this.lastGood.weekly);
    if (!fiveHour && !weekly) return UNAVAILABLE;
    return { ...this.lastGood, fiveHour, weekly, stale: true };
  }

  private async fetchUsage(): Promise<FetchResult> {
    let raw: string;
    try {
      raw = fs.readFileSync(claudeCredentialsPath(), 'utf8');
    } catch {
      return { kind: 'definitive-unavailable' };
    }

    let creds: OauthCredentials;
    try {
      creds = JSON.parse(raw) as OauthCredentials;
    } catch {
      return { kind: 'definitive-unavailable' };
    }

    const oauth = creds.claudeAiOauth;
    if (!oauth?.accessToken) return { kind: 'definitive-unavailable' };
    if (typeof oauth.expiresAt === 'number' && Date.now() > oauth.expiresAt) {
      // Token momentarily stale — likely a refresh race, retry next tick.
      return { kind: 'transient' };
    }

    let res: Response;
    try {
      res = await fetch(USAGE_URL, {
        headers: {
          Authorization: `Bearer ${oauth.accessToken}`,
          'anthropic-beta': 'oauth-2025-04-20',
          Accept: 'application/json',
        },
      });
    } catch (err) {
      logger.warn(`[PlanUsagePoller] fetch failed: ${(err as Error).message}`);
      return { kind: 'transient' };
    }

    if (res.status === 401 || res.status === 403) {
      return { kind: 'definitive-unavailable' };
    }
    if (res.status === 429) {
      const seconds = Number(res.headers?.get('retry-after'));
      return {
        kind: 'rate-limited',
        retryAfterMs:
          Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0,
      };
    }
    if (!res.ok) return { kind: 'transient', status: res.status };

    let body: UsageResponse;
    try {
      body = (await res.json()) as UsageResponse;
    } catch {
      return { kind: 'transient' };
    }

    const sessionLimit = body.limits?.find((l) => l.kind === 'session');
    const weeklyLimit = body.limits?.find((l) => l.kind === 'weekly_all');

    const fiveHour: UsageWindow | undefined = sessionLimit
      ? {
          percent: sessionLimit.percent,
          resetsAt: sessionLimit.resets_at,
          severity: sessionLimit.severity,
        }
      : body.five_hour
        ? {
            percent: body.five_hour.utilization,
            resetsAt: body.five_hour.resets_at,
            severity: 'normal',
          }
        : undefined;

    const weekly: UsageWindow | undefined = weeklyLimit
      ? {
          percent: weeklyLimit.percent,
          resetsAt: weeklyLimit.resets_at,
          severity: weeklyLimit.severity,
        }
      : body.seven_day
        ? {
            percent: body.seven_day.utilization,
            resetsAt: body.seven_day.resets_at,
            severity: 'normal',
          }
        : undefined;

    if (!fiveHour && !weekly) return { kind: 'transient' };

    return {
      kind: 'ok',
      usage: {
        available: true,
        fiveHour,
        weekly,
        fetchedAt: new Date().toISOString(),
      },
    };
  }
}
