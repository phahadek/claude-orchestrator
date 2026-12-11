import { getSecret } from './security/secrets';
import { getOrchestratorConfig } from './config/appConfig';
import type { NonMilestoneSourceConfig } from './tasks/TaskBackend';
import { orchestratorMcpToolName, notionMcpToolName } from './mcp/toolNaming';
import {
  PLANNING_INTENT_KINDS,
  INVESTIGATE_INTENT_KINDS,
} from './planning/planningIntentKinds';

interface Board {
  /** Milestone row id — used as the milestoneId for WS fetch_tasks. */
  id: string;
  /** Notion database id (milestone.source_id) — used internally by NotionTaskBackend. */
  sourceId: string;
  name: string;
}

export interface ProjectConfig {
  id: string; // unique key, e.g. "claude-orchestrator"
  name: string;
  projectDir: string; // absolute path to the repo root
  contextUrl: string;
  boardId: string; // default/active board (backwards compat — first milestone)
  boards?: Board[]; // multi-milestone support — derived from milestones table
  githubRepo?: string; // "owner/repo" — optional; enables PR features
  taskSource: 'notion' | 'yaml' | 'jira' | 'github'; // honored by getTaskBackend(projectId)
  gitMode: 'github' | 'local-only'; // 'github' (default) or 'local-only' (no GitHub remote)
  autoLaunchEnabled: boolean; // per-project toggle for the AutoLauncher
  autoLaunchMilestoneId: string | null; // milestone the AutoLauncher polls; null = first milestone
  autoMergeEnabled: boolean; // per-project toggle for the AutoMerger
  codeAutoApproveEnabled?: boolean; // per-project toggle for Code Ready-flip auto-approval
  milestoneBranching?: 'two_tier' | 'flat' | null; // NULL/undefined = fall back to corporate-mode default
  nonMilestoneSourceConfig?: NonMilestoneSourceConfig | null; // config for the non-milestone task pool
  dataResidencyConfirmed: boolean; // ZDR attestation — user confirms Anthropic ZDR is enabled
  baseBranch: string; // default branch used when creating worktrees (e.g. 'dev' or 'main')
}

export function resolveClaudePath(
  platform: NodeJS.Platform = process.platform,
  _exec?: (cmd: string, opts: { encoding: string }) => string,
): string {
  const explicit = process.env.CLAUDE_PATH;
  if (explicit) return explicit;
  // On Windows, spawn('claude', ..., { cwd }) fails if claude isn't in the
  // system PATH. Resolve the full path at startup so it always works.
  const cmd = platform === 'win32' ? 'where claude' : 'which claude';
  try {
    const execFn =
      _exec ??
      // eslint-disable-next-line security/detect-child-process -- Reason: orchestrator spawns claude CLI as the core dispatch primitive.
      (require('child_process') as typeof import('child_process')).execSync;
    return (execFn(cmd, { encoding: 'utf8' }) as string).trim().split('\n')[0];
  } catch {
    return 'claude'; // fallback — hope it's on PATH
  }
}

/** Convert Git Bash paths like /c/Users/... to C:/Users/... for Windows Node. */
export function normalizePath(
  p: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32' && /^\/[a-zA-Z]\//.test(p)) {
    return p[1].toUpperCase() + ':' + p.slice(2);
  }
  return p;
}

const _oc = getOrchestratorConfig();

export const config = {
  notionApiKey: _oc.notion.apiKey,
  sqlitePath: _oc.db.path,
  port: _oc.server.port,
  projectDir: normalizePath(process.env.PROJECT_DIR ?? process.cwd()),
  claudePath: resolveClaudePath(),
  anthropicApiKey: getSecret('ANTHROPIC_API_KEY') ?? '',
};

// ── Runner control channel (second, TLS-only listener) ───────────────────────
// Read once at module load. The listener starts only when both cert and key
// paths are set; there is no plaintext fallback.
export const RUNNER_TLS_CERT_PATH = process.env.RUNNER_TLS_CERT_PATH ?? '';
export const RUNNER_TLS_KEY_PATH = process.env.RUNNER_TLS_KEY_PATH ?? '';
export const RUNNER_LISTENER_PORT = Number(
  process.env.RUNNER_LISTENER_PORT ?? 3443,
);
export const RUNNER_LISTENER_HOST =
  process.env.RUNNER_LISTENER_HOST ?? '0.0.0.0';

/** Explicit opt-in: a remote test runner is expected to be enrolled. Default off. */
const REMOTE_RUNNER_CONFIGURED =
  process.env.REMOTE_RUNNER_CONFIGURED === 'true' ||
  process.env.REMOTE_RUNNER_CONFIGURED === '1';

export function isRemoteRunnerConfigured(): boolean {
  return REMOTE_RUNNER_CONFIGURED;
}

export const GITHUB_TOKEN = _oc.github.token;
export const GITHUB_REPO = _oc.github.repo;

// ── Jira integration ─────────────────────────────────────────────────────────
export const JIRA_HOST = process.env.JIRA_HOST ?? ''; // e.g. https://mycompany.atlassian.net
export const JIRA_TOKEN = getSecret('JIRA_TOKEN') ?? ''; // API token or PAT
export const JIRA_EMAIL = process.env.JIRA_EMAIL ?? ''; // email for basic auth (optional)

export const AUTO_REVIEW_ENABLED = _oc.autoReview.enabled;

// ── Session Bash output / timeout caps ───────────────────────────────────────
// Single source for both CLI (spawn) and API (Agent SDK) mode.
// Set on process.env so spawned sessions inherit without explicit env override.
export const BASH_MAX_OUTPUT_LENGTH = Number(
  process.env.BASH_MAX_OUTPUT_LENGTH ?? 30000,
);
export const BASH_DEFAULT_TIMEOUT_MS = Number(
  process.env.BASH_DEFAULT_TIMEOUT_MS ?? 300000,
);
// Operator Ops(N) launch throttles (OpsSessionLauncher): max concurrently live
// launcher-started ops sessions, and min gap between successive ops launches.
export const OPS_LAUNCH_MAX_CONCURRENT = Number(
  process.env.OPS_LAUNCH_MAX_CONCURRENT ?? 5,
);
export const OPS_LAUNCH_STAGGER_MS = Number(
  process.env.OPS_LAUNCH_STAGGER_MS ?? 5000,
);

process.env.BASH_MAX_OUTPUT_LENGTH = String(BASH_MAX_OUTPUT_LENGTH);
process.env.BASH_DEFAULT_TIMEOUT_MS = String(BASH_DEFAULT_TIMEOUT_MS);

// The Tier-B (capability-gated) read MCP tools — session.getRecord (own
// runtime record by target session id, mcp/tools/sessionRecordReadTool.ts),
// auditLog.query (project-scoped audit_log, mcp/tools/auditLogReadTools.ts),
// and sessionEvents.query (project-scoped, aggregate-first session_events,
// mcp/tools/sessionEventsReadTools.ts). Registered unconditionally on every
// MCP connection (see orchestratorMcpServer.ts) since the grant check
// happens per-call inside each tool handler, not at connection time — but
// the CLI's own --allowed-tools gate is a separate, prior boundary, so
// every one of these tools must also appear here (and in every planning
// workflow's *_MCP_TOOLS below), in the CLI-exposed underscore-sanitized
// form `orchestratorMcpToolName` produces, for any session type to be able
// to call them at all once granted the underlying capability.
const TIER_B_READ_MCP_TOOLS = [
  orchestratorMcpToolName('session.getRecord'),
  orchestratorMcpToolName('auditLog.query'),
  orchestratorMcpToolName('sessionEvents.query'),
];

// The coarse `Bash(npm:*)`/`Bash(npx:*)`/`Bash(node:*)`/`Bash(tsc:*)` allow
// entries below are intentionally left broad — install/build/typecheck
// commands must keep working. A code session is instead narrowed by an
// argument-level SDK `permissions.deny` layer built from each project's
// configured `test:` commands (see getTestCommandDenyPatterns in
// session/orchestrator-config.ts, applied in CliSessionRunner/
// DockerSessionRunner), which blocks test-invocation commands specifically
// without touching this allowlist.
// architecture.getUnit / architecture.queryUnits — the read-only arch_unit
// store surface (mcp/tools/architectureReadTools.ts), available to every
// session type. Not a staged-intent kind, so it isn't in
// PLANNING_INTENT_KINDS — added here explicitly, mirroring groom.precheck.
export const ARCHITECTURE_READ_MCP_TOOLS = [
  orchestratorMcpToolName('architecture.getUnit'),
  orchestratorMcpToolName('architecture.queryUnits'),
];

export const ALLOWED_TOOLS = [
  ...ARCHITECTURE_READ_MCP_TOOLS,
  'Bash(git:*)',
  'Bash(npm:*)',
  'Bash(npx:*)',
  'Bash(node:*)',
  'Bash(tsc:*)',
  'Bash(cd:*)',
  'Bash(which:*)',
  'Bash(where:*)',
  'Bash(ls:*)',
  'Bash(cat:*)',
  'Bash(echo:*)',
  'Bash(mkdir:*)',
  'Bash(cp:*)',
  'Bash(mv:*)',
  'Bash(head:*)',
  'Bash(tail:*)',
  'Bash(wc:*)',
  'Bash(find:*)',
  'Bash(grep:*)',
  'Bash(sort:*)',
  'Bash(pwd:*)',
  // GitHub MCP — explicit allowlist; create_pull_request and merge_pull_request are
  // backend-owned and must not be available to session agents. The one
  // reviewed exception is DOCS_ALLOWED_TOOLS below, which grants
  // create_pull_request (plus the `gh pr create` Bash verb) to docs sessions
  // only — a repo-file Docs task has no backend-driven PR-open path the way
  // a Code session does, so the docs session must open its own never-auto-merge
  // PR. This is a narrow, scoped precedent for docs sessions specifically,
  // not a relaxation of this exclusion for any other session type.
  'mcp__github__add_issue_comment',
  'mcp__github__create_branch',
  'mcp__github__create_issue',
  'mcp__github__create_or_update_file',
  'mcp__github__create_pull_request_review',
  'mcp__github__fork_repository',
  'mcp__github__get_file_contents',
  'mcp__github__get_issue',
  'mcp__github__get_pull_request',
  'mcp__github__get_pull_request_comments',
  'mcp__github__get_pull_request_files',
  'mcp__github__get_pull_request_reviews',
  'mcp__github__get_pull_request_status',
  'mcp__github__list_commits',
  'mcp__github__list_issues',
  'mcp__github__list_pull_requests',
  'mcp__github__push_files',
  'mcp__github__search_code',
  'mcp__github__search_issues',
  'mcp__github__search_repositories',
  'mcp__github__search_users',
  'mcp__github__update_issue',
  'mcp__github__update_pull_request_branch',
  // Orchestrator MCP verdict-delivery tools — a standard/review session
  // reports how it addressed a PR review comment through these, replacing
  // the retired stdout-scraped `dispositions` JSON block (see
  // mcp/tools/verdictTools.ts, AgentSession.recordReviewDisposition).
  orchestratorMcpToolName('health'),
  orchestratorMcpToolName('review.disposition'),
  // review.verdict is a review session's schema-validated route to report
  // its PR conformance verdict, replacing the retired stdout-scraped JSON
  // verdict block tryParseVerdict repaired/parsed (see
  // mcp/tools/verdictTools.ts, AgentSession.recordReviewVerdict,
  // PRReviewService.waitForVerdict). Same failure mode as every other
  // orchestratorMcpToolName entry in this file without an allow-list
  // entry: the tool is registered server-side but unlisted here, so every
  // call is denied by the CLI before it reaches the MCP server. Named
  // through orchestratorMcpToolName so it emits the underscore CLI form
  // the model actually calls.
  orchestratorMcpToolName('review.verdict'),
  // testHealth.getFlakyHistory — same read-only flaky-history lookup already
  // granted to groom/design/ops/investigate/depth-review sessions (see
  // PROJECT_READ_MCP_TOOLS below); a code session needs it too, to check
  // prior flip-rate evidence for a test. Registered server-side unconditionally
  // (buildMcpServer) but unlisted here would mean every call denied by the
  // CLI before it reaches the MCP server, same failure mode as every other
  // entry in this block.
  orchestratorMcpToolName('testHealth.getFlakyHistory'),
  // testHealth.getTestTrace — the bounded per-test failure read the digest's
  // failure-detail pointer names. Coding sessions only.
  orchestratorMcpToolName('testHealth.getTestTrace'),
  // The injected Pre-PR Gate tells a code session that test commands are
  // blocked at the permission layer and must run via `test.request`. Without
  // this entry that instruction is unsatisfiable: the tool is registered
  // server-side but unlisted here, so every call is denied by the CLI before
  // it reaches the MCP server — no intent is staged and the lane's mechanical
  // auto-grant can never fire. Named through orchestratorMcpToolName so it
  // emits the underscore CLI form the model actually calls.
  orchestratorMcpToolName('test.request'),
  // review.dispute is a code session's route out of a needs_changes/
  // incomplete PR review verdict it concludes is wrong (see db/types.ts).
  // Same failure mode as test.request above without this entry: the tool is
  // registered server-side (CODE_INTENT_KINDS, see planningIntentKinds.ts)
  // but unlisted here, so every call is denied by the CLI before it reaches
  // the MCP server and the session parks waiting on a re-review nothing will
  // trigger. Named through orchestratorMcpToolName so it emits the
  // underscore CLI form the model actually calls.
  orchestratorMcpToolName('review.dispute'),
  // test.override is a code session's route to claim failing tests aren't its
  // own, for operator approval. Same failure mode as test.request above
  // without this entry: registered server-side but denied by the CLI.
  orchestratorMcpToolName('test.override'),
  // report.file is a dispatched code/review session's route to file an
  // inert investigation report about a defect it must not fix itself (see
  // CODE_INTENT_KINDS, planningIntentKinds.ts). Same failure mode as
  // test.request/review.dispute above without this entry: the tool is
  // registered server-side but unlisted here, so every call is denied by
  // the CLI before it reaches the MCP server. Named through
  // orchestratorMcpToolName so it emits the underscore CLI form the model
  // actually calls.
  orchestratorMcpToolName('report.file'),
  // planning.noOp is a code session's terminal declaration that a
  // dispatched task's work is already satisfied elsewhere — the scaffold
  // now directs it to stage this instead of stopping silently, which would
  // otherwise leave the task to be re-dispatched forever (see
  // CODE_INTENT_KINDS, planningIntentKinds.ts, and routes/stagedIntents.ts's
  // applyOperatorApprovedNoOp, reached by operator Approve). Same failure mode as test.request/
  // review.dispute/report.file above without this entry: registered
  // server-side but unlisted here, every call denied by the CLI before it
  // reaches the MCP server.
  orchestratorMcpToolName('planning.noOp'),
  // session.requestCapability is the grant path for the Tier-B reads below:
  // each refuses with "request it via session.requestCapability first", so
  // without this entry a code session has no tool to satisfy that refusal.
  orchestratorMcpToolName('session.requestCapability'),
  ...TIER_B_READ_MCP_TOOLS,
];

// Read-only Bash subset shared by planning sessions (groom/design/ops) — no
// mutating commands (git commit/push/checkout/etc, rm, write redirects) and
// no PR/github MCP or Notion-write MCP tools.
const PLANNING_READONLY_BASH_TOOLS = [
  'Bash(cd:*)',
  'Bash(which:*)',
  'Bash(where:*)',
  'Bash(ls:*)',
  'Bash(cat:*)',
  'Bash(echo:*)',
  'Bash(head:*)',
  'Bash(tail:*)',
  'Bash(wc:*)',
  'Bash(find:*)',
  'Bash(grep:*)',
  'Bash(sort:*)',
  'Bash(pwd:*)',
];

// groom-only Bash subset — narrower than PLANNING_READONLY_BASH_TOOLS above.
// Grooming's task/context digest is already injected wholesale (see the
// /groom skill and procedureAssembler.ts), so unlike design/ops it has no
// legitimate reason to re-derive environment or repo context by hand.
// Observed waste (session af76fa24, 70 Bash calls against an already-fully-
// injected prompt) came specifically from an unscoped filesystem search
// (`find` from repo root), a broad directory listing of the orchestrator
// root (`ls` above the project root), and bare `git status`/`git branch`/
// `git log` with no path argument. This list drops `find`/`ls` entirely and
// adds only path-scoped git inspection (`git grep`, `git log <path>`,
// `git show <sha>:<path>`) — the exact code-region exploration the /groom
// skill is designed to do — never a bare git status/branch/log/ls-files.
//
// Post-deploy verification (the af76fa24 pattern shouldn't recur in a
// subsequently dispatched groom session's Bash calls) is a session_events
// read requiring the `read:session-events:<projectId>` capability, which is
// human-approval gated — out of scope for an automated Code session to grant
// itself. That check belongs to the Manual Verification Gate / the
// GateItemVerifier auto-run flow (see ff290fc4), not to a code change here.
const GROOM_READONLY_BASH_TOOLS = [
  'Bash(cd:*)',
  'Bash(which:*)',
  'Bash(where:*)',
  'Bash(cat:*)',
  'Bash(echo:*)',
  'Bash(head:*)',
  'Bash(tail:*)',
  'Bash(wc:*)',
  'Bash(grep:*)',
  'Bash(sort:*)',
  'Bash(pwd:*)',
  'Bash(git grep:*)',
  'Bash(git log:*)',
  'Bash(git show:*)',
];

// Read-only Notion MCP tool names, exactly as the registered `notion` server
// (mcp/notionMcpServer.ts) exposes them — search/fetch/get/query verbs only,
// never create/update/move/delete (a Notion integration token grants write;
// the allow-list boundary here is a permission boundary, not a credential
// boundary). Derived through notionMcpToolName so the exposed prefix can
// never drift from the server key it's registered under (see toolNaming.ts).
// Only merged into a session's allow-list for Notion-task-source projects
// (see orchestrator-config.ts#getSessionAllowedTools) — a Jira/GitHub/YAML
// project gets no Notion server and no Notion entries here.
export const NOTION_READ_MCP_TOOLS = [
  'API-post-search',
  'API-retrieve-page-markdown',
  'API-retrieve-a-comment',
  'API-get-users',
  'API-get-user',
  'API-get-self',
  'API-retrieve-a-page',
  'API-retrieve-a-page-property',
  'API-retrieve-a-block',
  'API-get-block-children',
  'API-query-data-source',
  'API-retrieve-a-data-source',
  'API-retrieve-a-database',
  'API-list-data-source-templates',
].map(notionMcpToolName);

// Orchestrator MCP handshake tool — every session type that holds a stage
// credential gets this (see mcp/orchestratorMcpServer.ts).
const ORCHESTRATOR_MCP_HEALTH_TOOL = orchestratorMcpToolName('health');

// Orchestrator MCP stage-proposal tools, one per staged-intent kind each
// planning workflow is allowed to stage — derived directly from
// PLANNING_INTENT_KINDS (planning/planningIntentKinds.ts), the single source
// of truth shared with procedureAssembler.ts's injected prompt, so this
// allow-list and the prompt's "DO stage as a `<kind>` intent" instructions
// cannot drift apart (see planningIntentKindsParity.test.ts for the guard).
// Supersedes the retired 'Bash(node:*)' + stage-task-intent.mjs.
// Plus groom.precheck — the read-only Ready-flip-payload precheck
// (mcp/tools/groomPrecheckTool.ts). Not a staged-intent kind (it stages
// nothing — see the tool's doc comment), so it isn't in
// PLANNING_INTENT_KINDS.groom — added here explicitly, mirroring how
// gate.verify is added to OPS_MCP_TOOLS below.
// task.getById / task.queryTasks — the read-only task-summary
// ({title, type, status}) lookup and board search (mcp/tools/taskReadTools.ts),
// always-on for groom/design/ops by the same precedent as
// ARCHITECTURE_READ_MCP_TOOLS above. Not staged-intent kinds, so neither is
// in PLANNING_INTENT_KINDS — added here explicitly.
const TASK_READ_MCP_TOOLS = [
  orchestratorMcpToolName('task.getById'),
  orchestratorMcpToolName('task.queryTasks'),
];

// pullRequest.getByTaskId — the read-only PR lookup
// (mcp/tools/pullRequestReadTools.ts), registered unconditionally by
// buildMcpServer for any session resolving to a project (see
// orchestratorMcpServer.ts's doc comment) — added here explicitly to every
// planning workflow's tool set to keep this allow-list in parity with what
// the server actually registers. gateSeed.getState is NOT included here for
// groom/design: it stays ops-only (see OPS_MCP_TOOLS below) even though the
// server also registers it unconditionally for groom/design — a groom/design
// session must never be CLI-permitted to call it, only ever see it listed
// (see orchestrator-config.test.ts's "never a mutating gate/seed tool" guard).
// testHealth.getFlakyHistory — the read-only flagged_flaky_tests_rollup /
// base_health_remediation_test_tracking lookup (mcp/tools/testHealthReadTools.ts),
// also registered unconditionally by buildMcpServer for any session resolving
// to a project. Unlike gateSeed.getState, this one IS CLI-allowed for
// groom/design too: a groom session investigating a base-health remediation
// task needs to actually call it (that's the entire point — consulting the
// orchestrator's own accumulated flaky-test evidence instead of re-running
// the test suite), not just see it listed.
const PROJECT_READ_MCP_TOOLS = [
  orchestratorMcpToolName('pullRequest.getByTaskId'),
  orchestratorMcpToolName('testHealth.getFlakyHistory'),
];

const GROOM_MCP_TOOLS = [
  ORCHESTRATOR_MCP_HEALTH_TOOL,
  ...PLANNING_INTENT_KINDS.groom.map(orchestratorMcpToolName),
  orchestratorMcpToolName('groom.precheck'),
  ...ARCHITECTURE_READ_MCP_TOOLS,
  ...TASK_READ_MCP_TOOLS,
  ...PROJECT_READ_MCP_TOOLS,
  ...TIER_B_READ_MCP_TOOLS,
];

// Plus completeness.disposition / completeness.traceCoverage — the /design
// completeness safeguard's tool surface (mcp/tools/completenessTools.ts).
// completeness.traceCoverage is a direct advisory read, never staged.
// completeness.disposition durably writes the critic's findings immediately
// (disposition-don't-drop) and additionally stages a completeness.disposition
// StagedIntent for operator approval — but it's registered via its own
// bespoke tool (not the generic one-tool-per-PLANNING_INTENT_KINDS-entry
// mechanism in stageProposalTools.ts), since it must always durably write
// first, so it isn't in PLANNING_INTENT_KINDS.design — added here explicitly,
// mirroring how gate.verify is added to OPS_MCP_TOOLS below. See
// routes/stagedIntents.ts's KNOWN_INTENT_KINDS for the registry it does
// belong to (approve/reject/the completeness-approval gate).
const DESIGN_MCP_TOOLS = [
  ORCHESTRATOR_MCP_HEALTH_TOOL,
  ...PLANNING_INTENT_KINDS.design.map(orchestratorMcpToolName),
  orchestratorMcpToolName('completeness.disposition'),
  orchestratorMcpToolName('completeness.traceCoverage'),
  ...ARCHITECTURE_READ_MCP_TOOLS,
  ...TASK_READ_MCP_TOOLS,
  ...PROJECT_READ_MCP_TOOLS,
  ...TIER_B_READ_MCP_TOOLS,
];

// gate.verify — a gate-item-verification session is sessionType 'ops' (see
// sessionPredicates.ts#isGateVerifySession) and stages its finding through
// this same verdict-delivery tool (mcp/tools/verdictTools.ts), landing as a
// normal gate.verify staged intent an operator disposes on the decision
// surface. It IS a staged-intent kind (see PLANNING_INTENT_KINDS.ops), so it
// is already covered by the spread below — no explicit entry needed here.
//
// Plus gateSeed.getState — the read-only gate_item/seed_item state lookup
// (mcp/tools/gateSeedReadTools.ts) a gate-verify session needs to gather
// evidence for the same gate item it verifies via gate.verify above. Only
// the read belongs here; any mutating gate/seed surface must continue to
// require an explicit capability grant instead of living in this always-on
// set. Not a staged-intent kind, so it isn't in PLANNING_INTENT_KINDS.ops —
// added here explicitly.
//
// Plus deploy.verdict — the deploy-agentic-step spawner's verdict-reporting
// tool (mcp/tools/verdictTools.ts), delivering an agentic deploy-playbook
// step's approved/rejected/inconclusive finding straight to
// DeployOrchestrator.reportAgenticVerdict(), never a staged intent an
// operator disposes on. Added here explicitly for the same reason as
// gateSeed.getState above: it isn't in PLANNING_INTENT_KINDS.ops.
//
// Plus gate.reclassify (mcp/tools/gateReclassifyTool.ts) and
// intent.dispositionStranded (mcp/tools/strandedIntentTool.ts) — an ops
// session's authenticated MCP replacement for the device-authed
// gate-state-client.mjs `reclassify` command and for clearing an intent
// stranded by a different, terminated session, respectively. Both act
// immediately (reclassifyGateItem / dispositionStrandedIntent write
// durably on the call itself) rather than staging an intent an operator
// later disposes on, so — same reasoning as gateSeed.getState/deploy.verdict
// — neither belongs in PLANNING_INTENT_KINDS.ops; added here explicitly.
const OPS_MCP_TOOLS = [
  ORCHESTRATOR_MCP_HEALTH_TOOL,
  ...PLANNING_INTENT_KINDS.ops.map(orchestratorMcpToolName),
  orchestratorMcpToolName('gateSeed.getState'),
  orchestratorMcpToolName('deploy.verdict'),
  orchestratorMcpToolName('gate.reclassify'),
  orchestratorMcpToolName('intent.dispositionStranded'),
  ...ARCHITECTURE_READ_MCP_TOOLS,
  ...TASK_READ_MCP_TOOLS,
  ...PROJECT_READ_MCP_TOOLS,
  ...TIER_B_READ_MCP_TOOLS,
];

/**
 * Self-scheduling/re-entry built-ins — any tool that grants a scheduling or
 * re-entry path the orchestrator doesn't own. Dispatched sessions (planning
 * one-shot turns, and code/review sessions that should await pushed
 * feedback rather than respawn to poll for it) must never hold these
 * (--allowed-tools omission alone doesn't gate CLI built-ins, so this must
 * be an explicit --disallowed-tools entry). Shared so every disallow list
 * that needs it composes from one source instead of restating the names.
 */
export const SCHEDULING_DISALLOWED_TOOLS = [
  'ScheduleWakeup',
  'CronCreate',
  'CronDelete',
  'CronList',
];

/**
 * Dispatched planning sessions (groom/design/ops) are one-shot turns that end
 * and park idle, re-driven only by an operator disposition. Any built-in
 * that grants a scheduling or re-entry path the orchestrator doesn't own —
 * self-scheduled wakeups, cron management — must be explicitly disallowed
 * here (--allowed-tools omission alone doesn't gate CLI built-ins), same as
 * Skill/Write/Edit.
 */
export const PLANNING_DISALLOWED_TOOLS = [
  'Skill',
  'Write',
  'Edit',
  ...SCHEDULING_DISALLOWED_TOOLS,
];

/**
 * groom session tool set: deterministic backlog grooming — stage-only/read-only.
 * The orchestrator MCP stage-proposal tools + a narrow read-only code-region
 * exploration subset (GROOM_READONLY_BASH_TOOLS, above) — deliberately
 * narrower than PLANNING_READONLY_BASH_TOOLS/design/ops: no `find`, no `ls`,
 * and no bare git status/branch, since the task/context digest groom needs
 * is already injected wholesale and must never be re-derived by hand.
 * Excludes Write/Edit, git-mutation, PR/github MCP, and Notion-write MCP.
 * NOTION_READ_MCP_TOOLS is merged in separately, only for Notion-task-source
 * projects (see orchestrator-config.ts#getSessionAllowedTools) — this base
 * constant stays task-source-agnostic.
 */
export const GROOM_ALLOWED_TOOLS = [
  ...GROOM_READONLY_BASH_TOOLS,
  ...GROOM_MCP_TOOLS,
];

/**
 * design session tool set: investigative planning — everything groom has,
 * plus read-only git inspection for reviewing the existing codebase.
 * Excludes Write/Edit, git-mutation, PR/github MCP, and Notion-write MCP.
 */
export const DESIGN_ALLOWED_TOOLS = [
  ...PLANNING_READONLY_BASH_TOOLS,
  ...DESIGN_MCP_TOOLS,
  'Bash(git log:*)',
  'Bash(git diff:*)',
  'Bash(git show:*)',
  'Bash(git status:*)',
  'Bash(git blame:*)',
  'Bash(git ls-files:*)',
  'Bash(git rev-parse:*)',
  'Bash(git branch --list:*)',
  'Bash(git grep:*)',
];

/**
 * ops session base tool set: read + stage + the safe live-data/audited-read
 * surface — same read-only git inspection as design, plus the per-project
 * audited MCP/read-endpoint tools merged in separately from
 * .claude-orchestrator.yml (see getSessionAllowedTools). No prod-mutating
 * tool is ever in this base; write capability is earned per-session via
 * grant-on-re-dispatch, not by widening this constant. The own-record and
 * audit-log reads (`read:session-record:<id>` / `read:audit-log:<projectId>`)
 * are granted-capability reads brokered by the `session.getRecord` /
 * `auditLog.query` MCP tools, not tool-shaped (see
 * orchestrator-config.ts#isToolShapedCapability), so they need no Bash
 * allowlist entry here.
 */
export const OPS_ALLOWED_TOOLS = [
  ...PLANNING_READONLY_BASH_TOOLS,
  ...OPS_MCP_TOOLS,
  'Bash(git log:*)',
  'Bash(git diff:*)',
  'Bash(git show:*)',
  'Bash(git status:*)',
  'Bash(git blame:*)',
  'Bash(git ls-files:*)',
  'Bash(git rev-parse:*)',
  'Bash(git branch --list:*)',
  'Bash(git grep:*)',
];

// The orchestrator MCP tools an investigate-dispatched session (sessionType
// 'ops', task_id `report-batch:<batchId>` — see
// sessionPredicates.ts#isInvestigateSession) is allowed to call — derived
// from INVESTIGATE_INTENT_KINDS (planning/planningIntentKinds.ts) rather than
// PLANNING_INTENT_KINDS.ops, same precedent as GROOM_MCP_TOOLS/
// DESIGN_MCP_TOOLS/OPS_MCP_TOOLS above. Deliberately omits gateSeed.getState,
// deploy.verdict, gate.reclassify, and intent.dispositionStranded — the
// OPS_MCP_TOOLS entries added explicitly outside PLANNING_INTENT_KINDS.ops —
// since none of them have an investigate analog either.
const INVESTIGATE_MCP_TOOLS = [
  ORCHESTRATOR_MCP_HEALTH_TOOL,
  ...INVESTIGATE_INTENT_KINDS.map(orchestratorMcpToolName),
  ...ARCHITECTURE_READ_MCP_TOOLS,
  ...TASK_READ_MCP_TOOLS,
  ...PROJECT_READ_MCP_TOOLS,
  ...TIER_B_READ_MCP_TOOLS,
];

/**
 * investigate session tool set: OPS_ALLOWED_TOOLS's domain-agnostic base
 * (read-only Bash, the always-on read tools) with the ops_journal/gate/
 * deploy-specific MCP surface swapped out for INVESTIGATE_MCP_TOOLS — no
 * `journal.setState`, `gate.verify`, `gateSeed.getState`, `deploy.verdict`,
 * `gate.reclassify`, `intent.dispositionStranded`, or `ops.prIntent`, none
 * of which have an investigate analog (see investigation/
 * investigateDispatcher.ts). Investigate sessions are dispatched with
 * sessionType 'ops' (see sessionPredicates.ts#isInvestigateSession), so
 * getSessionAllowedTools must special-case this constant in ahead of its
 * generic 'ops' branch — see orchestrator-config.ts.
 */
export const INVESTIGATE_ALLOWED_TOOLS = [
  ...PLANNING_READONLY_BASH_TOOLS,
  ...INVESTIGATE_MCP_TOOLS,
  'Bash(git log:*)',
  'Bash(git diff:*)',
  'Bash(git show:*)',
  'Bash(git status:*)',
  'Bash(git blame:*)',
  'Bash(git ls-files:*)',
  'Bash(git rev-parse:*)',
  'Bash(git branch --list:*)',
  'Bash(git grep:*)',
];

// The orchestrator MCP stage-proposal tools a docs session is allowed to
// call — derived from PLANNING_INTENT_KINDS.docs (the notion.pageEdit
// staged-edit path for a Notion-page Target surface, plus intent.withdraw),
// same precedent as GROOM_MCP_TOOLS/DESIGN_MCP_TOOLS/OPS_MCP_TOOLS above. A
// repo-file Target surface never stages a kind here — it opens a PR
// directly through the GitHub MCP tools in DOCS_ALLOWED_TOOLS below.
const DOCS_MCP_TOOLS = [
  ORCHESTRATOR_MCP_HEALTH_TOOL,
  ...PLANNING_INTENT_KINDS.docs.map(orchestratorMcpToolName),
  ...ARCHITECTURE_READ_MCP_TOOLS,
  ...TASK_READ_MCP_TOOLS,
  ...TIER_B_READ_MCP_TOOLS,
];

/**
 * docs session base tool set: the planning read set + Write/Edit (repo-file
 * authoring) + the Code-session git-write and PR-open path (git-write Bash,
 * the `gh pr create` verb, and the narrowly-scoped mcp__github__create_pull_request
 * exception — see the comment on ALLOWED_TOOLS above) + the Notion
 * staged-edit path (notion.pageEdit, above). WebFetch is deliberately NOT
 * included here — it's merged in per-dispatch, scoped to the docs task's
 * declared Source domain(s) (see getSessionAllowedTools's docsSourceDomains
 * param), since a static, module-load-time constant cannot know a task's
 * declared domains. No open WebSearch and no un-allowlisted WebFetch ever
 * appear in this base — broader egress is a grantable capability via the
 * existing granted[] / isGrantable path, never the autonomous base.
 */
export const DOCS_ALLOWED_TOOLS = [
  ...PLANNING_READONLY_BASH_TOOLS,
  ...DOCS_MCP_TOOLS,
  'Write',
  'Edit',
  'Bash(git:*)',
  'Bash(gh pr create:*)',
  'mcp__github__create_pull_request',
];

/**
 * Builds the docs session's per-dispatch WebFetch allowlist from a Docs
 * task's declared Source domains (see the Docs task-body convention —
 * Target surface + Source domains). Each domain becomes its own
 * `WebFetch(domain:<domain>)` entry rather than a single wildcard, so the
 * CLI's own domain match (not just this array's presence) enforces the
 * boundary. Empty input grants no WebFetch at all — never a wildcard
 * fallback.
 */
export function docsWebFetchTools(sourceDomains: string[]): string[] {
  return sourceDomains.map((domain) => `WebFetch(domain:${domain})`);
}

// The orchestrator MCP tools a depth-review session is allowed to call — the
// same always-on health/read surface every review-shaped session gets
// (PROJECT_READ_MCP_TOOLS/TIER_B_READ_MCP_TOOLS), no staged-intent kinds of
// its own since the depth pass never stages anything.
const DEPTH_REVIEW_MCP_TOOLS = [
  ORCHESTRATOR_MCP_HEALTH_TOOL,
  ...ARCHITECTURE_READ_MCP_TOOLS,
  ...PROJECT_READ_MCP_TOOLS,
  ...TIER_B_READ_MCP_TOOLS,
];

/**
 * depth-review session tool set: a distinct, restricted allowlist for the
 * depth-review pass (session type 'depth_review', dispatched only after a
 * PR's conformance verdict is approved — see PRReviewService/
 * ReviewOrchestrator). Read-only git inspection (same as design/ops) plus
 * the always-on read-only MCP surface above. Deliberately excludes
 * Bash(git:*) (which would confer git push), Write/Edit, and every
 * GitHub-write MCP tool in the base ALLOWED_TOOLS set — the depth pass
 * evaluates a diff already embedded in its prompt and must never be able to
 * push a commit or open/modify a PR itself.
 */
export const DEPTH_REVIEW_ALLOWED_TOOLS = [
  ...PLANNING_READONLY_BASH_TOOLS,
  ...DEPTH_REVIEW_MCP_TOOLS,
  'Bash(git log:*)',
  'Bash(git diff:*)',
  'Bash(git show:*)',
  'Bash(git status:*)',
  'Bash(git blame:*)',
  'Bash(git ls-files:*)',
  'Bash(git rev-parse:*)',
  'Bash(git branch --list:*)',
];

function hydrateProject(p: {
  id: string;
  name: string;
  projectDir: string;
  contextUrl: string | null;
  githubRepo: string | null;
  taskSource: 'notion' | 'yaml' | 'jira' | 'github';
  gitMode: 'github' | 'local-only';
  autoLaunchEnabled: boolean;
  autoLaunchMilestoneId: string | null;
  autoMergeEnabled: boolean;
  codeAutoApproveEnabled?: boolean;
  milestoneBranching: 'two_tier' | 'flat' | null;
  nonMilestoneSourceConfig: NonMilestoneSourceConfig | null;
  dataResidencyConfirmed: boolean;
  baseBranch: string;
  milestones: { id: string; sourceId: string | null; name: string }[];
}): ProjectConfig {
  // boards[].id is now the milestone row id (used as milestoneId for fetch_tasks).
  // boards[].sourceId is the Notion database id (used internally by NotionTaskBackend).
  // YAML projects keep their milestones in boards as well — their sourceId is empty.
  const boards: Board[] = p.milestones.map((m) => ({
    id: m.id,
    sourceId: m.sourceId ?? '',
    name: m.name,
  }));
  const config: ProjectConfig = {
    id: p.id,
    name: p.name,
    projectDir: p.projectDir,
    contextUrl: p.contextUrl ?? '',
    boardId: boards[0]?.id ?? '',
    taskSource: p.taskSource,
    gitMode: p.gitMode,
    autoLaunchEnabled: p.autoLaunchEnabled,
    autoLaunchMilestoneId: p.autoLaunchMilestoneId,
    autoMergeEnabled: p.autoMergeEnabled,
    codeAutoApproveEnabled: p.codeAutoApproveEnabled ?? false,
    milestoneBranching: p.milestoneBranching,
    nonMilestoneSourceConfig: p.nonMilestoneSourceConfig,
    dataResidencyConfirmed: p.dataResidencyConfirmed,
    baseBranch: p.baseBranch ?? 'dev',
  };
  if (boards.length > 0) config.boards = boards;
  if (p.githubRepo) config.githubRepo = p.githubRepo;
  return config;
}

type ProjectServiceModule = typeof import('./projects/ProjectService');
let projectServiceModule: ProjectServiceModule | undefined;

// ProjectService imports config, so it can't be imported statically here. A
// deferred import() runs after this module has finished evaluating, and unlike
// a bare require() of the extensionless .ts path it resolves (and honours
// vi.mock) under vitest.
import('./projects/ProjectService').then(
  (mod) => {
    projectServiceModule = mod;
  },
  () => undefined,
);

function loadProjectService(): ProjectServiceModule {
  return (
    projectServiceModule ??
    (require('./projects/ProjectService') as ProjectServiceModule)
  );
}

export function getProjectById(id: string): ProjectConfig | undefined {
  const { ProjectService } = loadProjectService();
  const project = ProjectService.getById(id);
  return project ? hydrateProject(project) : undefined;
}

export function getAllProjects(): ProjectConfig[] {
  const { ProjectService } = loadProjectService();
  return ProjectService.list().map(hydrateProject);
}

export function getProjectByGithubRepo(
  githubRepo: string,
): ProjectConfig | undefined {
  const { getProjectRepos } = loadProjectService();
  return getAllProjects().find((p) => getProjectRepos(p).includes(githubRepo));
}

export interface RuntimeSettings {
  max_concurrent_code_sessions: number;
  auto_review_concurrency: number;
  auto_review: boolean;
  card_preview_lines: number;
  code_session_model: string;
  review_session_model: string;
  /** Reasoning effort for code sessions passed via --effort; empty string = model default. */
  code_session_effort: string;
  /** Reasoning effort for review sessions passed via --effort; empty string = model default. */
  review_session_effort: string;
  /** Session launch mode: 'cli' uses the claude subprocess, 'api' uses the Agent SDK. */
  session_mode: 'cli' | 'api';
  /** Global concurrency cap for AutoLauncher-spawned code sessions. */
  auto_launch_concurrency: number;
  /** AutoLauncher poll interval in milliseconds. */
  auto_launch_poll_interval_ms: number;
  /**
   * Memory admission floor: AutoLauncher defers dispatch when projected free
   * host memory (current free minus per_session_reserve_mb) would drop below
   * this many MB. Default 4096 (4GB) leaves headroom for the OS and other
   * processes beyond the orchestrator's own sessions.
   */
  min_host_free_memory_mb: number;
  /**
   * Estimated memory (MB) a single dispatched session consumes, used to
   * project free memory before admitting the next launch. Default 3072 (3GB)
   * is derived from the 2026-07-16 incident on this box (~31GB total RAM):
   * 14 concurrent sessions exhausted swap, 5 was safe, the knee was ~8 —
   * consistent with each session costing roughly 3GB under a memory-heavy
   * verify phase.
   */
  per_session_reserve_mb: number;
  /**
   * Memory reserved for the production fleet: the session cgroup's
   * memory.max is derived as os.totalmem() minus this many MB.
   */
  session_cgroup_prod_reserve_mb: number;
  /**
   * Runner backstop memory ceiling in MB (no prod reserve on a dedicated
   * runner). 0 = auto (90% of os.totalmem()); positive = explicit, clamped
   * to os.totalmem().
   */
  runner_cgroup_memory_max_mb: number;
  /** Runner admission floor: minimum projected free memory, in MB. */
  runner_min_free_memory_mb: number;
  /** Runner admission: memory reserved for the one run being admitted, in MB. */
  runner_per_run_reserve_mb: number;
  /**
   * Fraction (0-1) of memory.max used to derive the session cgroup's
   * memory.high soft ceiling.
   */
  session_cgroup_memory_high_fraction: number;
  /** When true (default), the session cgroup sets memory.swap.max=0 to deny swap. */
  session_cgroup_deny_swap: boolean;
  /**
   * Absolute write-bandwidth ceiling (bytes/sec) applied to the sessions/
   * and tests/ cgroup leaves via io.max's wbps= field. 0 disables the cap.
   */
  test_run_io_max_wbps: number;
  /** Proportional io.weight applied to the same leaves, vs. cgroup-v2's default of 100. */
  test_run_io_weight: number;
  /** Stuck-session timer: seconds before emitting a notify toast. */
  session_notify_threshold_seconds: number;
  /** Stuck-session timer: seconds before injecting a pause message. */
  session_pause_threshold_seconds: number;
  /** Activity-based stall detector: seconds since the last session_events row before a PR's implementing session is classified session_inert. */
  session_inert_threshold_seconds: number;
  /** After pause, seconds during which a tool_use triggers a hard-stop. */
  session_hard_stop_window_seconds: number;
  /**
   * Bound on a stuck_session_alive_subprocess park (StuckSessionMonitor):
   * seconds a session may sit idle with its subprocess still alive and no new
   * session_events before StuckSessionMonitor escalates to teardown. 0 disables.
   */
  session_alive_park_escalation_seconds: number;
  /** Auth-resume sweep: sessions resumed per batch after the single canary. */
  auth_resume_batch_size: number;
  /** Auth-resume sweep: ms between batches. */
  auth_resume_batch_spacing_ms: number;
  /** Auto-merger: seconds between CI status polls while waiting for green. */
  ci_poll_interval_seconds: number;
  /** Auto-merger: minutes before the merge attempt gives up and pauses. */
  ci_poll_max_minutes: number;
  /** Max review iterations before escalating to manual. */
  max_review_iterations: number;
  /** Auto-merger: minutes after which a stale auto_merge_failed pause is cleared and retried. */
  auto_merge_failed_clear_minutes: number;
  /** When true, projects with no explicit milestone_branching default to two_tier mode.
   *  Also blocks non-conforming PRs rather than warning. */
  corporate_mode_enabled: boolean;
  /** PRBootSweep: how many days back to look for recently-merged/closed PRs to backfill. */
  pr_boot_sweep_merged_lookback_days: number;
  /** ConcludedSessionArchiver: when true, the periodic sweep runs. */
  auto_archive_enabled: boolean;
  /** ConcludedSessionArchiver: grace period in minutes before archiving concluded sessions. */
  auto_archive_grace_minutes: number;
  /** ConcludedSessionArchiver: interval in minutes between archiver sweeps. */
  auto_archive_sweep_interval_minutes: number;
  /** PlanningOrchestrator idle-terminal sweep: when true, the periodic sweep runs. */
  idle_planning_terminal_sweep_enabled: boolean;
  /** PlanningOrchestrator idle-terminal sweep: minutes an idle session must sit before being eligible — defense-in-depth backstop, not the trigger (the completeness predicate is). */
  idle_planning_terminal_sweep_age_floor_minutes: number;
  /** PlanningOrchestrator idle-terminal sweep: interval in minutes between sweeps. */
  idle_planning_terminal_sweep_interval_minutes: number;
  /** Model used for large-context task escalation; empty string = feature off. */
  large_task_model: string;
  /** Reasoning effort for large-task/escalation spawns; empty string = model default. */
  large_task_effort: string;
  /** Model used for groom/design planning sessions; empty string = model default. */
  planning_session_model: string;
  /** Reasoning effort for planning sessions passed via --effort; empty string = model default. */
  planning_session_effort: string;
  /** Model used for ops sessions; empty string = model default. */
  ops_session_model: string;
  /** Reasoning effort for ops sessions passed via --effort; empty string = model default. */
  ops_session_effort: string;
  /** Model used for gate-verify sessions; empty string = fall back to ops_session_model. */
  gate_verify_session_model: string;
  /** Reasoning effort for gate-verify sessions; empty string = fall back to ops_session_effort. */
  gate_verify_session_effort: string;
  /** Model used for investigate sessions (task_id `report-batch:<id>`); empty string = fall back to ops_session_model. */
  investigate_session_model: string;
  /** Reasoning effort for investigate sessions; empty string = fall back to ops_session_effort. */
  investigate_session_effort: string;
  /** Model used for grooming sessions; empty string = fall back to planning_session_model. */
  groom_session_model: string;
  /** Reasoning effort for grooming sessions; empty string = fall back to planning_session_effort. */
  groom_session_effort: string;
  /** Model used for design sessions; empty string = fall back to planning_session_model. */
  design_session_model: string;
  /** Reasoning effort for design sessions; empty string = fall back to planning_session_effort. */
  design_session_effort: string;
  /** Model used for docs sessions; empty string = fall back to planning_session_model. */
  docs_session_model: string;
  /** Reasoning effort for docs sessions; empty string = fall back to planning_session_effort. */
  docs_session_effort: string;
  /**
   * Shared concurrency cap across all planning session types (groom/design/ops).
   * One pool, not per-type caps — they compete for the same operator review
   * attention.
   */
  max_concurrent_planning_sessions: number;
  /**
   * Sub-limit of max_concurrent_planning_sessions dedicated to gate-verify
   * dispatch (see gateReconciler.ts) — verify sessions still count against
   * the shared planning pool at SessionManager.start; this only bounds how
   * many of that pool the reconciler will claim for verify in one tick.
   * Setting it above max_concurrent_planning_sessions does not raise the
   * real ceiling.
   */
  max_concurrent_verify_sessions: number;
  /**
   * Sub-limit of max_concurrent_planning_sessions dedicated to investigate
   * dispatch (see investigation/investigationReconciler.ts) — investigate
   * sessions still count against the shared planning pool at
   * SessionManager.start; this only bounds how many of that pool the
   * reconciler will claim for investigate in one tick. Mirrors
   * max_concurrent_verify_sessions's precedent; addresses the "burst of
   * session-filed reports" concern from the Investigate dispatch flow arm
   * semantics decision. Setting it above max_concurrent_planning_sessions
   * does not raise the real ceiling.
   */
  max_concurrent_investigate_sessions: number;
  /** TaskCacheRefresher: how often (ms) to refresh per-project board caches in background. */
  task_cache_refresh_interval_ms: number;
  /** GateReconciler: built but not activated by default (no-coexistence rule) — off until an operator opts in. */
  gate_verification_enabled: boolean;
  /** GateReconciler: interval in milliseconds between reconcile ticks. */
  gate_verification_interval_ms: number;
  /** InvestigationReconciler: interval in milliseconds between reconcile ticks. */
  investigation_reconciler_interval_ms: number;
  /** Model used by the Tier-3 semantic readiness advisory (paraphrased-deferral) classifier. */
  tier3_classifier_model: string;
  /**
   * Kill switch for the session.requestCapability auto-approve policy (see
   * orchestrator-config.ts#isSanctionedAutoApproveCapability): when true
   * (default), a request for a sanctioned read-only capability is granted
   * and the session re-dispatched without an operator park. When false,
   * every request parks for grant-on-re-dispatch as before, regardless of
   * the allowlist. Writes and raw command-prefix grants are never affected
   * either way — this only gates the auto-approve fast path.
   */
  capability_auto_approve_enabled: boolean;
  /**
   * Curated allowlist of sanctioned read-only capability strings that
   * session.requestCapability auto-approves without an operator park (see
   * orchestrator-config.ts#isSanctionedAutoApproveCapability). Operator-
   * editable from the Settings UI; empty by default.
   */
  capability_auto_approve_allowlist: string[];
  /**
   * Kill switch for the gate.accrete stage-time auto-grant policy (see
   * routeStageTimeBlock's maybeAutoApproveGateAccrete, stagedIntents.ts):
   * when true, a gate.accrete intent whose payload content-matches the
   * task's stored "### 👁️ Manual verification" body items is transitioned
   * staged -> approved immediately at stage time. Off by default — every
   * gate.accrete intent parks in ordinary staged state for operator
   * disposition, regardless of content-match, until an operator opts in.
   */
  gate_seed_auto_approve_enabled: boolean;
  /** Milestone view tier-2 attention: seconds a staged decision may sit before it's flagged aging. */
  milestone_attention_aging_threshold_seconds: number;
  /** Milestone view tier-2 attention: seconds of no distanceToGreen improvement before convergence is flagged flat. */
  milestone_attention_flat_convergence_window_seconds: number;
  /** Soft-pause auto-launch when the polled five-hour usage percent reaches this threshold; '' = disabled. */
  hourly_usage_pause_threshold_percent: string;
  /** Soft-pause auto-launch when the polled weekly usage percent reaches this threshold; '' = disabled. */
  weekly_usage_pause_threshold_percent: string;
  /** decision.pickOne fields (decisionProposal/investigation/option description) over this many characters must contain a \n\n paragraph break. */
  decision_pick_one_paragraph_threshold: number;
  /** Tier-3 classifier chronic-error-rate signal: rolling-window size in seconds (see db/queries.ts's getTier3ClassifierErrorRates). */
  tier3_error_rate_window_seconds: number;
  /** Fraction (0-1) of tier3_semantic_advisory classify calls resolving 'errored' within the window that's flagged chronic. */
  tier3_error_rate_errored_threshold: number;
  /** Fraction (0-1) of tier3_semantic_advisory classify calls resolving 'usage_limited' within the window that's flagged chronic. */
  tier3_error_rate_usage_limited_threshold: number;
}

/** Mutable in-memory settings, seeded from env and overridden by DB on startup. */
export const runtimeSettings: RuntimeSettings = {
  max_concurrent_code_sessions: Number(
    process.env.MAX_CONCURRENT_CODE_SESSIONS ?? 20,
  ),
  auto_review_concurrency: 20,
  auto_review: _oc.autoReview.enabled,
  card_preview_lines: Number(process.env.CARD_PREVIEW_LINES ?? 3),
  code_session_model: '',
  review_session_model: '',
  code_session_effort: '',
  review_session_effort: '',
  planning_session_model: '',
  planning_session_effort: '',
  ops_session_model: '',
  ops_session_effort: '',
  gate_verify_session_model: '',
  gate_verify_session_effort: '',
  investigate_session_model: '',
  investigate_session_effort: '',
  groom_session_model: '',
  groom_session_effort: '',
  design_session_model: '',
  design_session_effort: '',
  docs_session_model: '',
  docs_session_effort: '',
  max_concurrent_planning_sessions: Number(
    process.env.MAX_CONCURRENT_PLANNING_SESSIONS ?? 5,
  ),
  max_concurrent_verify_sessions: Number(
    process.env.MAX_CONCURRENT_VERIFY_SESSIONS ?? 5,
  ),
  max_concurrent_investigate_sessions: Number(
    process.env.MAX_CONCURRENT_INVESTIGATE_SESSIONS ?? 5,
  ),
  session_mode: process.env.SESSION_MODE === 'api' ? 'api' : 'cli',
  auto_launch_concurrency: Number(process.env.AUTO_LAUNCH_CONCURRENCY ?? 1),
  auto_launch_poll_interval_ms: Number(
    process.env.AUTO_LAUNCH_POLL_INTERVAL_MS ?? 60_000,
  ),
  hourly_usage_pause_threshold_percent: '',
  weekly_usage_pause_threshold_percent: '',
  decision_pick_one_paragraph_threshold: 560,
  min_host_free_memory_mb: Number(process.env.MIN_HOST_FREE_MEMORY_MB ?? 4096),
  per_session_reserve_mb: Number(process.env.PER_SESSION_RESERVE_MB ?? 3072),
  session_cgroup_prod_reserve_mb: Number(
    process.env.SESSION_CGROUP_PROD_RESERVE_MB ?? 4096,
  ),
  runner_cgroup_memory_max_mb: Number(
    process.env.RUNNER_CGROUP_MEMORY_MAX_MB ?? 0,
  ),
  runner_min_free_memory_mb: Number(
    process.env.RUNNER_MIN_FREE_MEMORY_MB ?? 1024,
  ),
  runner_per_run_reserve_mb: Number(
    process.env.RUNNER_PER_RUN_RESERVE_MB ?? 3072,
  ),
  session_cgroup_memory_high_fraction: Number(
    process.env.SESSION_CGROUP_MEMORY_HIGH_FRACTION ?? 0.9,
  ),
  session_cgroup_deny_swap: process.env.SESSION_CGROUP_DENY_SWAP !== 'false',
  test_run_io_max_wbps: Number(
    process.env.TEST_RUN_IO_MAX_WBPS ?? 100 * 1024 * 1024,
  ),
  test_run_io_weight: Number(process.env.TEST_RUN_IO_WEIGHT ?? 50),
  session_notify_threshold_seconds: Number(
    process.env.SESSION_NOTIFY_THRESHOLD_SECONDS ?? 3600,
  ),
  session_pause_threshold_seconds: Number(
    process.env.SESSION_PAUSE_THRESHOLD_SECONDS ?? 7200,
  ),
  session_inert_threshold_seconds: Number(
    process.env.SESSION_INERT_THRESHOLD_SECONDS ?? 600,
  ),
  session_hard_stop_window_seconds: Number(
    process.env.SESSION_HARD_STOP_WINDOW_SECONDS ?? 60,
  ),
  session_alive_park_escalation_seconds: Number(
    process.env.SESSION_ALIVE_PARK_ESCALATION_SECONDS ?? 900,
  ),
  auth_resume_batch_size: Number(process.env.AUTH_RESUME_BATCH_SIZE ?? 3),
  auth_resume_batch_spacing_ms: Number(
    process.env.AUTH_RESUME_BATCH_SPACING_MS ?? 60_000,
  ),
  milestone_attention_aging_threshold_seconds: Number(
    process.env.MILESTONE_ATTENTION_AGING_THRESHOLD_SECONDS ?? 24 * 60 * 60,
  ),
  milestone_attention_flat_convergence_window_seconds: Number(
    process.env.MILESTONE_ATTENTION_FLAT_CONVERGENCE_WINDOW_SECONDS ??
      48 * 60 * 60,
  ),
  tier3_error_rate_window_seconds: Number(
    process.env.TIER3_ERROR_RATE_WINDOW_SECONDS ?? 7 * 24 * 60 * 60,
  ),
  tier3_error_rate_errored_threshold: Number(
    process.env.TIER3_ERROR_RATE_ERRORED_THRESHOLD ?? 0.5,
  ),
  tier3_error_rate_usage_limited_threshold: Number(
    process.env.TIER3_ERROR_RATE_USAGE_LIMITED_THRESHOLD ?? 0.5,
  ),
  ci_poll_interval_seconds: Number(process.env.CI_POLL_INTERVAL_SECONDS ?? 30),
  ci_poll_max_minutes: Number(process.env.CI_POLL_MAX_MINUTES ?? 30),
  max_review_iterations: 3,
  auto_merge_failed_clear_minutes: Number(
    process.env.AUTO_MERGE_FAILED_CLEAR_MINUTES ?? 10,
  ),
  corporate_mode_enabled: process.env.CORPORATE_MODE === 'true',
  pr_boot_sweep_merged_lookback_days: Number(
    process.env.PR_BOOT_SWEEP_MERGED_LOOKBACK_DAYS ?? 30,
  ),
  auto_archive_enabled: process.env.AUTO_ARCHIVE_ENABLED !== 'false',
  auto_archive_grace_minutes: Number(
    process.env.AUTO_ARCHIVE_GRACE_MINUTES ?? 30,
  ),
  auto_archive_sweep_interval_minutes: Number(
    process.env.AUTO_ARCHIVE_SWEEP_INTERVAL_MINUTES ?? 5,
  ),
  idle_planning_terminal_sweep_enabled:
    process.env.IDLE_PLANNING_TERMINAL_SWEEP_ENABLED !== 'false',
  idle_planning_terminal_sweep_age_floor_minutes: Number(
    process.env.IDLE_PLANNING_TERMINAL_SWEEP_AGE_FLOOR_MINUTES ?? 24 * 60,
  ),
  idle_planning_terminal_sweep_interval_minutes: Number(
    process.env.IDLE_PLANNING_TERMINAL_SWEEP_INTERVAL_MINUTES ?? 30,
  ),
  large_task_model: '',
  large_task_effort: '',
  task_cache_refresh_interval_ms: Number(
    process.env.TASK_CACHE_REFRESH_INTERVAL_MS ?? 60_000,
  ),
  gate_verification_enabled: process.env.GATE_VERIFICATION_ENABLED === 'true',
  gate_verification_interval_ms: Number(
    process.env.GATE_VERIFICATION_INTERVAL_MS ?? 60_000,
  ),
  investigation_reconciler_interval_ms: Number(
    process.env.INVESTIGATION_RECONCILER_INTERVAL_MS ?? 60_000,
  ),
  tier3_classifier_model: 'claude-haiku-5-5',
  capability_auto_approve_enabled:
    process.env.CAPABILITY_AUTO_APPROVE_ENABLED !== 'false',
  capability_auto_approve_allowlist: [],
  gate_seed_auto_approve_enabled:
    process.env.GATE_SEED_AUTO_APPROVE_ENABLED === 'true',
};
