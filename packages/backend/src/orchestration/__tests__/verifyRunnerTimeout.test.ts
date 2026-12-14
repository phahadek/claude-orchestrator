import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockRunCommandWithTimeout = vi.fn();

vi.mock('../../session/test-runner', () => ({
  runCommandWithTimeout: (...args: unknown[]) =>
    mockRunCommandWithTimeout(...args),
  clearReportFiles: vi.fn(),
  collectStructuredTestResult: vi.fn(() => null),
}));

import { runVerifyAsGate } from '../verifyRunner';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('runVerifyAsGate() timeout classification inputs', () => {
  it('reports the timed-out command duration alongside isTimeoutInfraFailure', async () => {
    mockRunCommandWithTimeout.mockResolvedValue({
      exitCode: 1,
      output: 'still running',
      timedOut: true,
    });
    const result = await runVerifyAsGate('/repo', ['npm test']);
    expect(result.passed).toBe(false);
    expect(result.isTimeoutInfraFailure).toBe(true);
    expect(result.isWorkerCrash).toBeUndefined();
    expect(typeof result.timedOutDurationMs).toBe('number');
  });

  it('keeps a crash-signature timeout as isWorkerCrash with no timeout duration', async () => {
    mockRunCommandWithTimeout.mockResolvedValue({
      exitCode: 1,
      output: 'node down: Not properly terminated',
      timedOut: true,
    });
    const result = await runVerifyAsGate('/repo', ['npm test'], undefined, {
      crashSignatures: ['node down'],
    });
    expect(result.isWorkerCrash).toBe(true);
    expect(result.isTimeoutInfraFailure).toBeUndefined();
    expect(result.timedOutDurationMs).toBeUndefined();
  });
});
