import { z } from 'zod';
import type {
  McpServer,
  ToolCallback,
} from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  stageIntent,
  routeStageTimeBlock,
  validateAndNormalizeTaskReferences,
  parseSymbolicCreateRef,
  withdrawIntent,
  assertNoOpSatisfiedByCommit,
  assertGroomNoOpBlocker,
  type StagedIntent,
} from '../../routes/stagedIntents';
import type { SessionManager } from '../../session/SessionManager';
import { getSession } from '../../db/queries';
import {
  isInvestigateSession,
  isOperatorConcludedSession,
} from '../../session/sessionPredicates';
import { TaskReferenceValidationError } from '../../tasks/taskReferenceValidation';
import {
  taskTypeSchema,
  taskStatusSchema,
  taskPrioritySchema,
  gateContributionDecisionSchema,
  seedContributionDecisionSchema,
  opsStateSchema,
  opsReconciliationAssertionSchema,
  taskBodySectionsSchema,
  patchBodySectionPayloadSchema,
  groomingGateEntrySchema,
  intentEnvelopeShape,
  gateContributionSourceTaskSchema,
  gateContributionItemInputSchema,
  seedContributionSourceTaskSchema,
  seedContributionItemInputSchema,
  archUnitMetadataSchema,
  archCreateUnitPayloadSchema,
  decisionPickOneOptionSchema,
  rejectUnknownPayloadKeys,
} from './schemas';
import { GATE_ITEM_TIER_SELECTION_GUIDANCE } from '../../gate/gateItemClassificationGuidance';

/** Per-connection context a stage-proposal tool call is scoped to. */
export interface StageProposalToolContext {
  sessionId: string;
  projectId: string;
  /**
   * Restricts registration to this set of staged-intent kinds — a planning
   * workflow's PLANNING_INTENT_KINDS entry, or a code/review session's
   * CODE_INTENT_KINDS (see orchestratorMcpServer.ts's buildMcpServer, the
   * sole caller). Undefined registers every kind; buildMcpServer never
   * passes undefined, but direct callers (e.g. tests) may still opt into
   * the full surface this way.
   */
  kinds?: readonly string[];
  /** Used to route a stage-time validation block back to this session in-turn, via enqueueFeedback. */
  sessionManager?: SessionManager;
  /**
   * The milestone this connecting session's task belongs to, known at
   * dispatch (see orchestratorMcpServer.ts's buildMcpServer) — carried onto
   * every intent this session stages, for the milestone decision-inbox
   * attribution. Null for a session whose task couldn't be resolved to a
   * milestone (falls to the "unattributed" bucket). Already the canonical
   * short id — stageIntent() runs it through resolveMilestoneForProject
   * regardless, but that's a no-op for a value already in canonical form.
   * No stage-proposal tool exposes a caller-settable envelope-level
   * milestone field; a caller-supplied milestone reference only ever
   * reaches staged_intent.milestone via the human/device POST
   * /staged-intents route, which is normalized the same way.
   */
  milestone?: string | null;
}

/**
 * Shape of the { payload, groupId?, decisionProposal?, groomProposal? }
 * envelope every tool accepts. The payload object rejects any key it doesn't
 * declare — including a misplaced envelope field like groomProposal, which
 * would otherwise be silently stripped and discarded rather than staged.
 */
function envelope<T extends z.ZodRawShape>(payloadShape: T) {
  return {
    payload: rejectUnknownPayloadKeys(payloadShape),
    ...intentEnvelopeShape,
  };
}

async function stage(
  kind: string,
  payload: unknown,
  ctx: StageProposalToolContext,
  envelopeArgs: {
    groupId?: string;
    decisionProposal?: string;
    investigation?: string;
    groomProposal?: z.infer<typeof intentEnvelopeShape.groomProposal>;
    supersedes?: string;
  },
): Promise<{ content: { type: 'text'; text: string }[] }> {
  if (kind === 'task.setDependsOn') {
    const session = getSession(ctx.sessionId);
    if (session && isInvestigateSession(session.task_id)) {
      const subject = (payload as { taskId?: unknown } | null)?.taskId;
      if (typeof subject !== 'string' || !parseSymbolicCreateRef(subject)) {
        throw new TaskReferenceValidationError(
          'An investigate session may only link tasks it staged itself: task.setDependsOn.taskId must be a ' +
            'staged-intent:<id> placeholder for a task.create in this group, never an existing task id.',
        );
      }
    }
  }
  const normalizedPayload = await validateAndNormalizeTaskReferences(
    kind,
    payload,
    ctx.projectId,
    envelopeArgs.groupId ?? null,
    ctx.milestone ?? null,
    ctx.sessionId,
  );
  const intent: StagedIntent = stageIntent(
    kind,
    normalizedPayload,
    ctx.projectId,
    envelopeArgs.groupId ?? null,
    ctx.sessionId,
    envelopeArgs.decisionProposal ?? null,
    envelopeArgs.groomProposal ?? null,
    envelopeArgs.supersedes ?? null,
    ctx.milestone ?? null,
    envelopeArgs.investigation ?? null,
  );
  const checked = await routeStageTimeBlock(intent, ctx.sessionManager);
  return { content: [{ type: 'text', text: JSON.stringify(checked) }] };
}

/**
 * Registers one MCP tool per staged-intent kind in the dispatched-session
 * task-write vocabulary — a 1:1 mapping, no new kinds. Every tool delegates
 * to the exact same `stageIntent` chokepoint the human-facing POST
 * /staged-intents route and the loopback POST /task-intents route already
 * write through: this is a new transport onto the existing command layer,
 * never a parallel validation or apply path. Registered per-request, scoped
 * to the connecting session's id and project (see orchestratorMcpServer.ts).
 */
export function registerStageProposalTools(
  server: McpServer,
  ctx: StageProposalToolContext,
): void {
  function registerTool<Args extends z.ZodRawShape>(
    kind: string,
    meta: { title: string; description: string; inputSchema: Args },
    handler: ToolCallback<Args>,
  ): void {
    if (ctx.kinds && !ctx.kinds.includes(kind)) return;
    server.registerTool(kind, meta, handler);
  }

  registerTool(
    'task.create',
    {
      title: 'Stage a new task',
      description:
        'Stages a task.create intent — lands a new task at Backlog once a human applies it. Pass the full page body (raw markdown, the authoring-standard section format) via `body` — it is written verbatim at create time. task.updateBody is for revising a task that already exists, not for a task being staged now. `priority` is required — one of "🔴 High", "🟡 Medium", "🟢 Low". `dependsOn` takes real task ids only; to depend on a task staged in this pass, stage a separate task.setDependsOn with taskId: staged-intent:<this create\'s intent id>.',
      inputSchema: envelope({
        title: z.string(),
        type: taskTypeSchema.optional(),
        priority: taskPrioritySchema,
        dependsOn: z.array(z.string()).optional(),
        databaseId: z.string().optional(),
        milestone: z.string().optional(),
        body: z.string().optional(),
      }),
    },
    async (args) => stage('task.create', args.payload, ctx, args),
  );

  registerTool(
    'task.setStatus',
    {
      title: 'Stage a task status change',
      description:
        'Stages a task.setStatus intent. A Ready transition is checked against the grooming promotion gate and the readiness gate at stage time (advisory only — apply time remains the sole hard authority).',
      inputSchema: envelope({
        taskId: z.string(),
        status: taskStatusSchema,
        groomingGate: groomingGateEntrySchema,
      }),
    },
    async (args) => stage('task.setStatus', args.payload, ctx, args),
  );

  registerTool(
    'task.setDependsOn',
    {
      title: 'Stage a task Depends On change',
      description:
        'Stages a task.setDependsOn intent — an empty array is a valid "no deps" classification. To link tasks staged in this same group, pass `taskId: "staged-intent:<task.create intent id>"` and/or `staged-intent:<id>` entries in `dependsOn`.',
      inputSchema: envelope({
        taskId: z.string(),
        dependsOn: z.array(z.string()),
        candidateDispositions: z
          .array(
            z.object({
              taskId: z.string(),
              disposition: z.enum(['depend', 'not-blocking']),
              reason: z.string().optional(),
            }),
          )
          .optional(),
      }),
    },
    async (args) => stage('task.setDependsOn', args.payload, ctx, args),
  );

  registerTool(
    'task.updateBody',
    {
      title: 'Stage a task body rewrite',
      description:
        'Stages a task.updateBody intent carrying the structured TaskBodySections map (Summary, Dependencies, Context, Acceptance criteria, Files/Notion pages affected) — never free markdown. From a groom session: if this task already has an open decision group, pass that same groupId — a groom body edit is rejected when staged ungrouped once a group is open for the task, and staging under a different groupId for that task is rejected too, naming the existing one to retry against.',
      inputSchema: envelope({
        taskId: z.string(),
        sections: taskBodySectionsSchema,
      }),
    },
    async (args) => stage('task.updateBody', args.payload, ctx, args),
  );

  registerTool(
    'task.patchBodySection',
    {
      title: 'Stage a targeted task body-section patch',
      description:
        'Stages a task.patchBodySection intent — append/replace/remove against one heading-bounded section of a task body, without rewriting the rest of the page. append auto-creates the section; replace requires the section and the exact find text to already exist; remove on an absent section is a no-op. From a groom session: if this task already has an open decision group, pass that same groupId — a groom body edit is rejected when staged ungrouped once a group is open for the task, and staging under a different groupId for that task is rejected too, naming the existing one to retry against.',
      inputSchema: {
        payload: patchBodySectionPayloadSchema,
        ...intentEnvelopeShape,
      },
    },
    async (args) => stage('task.patchBodySection', args.payload, ctx, args),
  );

  registerTool(
    'task.setProperties',
    {
      title: 'Stage a cosmetic task property change',
      description:
        'Stages a task.setProperties intent — Priority and Task Name only; Status/Depends On/Type have their own tools.',
      inputSchema: envelope({
        taskId: z.string(),
        patch: z.object({
          priority: z.string().optional(),
          title: z.string().optional(),
        }),
      }),
    },
    async (args) => stage('task.setProperties', args.payload, ctx, args),
  );

  registerTool(
    'task.setType',
    {
      title: 'Stage a task Type change',
      description:
        'Stages a task.setType intent — a retype to another Type in the closed vocabulary (Code/Design/Operational/Investigation). HUMAN_APPLY_ONLY: staged for operator disposition, never applied by a session.',
      inputSchema: envelope({
        taskId: z.string(),
        type: taskTypeSchema,
      }),
    },
    async (args) => stage('task.setType', args.payload, ctx, args),
  );

  registerTool(
    'gate.accrete',
    {
      title: 'Stage a runtime-item gate contribution',
      description:
        "Stages a gate.accrete intent — the source task's independently-assessed runtime-observable items to mint onto the milestone gate, or a bare 'none'/'n/a' classification. A bare classification requires a substantive `reason` — the groomer's judgement that the change's behaviour was assessed and found to have nothing runtime-observable, tied to the change rather than to the pre-groom body. " +
        `${GATE_ITEM_TIER_SELECTION_GUIDANCE} The top-level \`classification\` is the batch default; a heterogeneous batch overrides it per item via that item's own \`classification\` field instead of forcing every item in the batch to one tier.`,
      inputSchema: envelope({
        sourceTask: gateContributionSourceTaskSchema,
        items: z.array(gateContributionItemInputSchema),
        classification: gateContributionDecisionSchema,
        reason: z.string().optional(),
      }),
    },
    async (args) => stage('gate.accrete', args.payload, ctx, args),
  );

  registerTool(
    'seed.stage',
    {
      title: 'Stage a config-change seed contribution',
      description:
        "Stages a seed.stage intent — the source task's config-change seeds to mint onto the milestone seed store.",
      inputSchema: envelope({
        sourceTask: seedContributionSourceTaskSchema,
        seeds: z.array(seedContributionItemInputSchema),
        decision: seedContributionDecisionSchema,
      }),
    },
    async (args) => stage('seed.stage', args.payload, ctx, args),
  );

  registerTool(
    'arch.createUnit',
    {
      title: 'Stage a new architecture unit',
      description:
        'Stages an arch.createUnit intent — a new titled architecture statement (subsystem/invariant/decision/contract/reference).',
      inputSchema: envelope({
        title: z.string(),
        metadata: archUnitMetadataSchema,
        body: z.string(),
      }),
    },
    async (args) => stage('arch.createUnit', args.payload, ctx, args),
  );

  registerTool(
    'arch.updateUnit',
    {
      title: 'Stage an architecture unit edit',
      description:
        'Stages an arch.updateUnit intent against baseVersion (optimistic concurrency) — a stale base is rejected at apply time.',
      inputSchema: envelope({
        unitId: z.string(),
        baseVersion: z.number(),
        title: z.string().optional(),
        metadata: archUnitMetadataSchema.partial().optional(),
        body: z.string().optional(),
      }),
    },
    async (args) => stage('arch.updateUnit', args.payload, ctx, args),
  );

  registerTool(
    'arch.supersedeUnit',
    {
      title: 'Stage an architecture unit supersede',
      description:
        'Stages an arch.supersedeUnit intent — retires unitId at baseVersion and lands a replacement unit in its place.',
      inputSchema: envelope({
        unitId: z.string(),
        baseVersion: z.number(),
        replacement: archCreateUnitPayloadSchema,
      }),
    },
    async (args) => stage('arch.supersedeUnit', args.payload, ctx, args),
  );

  registerTool(
    'decision.pickOne',
    {
      title: 'Stage an operator decision question',
      description:
        'Stages a decision.pickOne question-intent — writes no task store, only a question the operator resolves via an answer. Requires a substantive decisionProposal and cannot belong to a group. decisionProposal names the recommended option and its load-bearing reason at design altitude; carry the file:line/arch-section/API-result evidence it rests on in the separate `investigation` field instead, rendered collapsed by default on the decision panel.',
      inputSchema: envelope({
        prompt: z.string(),
        options: z.array(decisionPickOneOptionSchema).min(1),
        allowFreeForm: z.boolean(),
        stateClaims: z
          .array(
            z.union([
              z.object({ taskId: z.string(), status: z.string() }),
              z.object({
                path: z.string(),
                onBase: z.enum(['exists', 'missing']),
              }),
            ]),
          )
          .optional(),
        failedRead: z
          .object({
            capabilityIntentId: z.string().optional(),
            error: z.string().optional(),
          })
          .optional(),
      }),
    },
    async (args) => stage('decision.pickOne', args.payload, ctx, args),
  );

  registerTool(
    'journal.setState',
    {
      title: 'Stage an ops journal state change',
      description:
        'Stages a journal.setState intent — an in-place ops_journal entry transition (see ' +
        'ops/opsJournal.ts). A transition to "applied-pending-confirm" is the Operational ' +
        'completing intent (every task Type except 🔎 Investigation) and must carry ' +
        '`reconciliation` — a declaration of what must be true once the change applies, which ' +
        'the orchestrator evaluates automatically once this intent applies: a pass drives the ' +
        'journal straight to "resolved" with no operator involvement, a failure stages an ' +
        'interrupting intent naming the mismatch. Perform the actual check yourself (re-read the ' +
        'config row, count the backfill) before staging — reconciliation.passed is your own ' +
        'verdict, not re-derived by the orchestrator. A transition to "blocked" staged by an ops ' +
        'session that has never staged a session.requestCapability intent requires a non-empty ' +
        '`standDownReason` — a substantive attestation naming why no capability request could ' +
        'unblock the task (a design decision, a change ops must not make itself, an external ' +
        'dependency with no sanctioned request path); it is unread when the session did request ' +
        'a capability. A non-Investigation transition to "resolved" from any state other than ' +
        '"applied-pending-confirm" requires either a `reconciliation` assertion or a non-empty ' +
        '`noChangeReason`. A 🔎 Investigation may go "pending" -> "resolved" directly.',
      inputSchema: envelope({
        taskId: z.string(),
        state: opsStateSchema,
        fields: z.record(z.string(), z.unknown()).optional(),
        reconciliation: opsReconciliationAssertionSchema.optional(),
        standDownReason: z.string().optional(),
        noChangeReason: z.string().optional(),
      }),
    },
    async (args) => stage('journal.setState', args.payload, ctx, args),
  );

  registerTool(
    'session.requestCapability',
    {
      title: 'Request a capability grant for this session',
      description:
        "Stages a session.requestCapability intent — the exact tool/command or read this session wants (never a category), the plan it intends to use it for, and the evidence behind the request. The grant target is always this connection's own session.",
      inputSchema: envelope({
        capability: z.string(),
        plan: z.string(),
        evidence: z.string(),
      }),
    },
    async (args) => stage('session.requestCapability', args.payload, ctx, args),
  );

  registerTool(
    'planning.noOp',
    {
      title: 'Stage a deliberate no-op for this task',
      description:
        "Stages a planning.noOp intent — a deliberate declaration that this turn reached terminal with nothing to change, distinct from a silent park. A design/groom no-op is informational and commits with its group. A code/ops session's no-op must be staged WITHOUT groupId: it is closed only when the operator Approves it. Use only when there is genuinely no decision to make (e.g. a re-dispatch of an already-settled task) — if there is a real gap, name it instead (e.g. groom's Deferred path). A code/ops session declaring its task already satisfied passes `satisfiedByCommit`: the full 40-character SHA of the base-branch commit that delivered the work (it must be on origin/<base>); omit it only when no commit delivered the work.",
      inputSchema: envelope({
        taskId: z.string(),
        reason: z.string(),
        skippedKind: z.string().optional(),
        satisfiedByCommit: z
          .string()
          .regex(/^[0-9a-f]{40}$/)
          .optional(),
        blocker: z.object({ code: z.string(), ref: z.string() }).optional(),
      }),
    },
    async (args) => {
      if (args.groupId) {
        const session = getSession(ctx.sessionId);
        if (
          session &&
          isOperatorConcludedSession(session.session_type, session.task_id)
        ) {
          throw new TaskReferenceValidationError(
            "A code/ops session's planning.noOp must be staged without groupId: a grouped no-op commits through the group path as an informational no-op and never closes the task. Re-stage it standalone (omit groupId); the operator closes the task by Approve.",
          );
        }
      }
      await assertNoOpSatisfiedByCommit(
        args.payload,
        ctx.projectId,
        ctx.sessionId,
      );
      await assertGroomNoOpBlocker(args.payload, ctx.projectId, ctx.sessionId);
      return stage('planning.noOp', args.payload, ctx, args);
    },
  );

  registerTool(
    'notion.pageEdit',
    {
      title: 'Stage a Notion source-page edit',
      description:
        "Stages a notion.pageEdit intent — the Notion source-of-truth-page twin of task.updateBody/task.patchBodySection, for a Docs task whose Target surface is a Notion page rather than a repo file. `page_id` accepts either a bare Notion page uuid or a `notion:<uuid>`-prefixed task id — either form applies unchanged. Each content_updates entry is a find/replace pair (old_str/new_str) applied against the page's current full body at apply time; old_str must match the live page body exactly at apply time or the intent is rejected as stale.",
      inputSchema: envelope({
        page_id: z.string(),
        content_updates: z.array(
          z.object({ old_str: z.string(), new_str: z.string() }),
        ),
      }),
    },
    async (args) => stage('notion.pageEdit', args.payload, ctx, args),
  );

  registerTool(
    'review.dispute',
    {
      title: 'Dispute an outstanding PR review verdict',
      description:
        'Stages a review.dispute intent — the route out of a needs_changes/incomplete review verdict this session concludes is wrong, for an operator to decide instead of waiting on a re-review no new commit will trigger. Requires a substantive decisionProposal and a payload.rationale carrying the evidence. Refused when the PR has no outstanding blocking verdict. Cannot belong to a group. Approval clears the verdict and lets the PR proceed with no new commit required; pushback resumes this session for a normal revision turn.',
      inputSchema: envelope({
        taskId: z.string(),
        prNumber: z.number(),
        repo: z.string(),
        rationale: z.string(),
      }),
    },
    async (args) => stage('review.dispute', args.payload, ctx, args),
  );

  registerTool(
    'test.request',
    {
      title: "Request a run of this project's configured test commands",
      description:
        "Stages a test.request intent — a request to run the project's configured `test:` commands against this session's own worktree. Mechanically auto-granted (no operator disposition needed) whenever the project has `test:` commands configured: the server independently recomputes a whole-tree content hash off the live worktree rather than trusting anything this call claims, admits the run through the same per-project concurrency + host memory-headroom gate every other dispatch decision uses, and coalesces two concurrent requests for identical tree content into one execution. The (truncated) pass/fail result is delivered back to this session via its feedback inbox on the next turn. Bounded by a per-session cycle counter — exceeding it pauses the session for an operator instead of auto-running further requests. Cannot belong to a group.",
      inputSchema: envelope({
        taskId: z.string(),
        reason: z.string(),
      }),
    },
    async (args) => stage('test.request', args.payload, ctx, args),
  );

  registerTool(
    'test.override',
    {
      title: 'Claim failing tests are not yours, with evidence',
      description:
        "Stages a test.override intent — this session's claim that the named failing tests are not attributable to its own diff, for an operator to approve. payload.testIds must be the exact per-test ids shown in the failing-test digest (e.g. tests.pkg.test_mod.test_case_name), never module or file names; each must be a failing test in one of your targetedRunIds or a run of this task, or staging is rejected. Requires payload.testIds and payload.evidence (traceReads: the failing traces you read via mcp__orchestrator__testHealth_getTestTrace; targetedRunIds: ids of targeted test runs you made; investigationNote). Optionally link a fix task via payload.linkedFixTaskId. An approved override excuses the named tests for THIS task's runs only, and stops excusing at the first of: this task reaching a terminal state, the linked fix task reaching Done, or a run of this task's own tree passing the test. An override excuses only the named per-test failures, never a whole-run timeout, OOM or worker crash, which leave no per-test failures to excuse. Cannot belong to a group.",
      inputSchema: envelope({
        taskId: z.string(),
        testIds: z.array(z.string()),
        linkedFixTaskId: z.string().optional(),
        evidence: z.object({
          traceReads: z.string(),
          targetedRunIds: z.array(z.string()),
          investigationNote: z.string(),
        }),
      }),
    },
    async (args) => stage('test.override', args.payload, ctx, args),
  );

  registerTool(
    'report.file',
    {
      title:
        'File an investigation report about a defect you must not fix yourself',
      description:
        "Stages a report.file intent — files an inert investigation report about a defect this session found but must not fix in-band (out of this task's scope, or a symptom this session cannot safely reproduce/resolve here). Carries only the report's own content: title, symptom_text (what was observed), an optional evidence_text (file:line, logs, repro steps), and a fingerprint (a normalized signature of the symptom, used to tag duplicates against other report.file intents already staged in this project — never to suppress this one). Origin session/task, project, milestone, and the commit-time HEAD sha are all backend-derived, never supplied here. Once operator-approved, becomes a committed investigation_report row for later triage/dispatch. Bounded by a per-session cap. File only when all three hold: (a) the defect was directly observed or reproduced during this session's own work, never a speculative suspicion; (b) it is outside the current task's own PR scope — this session cannot fix it without scope creep; and (c) no narrower existing route already covers it — a wrong review verdict goes through review.dispute, not report.file. Stay silent on cosmetic/style nits and on anything fixable within the current task's own PR — fix it there instead of reporting it.",
      inputSchema: envelope({
        title: z.string(),
        symptom_text: z.string(),
        evidence_text: z.string().optional(),
        fingerprint: z.string(),
      }),
    },
    async (args) => stage('report.file', args.payload, ctx, args),
  );

  registerTool(
    'ops.prIntent',
    {
      title: 'Declare an intent to open a PR for this Ops task',
      description:
        "Stages an ops.prIntent intent — this session's mid-execution \"I intend to open a PR for X, here's the diff scope and why\" declaration. An Ops session's PR content is a decision made during the work, not something the task body declares up front, so operator approval of this declaration is the sanctioned go-ahead to open the PR: PRReviewService's Ops rubric then reviews the diff against payload.scope instead of a task-body Files/paths section. Cannot belong to a group — it applies via a direct operator approval, not a group commit. One approved ops.prIntent authorizes exactly one PR (fire-once).",
      inputSchema: envelope({
        taskId: z.string(),
        title: z.string(),
        scope: z.string(),
        reason: z.string(),
      }),
    },
    async (args) => stage('ops.prIntent', args.payload, ctx, args),
  );

  // Not routed through `stage()`: unlike every other tool here, this acts
  // immediately on an existing staged intent rather than creating a new one
  // — see withdrawIntent's doc comment in stagedIntents.ts for why this is
  // not an operator disposition and requires no separate apply step.
  registerTool(
    'intent.withdraw',
    {
      title: 'Withdraw a staged intent this session staged',
      description:
        "Withdraws (terminally cancels) an intent this session previously staged, before an operator has disposed of it — for a mistake this session catches itself, instead of only being able to ask the operator in prose to discard it. Only reaches this session's own staged intents. Requires a substantive one-line reason, recorded on the withdrawn intent for the decision surface.",
      inputSchema: {
        payload: z.object({
          intentId: z.string(),
          reason: z.string(),
        }),
      },
    },
    async (args) => {
      const withdrawn = withdrawIntent(
        args.payload.intentId,
        args.payload.reason,
        ctx.sessionId,
      );
      return { content: [{ type: 'text', text: JSON.stringify(withdrawn) }] };
    },
  );
}
