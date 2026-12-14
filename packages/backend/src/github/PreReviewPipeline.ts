import { logger } from '../logger';
import {
  getPRByNumber,
  getSession,
  setPRReviewResult,
  setLastReviewedSha,
  setPreReviewStage,
  setPauseReason,
  clearPauseReasonEntry,
  getLatestTestRequestRun,
  hasAnalyzeResultForSha,
  upsertAnalyzeResult,
  getAnalyzeResult,
  deleteAnalyzeResult,
  getAnalyzeContentCacheResult,
  insertAnalyzeContentCacheResult,
  addAutofixSha,
  incrementFlakeRecoveryAttempts,
  resetFlakeRecoveryAttempts,
  getTestRequestRunById,
  getTestRequestRunOutput,
  updateTestRequestRunState,
  getFailingTestIdsForRun,
  getUnexcusedFailingTestIdsForRun,
} from '../db/queries';
import {
  filterBaseAttributableFailuresForF2Gate,
  filterVerifyFailureByBaseHealth,
  renderBaseAttributableFilterDigest,
} from '../orchestration/baseAttributableFilter';
import { loadOrchestratorConfig } from '../session/orchestrator-config';
import {
  loadAutofixCommands,
  runAutofix,
  getChangedFiles,
  getHeadSha,
} from '../session/autofix-runner';
import { parseGateFailureDetail } from '../orchestration/gateFailureDetail';
import {
  normalizeAnalyzeCommand,
  isAnalyzeCommandTriggered,
  computeTriggerContentHash,
  computeWholeTreeContentHash,
  analyzeTransientSignals,
  matchesHeapOom,
} from '../session/analyzeGating';
import { typedGetSetting } from '../config/settings';
import { validateAndRepairGitConfig } from '../orchestration/gitConfigIntegrity';
import { runVerifyAsGate, tailOfLog } from '../orchestration/verifyRunner';
import {
  detectCrashSignature,
  buildWorkerCrashMessage,
} from '../orchestration/workerCrashDetection';
import {
  buildScopedEnv,
  checkToolchainVersions,
  formatToolchainMismatch,
} from '../orchestration/gateEnv';
import { runTestCommands } from '../session/test-runner';
import {
  resolveSuspectedHang,
  buildSuspectedHangMessage,
  parseRunCommandDurationMs,
} from '../orchestration/timeoutClassification';
import {
  readHeadOids,
  createGateScratchTree,
  resolveCombinedTree,
} from '../orchestration/combinedTree';
import { sendConflictNudge } from './conflictNudge';
import { acquireAnalyzePermit } from './analyzeSemaphore';
import { withGateInFlight } from '../orchestration/gateInFlight';
import {
  admitTestRequest,
  commandsCovered,
  insertExcusedVerifyCoverageRun,
  LaneDbLockError,
} from '../orchestration/testRequestLane';
import type {
  TestRequestRunResult,
  TestRequestRunSpec,
} from '../orchestration/testRequestLane';
import { runFilePollutionCheck } from '../session/filePollutionCheck';
import { formatCIFailureFeedback } from './reviewUtils';
import { recordEvent } from '../audit/AuditLog';
import type { SessionManager } from '../session/SessionManager';
import type { GitHubClient } from './GitHubClient';
import type { ReviewJob, FlakeRecoveryOutcome, AdmitOutcome } from './types';
import type { ProjectConfig } from '../config';
import type {
  PauseReason,
  StructuredTestResult,
  TestRequestRunRow,
} from '../db/types';
import { parsePauseReasonSet } from '../db/pauseReason';

interface GateFailureDetail {
  failedCommand?: string;
  truncatedOutput?: string;
  summary: string;
  output?: string;
  isGitInfraFailure?: boolean;
  isToolInfraFailure?: boolean;
  toolFailureReason?: string;
  isTimeoutInfraFailure?: boolean;
  /** A timeout far beyond the project's own passing baseline — routed to the session via sessionMessage, not parked as infra. Mutually exclusive with isTimeoutInfraFailure. */
  isSuspectedHang?: boolean;
  /** Analyze failure caused by infrastructure that outlasted the same-head re-run budget. */
  isTransientInfraFailure?: boolean;
  transientSignals?: string[];
  /** Stage ended with no verdict (PR merged/closed, or admission budget spent): no failure event, pause, or nudge. */
  stopWithoutVerdict?: boolean;
  /**
   * Present only for a worker_crash gate failure — the size-capped message
   * (matched signature lines + node id, never raw/tail output; see
   * workerCrashDetection.ts) handleGateFailure sends to the session in place
   * of stage.formatFailure's own output-tail-bearing text.
   */
  sessionMessage?: string;
}

interface GateStageDescriptor {
  id: string;
  mode: 'gate';
  runningStage: string;
  skipIf: (ctx: StageContext) => boolean;
  run: (ctx: StageContext) => Promise<GateFailureDetail | null>;
  blockedStage: string;
  verdict: string;
  pauseReason?: PauseReason;
  formatFailure: (
    detail: GateFailureDetail,
    prConflictCtx: { conflicted: boolean; baseBranch: string },
  ) => string;
}

interface RecordStageDescriptor {
  id: string;
  mode: 'record';
  runningStage: string;
  skipIf: (ctx: StageContext) => boolean;
  run: (ctx: StageContext) => Promise<void>;
}

type StageDescriptor = GateStageDescriptor | RecordStageDescriptor;

interface StageContext {
  prNumber: number;
  repo: string;
  headSha: string;
  worktreePath: string;
  project: ProjectConfig;
  job: ReviewJob;
  /**
   * Set by the autofix stage's run() to signal whether the autofix pass left
   * the tree byte-identical (no commit produced). Read by the outer run()
   * loop to short-circuit a retry into a gate that already failed against
   * this same tree — re-running it would be deterministic and wasteful.
   */
  autofixNoDiff?: boolean;
  /** Set by a stage whose lane run an operator cancelled; the outer loop stops the pipeline with no verdict. */
  cancelled?: boolean;
  /**
   * Gate-owned scratch checkout of head ⊕ current base. When set, verify and
   * tests run against it and key their verdicts on its content hash instead
   * of the session worktree's.
   */
  gateTree?: {
    path: string;
    contentHash: string;
    combinedNote: string;
  };
}

const MAX_CONSECUTIVE_SUPERSEDES = 3;
const MAX_TRACKED_PRS = 500;
// A supersede whose re-enqueued job was later deduped leaves no clear signal,
// so a count older than this no longer spends the budget.
const SUPERSEDE_COUNT_TTL_MS = 10 * 60 * 1000;

function treePathOf(ctx: StageContext): string {
  return ctx.gateTree?.path ?? ctx.worktreePath;
}

export class PreReviewPipeline {
  private readonly stages: StageDescriptor[];
  private reenqueue: ((job: ReviewJob) => AdmitOutcome) | undefined;
  private lockRetry: ((job: ReviewJob) => boolean) | undefined;
  private readonly supersedeCounts = new Map<
    string,
    { count: number; at: number }
  >();
  private readonly lockRetried = new Set<string>();
  private readonly deliveredFailures = new Map<
    string,
    { stage: string; headSha: string | undefined }
  >();

  setReenqueue(fn: (job: ReviewJob) => AdmitOutcome): void {
    this.reenqueue = fn;
  }

  setLockRetry(fn: (job: ReviewJob) => boolean): void {
    this.lockRetry = fn;
  }

  constructor(
    private readonly sessionManager: SessionManager,
    private readonly github?: GitHubClient,
  ) {
    this.stages = this.buildStages();
  }

  private buildStages(): StageDescriptor[] {
    return [
      this.buildAutofixStage(),
      this.buildAnalyzeStage(),
      this.buildVerifyStage(),
      this.buildTestsStage(),
    ];
  }

  private buildAutofixStage(): GateStageDescriptor {
    return {
      id: 'autofix',
      mode: 'gate',
      runningStage: 'autofix',
      skipIf: (ctx) => {
        const cmds = loadAutofixCommands(ctx.project.projectDir);
        return cmds.length === 0;
      },
      run: async (ctx) => {
        const cmds = loadAutofixCommands(ctx.project.projectDir);
        if (cmds.length === 0) return null;

        this.sessionManager.emit('message', {
          type: 'autofix_started',
          prNumber: ctx.prNumber,
          repo: ctx.repo,
        });
        recordEvent({
          event_type: 'autofix_started',
          actor_type: 'system',
          project_id: ctx.project.id,
          task_id: ctx.job.taskId ?? null,
          payload: { prNumber: ctx.prNumber, repo: ctx.repo },
        });

        let success = true;
        let summary = 'no worktree available — autofix skipped';
        let noDiff = true;
        let restoredPaths: string[] | undefined;

        if (ctx.worktreePath) {
          const autofixCfg = loadOrchestratorConfig(ctx.project.projectDir);
          try {
            const result = await runAutofix(
              ctx.worktreePath,
              ctx.project.projectDir,
              cmds,
              (msg) =>
                logger.info(
                  `[PreReviewPipeline] autofix PR #${ctx.prNumber}: ${msg}`,
                ),
              getPRByNumber(ctx.prNumber, ctx.repo)?.base_branch ??
                ctx.project.baseBranch,
              autofixCfg.autofix_skip_ci ?? false,
              {
                cacheEnv: autofixCfg.cache_env,
                expectedToolVersions: autofixCfg.expected_tool_versions,
              },
            );

            if (result.isGitInfraFailure) {
              try {
                await validateAndRepairGitConfig(
                  ctx.project.projectDir,
                  ctx.project.id,
                );
              } catch (err) {
                logger.warn(
                  `[PreReviewPipeline] git config repair failed for PR #${ctx.prNumber}: ${err}`,
                );
              }
              return { summary: result.summary, isGitInfraFailure: true };
            }

            if (result.isToolInfraFailure) {
              return {
                summary: result.summary,
                isToolInfraFailure: true,
                toolFailureReason: result.toolFailureReason,
              };
            }

            success = result.success;
            summary = result.summary;
            noDiff = !result.commitSha;
            restoredPaths = result.restoredPaths;

            // When autofix commands exit 1 and leave violations they could not
            // fix automatically (e.g. ruff E501), route a nudge to the
            // implementing session so the coding agent can address them.
            // The gate still passes — the commit captured all auto-fixable
            // changes; the remaining violations are the agent's responsibility.
            if (result.unfixableViolations) {
              const prRow = getPRByNumber(ctx.prNumber, ctx.repo);
              const sessionId = prRow?.session_id;
              if (sessionId) {
                const nudge =
                  `## Autofix Found Unfixable Violations\n\n` +
                  `The autofix pass committed what it could, but some violations ` +
                  `could not be fixed automatically (e.g. line-length E501). ` +
                  `Please fix these manually and re-push.\n\n` +
                  (result.unfixableMentionedFiles?.length
                    ? `Changed files the output mentions: ${result.unfixableMentionedFiles.join(', ')}\n`
                    : '') +
                  `Violations in any other file predate this PR — leave them alone; ` +
                  `do not edit files outside your task to fix them.\n\n` +
                  `**Violations:**\n\`\`\`\n${result.unfixableViolations}\n\`\`\``;
                try {
                  await this.sessionManager.sendOrResume(sessionId, nudge);
                } catch (e) {
                  logger.warn(
                    `[PreReviewPipeline] unfixable-violation nudge failed for PR #${ctx.prNumber}: ${e}`,
                  );
                }
              }
            }

            if (result.commitSha) {
              addAutofixSha(ctx.prNumber, ctx.repo, result.commitSha);
              const prRow = getPRByNumber(ctx.prNumber, ctx.repo);
              if (prRow?.session_id && result.touchedFiles?.length) {
                this.sessionManager.addToRevertLock(
                  prRow.session_id,
                  result.touchedFiles,
                );
              }
              if (this.github) {
                const pollutionResult = await runFilePollutionCheck({
                  github: this.github,
                  worktreePath: ctx.worktreePath,
                  repo: ctx.repo,
                  prNumber: ctx.prNumber,
                  baseBranch:
                    getPRByNumber(ctx.prNumber, ctx.repo)?.base_branch ?? 'dev',
                  sessionId:
                    getPRByNumber(ctx.prNumber, ctx.repo)?.session_id ?? null,
                  projectId: ctx.project.id,
                  taskId: ctx.job.taskId,
                  skipCi: autofixCfg.autofix_skip_ci ?? false,
                  onReverted: (files) => {
                    const row = getPRByNumber(ctx.prNumber, ctx.repo);
                    if (row?.session_id) {
                      this.sessionManager.addToRevertLock(
                        row.session_id,
                        files,
                      );
                    }
                  },
                });
                if (pollutionResult.revertCommitSha) {
                  addAutofixSha(
                    ctx.prNumber,
                    ctx.repo,
                    pollutionResult.revertCommitSha,
                  );
                }
              }
            }
          } catch (err) {
            success = false;
            summary = `autofix threw: ${String(err)}`;
            logger.error(
              `[PreReviewPipeline] autofix error for PR #${ctx.prNumber}:`,
              err,
            );
          }
        }

        this.sessionManager.emit('message', {
          type: 'autofix_complete',
          prNumber: ctx.prNumber,
          repo: ctx.repo,
          success,
          summary,
          restoredPaths,
        });
        recordEvent({
          event_type: 'autofix_complete',
          actor_type: 'system',
          project_id: ctx.project.id,
          task_id: ctx.job.taskId ?? null,
          payload: {
            prNumber: ctx.prNumber,
            repo: ctx.repo,
            success,
            summary,
            restoredPaths,
          },
        });

        ctx.autofixNoDiff = noDiff;

        if (!success) {
          return { summary };
        }
        return null;
      },
      blockedStage: 'blocked_autofix',
      verdict: 'autofix_failed',
      formatFailure: (detail) =>
        `## Autofix Gate Failure\n\nThe autofix pipeline failed and could not produce a clean commit.\n\n**Error:** ${detail.summary}\n\nPlease fix the issue and re-push.`,
    };
  }

  private suspectedHangMessage(
    ctx: StageContext,
    command: string | null | undefined,
    durationMs: number | null,
    limitSec: number,
    run: TestRequestRunRow | undefined,
  ): string | undefined {
    try {
      const facts = resolveSuspectedHang({
        projectId: ctx.project.id,
        command,
        durationMs,
        limitSec,
        concurrentRunCount: run?.concurrent_run_count,
        foreignConcurrentRunCount: run?.foreign_concurrent_run_count,
      });
      return facts ? buildSuspectedHangMessage(facts) : undefined;
    } catch (err) {
      logger.warn(
        `[PreReviewPipeline] suspected-hang classification failed: ${err instanceof Error ? err.message : err}`,
      );
      return undefined;
    }
  }

  private buildVerifyStage(): GateStageDescriptor {
    return {
      id: 'verify',
      mode: 'gate',
      runningStage: 'verify',
      skipIf: (ctx) => !ctx.worktreePath,
      run: async (ctx) => {
        const config = loadOrchestratorConfig(ctx.project.projectDir);

        // Run through the test lane — content-hash cached, bounded by the
        // project's concurrency semaphore, durably recorded in
        // test_request_runs (run_kind 'verify') — rather than the old
        // unbounded/uncached inline execution runVerifyAsGate performed.
        // Falls back to runVerifyAsGate only when the content hash itself
        // couldn't be computed (e.g. a git error against this worktree),
        // matching buildTestsStage's own fallback: verify must still run
        // against an unchanged tree rather than being silently skipped.
        interface NormalizedVerifyOutcome {
          passed: boolean;
          failedCommand?: string;
          truncatedOutput: string;
          isToolInfraFailure?: boolean;
          toolFailureReason?: string;
          isTimeoutInfraFailure?: boolean;
          isWorkerCrash?: boolean;
          crashMessage?: string;
          hangMessage?: string;
          /** The persisted lane run to read per-test outcomes from; null on the direct runVerifyAsGate path. */
          runId: string | null;
          /** Only set on the direct runVerifyAsGate path, which has no persisted run row. */
          structuredResult: StructuredTestResult | null;
        }

        let contentHash: string | null = null;
        let outcome: NormalizedVerifyOutcome | undefined;
        // A superseded result means this run was withdrawn before it ever
        // executed (a newer request, or a PR merge/close/push, superseded it
        // on the same worktree — see testRequestLane.ts's supersession).
        // That's never a verdict and never a timeout: follow it to a real
        // one — the superseding run's result, a re-hash + re-admit for
        // head_moved, or stop with no pause when the PR is merged/closed.
        const MAX_VERIFY_ADMISSIONS = 6;
        const outcomeFromRun = (
          run: TestRequestRunRow | undefined,
          base: {
            passed: boolean;
            failedCommand?: string;
            output: string;
            isToolInfraFailure?: boolean;
            toolFailureReason?: string;
          },
        ): NormalizedVerifyOutcome => {
          const isWorkerCrash = run?.failure_reason === 'worker_crash';
          const hangCommand = run?.failed_command ?? base.failedCommand;
          const hangMessage =
            run?.failure_reason === 'timeout'
              ? this.suspectedHangMessage(
                  ctx,
                  hangCommand,
                  parseRunCommandDurationMs(run.command_stats, hangCommand),
                  config.test_timeout_sec,
                  run,
                )
              : undefined;
          return {
            passed: base.passed,
            failedCommand: base.failedCommand,
            truncatedOutput: tailOfLog(base.output),
            isToolInfraFailure: base.isToolInfraFailure,
            toolFailureReason: base.toolFailureReason,
            isTimeoutInfraFailure:
              (run?.failure_reason === 'timeout' && !hangMessage) ||
              run?.failure_reason === 'environment_failure',
            hangMessage,
            isWorkerCrash,
            crashMessage:
              isWorkerCrash && run
                ? buildWorkerCrashMessage(
                    detectCrashSignature(
                      getTestRequestRunOutput(run.id),
                      config.test_crash_signatures ?? [],
                    ) ?? { matchedLines: [] },
                  )
                : undefined,
            runId: run?.id ?? null,
            structuredResult: null,
          };
        };

        let admissions = 0;
        while (admissions < MAX_VERIFY_ADMISSIONS) {
          contentHash =
            ctx.gateTree?.contentHash ??
            (await computeWholeTreeContentHash(ctx.worktreePath));
          if (!contentHash) break;
          admissions++;

          // Cross-kind reuse now lives entirely in admitTestRequest's own
          // coverage-reuse layer (testRequestLane.ts): a passed run of any
          // other run_kind at this exact hash (e.g. a session's own 'full'
          // test.request) satisfies this request without executing when it
          // covers config.verify in full; when it covers only some commands,
          // the lane executes just the uncovered ones (e.g. pyright). Never
          // applies once a settled verify row already exists for this
          // hash — the lane's own exact-run_kind settled-run guard replays
          // that row first.
          const laneResult = await this.runThroughTestLane(ctx, {
            projectId: ctx.project.id,
            contentHash,
            worktreePath: treePathOf(ctx),
            commands: config.verify,
            timeoutSec: config.test_timeout_sec,
            maxRssMb: config.test_max_rss_mb,
            sessionId: null,
            runOrigin: 'pr_pipeline',
            producer: 'pr_gate',
            runKind: 'verify',
            failFast: true,
            env: buildScopedEnv(treePathOf(ctx), config.cache_env),
            expectedToolVersions: config.expected_tool_versions,
          });
          if (laneResult.cancelled) {
            await this.handleOperatorCancel(ctx, 'verify');
            return {
              summary: 'verify cancelled by operator',
              stopWithoutVerdict: true,
            };
          }
          if (!laneResult.superseded) {
            outcome = outcomeFromRun(getTestRequestRunById(laneResult.runId), {
              passed: laneResult.passed,
              failedCommand: laneResult.failedCommand,
              output: laneResult.output,
              isToolInfraFailure: laneResult.isToolInfraFailure,
              toolFailureReason: laneResult.toolFailureReason,
            });
            break;
          }

          logger.info(
            `[PreReviewPipeline] verify run for PR #${ctx.prNumber} was superseded by ${laneResult.supersededBy ?? 'unknown'} — following`,
          );
          const visited = new Set<string>();
          let by = laneResult.supersededBy;
          while (by) {
            if (by === 'pr_merged' || by === 'pr_closed') {
              logger.info(
                `[PreReviewPipeline] PR #${ctx.prNumber}: verify superseded by ${by} — stopping without a verdict`,
              );
              return {
                summary: `verify superseded by ${by}`,
                stopWithoutVerdict: true,
              };
            }
            if (by === 'head_moved' || visited.has(by)) break;
            visited.add(by);
            const followed = getTestRequestRunById(by);
            if (!followed) break;
            if (followed.failure_reason === 'cancelled') {
              await this.handleOperatorCancel(ctx, 'verify');
              return {
                summary: 'verify cancelled by operator',
                stopWithoutVerdict: true,
              };
            }
            if (
              followed.state === 'failed' &&
              followed.failure_reason === 'superseded'
            ) {
              by = followed.superseded_by ?? undefined;
              continue;
            }
            if (followed.state === 'passed' || followed.state === 'failed') {
              const followedOutput = getTestRequestRunOutput(followed.id);
              const toolInfra =
                followed.failure_reason === 'tool_infra_failure';
              outcome = outcomeFromRun(followed, {
                passed: followed.state === 'passed',
                failedCommand: followed.failed_command ?? undefined,
                output: followedOutput,
                isToolInfraFailure: toolInfra,
                toolFailureReason: toolInfra
                  ? tailOfLog(followedOutput)
                  : undefined,
              });
            }
            break;
          }
          if (outcome) break;
        }
        if (!outcome && contentHash) {
          logger.warn(
            `[PreReviewPipeline] PR #${ctx.prNumber}: verify admission budget (${MAX_VERIFY_ADMISSIONS}) exhausted while every run was superseded — next pipeline trigger re-runs verify`,
          );
          return {
            summary: 'verify admission budget exhausted',
            stopWithoutVerdict: true,
          };
        }
        if (!outcome) {
          const gateResult = await runVerifyAsGate(
            treePathOf(ctx),
            config.verify,
            config.test_report_glob,
            {
              cacheEnv: config.cache_env,
              expectedToolVersions: config.expected_tool_versions,
              timeoutSec: config.test_timeout_sec,
              maxRssMb: config.test_max_rss_mb,
              crashSignatures: config.test_crash_signatures ?? [],
              environmentSignatures:
                config.test_environment_failure_signatures ?? [],
            },
          );
          outcome = {
            passed: gateResult.passed,
            failedCommand: gateResult.failedCommand,
            truncatedOutput: gateResult.truncatedOutput ?? '',
            isToolInfraFailure: gateResult.isToolInfraFailure,
            toolFailureReason: gateResult.toolFailureReason,
            isTimeoutInfraFailure: gateResult.isTimeoutInfraFailure,
            isWorkerCrash: gateResult.isWorkerCrash,
            crashMessage: gateResult.crashMessage,
            runId: null,
            structuredResult: gateResult.structuredResult ?? null,
          };
          if (gateResult.timedOutDurationMs !== undefined) {
            const hang = this.suspectedHangMessage(
              ctx,
              gateResult.failedCommand,
              gateResult.timedOutDurationMs,
              config.test_timeout_sec,
              undefined,
            );
            if (hang) {
              outcome.hangMessage = hang;
              outcome.isTimeoutInfraFailure = false;
            }
          }
        }

        if (outcome.isToolInfraFailure) {
          return {
            summary: outcome.toolFailureReason ?? 'toolchain version mismatch',
            isToolInfraFailure: true,
            toolFailureReason: outcome.toolFailureReason,
          };
        }
        if (outcome.isWorkerCrash) {
          return {
            failedCommand: outcome.failedCommand,
            summary: outcome.failedCommand
              ? `verify: test worker crashed running ${outcome.failedCommand}`
              : 'verify: test worker crashed',
            sessionMessage: outcome.crashMessage,
          };
        }
        if (outcome.hangMessage) {
          return {
            failedCommand: outcome.failedCommand,
            summary: `verify: ${outcome.failedCommand ?? 'the test command'} exceeded its time budget — likely a hang in this change`,
            isSuspectedHang: true,
            sessionMessage: outcome.hangMessage,
          };
        }
        if (outcome.isTimeoutInfraFailure) {
          return {
            failedCommand: outcome.failedCommand,
            truncatedOutput: outcome.truncatedOutput,
            summary: outcome.failedCommand
              ? `verify timed out: ${outcome.failedCommand}`
              : 'verify timed out',
            isTimeoutInfraFailure: true,
          };
        }
        if (!outcome.passed) {
          let filtered: Awaited<
            ReturnType<typeof filterVerifyFailureByBaseHealth>
          > = null;
          try {
            filtered = await filterVerifyFailureByBaseHealth(
              ctx.project,
              outcome.runId,
              outcome.structuredResult,
              {
                sessionId: getPRByNumber(ctx.prNumber, ctx.repo)?.session_id,
                worktreePath: ctx.worktreePath,
              },
            );
          } catch (err) {
            logger.warn(
              `[PreReviewPipeline] PR #${ctx.prNumber}: verify base-attributable filter failed: ${err instanceof Error ? err.message : err}`,
            );
          }
          if (filtered && filtered.outcome !== 'unfiltered') {
            const digest = renderBaseAttributableFilterDigest(
              filtered,
              [],
              undefined,
              outcome.runId,
            );
            setPauseReason(
              ctx.prNumber,
              ctx.repo,
              'base_attributable_test_excluded',
              digest.slice(0, 1000),
            );
            if (filtered.passed) {
              return null;
            }
            return {
              failedCommand: outcome.failedCommand,
              truncatedOutput: digest,
              summary: `verify failed: ${filtered.remainingTests.length} non-base-attributable failure(s)`,
            };
          }
          return {
            failedCommand: outcome.failedCommand,
            truncatedOutput: `${ctx.gateTree?.combinedNote ?? ''}${outcome.truncatedOutput}`,
            summary: outcome.failedCommand
              ? `verify failed: ${outcome.failedCommand}`
              : 'verify failed',
          };
        }
        return null;
      },
      blockedStage: 'blocked_verify',
      verdict: 'verify_failed',
      // Mirrors buildAnalyzeStage's pauseReason below: without this, a
      // pre-review verify failure never writes pull_requests.pause_reason,
      // so the capability-based (source + retry_strategy) recovery check
      // can never match it and no re-run is ever actuated.
      pauseReason: 'ci_failing',
      formatFailure: (detail, { conflicted, baseBranch }) =>
        formatCIFailureFeedback({
          source: 'verify',
          failedCommand: detail.failedCommand,
          truncatedOutput: detail.truncatedOutput,
          conflicted,
          baseBranch,
        }),
    };
  }

  private buildAnalyzeStage(): GateStageDescriptor {
    return {
      id: 'analyze',
      mode: 'gate',
      runningStage: 'analyzing',
      skipIf: (ctx) => {
        if (!ctx.headSha || !ctx.worktreePath) return true;
        const config = loadOrchestratorConfig(ctx.project.projectDir);
        return !config.analyze?.length;
      },
      run: async (ctx) => {
        const config = loadOrchestratorConfig(ctx.project.projectDir);
        if (!config.analyze?.length) return null;

        let passed: boolean;
        let output: string;
        let transientSignals: string[] = [];

        if (hasAnalyzeResultForSha(ctx.prNumber, ctx.repo, ctx.headSha)) {
          logger.info(
            `[PreReviewPipeline] analyze already ran for PR #${ctx.prNumber} SHA ${ctx.headSha.slice(0, 7)} — returning cached result`,
          );
          const cached = getAnalyzeResult(ctx.prNumber, ctx.repo, ctx.headSha);
          passed = cached?.passed === 1;
          output = cached?.output ?? '';
          if (!passed && cached?.is_transient === 1) {
            transientSignals = matchesHeapOom(output)
              ? ['heap']
              : ['timeout/OOM-kill/pattern'];
          }
        } else {
          const releasePermit = await acquireAnalyzePermit();
          try {
            const mismatch = await checkToolchainVersions(
              ctx.worktreePath,
              config.expected_tool_versions,
            );
            if (mismatch) {
              const reason = formatToolchainMismatch(mismatch);
              return {
                summary: reason,
                isToolInfraFailure: true,
                toolFailureReason: reason,
              };
            }

            const scopedEnv = buildScopedEnv(
              ctx.worktreePath,
              config.cache_env,
            );
            const normalized = config.analyze.map(normalizeAnalyzeCommand);
            let diffPaths: string[];
            try {
              diffPaths = await getChangedFiles(
                ctx.worktreePath,
                getPRByNumber(ctx.prNumber, ctx.repo)?.base_branch ??
                  ctx.project.baseBranch,
              );
            } catch (err) {
              const reason = `analyze not run: changed files unavailable (${err instanceof Error ? err.message : String(err)})`;
              return {
                summary: reason,
                isToolInfraFailure: true,
                toolFailureReason: reason,
              };
            }

            const outputParts: string[] = [];
            let allPassed = true;
            const signals = new Set<string>();

            for (const entry of normalized) {
              if (!isAnalyzeCommandTriggered(entry, diffPaths)) {
                logger.info(
                  `[PreReviewPipeline] analyze skipped (no trigger-path match) PR #${ctx.prNumber}: ${entry.command}`,
                );
                outputParts.push(
                  `$ ${entry.command}\n[skipped — no diff file matched trigger_paths]`,
                );
                continue;
              }

              const contentHash = entry.trigger_paths?.length
                ? await computeTriggerContentHash(
                    ctx.worktreePath,
                    entry.trigger_paths,
                  )
                : null;

              if (contentHash) {
                const cached = getAnalyzeContentCacheResult(
                  entry.command,
                  contentHash,
                );
                if (cached) {
                  logger.info(
                    `[PreReviewPipeline] analyze content-cache hit PR #${ctx.prNumber}: ${entry.command}`,
                  );
                  outputParts.push(
                    `$ ${entry.command}\n[cached]\n${cached.output}`,
                  );
                  if (cached.passed !== 1) allPassed = false;
                  if (!allPassed && config.analyze_fail_fast) break;
                  continue;
                }
              }

              const result = await runTestCommands(
                ctx.worktreePath,
                [entry.command],
                config.analyze_timeout_sec,
                (msg) =>
                  logger.info(
                    `[PreReviewPipeline] analyze PR #${ctx.prNumber}: ${msg}`,
                  ),
                {
                  maxRssMb: config.analyze_max_rss_mb,
                  failFast: config.analyze_fail_fast,
                  env: scopedEnv,
                },
              );

              outputParts.push(result.output);
              if (!result.passed) allPassed = false;
              const cmdSignals = analyzeTransientSignals(entry, result);
              for (const s of cmdSignals) signals.add(s);

              // A transient failure must never become a durable cached verdict.
              if (contentHash && cmdSignals.length === 0) {
                insertAnalyzeContentCacheResult(
                  entry.command,
                  contentHash,
                  result.passed,
                  result.output,
                );
              }

              if (!allPassed && config.analyze_fail_fast) break;
            }

            passed = allPassed;
            output = outputParts.join('\n');
            transientSignals = [...signals];
            upsertAnalyzeResult(
              ctx.prNumber,
              ctx.repo,
              ctx.headSha,
              passed,
              output,
              transientSignals.length > 0,
            );
          } finally {
            releasePermit();
          }
        }

        // A transient (infrastructure) failure is re-run on the same head by
        // the orchestrator, within the flake-recovery budget, before it is
        // ever escalated; the session is told nothing while a retry is pending.
        const maxRetries = typedGetSetting('flake_recovery_max_retries');
        let attempts =
          getPRByNumber(ctx.prNumber, ctx.repo)?.flake_recovery_attempts ?? 0;
        while (!passed && transientSignals.length > 0) {
          if (attempts >= maxRetries) break;
          incrementFlakeRecoveryAttempts(ctx.prNumber, ctx.repo);
          attempts++;
          logger.info(
            `[PreReviewPipeline] analyze transient failure (${transientSignals.join(',')}) PR #${ctx.prNumber} SHA ${ctx.headSha.slice(0, 7)} — same-head re-run ${attempts}/${maxRetries}`,
          );
          const releaseRerunPermit = await acquireAnalyzePermit();
          let rerun: Awaited<
            ReturnType<PreReviewPipeline['rerunFlakyAnalyze']>
          >;
          try {
            rerun = await this.rerunFlakyAnalyze(
              ctx.prNumber,
              ctx.repo,
              ctx.headSha,
              ctx.worktreePath,
              ctx.project,
            );
          } catch (err) {
            logger.warn(
              `[PreReviewPipeline] analyze same-head re-run failed for PR #${ctx.prNumber}: ${err}`,
            );
            break;
          } finally {
            releaseRerunPermit();
          }
          if (!rerun || rerun.outcome === 'inconclusive') break;
          passed = rerun.passed;
          output = rerun.output;
          transientSignals = rerun.transientSignals;
        }
        if (passed && transientSignals.length === 0) {
          const row = getPRByNumber(ctx.prNumber, ctx.repo);
          if (row && row.flake_recovery_attempts > 0) {
            resetFlakeRecoveryAttempts(ctx.prNumber, ctx.repo);
          }
        }

        logger.info(
          `[PreReviewPipeline] analyze ${passed ? 'PASSED' : 'FAILED'} for PR #${ctx.prNumber} SHA ${ctx.headSha.slice(0, 7)}`,
        );

        if (!passed) {
          return {
            summary: 'analyze gate failed',
            output,
            ...(transientSignals.length > 0
              ? { isTransientInfraFailure: true, transientSignals }
              : {}),
          };
        }

        return null;
      },
      blockedStage: 'blocked_analyze',
      verdict: 'analyze_failed',
      pauseReason: 'analyze_failing',
      formatFailure: (detail) =>
        `## Analyze Gate Failure\n\nThe static analysis gate failed. Please fix the issues below and re-push.\n\n\`\`\`\n${detail.output ?? detail.summary}\n\`\`\``,
    };
  }

  private buildTestsStage(): RecordStageDescriptor {
    return {
      id: 'tests',
      mode: 'record',
      runningStage: 'tests',
      skipIf: (ctx) => {
        if (!ctx.headSha || !ctx.worktreePath) return true;
        const config = loadOrchestratorConfig(ctx.project.projectDir);
        return !config.test?.length;
      },
      run: async (ctx) => {
        const config = loadOrchestratorConfig(ctx.project.projectDir);
        if (!config.test?.length) return;

        // A superseded result means this run was withdrawn before it ever
        // executed (a newer request, or a PR merge/close/push, superseded it
        // on the same worktree — see testRequestLane.ts's supersession).
        // That's never a failed gate: re-hash the (by definition since-moved)
        // tree and re-admit once more, rather than reporting a gate failure
        // for a run that never produced a verdict.
        let contentHash: string | null = null;
        let result: Awaited<ReturnType<typeof runTestCommands>> | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          contentHash =
            ctx.gateTree?.contentHash ??
            (await computeWholeTreeContentHash(ctx.worktreePath));
          if (contentHash) {
            if (getLatestTestRequestRun(ctx.project.id, contentHash, 'full')) {
              logger.info(
                `[PreReviewPipeline] tests content-cache hit PR #${ctx.prNumber} SHA ${ctx.headSha.slice(0, 7)} — skipping`,
              );
              return;
            }
            if (this.reuseExcusedVerifyRun(ctx, contentHash, config.test)) {
              logger.info(
                `[PreReviewPipeline] tests reused excused same-tree verify run PR #${ctx.prNumber} SHA ${ctx.headSha.slice(0, 7)} — skipping`,
              );
              return;
            }
          }

          // Cross-kind reuse (e.g. a passed 'verify' run at this hash whose
          // command set covers config.test) now lives entirely in
          // admitTestRequest's own coverage-reuse layer (testRequestLane.ts)
          // — it writes the coverage row under this request's own run_kind
          // ('full', the default below), so every existing 'full'-only
          // reader (PRMergeWatcher's F2 merge gate among them) sees a
          // qualifying run without needing a separate mirror step.
          result = contentHash
            ? await this.runThroughTestLane(ctx, {
                projectId: ctx.project.id,
                contentHash,
                worktreePath: treePathOf(ctx),
                commands: config.test,
                timeoutSec: config.test_timeout_sec,
                maxRssMb: config.test_max_rss_mb,
                sessionId: null,
                runOrigin: 'pr_pipeline',
                producer: 'pr_gate',
              })
            : await runTestCommands(
                treePathOf(ctx),
                config.test,
                config.test_timeout_sec,
                (msg) =>
                  logger.info(
                    `[PreReviewPipeline] test PR #${ctx.prNumber}: ${msg}`,
                  ),
                {
                  maxRssMb: config.test_max_rss_mb,
                  failFast: config.test_fail_fast,
                },
              );

          if ((result as TestRequestRunResult).cancelled) {
            await this.handleOperatorCancel(ctx, 'tests');
            ctx.cancelled = true;
            return;
          }
          if (!(result as TestRequestRunResult).superseded) break;
          logger.info(
            `[PreReviewPipeline] tests run for PR #${ctx.prNumber} was superseded — re-hashing and re-admitting once`,
          );
        }
        if (!result) return;

        logger.info(
          `[PreReviewPipeline] tests ${result.passed ? 'PASSED' : 'FAILED'} for PR #${ctx.prNumber} SHA ${ctx.headSha.slice(0, 7)}`,
        );

        if (
          contentHash &&
          !result.passed &&
          !(result as TestRequestRunResult).superseded
        ) {
          await this.applyBaseAttributableF2GateFilter(
            ctx,
            (result as TestRequestRunResult).runId,
          );
        }
      },
    };
  }

  /**
   * True (after writing a 'full' coverage row carrying the verify's verdict)
   * when the latest same-tree verify run executed the test: commands and every
   * failing test it recorded was excused by the base-attributable filter.
   */
  private reuseExcusedVerifyRun(
    ctx: StageContext,
    contentHash: string,
    testCommands: string[],
  ): boolean {
    const verify = getLatestTestRequestRun(
      ctx.project.id,
      contentHash,
      'verify',
    );
    if (!verify || verify.state !== 'failed') return false;
    if (
      verify.failure_reason === 'superseded' ||
      verify.failure_reason === 'timeout' ||
      verify.failure_reason === 'oom_killed' ||
      verify.oom_killed
    ) {
      return false;
    }
    let recorded: string[] | null;
    try {
      const parsed = verify.commands ? JSON.parse(verify.commands) : null;
      recorded = Array.isArray(parsed) ? (parsed as string[]) : null;
    } catch {
      recorded = null;
    }
    if (!commandsCovered(testCommands, recorded)) return false;
    const failedCommand = verify.failed_command?.trim();
    if (!failedCommand || !testCommands.some((c) => c.trim() === failedCommand))
      return false;
    if (getFailingTestIdsForRun(verify.id).length === 0) return false;
    if (getUnexcusedFailingTestIdsForRun(verify.id).length > 0) return false;

    insertExcusedVerifyCoverageRun({
      projectId: ctx.project.id,
      contentHash,
      worktreePath: treePathOf(ctx),
      commands: testCommands,
      source: verify,
    });
    return true;
  }

  /**
   * Runs a gate/record stage's lane request (tests, verify) through
   * admitTestRequest directly (rather than the runProjectTestRequest
   * convenience wrapper) so the admitted runId is available the moment
   * admission happens — before the run itself starts, let alone finishes.
   * Broadcasts pr_gate_lane_run_admitted immediately so ReviewOrchestrator's
   * stall detector can record it against this PR's in-flight entry (see
   * inFlightLaneRunIds there) and skip force-clearing the slot while this
   * run is still queued behind the project's test lane semaphore — queue
   * wait is never stall time. Broadcasts pr_gate_lane_run_settled once the
   * run resolves so that record is cleared again regardless of outcome.
   */
  private async runThroughTestLane(
    ctx: StageContext,
    spec: TestRequestRunSpec,
  ): Promise<TestRequestRunResult> {
    const admission = admitTestRequest({
      ...spec,
      taskId: getPRByNumber(ctx.prNumber, ctx.repo)?.task_id ?? null,
    });
    this.sessionManager.emit('message', {
      type: 'pr_gate_lane_run_admitted',
      prNumber: ctx.prNumber,
      repo: ctx.repo,
      runId: admission.runId,
    });
    try {
      return await admission.result;
    } finally {
      this.sessionManager.emit('message', {
        type: 'pr_gate_lane_run_settled',
        prNumber: ctx.prNumber,
        repo: ctx.repo,
        runId: admission.runId,
      });
    }
  }

  /**
   * Base-health-aware f2-gate pre-empt, applied as soon as PreReviewPipeline
   * itself records a failing F2 run — before PRMergeWatcher's own poll would
   * otherwise pause the PR and nudge the session. Reuses the same
   * filterBaseAttributableFailures the test.request lane calls
   * (stagedIntents.ts) via the unified filterBaseAttributableFailuresForF2Gate.
   * A fully-excused run has its test_request_runs row flipped to 'passed' —
   * the same state flip stagedIntents.ts's test.request lane applies on
   * filtered_pass — so PRMergeWatcher's own gate read never re-blocks on it,
   * and an advisory (non-blocking) pause pill is set so the exclusion stays
   * visible to an operator rather than passing silently. A partially-excused
   * run leaves the row 'failed' (PRMergeWatcher's own gate re-derives the
   * narrower remainder) but still surfaces the digest via the same pill.
   */
  private async applyBaseAttributableF2GateFilter(
    ctx: StageContext,
    runId: string,
  ): Promise<void> {
    const run = getTestRequestRunById(runId);
    if (!run) return;

    let gate: Awaited<
      ReturnType<typeof filterBaseAttributableFailuresForF2Gate>
    >;
    try {
      gate = await filterBaseAttributableFailuresForF2Gate(
        ctx.project,
        run,
        ctx.job.taskId ?? null,
      );
    } catch (err) {
      logger.warn(
        `[PreReviewPipeline] PR #${ctx.prNumber}: base-attributable f2 gate filter failed: ${err instanceof Error ? err.message : err}`,
      );
      return;
    }

    if (gate.result.outcome === 'unfiltered') return;

    const digest = renderBaseAttributableFilterDigest(
      gate.result,
      gate.guardBlocked,
      undefined,
      runId,
    );
    setPauseReason(
      ctx.prNumber,
      ctx.repo,
      'base_attributable_test_excluded',
      digest.slice(0, 1000),
    );
    if (gate.result.passed) {
      updateTestRequestRunState(runId, 'passed');
    }
  }

  /**
   * Actuate a session's verified-flaky disposition on the analyze gate:
   * audit + invalidate the permanent per-(pr,repo,sha) analyze result row,
   * then re-run the same analyze commands (respecting trigger_paths, not the
   * content-hash cache — this is an explicit re-run, not a fresh evaluation)
   * against the same SHA — no new commit, no new SHA, and no full-pipeline
   * retry. Returns null when the project has no analyze commands configured.
   */
  async rerunFlakyAnalyze(
    prNumber: number,
    repo: string,
    headSha: string,
    worktreePath: string,
    project: ProjectConfig,
  ): Promise<{
    outcome: FlakeRecoveryOutcome;
    passed: boolean;
    output: string;
    transientSignals: string[];
  } | null> {
    const config = loadOrchestratorConfig(project.projectDir);
    if (!config.analyze?.length) return null;

    recordEvent({
      event_type: 'flake_recovery_analyze_invalidated',
      actor_type: 'system',
      project_id: project.id,
      task_id: null,
      payload: { prNumber, repo, sha: headSha },
    });
    deleteAnalyzeResult(prNumber, repo, headSha);

    const scopedEnv = buildScopedEnv(worktreePath, config.cache_env);
    const normalized = config.analyze.map(normalizeAnalyzeCommand);
    const diffPaths = await getChangedFiles(
      worktreePath,
      getPRByNumber(prNumber, repo)?.base_branch ?? project.baseBranch,
    );

    const outputParts: string[] = [];
    let allPassed = true;
    const signals = new Set<string>();

    for (const entry of normalized) {
      if (!isAnalyzeCommandTriggered(entry, diffPaths)) {
        outputParts.push(
          `$ ${entry.command}\n[skipped — no diff file matched trigger_paths]`,
        );
        continue;
      }

      const result = await runTestCommands(
        worktreePath,
        [entry.command],
        config.analyze_timeout_sec,
        (msg) =>
          logger.info(
            `[PreReviewPipeline] flaky-rerun analyze PR #${prNumber}: ${msg}`,
          ),
        {
          maxRssMb: config.analyze_max_rss_mb,
          failFast: config.analyze_fail_fast,
          env: scopedEnv,
        },
      );

      outputParts.push(result.output);
      if (!result.passed) allPassed = false;
      for (const s of analyzeTransientSignals(entry, result)) signals.add(s);

      if (!allPassed && config.analyze_fail_fast) break;
    }

    const passed = allPassed;
    const output = outputParts.join('\n');
    const transientSignals = [...signals];
    upsertAnalyzeResult(
      prNumber,
      repo,
      headSha,
      passed,
      output,
      transientSignals.length > 0,
    );

    // Re-verify head_sha immediately before recording the outcome — a push
    // that landed mid-run means this result no longer speaks to the SHA the
    // disposition was diagnosed against.
    let outcome: FlakeRecoveryOutcome = passed ? 'passed' : 'failed';
    if (this.github) {
      const current = await this.github.getPRState(prNumber, repo);
      if (current.headSha !== headSha) {
        outcome = 'inconclusive';
      }
    }

    recordEvent({
      event_type: 'flake_recovery_analyze_rerun',
      actor_type: 'system',
      project_id: project.id,
      task_id: null,
      payload: { prNumber, repo, sha: headSha, outcome },
    });
    logger.info(
      `[PreReviewPipeline] flaky analyze re-run ${outcome} for PR #${prNumber} SHA ${headSha.slice(0, 7)}`,
    );
    return { outcome, passed, output, transientSignals };
  }

  /**
   * Gate failure handler:
   * 1. setPRReviewResult(verdict)
   * 2. setLastReviewedSha
   * 3. setPreReviewStage('blocked_<gate>')
   * 4. (optional) setPauseReason + sendOrResume(formatFailure)
   */
  private async handleGateFailure(
    stage: GateStageDescriptor,
    job: ReviewJob,
    detail: GateFailureDetail,
    worktreePath: string,
    headAtGateEntry?: string,
  ): Promise<void> {
    const prRow = getPRByNumber(job.prNumber, job.repo);

    const verdict = detail.isGitInfraFailure
      ? 'autofix_git_infra_failure'
      : detail.isToolInfraFailure
        ? 'autofix_tool_infra_failure'
        : detail.isTimeoutInfraFailure
          ? 'gate_timeout_infra_failure'
          : stage.verdict;

    // Charge the failure to the HEAD the gate started on: the worktree can
    // move mid-run (session commit, lane merge), and blaming a commit the
    // gate never saw would make the no-diff-autofix guard refuse to test it.
    let currentHead: string | undefined;
    if (worktreePath) {
      try {
        currentHead = await getHeadSha(worktreePath);
      } catch (e) {
        logger.warn(
          `[PreReviewPipeline] handleGateFailure: failed to read worktree HEAD for PR #${job.prNumber}: ${e}`,
        );
      }
    }
    const failedHeadSha = headAtGateEntry ?? currentHead;
    const headMoved =
      !!headAtGateEntry && !!currentHead && headAtGateEntry !== currentHead;
    if (headAtGateEntry && currentHead && headMoved) {
      logger.warn(
        `[PreReviewPipeline] PR #${job.prNumber}: HEAD moved during gate stage=${stage.id} (${headAtGateEntry.slice(0, 8)} → ${currentHead.slice(0, 8)}) — failure charged to ${headAtGateEntry.slice(0, 8)}`,
      );
      recordEvent({
        event_type: 'gate_head_moved_during_run',
        actor_type: 'system',
        project_id: null,
        task_id: job.taskId ?? null,
        payload: {
          prNumber: job.prNumber,
          repo: job.repo,
          stage: stage.id,
          entryHead: headAtGateEntry,
          currentHead,
        },
      });
    }

    setPRReviewResult(
      job.prNumber,
      job.repo,
      JSON.stringify({
        verdict,
        summary: detail.summary,
        dimensions: [],
        failedCommand: detail.failedCommand,
        truncatedOutput: detail.truncatedOutput,
        failedHeadSha,
      }),
    );

    setLastReviewedSha(job.prNumber, job.repo, prRow?.head_sha ?? null);

    setPreReviewStage(job.prNumber, job.repo, stage.blockedStage);

    const pauseReasonToSet: PauseReason | undefined = detail.isGitInfraFailure
      ? 'autofix_git_infra_failure'
      : detail.isToolInfraFailure
        ? 'autofix_tool_infra_failure'
        : detail.isTimeoutInfraFailure
          ? 'gate_timeout_infra_failure'
          : detail.isTransientInfraFailure
            ? 'analyze_infra_failure'
            : stage.pauseReason;
    if (pauseReasonToSet) {
      if (detail.truncatedOutput) {
        setPauseReason(
          job.prNumber,
          job.repo,
          pauseReasonToSet,
          detail.truncatedOutput,
        );
      } else {
        setPauseReason(job.prNumber, job.repo, pauseReasonToSet);
      }
    }

    // The failure was observed on a tree that no longer exists: don't tell the
    // session to fix it, re-run the pipeline on the current head instead.
    const key = `${job.prNumber}:${job.repo}`;
    const prior = this.supersedeCounts.get(key);
    const supersedes =
      prior && Date.now() - prior.at < SUPERSEDE_COUNT_TTL_MS ? prior.count : 0;
    // Falls through to delivery when no re-enqueue is wired, the re-enqueue is
    // refused, or the cap is hit, so a failure is never silently dropped and a
    // head that keeps moving can't loop forever.
    if (
      headMoved &&
      currentHead &&
      this.reenqueue &&
      supersedes < MAX_CONSECUTIVE_SUPERSEDES &&
      this.reenqueue({ ...job, headSha: currentHead }) !== 'refused'
    ) {
      this.supersedeCounts.delete(key);
      this.supersedeCounts.set(key, { count: supersedes + 1, at: Date.now() });
      if (this.supersedeCounts.size > MAX_TRACKED_PRS) {
        const oldest = this.supersedeCounts.keys().next().value;
        if (oldest !== undefined) this.supersedeCounts.delete(oldest);
      }
      recordEvent({
        event_type: 'gate_failure_superseded',
        actor_type: 'system',
        project_id: null,
        task_id: job.taskId ?? null,
        payload: {
          prNumber: job.prNumber,
          repo: job.repo,
          stage: stage.id,
          entryHead: headAtGateEntry,
          currentHead,
        },
      });
      return;
    }
    this.supersedeCounts.delete(key);

    // A tool-infra or timeout-infra failure is a host/environment issue the
    // session cannot fix by pushing code — route it to the operator instead
    // of nudging.
    if (detail.isToolInfraFailure || detail.isTimeoutInfraFailure) return;

    const sessionId = prRow?.session_id;
    if (!sessionId) return;

    const message = detail.isGitInfraFailure
      ? `## Autofix Infrastructure Failure\n\nA git operation failed with exit code 128, indicating a git infrastructure issue (likely a corrupted .git/config). The orchestrator has attempted to repair the configuration automatically.\n\n**Detail:** ${detail.summary}`
      : detail.isTransientInfraFailure
        ? `## Analyze Gate Infrastructure Failure\n\nThe static analysis gate failed on an infrastructure signal (${(detail.transientSignals ?? []).join(', ')}) and kept failing after the orchestrator re-ran it on the same head. Your diff is not implicated. No push is expected — do not change code for this; an operator will handle it.`
        : (detail.sessionMessage ??
          stage.formatFailure(detail, {
            conflicted: prRow?.merge_state === 'dirty',
            baseBranch: prRow?.base_branch ?? 'dev',
          }));
    try {
      await this.sessionManager.sendOrResume(sessionId, message);
      this.deliveredFailures.delete(key);
      this.deliveredFailures.set(key, {
        stage: stage.id,
        headSha: failedHeadSha,
      });
      if (this.deliveredFailures.size > MAX_TRACKED_PRS) {
        const oldest = this.deliveredFailures.keys().next().value;
        if (oldest !== undefined) this.deliveredFailures.delete(oldest);
      }
    } catch (e) {
      logger.warn(
        `[PreReviewPipeline] gate failure routing failed for PR #${job.prNumber} stage=${stage.id}: ${e}`,
      );
    }
  }

  private async sendClearedNotice(
    job: ReviewJob,
    sessionId: string | null | undefined,
  ): Promise<void> {
    const key = `${job.prNumber}:${job.repo}`;
    this.supersedeCounts.delete(key);
    const delivered = this.deliveredFailures.get(key);
    if (!delivered) return;
    this.deliveredFailures.delete(key);
    if (!sessionId) return;
    try {
      await this.sessionManager.sendOrResume(
        sessionId,
        `## Gate Failure Cleared\n\nThe earlier ${delivered.stage} gate failure${delivered.headSha ? ` (on ${delivered.headSha.slice(0, 8)})` : ''} no longer applies: the pre-review gates now pass on the current head. No action needed for it.`,
      );
    } catch (e) {
      logger.warn(
        `[PreReviewPipeline] cleared-notice routing failed for PR #${job.prNumber}: ${e}`,
      );
    }
  }

  /**
   * An operator cancelled this stage's lane run: no verdict, no re-admission.
   * Records the test_cancelled pause (discharged by the pre-review re-run or a
   * new push) and tells the implementing session not to re-request the run.
   */
  private async handleOperatorCancel(
    ctx: StageContext,
    stageId: string,
  ): Promise<void> {
    setPauseReason(
      ctx.prNumber,
      ctx.repo,
      'test_cancelled',
      `${stageId} run cancelled by operator`,
    );
    const sessionId = getPRByNumber(ctx.prNumber, ctx.repo)?.session_id;
    if (!sessionId) return;
    try {
      await this.sessionManager.sendOrResume(
        sessionId,
        `## Test Run Cancelled\n\nAn operator cancelled the ${stageId} test run for this PR, so it produced no result. Do not re-request it without a new reason (for example, a new commit).`,
      );
    } catch (e) {
      logger.warn(
        `[PreReviewPipeline] operator-cancel routing failed for PR #${ctx.prNumber} stage=${stageId}: ${e}`,
      );
    }
  }

  private emitAuditStageEvent(
    eventType:
      | 'pipeline_stage_entered'
      | 'pipeline_stage_passed'
      | 'pipeline_stage_failed',
    job: ReviewJob,
    project: ProjectConfig,
    stage: string,
    extra?: { summary?: string; failedCommand?: string },
  ): void {
    try {
      recordEvent({
        event_type: eventType,
        actor_type: 'system',
        project_id: project.id,
        task_id: job.taskId ?? null,
        payload: {
          prNumber: job.prNumber,
          repo: job.repo,
          stage,
          ...extra,
        },
      });
    } catch (err) {
      logger.warn(
        `[PreReviewPipeline] PR #${job.prNumber}: audit write for ${eventType}(${stage}) failed, continuing: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async run(
    job: ReviewJob,
    project: ProjectConfig,
  ): Promise<{ passed: boolean }> {
    const scratch: { dispose?: () => Promise<void> } = {};
    try {
      return await this.runStages(job, project, scratch);
    } catch (err) {
      if (!(err instanceof LaneDbLockError)) throw err;
      const key = `${job.prNumber}:${job.repo}:${job.headSha ?? ''}`;
      const stage =
        getPRByNumber(job.prNumber, job.repo)?.pre_review_stage ?? 'unknown';
      const attempt = this.lockRetried.has(key) ? 2 : 1;
      logger.warn(
        { stage, attempt, err },
        `[PreReviewPipeline] pipeline_stage_lock_retry PR #${job.prNumber}: ${err.message}`,
      );
      if (attempt === 1 && this.lockRetry?.(job)) {
        this.lockRetried.add(key);
        if (this.lockRetried.size > MAX_TRACKED_PRS) {
          const oldest = this.lockRetried.values().next().value;
          if (oldest !== undefined) this.lockRetried.delete(oldest);
        }
        return { passed: false };
      }
      this.lockRetried.delete(key);
      setPauseReason(
        job.prNumber,
        job.repo,
        'pre_review_interrupted_exhausted',
        `pre-review pipeline hit a lane DB lock error at stage ${stage} and was not retried`,
      );
      throw err;
    } finally {
      await scratch.dispose?.();
    }
  }

  /**
   * Builds ctx.gateTree for head ⊕ current base. Returns 'conflict' (after
   * nudging the session) when head and base textually conflict, so no test
   * run happens; falls back to the session worktree (leaving gateTree unset)
   * on any other failure to build the combined tree.
   */
  private async resolveGateTree(
    ctx: StageContext,
    scratch: { dispose?: () => Promise<void> },
  ): Promise<'ok' | 'conflict'> {
    const prRow = getPRByNumber(ctx.prNumber, ctx.repo);
    const baseBranch = prRow?.base_branch ?? ctx.project.baseBranch;
    try {
      const { headSha, headTree } = await readHeadOids(ctx.worktreePath);
      const combined = await resolveCombinedTree({
        repoDir: ctx.worktreePath,
        headSha,
        baseBranch,
      });
      if (combined.status === 'conflict') {
        logger.info(
          `[PreReviewPipeline] PR #${ctx.prNumber}: head conflicts with ${baseBranch} — nudging, no test run`,
        );
        if (prRow) {
          await sendConflictNudge(this.sessionManager, prRow, 'conflict');
        }
        return 'conflict';
      }
      if (combined.status !== 'ok' || !combined.contentHash) {
        logger.warn(
          `[PreReviewPipeline] PR #${ctx.prNumber}: combined tree unavailable (${combined.status === 'ok' ? 'empty' : combined.detail}) — gating the session worktree`,
        );
        return 'ok';
      }
      const handle = await createGateScratchTree({
        repoDir: ctx.worktreePath,
        projectDir: ctx.project.projectDir,
        sessionWorktreePath: ctx.worktreePath,
        headSha,
        treeOid: combined.treeOid,
      });
      scratch.dispose = handle.dispose;
      ctx.gateTree = {
        path: handle.path,
        contentHash: combined.contentHash,
        combinedNote:
          combined.treeOid === headTree
            ? ''
            : `Note: this failure was observed on your head merged with current ${baseBranch} (${combined.baseSha.slice(0, 7)}); the break may appear only against current base.\n\n`,
      };
    } catch (err) {
      logger.warn(
        `[PreReviewPipeline] PR #${ctx.prNumber}: gate scratch tree setup failed — gating the session worktree: ${err instanceof Error ? err.message : err}`,
      );
    }
    return 'ok';
  }

  private async runStages(
    job: ReviewJob,
    project: ProjectConfig,
    scratch: { dispose?: () => Promise<void> },
  ): Promise<{ passed: boolean }> {
    const prRow = getPRByNumber(job.prNumber, job.repo);
    const headSha = prRow?.head_sha ?? '';
    const worktreePath = prRow?.session_id
      ? (getSession(prRow.session_id)?.worktree_path ?? '')
      : '';
    // Captured before this run touches anything: if this run was dispatched
    // as a retry of an already-failed gate (verify/analyze), and autofix
    // below turns out to have produced no diff, the tree that gate would
    // re-run against is byte-identical to the one that already failed it —
    // but only when the worktree's HEAD right now still equals the HEAD
    // handleGateFailure recorded when that gate failed. A push landing in
    // between advances the worktree HEAD without necessarily changing
    // pre_review_stage, so that comparison (not just the stale stage) is
    // what tells a true retry apart from a suppressed push.
    const priorPreReviewStage = prRow?.pre_review_stage ?? null;
    const { failedHeadSha: priorFailedHeadSha } = parseGateFailureDetail(
      prRow?.review_result ?? null,
    );
    let worktreeHeadAtRunStart: string | undefined;
    if (worktreePath) {
      try {
        worktreeHeadAtRunStart = await getHeadSha(worktreePath);
      } catch (e) {
        logger.warn(
          `[PreReviewPipeline] run: failed to read worktree HEAD for PR #${job.prNumber}: ${e}`,
        );
      }
    }
    const retryableBlockedStages = new Set(
      this.stages
        .filter(
          (s): s is GateStageDescriptor =>
            s.mode === 'gate' && s.id !== 'autofix',
        )
        .map((s) => s.blockedStage),
    );

    const ctx: StageContext = {
      prNumber: job.prNumber,
      repo: job.repo,
      headSha,
      worktreePath,
      project,
      job,
    };

    for (const stage of this.stages) {
      if (stage.skipIf(ctx)) {
        logger.info(
          `[PreReviewPipeline] PR #${job.prNumber}: stage=${stage.id} skipped`,
        );
        continue;
      }

      if (
        (stage.id === 'verify' || stage.id === 'tests') &&
        ctx.worktreePath &&
        !ctx.gateTree &&
        !scratch.dispose
      ) {
        if ((await this.resolveGateTree(ctx, scratch)) === 'conflict') {
          return { passed: false };
        }
      }

      logger.info(
        `[PreReviewPipeline] PR #${job.prNumber}: stage=${stage.id} entered`,
      );
      setPreReviewStage(job.prNumber, job.repo, stage.runningStage);
      this.sessionManager.emit('message', {
        type: 'pipeline_stage_entered',
        prNumber: job.prNumber,
        repo: job.repo,
        stage: stage.id,
      });
      this.emitAuditStageEvent(
        'pipeline_stage_entered',
        job,
        project,
        stage.id,
      );

      if (stage.mode === 'gate') {
        let headAtGateEntry: string | undefined;
        if (ctx.worktreePath) {
          try {
            headAtGateEntry = await getHeadSha(ctx.worktreePath);
          } catch (e) {
            logger.warn(
              `[PreReviewPipeline] run: failed to read gate-entry worktree HEAD for PR #${job.prNumber}: ${e}`,
            );
          }
        }
        const failure =
          ctx.worktreePath && (stage.id === 'autofix' || stage.id === 'analyze')
            ? await withGateInFlight(ctx.worktreePath, () => stage.run(ctx))
            : await stage.run(ctx);
        if (failure?.stopWithoutVerdict) {
          logger.info(
            `[PreReviewPipeline] PR #${job.prNumber}: gate stage=${stage.id} ended without a verdict (${failure.summary})`,
          );
          return { passed: false };
        }
        if (failure !== null) {
          logger.info(
            `[PreReviewPipeline] PR #${job.prNumber}: gate stage=${stage.id} FAILED`,
          );
          this.sessionManager.emit('message', {
            type: 'pipeline_stage_failed',
            prNumber: job.prNumber,
            repo: job.repo,
            stage: stage.id,
            summary: failure.summary,
            failedCommand: failure.failedCommand,
          });
          this.emitAuditStageEvent(
            'pipeline_stage_failed',
            job,
            project,
            stage.id,
            {
              summary: failure.summary,
              failedCommand: failure.failedCommand,
            },
          );
          await this.handleGateFailure(
            stage,
            job,
            failure,
            ctx.worktreePath,
            headAtGateEntry,
          );
          return { passed: false };
        }
        logger.info(
          `[PreReviewPipeline] PR #${job.prNumber}: gate stage=${stage.id} passed`,
        );
        this.sessionManager.emit('message', {
          type: 'pipeline_stage_passed',
          prNumber: job.prNumber,
          repo: job.repo,
          stage: stage.id,
        });
        this.emitAuditStageEvent(
          'pipeline_stage_passed',
          job,
          project,
          stage.id,
        );

        if (
          stage.id === 'autofix' &&
          ctx.autofixNoDiff &&
          priorPreReviewStage &&
          retryableBlockedStages.has(priorPreReviewStage) &&
          worktreeHeadAtRunStart &&
          priorFailedHeadSha &&
          worktreeHeadAtRunStart === priorFailedHeadSha &&
          !this.hasPendingTransientAnalyzeRetry(
            job,
            priorPreReviewStage,
            worktreeHeadAtRunStart,
          )
        ) {
          const blockedStage = this.stages.find(
            (s): s is GateStageDescriptor =>
              s.mode === 'gate' && s.blockedStage === priorPreReviewStage,
          );
          logger.info(
            `[PreReviewPipeline] PR #${job.prNumber}: autofix produced no diff — skipping retry of stage=${blockedStage?.id ?? priorPreReviewStage}, settling at ${priorPreReviewStage}`,
          );
          setPreReviewStage(job.prNumber, job.repo, priorPreReviewStage);
          this.sessionManager.emit('message', {
            type: 'autofix_noop_retry_skipped',
            prNumber: job.prNumber,
            repo: job.repo,
            stage: blockedStage?.id ?? priorPreReviewStage,
            headSha: worktreeHeadAtRunStart,
            reason: `Nothing changed since the ${blockedStage?.id ?? priorPreReviewStage} gate failed at ${worktreeHeadAtRunStart.slice(0, 7)} — push a fix to retry it`,
          });
          recordEvent({
            event_type: 'autofix_noop_retry_skipped',
            actor_type: 'system',
            project_id: project.id,
            task_id: job.taskId ?? null,
            payload: {
              prNumber: job.prNumber,
              repo: job.repo,
              stage: blockedStage?.id ?? priorPreReviewStage,
              reason:
                'autofix produced no diff; tree is unchanged from the prior failure so the gate was not re-run',
              head_sha: worktreeHeadAtRunStart,
              failed_head_sha: priorFailedHeadSha,
            },
          });
          return { passed: false };
        }
      } else {
        await stage.run(ctx);
        if (ctx.cancelled) {
          logger.info(
            `[PreReviewPipeline] PR #${job.prNumber}: record stage=${stage.id} cancelled by operator — stopping without a verdict`,
          );
          return { passed: false };
        }
        logger.info(
          `[PreReviewPipeline] PR #${job.prNumber}: record stage=${stage.id} complete`,
        );
        this.sessionManager.emit('message', {
          type: 'pipeline_stage_passed',
          prNumber: job.prNumber,
          repo: job.repo,
          stage: stage.id,
        });
        this.emitAuditStageEvent(
          'pipeline_stage_passed',
          job,
          project,
          stage.id,
        );
      }
    }

    setPreReviewStage(job.prNumber, job.repo, 'awaiting_review');
    this.clearStalePauseOnSuccess(job);
    await this.sendClearedNotice(job, prRow?.session_id);
    return { passed: true };
  }

  /**
   * Pauses this pipeline itself sets on gate failure: every stage descriptor's
   * pauseReason, plus 'autofix_git_infra_failure', 'autofix_tool_infra_failure'
   * and 'gate_timeout_infra_failure' which handleGateFailure sets imperatively
   * (outside the stage array) on infra failures.
   */
  /** True when the stored analyze failure for this head is transient and flake-recovery budget remains. */
  private hasPendingTransientAnalyzeRetry(
    job: ReviewJob,
    blockedStage: string,
    headSha: string,
  ): boolean {
    if (blockedStage !== 'blocked_analyze') return false;
    const row = getAnalyzeResult(job.prNumber, job.repo, headSha);
    if (!row || row.passed === 1 || row.is_transient !== 1) return false;
    const attempts =
      getPRByNumber(job.prNumber, job.repo)?.flake_recovery_attempts ?? 0;
    return attempts < typedGetSetting('flake_recovery_max_retries');
  }

  private gateOwnedPauseReasons(): Set<PauseReason> {
    const owned = new Set<PauseReason>([
      'autofix_git_infra_failure',
      'autofix_tool_infra_failure',
      'gate_timeout_infra_failure',
      'analyze_infra_failure',
      'test_cancelled',
      'pre_review_interrupted_exhausted',
    ]);
    for (const stage of this.stages) {
      if (stage.mode === 'gate' && stage.pauseReason) {
        owned.add(stage.pauseReason);
      }
    }
    return owned;
  }

  private clearStalePauseOnSuccess(job: ReviewJob): void {
    const prRow = getPRByNumber(job.prNumber, job.repo);
    const owned = this.gateOwnedPauseReasons();
    const stale = parsePauseReasonSet(prRow?.pause_reason ?? null).filter(
      (entry) => owned.has(entry.reason),
    );
    if (stale.length === 0) return;
    for (const entry of stale) {
      clearPauseReasonEntry(job.prNumber, job.repo, entry.reason);
    }
    logger.info(
      `[PreReviewPipeline] PR #${job.prNumber}: cleared stale pause_reason=${stale.map((e) => e.reason).join(',')} after pipeline success`,
    );
    this.sessionManager.emit('message', {
      type: 'pr_pause_cleared',
      prNumber: job.prNumber,
      repo: job.repo,
    });
  }
}
