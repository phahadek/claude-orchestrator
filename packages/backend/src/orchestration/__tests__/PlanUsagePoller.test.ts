import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockReadFileSync } = vi.hoisted(() => ({
  mockReadFileSync: vi.fn<[string, string], string>(),
}));
vi.mock('fs', () => ({
  default: { readFileSync: mockReadFileSync },
  readFileSync: mockReadFileSync,
}));

import { logger } from '../../logger.js';
import { PlanUsagePoller } from '../PlanUsagePoller.js';

const VALID_CREDS = JSON.stringify({
  claudeAiOauth: {
    accessToken: 'test-access-token',
    expiresAt: Date.now() + 60_000,
  },
});

const SAMPLE_PAYLOAD = {
  five_hour: { utilization: 43, resets_at: '2026-07-10T01:49:59Z' },
  seven_day: { utilization: 7, resets_at: '2026-07-09T22:59:59Z' },
  limits: [
    {
      kind: 'session',
      percent: 43,
      severity: 'normal',
      resets_at: '2026-07-10T01:49:59Z',
      is_active: true,
    },
    {
      kind: 'weekly_all',
      percent: 7,
      severity: 'normal',
      resets_at: '2026-07-09T22:59:59Z',
    },
  ],
};

function mockFetch(body: unknown, status = 200): void {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(body),
    }),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-07-09T12:00:00Z'));
  mockReadFileSync.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('PlanUsagePoller', () => {
  it('maps a sample 200 limits[] payload to available fiveHour/weekly windows', async () => {
    mockReadFileSync.mockReturnValue(VALID_CREDS);
    mockFetch(SAMPLE_PAYLOAD);

    const broadcast = vi.fn();
    const poller = new PlanUsagePoller(broadcast);
    await poller.poll();

    expect(poller.getCache()).toEqual({
      available: true,
      fiveHour: {
        percent: 43,
        resetsAt: '2026-07-10T01:49:59Z',
        severity: 'normal',
      },
      weekly: {
        percent: 7,
        resetsAt: '2026-07-09T22:59:59Z',
        severity: 'normal',
      },
      fetchedAt: '2026-07-09T12:00:00.000Z',
    });
    expect(broadcast).toHaveBeenCalledWith({
      type: 'plan_usage',
      usage: poller.getCache(),
    });
  });

  it('maps a non-200 response to unavailable without throwing', async () => {
    mockReadFileSync.mockReturnValue(VALID_CREDS);
    mockFetch({}, 500);

    const broadcast = vi.fn();
    const poller = new PlanUsagePoller(broadcast);
    await expect(poller.poll()).resolves.not.toThrow();

    expect(poller.getCache()).toEqual({ available: false });
  });

  it('maps a missing claudeAiOauth credentials file to unavailable without throwing', async () => {
    mockReadFileSync.mockReturnValue(JSON.stringify({}));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const broadcast = vi.fn();
    const poller = new PlanUsagePoller(broadcast);
    await expect(poller.poll()).resolves.not.toThrow();

    expect(poller.getCache()).toEqual({ available: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips the tick and does not attempt a token refresh when expiresAt is in the past', async () => {
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'stale-token',
          expiresAt: Date.now() - 1000,
        },
      }),
    );
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const broadcast = vi.fn();
    const poller = new PlanUsagePoller(broadcast);
    await poller.poll();

    expect(poller.getCache()).toEqual({ available: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the last-good snapshot stale with its original fetchedAt across many 5xx ticks', async () => {
    mockReadFileSync.mockReturnValue(VALID_CREDS);
    mockFetch(SAMPLE_PAYLOAD);
    const poller = new PlanUsagePoller(vi.fn());
    await poller.poll();
    const good = poller.getCache();

    mockFetch({}, 500);
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(60_000);
      await poller.poll();
      expect(poller.getCache()).toEqual({ ...good, stale: true });
    }
    expect(poller.getCache().fetchedAt).toBe('2026-07-09T12:00:00.000Z');
  });

  it('clears the cache once every retained window has reset', async () => {
    mockReadFileSync.mockReturnValue(VALID_CREDS);
    mockFetch(SAMPLE_PAYLOAD);
    const poller = new PlanUsagePoller(vi.fn());
    await poller.poll();

    mockFetch({}, 500);
    vi.setSystemTime(new Date('2026-07-10T02:00:00Z'));
    await poller.poll();
    expect(poller.getCache()).toEqual({ available: false });
  });

  it('backs off on 429: no fetch inside the window, fetch after it', async () => {
    mockReadFileSync.mockReturnValue(VALID_CREDS);
    mockFetch({}, 429);
    const poller = new PlanUsagePoller(vi.fn());
    await poller.poll();
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(4 * 60_000);
    await poller.poll();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60_000);
    await poller.poll();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('doubles the backoff up to 15 min on consecutive 429s and resets on a 200', async () => {
    mockReadFileSync.mockReturnValue(VALID_CREDS);
    mockFetch({}, 429);
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    const poller = new PlanUsagePoller(vi.fn());

    await poller.poll();
    for (const waitMin of [5, 10, 15, 15]) {
      const before = fetchMock.mock.calls.length;
      vi.advanceTimersByTime(waitMin * 60_000 - 1000);
      await poller.poll();
      expect(fetchMock).toHaveBeenCalledTimes(before);
      vi.advanceTimersByTime(1000);
      await poller.poll();
      expect(fetchMock).toHaveBeenCalledTimes(before + 1);
    }

    mockFetch(SAMPLE_PAYLOAD);
    vi.advanceTimersByTime(15 * 60_000);
    await poller.poll();
    expect(poller.getCache().available).toBe(true);

    mockFetch({}, 429);
    const fetch2 = fetch as unknown as ReturnType<typeof vi.fn>;
    await poller.poll();
    vi.advanceTimersByTime(5 * 60_000);
    await poller.poll();
    expect(fetch2).toHaveBeenCalledTimes(2);
  });

  it('logs a non-2xx status once, not on every tick', async () => {
    mockReadFileSync.mockReturnValue(VALID_CREDS);
    mockFetch({}, 500);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    const poller = new PlanUsagePoller(vi.fn());
    for (let i = 0; i < 3; i++) {
      await poller.poll();
      vi.advanceTimersByTime(60_000);
    }
    expect(
      warn.mock.calls.filter((c) => String(c[0]).includes('500')),
    ).toHaveLength(1);
    warn.mockRestore();
  });

  it('emits unavailable immediately and resets lastGood on a definitive-unavailable signal (401)', async () => {
    mockReadFileSync.mockReturnValue(VALID_CREDS);
    mockFetch(SAMPLE_PAYLOAD);

    const broadcast = vi.fn();
    const poller = new PlanUsagePoller(broadcast);
    await poller.poll();
    expect(poller.getCache()).toEqual(
      expect.objectContaining({ available: true }),
    );

    mockFetch({}, 401);
    await poller.poll();
    expect(poller.getCache()).toEqual({ available: false });

    // A subsequent transient failure should not resurrect the old snapshot,
    // since the definitive signal reset lastGood.
    mockFetch({}, 500);
    await poller.poll();
    expect(poller.getCache()).toEqual({ available: false });
  });
});
