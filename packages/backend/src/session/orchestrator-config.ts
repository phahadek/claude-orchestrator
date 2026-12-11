import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import { logger } from '../logger';
import {
  ALLOWED_TOOLS,
  GROOM_ALLOWED_TOOLS,
  DESIGN_ALLOWED_TOOLS,
  OPS_ALLOWED_TOOLS,
  INVESTIGATE_ALLOWED_TOOLS,
  DOCS_ALLOWED_TOOLS,
  DEPTH_REVIEW_ALLOWED_TOOLS,
  docsWebFetchTools,
  NOTION_READ_MCP_TOOLS,
  runtimeSettings,
  getProjectById,
} from '../config';
import {
  isPlanningSession,
  isInvestigateSession,
  isGateVerifySession,
} from './sessionPredicates';

/**
 * The closed set of session-kind keys a project's `.claude-orchestrator.yml`
 * can pre-grant capabilities to — the six session kinds
 * resolvePreGrantSessionKind can resolve a spawn to. 'gate-verify' and
 * 'investigate' are sub-kinds of sessionType 'ops', resolved from `task_id`
 * the same way isGateVerifySession/isInvestigateSession do; the remaining
 * four map 1:1 onto their SessionType literal.
 */
export const PRE_GRANT_SESSION_KINDS = [
  'gate-verify',
  'investigate',
  'ops',
  'groom',
  'design',
  'docs',
] as const;

export type PreGrantSessionKind = (typeof PRE_GRANT_SESSION_KINDS)[number];

/**
 * Locates the central config tree (the sibling `config/` checkout holding
 * `procedures.md`, `task-writing.md`, and `projects/<key>/` per-project
 * docs). Mirrors groom/groomLoad.ts#resolveConfigDir's exact resolution
 * order (env var, then `../config`/`../../config` relative to the project
 * checkout) but is kept as its own copy here rather than importing
 * groomLoad.ts directly: that module pulls in NotionClient, ProjectService,
 * and a promisified `execFile` at import time, which is unwanted weight on
 * every dispatched session's spawn path (this function runs on every
 * CliSessionRunner/DockerSessionRunner spawn, not just groom sessions).
 */
function resolveConfigDir(projectDir: string): string | null {
  const explicit = process.env.ORCHESTRATOR_CONFIG_DIR;
  if (explicit) return path.resolve(explicit);
  for (const c of [
    path.resolve(projectDir, '..', 'config'),
    path.resolve(projectDir, '..', '..', 'config'),
  ]) {
    if (fs.existsSync(path.join(c, 'projects'))) return c;
  }
  return null;
}

/**
 * A single analyze-gate command with an optional path-trigger glob list. When
 * `trigger_paths` is set, the command is skipped for a PR whose diff touches
 * none of those globs (minimatch, matched against `git diff --name-only`
 * paths — see pathDiffPredicate.ts's matchesPathDiff). Omitted/empty
 * `trigger_paths` means "always run", matching plain-string entries.
 *
 * `transient_output_patterns` is a list of regexes (tested against a failed
 * command's combined stdout/stderr) identifying diff-orthogonal infra noise
 * — network blips, registry 5xxs, DNS failures — that should mark the
 * failure as transient (`is_transient`) alongside the existing timeout/OOM
 * detection, even though the command itself didn't time out or get killed.
 */
interface AnalyzeCommandEntry {
  command: string;
  trigger_paths?: string[];
  transient_output_patterns?: string[];
  /** When true, the command is also listed in the session's injected Pre-PR Gate. Changes only the injected text, not the pipeline's analyze stage. Default false. */
  pre_pr?: boolean;
}

/** Commands of `pre_pr: true` analyze entries, in declared order. */
export function getPrePrAnalyzeCommands(cfg: {
  analyze: AnalyzeCommand[];
}): string[] {
  return cfg.analyze
    .filter(
      (c): c is AnalyzeCommandEntry =>
        typeof c !== 'string' && c.pre_pr === true,
    )
    .map((c) => c.command);
}

/**
 * Verify commands the injected Pre-PR Gate should list: drops entries that are
 * character-exact members of `test:` / `test_scoped:` (the same comparison as
 * PreReviewPipeline.commandsAreSubset), since those run via test_request.
 * Returns undefined when nothing remains.
 */
export function getLocalVerifyCommands(cfg: {
  verify: string[];
  test?: string[];
  test_scoped?: string[];
}): string[] | undefined {
  const lane = new Set([...(cfg.test ?? []), ...(cfg.test_scoped ?? [])]);
  const local = cfg.verify.filter((c) => !lane.has(c));
  return local.length > 0 ? local : undefined;
}

/** Backward-compatible: a bare string is a command with no path trigger (always runs, no content-hash caching). */
export type AnalyzeCommand = string | AnalyzeCommandEntry;

/** One declared toolchain-version expectation — see OrchestratorConfig.expected_tool_versions. */
export interface ToolVersionCheck {
  version_command: string;
  expected: string;
}

export interface OrchestratorConfig {
  /**
   * Commands run in the worktree before opening the PR (mechanical fixes only).
   * A command MAY contain `{{changed_files}}` — the runner replaces it with the
   * session's changed files (`git diff --name-only <baseBranch>...HEAD`), quoted
   * individually, so formatters only touch changed files. When the changed-file
   * set is empty the command is skipped entirely (no whole-repo run). Commands
   * without the placeholder run unchanged over the whole worktree.
   */
  autofix: string[];
  /** Commands the session runs before opening the PR (injected into CLAUDE.md). */
  verify: string[];
  /** GitHub check-run names treated as authoritative for pass/fail. */
  ci_check_name: string[];
  /** Extra Bash tool permission patterns merged with the base allowed-tools set. */
  allowed_tools: string[];
  /** Bash rules (Rule 5+). Each item is the full rule text. */
  bash_rules: string[];
  /** Per-project coding-session guidance, rendered as a "## Project Rules" section (distinct from bash_rules) in the coding-session CLAUDE.md. */
  session_rules: string[];
  /** Per-project review-session enforcement criteria, rendered into the review-session prompt. */
  review_rules: string[];
  /** Path to a script run after worktree creation, relative to the project root. */
  bootstrap_script: string;
  /** Env var names that must be set after bootstrap. Launch aborts if any are missing. */
  required_env: string[];
  /** Paths relative to the worktree root that must exist after bootstrap. Launch aborts if any are missing. */
  required_files: string[];
  /**
   * MCP server definitions to restrict sessions to. When defined, sessions only
   * see the listed MCP servers instead of inheriting all user-level servers.
   * Each key is the server name; value is the server config object.
   * Undefined = no override (all user-level servers are inherited).
   */
  mcp_servers?: Record<string, unknown>;
  /**
   * Enables the merge-time migration-number duplicate guard (see
   * github/migrationNumberGuard.ts). `dir` is repo-relative; capture group 1
   * of `filename_pattern` is the migration number. Undefined (absent or
   * invalid) = guard disabled.
   */
  migrations?: {
    dir: string;
    filename_pattern?: string;
    /** 'alembic' enables the merge-time single-head check on the combined tree. */
    graph?: 'alembic';
  };
  /** Additive-only extra tripwire paths/terms for Code auto-approval (groom/codeAutoApproveTripwire.ts). No key removes a default. */
  codeAutoApprove?: { tripwireExtra: { paths: string[]; terms: string[] } };
  /** Commands the orchestrator runs as authoritative tests, per head-SHA. Empty = feature off. */
  test: string[];
  /** Per-command timeout in seconds for test commands. Default 300. */
  test_timeout_sec: number;
  /** Per-test slow-test ceiling in seconds for the slow-test pushback; 0 disables. Default 5. Read from the base checkout only. */
  slow_test_ceiling_sec: number;
  /** Exact test ids exempt from the slow-test pushback. Default []. */
  slow_test_allow: string[];
  /** Max RSS in MB for any single test command subprocess. 0 = disabled. Default 0. */
  test_max_rss_mb: number;
  /** Stop running subsequent test commands after the first failure. Default true. */
  test_fail_fast: boolean;
  /** Structured report format the project's `test:` commands write. Only 'junit-xml' is supported (native to both pytest and vitest). Undefined = no structured report. */
  test_report_format?: 'junit-xml';
  /** Glob matched once after every `test:` command finishes, collecting every matching report file into one normalized result. Applies globally across the whole test: list, not per-command. */
  test_report_glob: string;
  /**
   * Diff-scoped alternative to `test:`, run instead of it when the requesting
   * session's diff touches none of `test_full_run_paths`. May contain
   * `{{changed_files}}` (same templating as `autofix` — see
   * expandAutofixCommand in autofix-runner.ts), expanded against the
   * session's changed files. Empty = feature off (always run `test:`,
   * today's behavior unchanged).
   */
  test_scoped: string[];
  /**
   * Command template for the dedicated targeted-retest lane: re-runs an exact
   * set of failing test ids. Each command MAY contain `{{test_ids}}`, replaced
   * with the requested ids, each shell-quoted and space-joined (see
   * expandTargetedCommand in testRequestLane.ts). Empty = the project has no
   * targeted re-runs and any targeted request is refused.
   */
  test_targeted: string[];
  /**
   * Glob list (minimatch, matched against `git diff --name-only
   * <baseBranch>...HEAD` paths via matchesPathDiff) that forces the full
   * `test:` command instead of `test_scoped` when the session's diff
   * touches any of them — e.g. shared config/infra files a scoped run
   * can't safely skip. Ignored when `test_scoped` is empty.
   */
  test_full_run_paths: string[];
  /**
   * Plain substrings (not regexes) matched against a timed-out test run's
   * output that identify a known worker-crash signature for this project
   * (e.g. a pytest-xdist "node down" marker) — a code defect the run stalled
   * behind, not a hung/wedged process. A match reclassifies the run's
   * failure_reason from 'timeout' to 'worker_crash' (see failureReasonFor in
   * testRequestLane.ts) and routes it to the session instead of parking the
   * PR as host infra. Empty = feature off (every timeout stays 'timeout',
   * today's behavior unchanged).
   */
  test_crash_signatures: string[];
  /**
   * Plain substrings matched against a failed (not timed-out, not OOM) test
   * run's output that identify a known environment failure (e.g. a vitest
   * worker RPC timeout) the session cannot fix by pushing code. A match
   * classifies the run as failure_reason 'environment_failure' and routes it
   * as infra, never as a fix request. Empty = feature off.
   */
  test_environment_failure_signatures: string[];
  /** Commands the orchestrator runs as static analysis gate, between verify and test. Empty = gate skipped. */
  analyze: AnalyzeCommand[];
  /** Per-command timeout in seconds for analyze commands. Default 300. */
  analyze_timeout_sec: number;
  /** Max RSS in MB for any single analyze command subprocess. 0 = disabled. Default 0. */
  analyze_max_rss_mb: number;
  /** Stop running subsequent analyze commands after the first failure. Default true. */
  analyze_fail_fast: boolean;
  /** Commands the scheduled audit sweep runs on the base branch (same entry form as `analyze`). Empty = nothing audited. */
  scheduled_audit: AnalyzeCommand[];
  /** License names (case-insensitive substring) the sweep files a finding for. Empty = no license findings. */
  scheduled_audit_disallowed_licenses: string[];
  /**
   * Env var name -> path (relative to the invoking worktree) that
   * verify/autofix/analyze commands should see that var pointing at, instead
   * of inheriting the operator's global value (e.g. `{ RUFF_CACHE_DIR:
   * '.orchestrator-cache/ruff', ESLINT_CACHE_LOCATION:
   * '.orchestrator-cache/eslint.cache' }`). The directory is created if
   * absent before the command spawns. Because the path lives inside the
   * worktree, it is torn down along with it automatically — no separate
   * cleanup step. Scopes a content-keyed tool cache per worktree so one
   * session's findings (which embed that worktree's absolute paths) can
   * never be replayed into a sibling session's gate verdict. Empty/omitted
   * (default) = spawned commands inherit the operator's environment
   * unchanged, today's behavior.
   */
  cache_env: Record<string, string>;
  /**
   * Toolchain versions a gate command expects. Each entry names a
   * `version_command` to run (e.g. `'npx eslint --version'`) in the
   * worktree and the `expected` substring its output must contain. A
   * mismatch is reported as a configuration failure (distinct from a code
   * failure) so a host running a different toolchain version than CI never
   * prints as "your code failed lint" when the truth is a version skew.
   * Empty/omitted (default) = no check performed.
   */
  expected_tool_versions: ToolVersionCheck[];
  /**
   * When true, orchestrator autofix and file-revert commits include [skip ci]
   * so GitHub skips pull_request workflows, saving CI minutes. Defaults to
   * false: on projects with required GitHub status checks, [skip ci] prevents
   * those checks from reporting, permanently blocking the PR. Opt in only on
   * projects confirmed to have no required status checks on the base branch.
   */
  autofix_skip_ci: boolean;
  /**
   * Lockfile path(s) (relative to project root) that key the dependency-cache
   * fast-path lookup hash for the governed test lane's per-session worktree
   * bootstrap (e.g. `['package-lock.json']` for npm, `['uv.lock']` for uv).
   * Empty = dependency-cache pooling opt-out (default).
   */
  dependency_lock_paths: string[];
  /**
   * Untracked directories (relative to project root) that `bootstrap_script`
   * populates and that should be cached/restored across sessions (e.g.
   * `['node_modules']`, `['.venv']`). May list more than one entry in a
   * workspace layout. Empty = dependency-cache pooling opt-out (default).
   */
  dependency_cache_dirs: string[];
  /**
   * Project-authored command that exits zero iff the currently-materialized
   * `dependency_cache_dirs` content satisfies the current lockfile(s),
   * non-zero otherwise. Treated as the correctness gate on every cache hit —
   * a failure is treated exactly like a cache miss. The orchestrator never
   * interprets lockfile format or ecosystem itself; this command is the
   * project's own verification. Empty = no verify command (default).
   */
  dependency_verify_command: string;
  /**
   * Session-kind-keyed capability pre-grants, seeded directly into
   * `sessions.granted_capabilities` at spawn time (SessionManager.start,
   * via resolvePreGrantCapabilities/seedGrantedCapabilities) — before the
   * session's first turn, so a gate-verify/investigate/ops/groom/design/docs
   * session starts already holding the capability-shaped reads a project
   * always intends it to have, with no `session.requestCapability` round
   * trip needed. Each key is one of PRE_GRANT_SESSION_KINDS; each value is a
   * list of raw capability strings (e.g. `read:audit-log:<projectId>`).
   * Every resolved entry is still filtered through `isGrantable` before it's
   * written — this field cannot widen past the same ceiling an
   * operator-approved grant is held to. Missing/omitted = no pre-grants
   * (default).
   */
  capability_pre_grants: Partial<Record<PreGrantSessionKind, string[]>>;
  /**
   * This project's sanctioned read-only ad hoc DB query command, verbatim
   * as the capability string a dispatched session requests through
   * `session.requestCapability` (e.g. `'Bash(npx ts-node
   * packages/backend/scripts/adhoc-query.ts:*)'` for this repo, or a
   * project's own equivalent script). Read by
   * `planning/procedureAssembler.ts#renderAdHocReadCapability`, the single
   * shared source for the "no dedicated MCP read tool" DB-read paragraph
   * injected into every dispatched ops/gate-verify/investigate/deploy-step
   * session. Empty (default) = this project has not declared one; the
   * rendered paragraph falls back to a generic, project-agnostic version
   * that still routes through `session.requestCapability` rather than
   * naming a script that may not exist in this project's checkout.
   */
  ad_hoc_read_command: string;
  /**
   * The project's one declared read-only data-query command. A groom or
   * design session's capability request for exactly `Bash(<command_prefix>:*)`
   * auto-approves, and a decision.pickOne option handing a measurement to the
   * operator or implementer is refused. Undefined = none declared.
   */
  readonly_query?: { command_prefix: string };
  /**
   * Configures the PR body template's section set and per-section length
   * ceiling, consumed by PRBodyValidator (the pause-on-missing-section
   * gate), orchestrator-claudemd.ts (the template sessions are told to
   * emit), AgentSession's re-prompt, and SessionAuditor's post-session
   * check — the single source of truth all four read from instead of each
   * restating the section list as its own literal. Omitted = today's
   * default section set (DEFAULT_PR_BODY_SECTIONS) with no length ceilings.
   */
  pr_body: PrBodyConfig;
}

interface PrBodyConfig {
  /** Required PR body section headers, in order. Default: DEFAULT_PR_BODY_SECTIONS (no `## Files Changed` — opt in by listing it here). */
  sections: string[];
  /** Per-section character ceiling, keyed by section header. A section exceeding its ceiling fails validation. Default: no ceilings. */
  max_section_chars: Record<string, number>;
}

/**
 * Mirrors PRBodyValidator.ts's own DEFAULT_PR_BODY_SECTIONS literal rather
 * than importing it. This is a top-level constant evaluated at module load,
 * so importing a value from PRBodyValidator.ts here would silently break
 * for every one of the many pre-existing test files that `vi.mock` that
 * module with a partial factory (only `validatePRBody`/`buildValidationComment`)
 * — vitest's module mocking replaces the resolved module for every importer
 * in the graph, not just the test file's own import statement, so the
 * missing export would resolve to `undefined` and `[...undefined]` would
 * throw at import time, crashing the whole test file. Keep these two
 * literals in sync by hand; drift only affects this config schema's
 * fallback default, not PRBodyValidator's own validation behavior.
 */
const DEFAULT_PR_BODY_CONFIG: PrBodyConfig = {
  sections: ['## Summary', '## Notion Task', '## Automated Tests'],
  max_section_chars: {},
};

const DEFAULTS: OrchestratorConfig = {
  autofix: [],
  verify: [],
  ci_check_name: [],
  allowed_tools: [],
  bash_rules: [],
  session_rules: [],
  review_rules: [],
  bootstrap_script: '',
  required_env: [],
  required_files: [],
  test: [],
  test_timeout_sec: 300,
  slow_test_ceiling_sec: 5,
  slow_test_allow: [],
  test_max_rss_mb: 0,
  test_fail_fast: true,
  test_report_format: undefined,
  test_report_glob: '',
  test_scoped: [],
  test_targeted: [],
  test_full_run_paths: [],
  test_crash_signatures: [],
  test_environment_failure_signatures: [],
  analyze: [],
  analyze_timeout_sec: 300,
  analyze_max_rss_mb: 0,
  analyze_fail_fast: true,
  scheduled_audit: [],
  scheduled_audit_disallowed_licenses: [],
  cache_env: {},
  expected_tool_versions: [],
  autofix_skip_ci: false,
  dependency_lock_paths: [],
  dependency_cache_dirs: [],
  dependency_verify_command: '',
  capability_pre_grants: {},
  ad_hoc_read_command: '',
  pr_body: DEFAULT_PR_BODY_CONFIG,
};

function parsePrBodyConfig(raw: unknown): PrBodyConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return DEFAULT_PR_BODY_CONFIG;
  }
  const obj = raw as Record<string, unknown>;
  const sections =
    Array.isArray(obj.sections) &&
    obj.sections.every((v) => typeof v === 'string') &&
    obj.sections.length > 0
      ? (obj.sections as string[])
      : DEFAULT_PR_BODY_CONFIG.sections;
  const max_section_chars: Record<string, number> = {};
  if (
    obj.max_section_chars !== null &&
    typeof obj.max_section_chars === 'object' &&
    !Array.isArray(obj.max_section_chars)
  ) {
    for (const [key, value] of Object.entries(
      obj.max_section_chars as Record<string, unknown>,
    )) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        max_section_chars[key] = value;
      }
    }
  }
  return { sections, max_section_chars };
}

function isPreGrantSessionKind(v: string): v is PreGrantSessionKind {
  return (PRE_GRANT_SESSION_KINDS as readonly string[]).includes(v);
}

function parseCapabilityPreGrants(
  raw: unknown,
): Partial<Record<PreGrantSessionKind, string[]>> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return DEFAULTS.capability_pre_grants;
  }
  const result: Partial<Record<PreGrantSessionKind, string[]>> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isPreGrantSessionKind(key) || !Array.isArray(value)) continue;
    result[key] = value.filter((v): v is string => typeof v === 'string');
  }
  return result;
}

function parseCacheEnv(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return DEFAULTS.cache_env;
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') result[key] = value;
  }
  return result;
}

function parseExpectedToolVersions(raw: unknown): ToolVersionCheck[] {
  if (!Array.isArray(raw)) return DEFAULTS.expected_tool_versions;
  return raw.filter((v): v is ToolVersionCheck => {
    return (
      v !== null &&
      typeof v === 'object' &&
      typeof (v as Record<string, unknown>).version_command === 'string' &&
      typeof (v as Record<string, unknown>).expected === 'string'
    );
  });
}

function isValidAnalyzeEntry(v: unknown): v is AnalyzeCommand {
  if (typeof v === 'string') return true;
  if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
    const obj = v as Record<string, unknown>;
    if (typeof obj.command !== 'string') return false;
    if (
      obj.trigger_paths !== undefined &&
      !(
        Array.isArray(obj.trigger_paths) &&
        obj.trigger_paths.every((p) => typeof p === 'string')
      )
    ) {
      return false;
    }
    if (
      obj.transient_output_patterns !== undefined &&
      !(
        Array.isArray(obj.transient_output_patterns) &&
        obj.transient_output_patterns.every((p) => typeof p === 'string')
      )
    ) {
      return false;
    }
    if (obj.pre_pr !== undefined && typeof obj.pre_pr !== 'boolean') {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * Env-var-assignment prefix (`FOO=bar cmd`) and shell wrapper/builtin
 * commands (`env FOO=bar cmd`, `time cmd`, `nice cmd`, `nohup cmd`, `exec
 * cmd`) that precede the actual binary a gate command invokes without being
 * that binary themselves. Used by `extractCommandBinary` below to skip past
 * them to the token that must actually be reachable through allowed_tools.
 */
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const COMMAND_WRAPPER_TOKENS = new Set([
  'env',
  'time',
  'nice',
  'nohup',
  'exec',
]);

/**
 * Resolves a gate command string (a `verify`/`autofix`/`analyze` entry) down
 * to the leading binary it invokes — skipping any leading environment-variable
 * assignment(s) (`FOO=bar cmd`) and shell wrapper/builtin tokens (`env`,
 * `time`, `nice`, `nohup`, `exec`) so e.g. `FOO=1 env BAR=2 golangci-lint run`
 * resolves to `golangci-lint`, not `FOO=1` or `env`. Not a full shell parser —
 * good enough for the prefix shapes gate commands actually use. Returns ''
 * for an empty/whitespace-only command.
 */
function extractCommandBinary(command: string): string {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (ENV_ASSIGNMENT_RE.test(tok) || COMMAND_WRAPPER_TOKENS.has(tok)) {
      i++;
      continue;
    }
    break;
  }
  return tokens[i] ?? '';
}

/**
 * The set of binaries reachable through a list of `Bash(...)` allowed-tools
 * entries (mixed with non-Bash entries, e.g. `mcp__*`, which are ignored) —
 * the leading command word of each entry's prefix, stripped of its trailing
 * `:*` wildcard, e.g. `Bash(golangci-lint:*)` -> `golangci-lint`,
 * `Bash(git status:*)` -> `git`. Used to check gate-command binaries against
 * the union of the base allowlist and a project's own allowed_tools.
 */
function reachableBashBinaries(entries: string[]): Set<string> {
  const binaries = new Set<string>();
  for (const entry of entries) {
    if (!entry.startsWith('Bash(')) continue;
    const inner = entry.slice('Bash('.length).replace(/\)$/, '');
    const prefix = inner.replace(/:\*$/, '').trim();
    const binary = prefix.split(/\s+/, 1)[0];
    if (binary) binaries.add(binary);
  }
  return binaries;
}

/** A single `verify`/`autofix`/`analyze` command whose binary is not reachable through `allowed_tools` or the base allowlist. */
export interface GateCommandAllowedToolsFinding {
  field: string;
  command: string;
  binary: string;
}

/**
 * Formats the same message text `reconcileGateCommandsWithAllowedTools` used
 * to throw, for callers (e.g. project-level config validation) that want to
 * surface a finding as a misconfiguration error.
 */
export function formatGateCommandAllowedToolsError(
  finding: GateCommandAllowedToolsFinding,
): string {
  return (
    `[orchestrator-config] ${finding.field} command "${finding.command}" invokes ` +
    `"${finding.binary}", which is not covered by allowed_tools or the base ` +
    `allowlist. Add a matching Bash(${finding.binary}:*) entry to allowed_tools ` +
    `in .claude-orchestrator.yml.`
  );
}

/**
 * Finds every `verify`/`autofix`/`analyze` command that names a binary not
 * reachable through the union of the base `ALLOWED_TOOLS` allowlist and the
 * project's own `allowed_tools` — the gap that let a downstream project's
 * gate nudge a session to "fix" a lint failure while granting that session
 * no way to invoke the linter at all (35 approval-required results before it
 * gave up and guessed). Returns findings rather than throwing: this runs
 * against a project's config on every session spawn (see
 * `CliSessionRunner.spawn`'s `loadOrchestratorConfig` call for the test
 * deny-pattern lookup), and a worktree checked out before a gate command and
 * its allowed_tools entry landed in the same commit must still be able to
 * spawn — see the project-level config validation path for where this is
 * surfaced as an actionable misconfiguration instead.
 */
export function validateGateCommandsAgainstAllowedTools(
  cfg: OrchestratorConfig,
): GateCommandAllowedToolsFinding[] {
  const reachable = reachableBashBinaries([
    ...ALLOWED_TOOLS,
    ...cfg.allowed_tools,
  ]);
  const groups: { field: string; commands: string[] }[] = [
    { field: 'verify', commands: cfg.verify },
    { field: 'autofix', commands: cfg.autofix },
    {
      field: 'analyze',
      commands: cfg.analyze.map((c) => (typeof c === 'string' ? c : c.command)),
    },
    {
      field: 'scheduled_audit',
      commands: cfg.scheduled_audit.map((c) =>
        typeof c === 'string' ? c : c.command,
      ),
    },
  ];
  const findings: GateCommandAllowedToolsFinding[] = [];
  for (const { field, commands } of groups) {
    for (const command of commands) {
      const binary = extractCommandBinary(command);
      if (!binary || reachable.has(binary)) continue;
      findings.push({ field, command, binary });
    }
  }
  return findings;
}

function parseCodeAutoApproveConfig(
  raw: unknown,
): OrchestratorConfig['codeAutoApprove'] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const extra = (raw as Record<string, unknown>).tripwireExtra;
  if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) {
    return undefined;
  }
  const strings = (v: unknown): string[] =>
    Array.isArray(v)
      ? v.filter((s): s is string => typeof s === 'string' && s.trim() !== '')
      : [];
  const e = extra as Record<string, unknown>;
  return {
    tripwireExtra: { paths: strings(e.paths), terms: strings(e.terms) },
  };
}

function parseMigrationsConfig(raw: unknown): OrchestratorConfig['migrations'] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const { dir, filename_pattern, graph } = raw as Record<string, unknown>;
  if (typeof dir !== 'string' || dir.trim() === '') return undefined;
  if (graph !== undefined && graph !== 'alembic') {
    logger.warn(
      `[orchestrator-config] migrations.graph must be "alembic" — migration guard disabled`,
    );
    return undefined;
  }
  if (graph === undefined && typeof filename_pattern !== 'string') {
    return undefined;
  }
  if (typeof filename_pattern === 'string') {
    try {
      // eslint-disable-next-line security/detect-non-literal-regexp -- pattern comes from the project's own .claude-orchestrator.yml config, never external/user input.
      new RegExp(filename_pattern);
    } catch {
      logger.warn(
        `[orchestrator-config] migrations.filename_pattern is not a valid regex — migration guard disabled`,
      );
      return undefined;
    }
  }
  return {
    dir,
    ...(typeof filename_pattern === 'string' ? { filename_pattern } : {}),
    ...(graph === 'alembic' ? { graph } : {}),
  };
}

/**
 * Load per-project orchestrator configuration from `<projectDir>/.claude-orchestrator.yml`.
 * Falls back to empty defaults if the file does not exist or is invalid.
 * The file is read fresh on every call — no server restart needed to pick up changes.
 *
 * Never throws on a `verify`/`autofix`/`analyze` command naming a binary not
 * reachable through allowed_tools — this is called on every session spawn
 * (see `CliSessionRunner.spawn`), and a worktree checked out before a gate
 * command's allowed_tools entry landed must still be able to load config and
 * spawn. Use `validateGateCommandsAgainstAllowedTools` to surface that as a
 * misconfiguration on the project-level config path instead.
 */
function parseReadonlyQuery(
  raw: unknown,
): { command_prefix: string } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const prefix = (raw as { command_prefix?: unknown }).command_prefix;
  if (typeof prefix !== 'string' || !prefix.trim()) return undefined;
  return { command_prefix: prefix.trim() };
}

/** The project's declared read-only query prefix, or null (unresolvable project, no config, or none declared). */
export function getReadonlyQueryPrefix(projectId: string): string | null {
  try {
    const project = getProjectById(projectId);
    if (!project?.projectDir) return null;
    return (
      loadOrchestratorConfig(project.projectDir).readonly_query
        ?.command_prefix ?? null
    );
  } catch {
    return null;
  }
}

export function loadOrchestratorConfig(projectDir: string): OrchestratorConfig {
  const configPath = path.join(projectDir, '.claude-orchestrator.yml');
  if (!fs.existsSync(configPath)) {
    return { ...DEFAULTS };
  }
  let result: OrchestratorConfig;
  try {
    const raw = fs.readFileSync(configPath, 'utf-8');
    const parsed = yaml.load(raw) as Partial<OrchestratorConfig> | null;
    if (!parsed || typeof parsed !== 'object') {
      return { ...DEFAULTS };
    }
    result = {
      autofix: Array.isArray(parsed.autofix)
        ? parsed.autofix
        : DEFAULTS.autofix,
      verify: Array.isArray(parsed.verify) ? parsed.verify : DEFAULTS.verify,
      ci_check_name: Array.isArray(parsed.ci_check_name)
        ? parsed.ci_check_name
        : DEFAULTS.ci_check_name,
      allowed_tools: Array.isArray(parsed.allowed_tools)
        ? parsed.allowed_tools
        : DEFAULTS.allowed_tools,
      bash_rules: Array.isArray(parsed.bash_rules)
        ? parsed.bash_rules
        : DEFAULTS.bash_rules,
      session_rules: Array.isArray(parsed.session_rules)
        ? parsed.session_rules
        : DEFAULTS.session_rules,
      review_rules: Array.isArray(parsed.review_rules)
        ? parsed.review_rules
        : DEFAULTS.review_rules,
      bootstrap_script:
        typeof parsed.bootstrap_script === 'string'
          ? parsed.bootstrap_script
          : DEFAULTS.bootstrap_script,
      required_env: Array.isArray(parsed.required_env)
        ? (parsed.required_env as unknown[])
            .filter((v) => typeof v === 'string')
            .map((v) => v as string)
        : DEFAULTS.required_env,
      required_files: Array.isArray(parsed.required_files)
        ? (parsed.required_files as unknown[])
            .filter((v) => typeof v === 'string')
            .map((v) => v as string)
        : DEFAULTS.required_files,
      test: Array.isArray(parsed.test) ? parsed.test : DEFAULTS.test,
      test_timeout_sec:
        typeof parsed.test_timeout_sec === 'number' &&
        Number.isFinite(parsed.test_timeout_sec) &&
        parsed.test_timeout_sec > 0
          ? parsed.test_timeout_sec
          : DEFAULTS.test_timeout_sec,
      slow_test_ceiling_sec:
        typeof parsed.slow_test_ceiling_sec === 'number' &&
        Number.isFinite(parsed.slow_test_ceiling_sec) &&
        parsed.slow_test_ceiling_sec >= 0
          ? parsed.slow_test_ceiling_sec
          : DEFAULTS.slow_test_ceiling_sec,
      slow_test_allow: Array.isArray(parsed.slow_test_allow)
        ? (parsed.slow_test_allow as unknown[]).filter(
            (v): v is string => typeof v === 'string',
          )
        : DEFAULTS.slow_test_allow,
      test_max_rss_mb:
        typeof parsed.test_max_rss_mb === 'number' &&
        Number.isFinite(parsed.test_max_rss_mb) &&
        parsed.test_max_rss_mb >= 0
          ? parsed.test_max_rss_mb
          : DEFAULTS.test_max_rss_mb,
      test_fail_fast:
        typeof parsed.test_fail_fast === 'boolean'
          ? parsed.test_fail_fast
          : DEFAULTS.test_fail_fast,
      test_report_format:
        parsed.test_report_format === 'junit-xml'
          ? parsed.test_report_format
          : DEFAULTS.test_report_format,
      test_report_glob:
        typeof parsed.test_report_glob === 'string'
          ? parsed.test_report_glob
          : DEFAULTS.test_report_glob,
      test_scoped: Array.isArray(parsed.test_scoped)
        ? parsed.test_scoped
        : DEFAULTS.test_scoped,
      test_targeted: Array.isArray(parsed.test_targeted)
        ? parsed.test_targeted
        : DEFAULTS.test_targeted,
      test_full_run_paths: Array.isArray(parsed.test_full_run_paths)
        ? parsed.test_full_run_paths
        : DEFAULTS.test_full_run_paths,
      test_crash_signatures: Array.isArray(parsed.test_crash_signatures)
        ? parsed.test_crash_signatures
        : DEFAULTS.test_crash_signatures,
      test_environment_failure_signatures: Array.isArray(
        parsed.test_environment_failure_signatures,
      )
        ? parsed.test_environment_failure_signatures
        : DEFAULTS.test_environment_failure_signatures,
      analyze: Array.isArray(parsed.analyze)
        ? (parsed.analyze as unknown[]).filter(isValidAnalyzeEntry)
        : DEFAULTS.analyze,
      scheduled_audit: Array.isArray(parsed.scheduled_audit)
        ? (parsed.scheduled_audit as unknown[]).filter(isValidAnalyzeEntry)
        : DEFAULTS.scheduled_audit,
      scheduled_audit_disallowed_licenses: Array.isArray(
        parsed.scheduled_audit_disallowed_licenses,
      )
        ? (parsed.scheduled_audit_disallowed_licenses as unknown[]).filter(
            (l): l is string => typeof l === 'string',
          )
        : DEFAULTS.scheduled_audit_disallowed_licenses,
      analyze_timeout_sec:
        typeof parsed.analyze_timeout_sec === 'number' &&
        Number.isFinite(parsed.analyze_timeout_sec) &&
        parsed.analyze_timeout_sec > 0
          ? parsed.analyze_timeout_sec
          : DEFAULTS.analyze_timeout_sec,
      analyze_max_rss_mb:
        typeof parsed.analyze_max_rss_mb === 'number' &&
        Number.isFinite(parsed.analyze_max_rss_mb) &&
        parsed.analyze_max_rss_mb >= 0
          ? parsed.analyze_max_rss_mb
          : DEFAULTS.analyze_max_rss_mb,
      analyze_fail_fast:
        typeof parsed.analyze_fail_fast === 'boolean'
          ? parsed.analyze_fail_fast
          : DEFAULTS.analyze_fail_fast,
      cache_env: parseCacheEnv(parsed.cache_env),
      expected_tool_versions: parseExpectedToolVersions(
        parsed.expected_tool_versions,
      ),
      autofix_skip_ci:
        typeof parsed.autofix_skip_ci === 'boolean'
          ? parsed.autofix_skip_ci
          : DEFAULTS.autofix_skip_ci,
      dependency_lock_paths: Array.isArray(parsed.dependency_lock_paths)
        ? (parsed.dependency_lock_paths as unknown[])
            .filter((v) => typeof v === 'string')
            .map((v) => v as string)
        : DEFAULTS.dependency_lock_paths,
      dependency_cache_dirs: Array.isArray(parsed.dependency_cache_dirs)
        ? (parsed.dependency_cache_dirs as unknown[])
            .filter((v) => typeof v === 'string')
            .map((v) => v as string)
        : DEFAULTS.dependency_cache_dirs,
      dependency_verify_command:
        typeof parsed.dependency_verify_command === 'string'
          ? parsed.dependency_verify_command
          : DEFAULTS.dependency_verify_command,
      capability_pre_grants: parseCapabilityPreGrants(
        parsed.capability_pre_grants,
      ),
      ad_hoc_read_command:
        typeof parsed.ad_hoc_read_command === 'string'
          ? parsed.ad_hoc_read_command
          : DEFAULTS.ad_hoc_read_command,
      readonly_query: parseReadonlyQuery(parsed.readonly_query),
      mcp_servers:
        parsed.mcp_servers !== null &&
        typeof parsed.mcp_servers === 'object' &&
        !Array.isArray(parsed.mcp_servers)
          ? (parsed.mcp_servers as Record<string, unknown>)
          : undefined,
      pr_body: parsePrBodyConfig(parsed.pr_body),
      migrations: parseMigrationsConfig(parsed.migrations),
      codeAutoApprove: parseCodeAutoApproveConfig(parsed.codeAutoApprove),
    };
  } catch (err) {
    logger.warn(
      `[orchestrator-config] failed to parse ${configPath}: ${err} — using defaults`,
    );
    return { ...DEFAULTS };
  }
  return result;
}

/**
 * Capability strings a grant can never widen the allowlist with, regardless
 * of what an operator approved. Resolved/Done/task-intent-apply stay
 * device-authed — a session-scoped grant is not a substitute for that auth
 * boundary. No orchestrator MCP tool ever names an apply/resolve/Done
 * transition (the tool surface is staging + verdict-delivery + read-only
 * lookups only, see mcp/tools/stageProposalTools.ts,
 * mcp/tools/verdictTools.ts, and mcp/tools/architectureReadTools.ts — apply
 * lives solely on the device-authed /api/staged-intents REST surface), so
 * these patterns never need to special-case an `mcp__orchestrator__*` tool
 * name; a session may freely request a grant for any of them. Write/Edit
 * stay off ops/planning sessions entirely — file authorship is a Code task,
 * not something an operator grant can approve. Matched against the raw
 * granted-capability string.
 */
const GRANT_DENYLIST_PATTERNS = [
  /task-intent/i,
  /apply/i,
  /resolve/i,
  /done/i,
  /^Write$/i,
  /^Edit$/i,
  /^NotebookEdit$/i,
  /^MultiEdit$/i,
];

/**
 * Strips single- and double-quoted literal spans from a capability string
 * before it's tested against GRANT_DENYLIST_PATTERNS. A `Bash(...)`-shaped
 * capability's command verb sits outside any quotes; quoted spans are query
 * text / literal arguments (e.g. a `readonly-db-query.js "SELECT resolved_at
 * FROM ..."` capability) that can innocently contain "resolve"/"apply"/
 * "done"/"task-intent" as an ordinary word or column-name substring without
 * the capability itself resembling the mutating actions the denylist exists
 * to catch.
 */
function stripQuotedLiterals(capability: string): string {
  return capability.replace(/'[^']*'|"[^"]*"/g, '');
}

/**
 * Prefix for the grantable single-path filesystem-read capability: widens a
 * dispatched planning/ops session's read envelope (the `--add-dir` list
 * passed to the CLI, or the matching read-only bind mount in Docker mode —
 * see DockerSessionRunner) by exactly one absolute host path beyond its
 * per-session-type baseline (getSessionAddDirs below). Parameterized by the
 * literal path, like SESSION_RECORD_READ_PREFIX/AUDIT_LOG_READ_PREFIX below —
 * but unlike those id-parameterized prefixes, a granted path can legitimately
 * contain a denylisted substring (e.g. a directory named `.../apply-svc` or
 * `.../resolve-cache`), so `isGrantable` special-cases this prefix below
 * rather than scanning the whole capability string against
 * GRANT_DENYLIST_PATTERNS. Read-only: there is no write counterpart.
 */
const PATH_READ_PREFIX = 'read:path:';

export function isGrantable(capability: string): boolean {
  if (capability.startsWith(PATH_READ_PREFIX)) return true;
  const testable = stripQuotedLiterals(capability);
  return !GRANT_DENYLIST_PATTERNS.some((re) => re.test(testable));
}

/**
 * True when `capability` already matches GRANT_DENYLIST_PATTERNS — the
 * denylist-mining exclusion the capability-disposition-trail miner
 * (audit/capabilityDispositionMining.ts) checks before staging an
 * Investigation task for a repeated-denial pattern: a key the denylist
 * already covers needs no auto-deny candidate generated for it. The
 * logical negation of `isGrantable`, exported separately so the miner's
 * intent reads as "is this already denylisted" rather than reusing a
 * grant-time predicate for an unrelated exclusion check.
 */
export function isGrantDenylisted(capability: string): boolean {
  return !isGrantable(capability);
}

/**
 * Prefix for the one grantable own-record read capability: the
 * orchestrator's own runtime records (session_events + audit_log) for a
 * single named target session id, brokered via the `session.getRecord` MCP
 * tool (`mcp/tools/sessionRecordReadTool.ts`) — never a Bash-command prefix
 * or MCP verb, since the read reaches the orchestrator's own DB (outside a
 * dispatched session's worktree sandbox and its device-authed API) rather
 * than a tool this session's shell can already invoke. Read-only: there is
 * no write counterpart, and `isGrantable` never denies this prefix.
 */
const SESSION_RECORD_READ_PREFIX = 'read:session-record:';

/** Builds the exact capability string for reading one target session's own record. */
export function sessionRecordReadCapability(targetSessionId: string): string {
  return `${SESSION_RECORD_READ_PREFIX}${targetSessionId}`;
}

/** Extracts the target session id from a granted own-record-read capability, or null if it isn't one. */
export function parseSessionRecordReadCapability(
  capability: string,
): string | null {
  return capability.startsWith(SESSION_RECORD_READ_PREFIX)
    ? capability.slice(SESSION_RECORD_READ_PREFIX.length)
    : null;
}

/**
 * Prefix for the grantable project-scoped audit-log read capability: the
 * orchestrator's own `audit_log` table, filtered to one project id, exposed
 * via the `auditLog.query` MCP tool (see mcp/tools/auditLogReadTools.ts).
 * Mirrors SESSION_RECORD_READ_PREFIX's shape — parameterized by an id, never
 * a Bash-command prefix or bare MCP verb — but scoped to a project rather
 * than a single target session, since audit-log rows span every session and
 * human actor touching that project. Read-only: there is no write
 * counterpart, and `isGrantable` never denies this prefix.
 */
const AUDIT_LOG_READ_PREFIX = 'read:audit-log:';

/** Builds the exact capability string for querying one project's audit log. */
export function auditLogReadCapability(projectId: string): string {
  return `${AUDIT_LOG_READ_PREFIX}${projectId}`;
}

/** Extracts the target project id from a granted audit-log-read capability, or null if it isn't one. */
export function parseAuditLogReadCapability(capability: string): string | null {
  return capability.startsWith(AUDIT_LOG_READ_PREFIX)
    ? capability.slice(AUDIT_LOG_READ_PREFIX.length)
    : null;
}

/**
 * Prefix for the grantable project-scoped session-events read capability:
 * an aggregate-first read over the orchestrator's own `session_events`
 * table across every session in one project, exposed via the
 * `sessionEvents.query` MCP tool (see
 * mcp/tools/sessionEventsReadTools.ts). Mirrors AUDIT_LOG_READ_PREFIX's
 * shape and authorization rule exactly — parameterized by project id, own-
 * project auto-approves, any other project's grant parks for operator
 * approval — since session_events content is the same class of "another
 * session's attributed actions" data as audit_log, just aggregated across
 * sessions instead of read one session at a time (see
 * SESSION_RECORD_READ_PREFIX). Read-only: there is no write counterpart,
 * and `isGrantable` never denies this prefix.
 */
const SESSION_EVENTS_READ_PREFIX = 'read:session-events:';

/** Builds the exact capability string for querying one project's session_events. */
export function sessionEventsReadCapability(projectId: string): string {
  return `${SESSION_EVENTS_READ_PREFIX}${projectId}`;
}

/** Extracts the target project id from a granted session-events-read capability, or null if it isn't one. */
export function parseSessionEventsReadCapability(
  capability: string,
): string | null {
  return capability.startsWith(SESSION_EVENTS_READ_PREFIX)
    ? capability.slice(SESSION_EVENTS_READ_PREFIX.length)
    : null;
}

/** Builds the exact capability string for reading one additional absolute host path. */
export function pathReadCapability(absPath: string): string {
  return `${PATH_READ_PREFIX}${absPath}`;
}

/** Extracts the granted absolute path from a `read:path:` capability, or null if it isn't one. */
export function parsePathReadCapability(capability: string): string | null {
  return capability.startsWith(PATH_READ_PREFIX)
    ? capability.slice(PATH_READ_PREFIX.length)
    : null;
}

/**
 * Stage-time check for a `read:path:` request: the path must be absolute,
 * normalized (no `..` segment, no `.`/duplicate-separator forms), and must not
 * fall inside the per-session MCP-config directory or at/under the central
 * config's `remote-control.env` — the exposure getSessionAddDirs avoids.
 * Returns a refusal reason, or null when the path is acceptable.
 */
export function refusePathReadCapability(
  absPath: string,
  projectDir: string | undefined,
  mcpConfigDir: string,
): string | null {
  if (!path.isAbsolute(absPath)) return 'path must be absolute';
  if (absPath.split(/[\\/]/).includes('..')) {
    return 'path must not contain ".." segments';
  }
  if (path.normalize(absPath) !== absPath.replace(/(?<=.)[\\/]+$/, '')) {
    return 'path must be normalized';
  }
  const forbidden = [mcpConfigDir];
  const configDir = projectDir ? resolveConfigDir(projectDir) : null;
  if (configDir) forbidden.push(path.join(configDir, 'remote-control.env'));
  const resolved = path.resolve(absPath);
  for (const f of forbidden) {
    const rel = path.relative(path.resolve(f), resolved);
    const inside =
      rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    // A grant of an ancestor would also expose the forbidden path.
    const relUp = path.relative(resolved, path.resolve(f));
    const covers =
      relUp === '' || (!relUp.startsWith('..') && !path.isAbsolute(relUp));
    if (inside || covers) {
      return `path overlaps a protected location (${f})`;
    }
  }
  return null;
}

/**
 * Resolves a spawn's `sessionType` + `taskId` to the pre-grant session kind
 * whose `.claude-orchestrator.yml` `capability_pre_grants` entry applies —
 * mirroring how isGateVerifySession/isInvestigateSession derive their two
 * sessionType-'ops' sub-kinds from the task_id prefix. Returns null for a
 * sessionType with no pre-grant key (standard/review/split/depth_review).
 */
export function resolvePreGrantSessionKind(
  sessionType: string,
  taskId: string | null | undefined,
): PreGrantSessionKind | null {
  if (sessionType === 'ops') {
    if (isGateVerifySession(taskId)) return 'gate-verify';
    if (isInvestigateSession(taskId)) return 'investigate';
    return 'ops';
  }
  if (
    sessionType === 'groom' ||
    sessionType === 'design' ||
    sessionType === 'docs'
  ) {
    return sessionType;
  }
  return null;
}

/**
 * The resolved, `isGrantable`-filtered capability list a spawn should be
 * seeded with — see OrchestratorConfig.capability_pre_grants's doc comment
 * for the write path (SessionManager.start ->
 * db/queries.ts#seedGrantedCapabilities). Returns `[]` for a sessionType with
 * no pre-grant key, an unconfigured key, or when every configured entry is
 * denylisted.
 */
export function resolvePreGrantCapabilities(
  orchConfig: Pick<OrchestratorConfig, 'capability_pre_grants'>,
  sessionType: string,
  taskId: string | null | undefined,
): string[] {
  const kind = resolvePreGrantSessionKind(sessionType, taskId);
  if (kind === null) return [];
  const configured = orchConfig.capability_pre_grants[kind] ?? [];
  return configured.filter(isGrantable);
}

/**
 * Curated, operator-editable allowlist of sanctioned read-only capabilities
 * that `session.requestCapability` auto-approves without an operator park
 * (see stagedIntents.ts's auto-approve branch). Every entry must be an exact
 * capability string a grant can widen access with — never a Bash/mcp prefix
 * pattern, since a prefix cannot be certified read-only (sqlite3/node/python
 * can all write). Backed by the `capability_auto_approve_allowlist` runtime
 * setting (see config.ts/config/settings.ts/routes/settings.ts) — editable
 * live from the Settings UI rather than only via a source-level constant.
 * The only sanctioned capability shipped by default is the own-record reader
 * below, which is checked separately since it is parameterized by the
 * requesting session's own id rather than a fixed string.
 */
function sanctionedAutoApproveCapabilities(): readonly string[] {
  return runtimeSettings.capability_auto_approve_allowlist;
}

/**
 * True iff `capability` is exactly the sanctioned read-only capability set
 * for `requestingSessionId` — either a literal member of the
 * `capability_auto_approve_allowlist` runtime setting, the own-record-read
 * capability for the requesting session itself (never another session's; a
 * capability naming a different target session id is not a match, even
 * though it is grantable via the existing operator-approval path), or the
 * audit-log-read / session-events-read capability for the requesting
 * session's own dispatched project (`requestingProjectId` — never a
 * different project's, which parks for operator approval as usual).
 * Exact-string comparison only — never a prefix/heuristic match, so a
 * Bash(*:*) prefix or any other tool-shaped capability can never
 * auto-approve.
 *
 * The audit-log-read / session-events-read own-project auto-approve is
 * withheld from a `groom` session (`requestingSessionType`). Grooming's
 * mandate is validating a Backlog task's scope, size and dependencies from
 * the code and the board — no grooming judgement needs the orchestrator's own
 * operational record (session_events / audit_log), and that record is
 * exactly the investigation instrument a groom session should never
 * self-serve (see the worked instance this guards against: a groom session
 * auto-approved its own read:session-events grant, used it to run its target
 * Investigation to conclusion, then promoted the task to Ready). A groom
 * request for either capability now falls through to the ordinary
 * operator-park path instead. ops/design/gate-verify/investigate sessions
 * are unaffected — those flows are supposed to read the record — and the
 * own-record reader and the allowlist are untouched for every session type,
 * including groom.
 *
 * An investigate-dispatched session (`requestingTaskId` matching
 * sessionPredicates.ts#isInvestigateSession's `report-batch:` prefix) is
 * explicitly folded into the non-groom carve-out rather than left to pass it
 * incidentally by virtue of its sessionType staying 'ops' — the /investigate
 * skill's read-only-by-default posture makes this record exactly the
 * evidence an investigate session is dispatched to read (§ Evidence law:
 * "Session S did / didn't do Y" admits only its session_events transcript),
 * so this is named as a first-class case rather than relying on "not groom"
 * to cover it.
 */
export function isSanctionedAutoApproveCapability(
  capability: string,
  requestingSessionId: string,
  requestingProjectId?: string | null,
  requestingSessionType?: string | null,
  requestingTaskId?: string | null,
  readonlyQueryPrefix?: string | null,
): boolean {
  const nonGroomCarveOut =
    requestingSessionType !== 'groom' || isInvestigateSession(requestingTaskId);
  const readonlyQueryMatch =
    !!readonlyQueryPrefix &&
    (requestingSessionType === 'groom' || requestingSessionType === 'design') &&
    capability === `Bash(${readonlyQueryPrefix}:*)`;
  return (
    readonlyQueryMatch ||
    capability === sessionRecordReadCapability(requestingSessionId) ||
    (requestingProjectId != null &&
      nonGroomCarveOut &&
      (capability === auditLogReadCapability(requestingProjectId) ||
        capability === sessionEventsReadCapability(requestingProjectId))) ||
    sanctionedAutoApproveCapabilities().includes(capability)
  );
}

/**
 * Stage-time auto-approve eligibility for a write-shaped
 * `session.requestCapability` request against the requesting ops session's
 * captured declared-writes set (see readinessGate.ts's DeclaredWriteEntry,
 * SessionManager.start's declaredWrites capture, and
 * db/queries.ts#getSessionDeclaredWrites). True iff `capability` exact-matches
 * a declared entry AND that entry is not tagged Prod-Mutating — never a
 * prefix/pattern match, and a Prod-Mutating-tagged entry (including one that
 * defaulted there for lack of an unambiguous tag — see
 * classifyProdMutatingTag) never auto-approves regardless of how confidently
 * it matches. This is purely additive: it narrows which already-`isGrantable`
 * requests skip manual approval, it never widens what's grantable — callers
 * must check `isGrantable(capability)` first (see
 * stagedIntents.ts#maybeAutoApproveCapabilityRequest).
 */
export function isDeclaredWriteAutoApprove(
  capability: string,
  declaredWrites: readonly { capability: string; prodMutating: boolean }[],
): boolean {
  const match = declaredWrites.find((e) => e.capability === capability);
  return match != null && !match.prodMutating;
}

/**
 * A granted capability shaped like an actual CLI tool permission — a Bash
 * command prefix or a named MCP verb. Only these widen `--allowed-tools` at
 * spawn (see `getSessionAllowedTools` below); the own-record-read,
 * audit-log-read, and session-events-read capabilities are checked directly
 * by the `session.getRecord` / `auditLog.query` / `sessionEvents.query` MCP
 * tool handlers against `getGrantedCapabilities`, not merged into the CLI
 * tool allowlist, since they name no tool the CLI resolves.
 */
export function isToolShapedCapability(capability: string): boolean {
  if (capability.startsWith('Bash(')) {
    return isWellFormedBashCapability(capability);
  }
  return capability.startsWith('mcp__');
}

/**
 * True when `capability` is `Bash(<prefix>:*)` or `Bash(<exact command>)`: a
 * non-empty body, balanced parentheses, and the closing paren as the final
 * character. A malformed rule reaches the CLI verbatim and matches nothing.
 */
function isWellFormedBashCapability(capability: string): boolean {
  if (!capability.startsWith('Bash(') || !capability.endsWith(')')) {
    return false;
  }
  const body = capability.slice('Bash('.length, -1);
  if (body.trim() === '' || body === ':*') return false;
  let depth = 0;
  for (const ch of body) {
    if (ch === '(') depth++;
    else if (ch === ')' && --depth < 0) return false;
  }
  return depth === 0;
}

/**
 * Command names whose Bash(...) capability, once granted, lets a session
 * overwrite or delete file content on disk — the same ground a bare `Edit`/
 * `Write` request covers, just reached through a shell verb the denylist
 * (GRANT_DENYLIST_PATTERNS above) does not spell against. Not a grantability
 * check: this list feeds `bashCapabilityConfersFileMutation` only, which is
 * advisory display, never `isGrantable`.
 */
const FILE_MUTATING_BASH_COMMANDS = [
  'sed',
  'perl',
  'awk',
  'tee',
  'dd',
  'truncate',
  'cp',
  'mv',
  'rm',
  'install',
  'patch',
  'tr',
  'chmod',
  'chown',
  'ln',
  'rsync',
  'sponge',
];

/**
 * True when a requested `Bash(...)` capability confers the ability to mutate
 * file contents — the equivalence a denied `Edit`/`Write` request and a
 * differently-spelled `Bash(...)` grant can share (e.g. `Bash(sed:*)` in
 * place of a refused `Edit`). Purely advisory: it never feeds `isGrantable`
 * and never blocks a grant, it only marks the staged intent so an approving
 * operator can see that a "run this command" request is also a
 * "write to any reachable file" request. Two signals: the command name (the
 * first token inside the parens, before any `:*` prefix wildcard or literal
 * argument) is a known file-mutating command, or the capability string
 * itself embeds a shell redirect (`>`/`>>`) onto a file.
 */
export function bashCapabilityConfersFileMutation(capability: string): boolean {
  if (!capability.startsWith('Bash(')) return false;
  const inner = capability.slice('Bash('.length).replace(/\)$/, '');
  if (inner.includes('>')) return true;
  const command = inner.trim().split(/[\s:]/, 1)[0];
  return FILE_MUTATING_BASH_COMMANDS.includes(command);
}

const PRIVILEGE_ESCALATION_COMMANDS = [
  'sudo',
  'su',
  'doas',
  'pkexec',
  'runuser',
];

const MUTATING_HTTP_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];
const HTTP_CLIENT_COMMANDS = ['curl', 'wget', 'http', 'httpie'];
const DB_CLIENT_COMMANDS = ['psql', 'pg_dump', 'pg_restore'];

function bashCapabilityTokens(capability: string): string[] | null {
  if (!capability.startsWith('Bash(')) return null;
  const inner = capability.slice('Bash('.length).replace(/\)$/, '').trim();
  const tokens = inner.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  tokens[0] = tokens[0].split(':', 1)[0];
  return tokens;
}

/**
 * True when a requested `Bash(...)` capability's command escalates privilege
 * (sudo and kin). Advisory display only — never feeds `isGrantable`.
 */
export function bashCapabilityConfersPrivilegeEscalation(
  capability: string,
): boolean {
  const tokens = bashCapabilityTokens(capability);
  return !!tokens && PRIVILEGE_ESCALATION_COMMANDS.includes(tokens[0]);
}

function httpClientMutates(command: string, args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const lower = arg.toLowerCase();
    if (command === 'curl') {
      if (/^-[A-Za-z]*[dF]/.test(arg) && !arg.startsWith('--')) return true;
      if (
        lower === '--json' ||
        lower.startsWith('--json=') ||
        lower.startsWith('--data') ||
        lower === '--form' ||
        lower.startsWith('--form=') ||
        lower.startsWith('--form-string')
      ) {
        return true;
      }
    }
    if (command === 'wget') {
      if (
        lower.startsWith('--post-data') ||
        lower.startsWith('--post-file') ||
        lower.startsWith('--body-data') ||
        lower.startsWith('--body-file')
      ) {
        return true;
      }
    }
    if (command === 'http' || command === 'httpie') {
      if (['--form', '-f', '--json', '-j'].includes(lower)) return true;
      if (MUTATING_HTTP_METHODS.includes(arg.toUpperCase())) return true;
    }
    let method: string | undefined;
    if (lower === '-x' || lower === '--request' || lower === '--method') {
      method = args[i + 1];
    } else if (lower.startsWith('--request=')) {
      method = arg.slice('--request='.length);
    } else if (lower.startsWith('--method=')) {
      method = arg.slice('--method='.length);
    } else if (command === 'curl' && arg.startsWith('-X') && arg.length > 2) {
      method = arg.slice(2);
    }
    if (
      method &&
      MUTATING_HTTP_METHODS.includes(method.replace(/['"]/g, '').toUpperCase())
    ) {
      return true;
    }
  }
  return false;
}

function dbClientNamesRemote(args: string[]): boolean {
  return args.some(
    (arg) =>
      /^-[hp]/.test(arg) ||
      /^--(host|port)(=|$)/.test(arg) ||
      /^postgres(ql)?:\/\//.test(arg),
  );
}

/**
 * True when a requested `Bash(...)` capability mutates something over the
 * network: an HTTP client with a mutating method or body flag, or a Postgres
 * client naming a host or port. Advisory display only — never feeds
 * `isGrantable`.
 */
export function bashCapabilityConfersNetworkMutation(
  capability: string,
): boolean {
  const tokens = bashCapabilityTokens(capability);
  if (!tokens) return false;
  const [command, ...args] = tokens;
  if (HTTP_CLIENT_COMMANDS.includes(command)) {
    return httpClientMutates(command, args);
  }
  if (DB_CLIENT_COMMANDS.includes(command)) return dbClientNamesRemote(args);
  return false;
}

/**
 * The full allowlist a spawned session is granted. For code/review sessions
 * this is the base ALLOWED_TOOLS plus the per-project extras from
 * .claude-orchestrator.yml. Planning sessions (groom/design) get a dedicated,
 * stage-only/read-only tool set instead — per-project extras are never merged
 * in, since those may include mutating commands. ops sessions get a similar
 * stage-only/read-only base, but DO merge in the per-project extras from
 * .claude-orchestrator.yml — that's where a project's audited live-data read
 * surface (analyst MCP read verbs, read-only DB role, alarm/operational read
 * endpoints) is declared, and none of it is prod-mutating. This is the exact
 * array passed as `allowedTools` at spawn (see AgentSession) — extracted so
 * tests can assert on the merged result rather than just the base const.
 *
 * `granted` is the session's durable, operator-approved capability set (see
 * getGrantedCapabilities/addGrantedCapability in db/queries.ts) — composed
 * into every (re)spawn's allowlist as base ∪ granted, deduplicated. A grant
 * matching GRANT_DENYLIST_PATTERNS is dropped rather than merged in: the
 * mechanism widens tool access, never the resolved/apply/Done boundary.
 *
 * `taskSource` gates NOTION_READ_MCP_TOOLS into a planning session's
 * allow-list: only a Notion-task-source project's groom/design/ops sessions
 * get those entries, matching the notion MCP server only being registered
 * for Notion-sourced projects in SessionManager.ts#writeMcpConfig. A
 * Jira/GitHub/YAML project gets no Notion entries — granting them here
 * without the server being registered would be permissions for tools that
 * are structurally absent, the exact bug this gating fixes.
 *
 * `docsSourceDomains` is a docs session's per-dispatch WebFetch allowlist,
 * derived from the Docs task's declared Source domains (see the Docs
 * task-body convention). Only merged in for sessionType 'docs' — every other
 * session type ignores it. Never widens to an open WebFetch/WebSearch: an
 * empty/omitted list grants no WebFetch at all.
 *
 * `taskId` distinguishes an investigate-dispatched session from a plain ops
 * session: both spawn with sessionType 'ops' (see
 * sessionPredicates.ts#isInvestigateSession — no dedicated SessionType
 * literal exists for investigate), so the narrower INVESTIGATE_ALLOWED_TOOLS
 * envelope can only be selected by inspecting `taskId`'s `report-batch:`
 * prefix, ahead of the generic 'ops' branch below. Omitted (or a non-'ops'
 * sessionType) has no effect.
 */
export function getSessionAllowedTools(
  sessionType: string,
  orchConfig: Pick<OrchestratorConfig, 'allowed_tools'>,
  granted: string[] = [],
  taskSource?: 'notion' | 'yaml' | 'jira' | 'github',
  docsSourceDomains: string[] = [],
  taskId?: string | null,
): string[] {
  const grantable = granted.filter(isGrantable).filter(isToolShapedCapability);
  const notionExtras = taskSource === 'notion' ? NOTION_READ_MCP_TOOLS : [];
  const base =
    sessionType === 'groom'
      ? [...GROOM_ALLOWED_TOOLS, ...notionExtras]
      : sessionType === 'design'
        ? [...DESIGN_ALLOWED_TOOLS, ...notionExtras]
        : sessionType === 'ops' && isInvestigateSession(taskId)
          ? [
              ...INVESTIGATE_ALLOWED_TOOLS,
              ...notionExtras,
              ...orchConfig.allowed_tools,
            ]
          : sessionType === 'ops'
            ? [
                ...OPS_ALLOWED_TOOLS,
                ...notionExtras,
                ...orchConfig.allowed_tools,
              ]
            : sessionType === 'docs'
              ? [
                  ...DOCS_ALLOWED_TOOLS,
                  ...notionExtras,
                  ...docsWebFetchTools(docsSourceDomains),
                ]
              : sessionType === 'depth_review'
                ? [...DEPTH_REVIEW_ALLOWED_TOOLS, ...notionExtras]
                : [...ALLOWED_TOOLS, ...orchConfig.allowed_tools];
  return [...new Set([...base, ...grantable])];
}

/**
 * A test-runner ecosystem: `detect` identifies whether any configured test
 * command belongs to it (by its invoking package manager / interpreter),
 * `wrappers` are the ways that ecosystem's coarse `ALLOWED_TOOLS` entries
 * (`Bash(npm:*)`/`Bash(npx:*)`/`Bash(node:*)`, plus interpreters a project
 * may add via its own `allowed_tools`) let a runner be invoked directly, and
 * `runners` are that ecosystem's common test-runner CLI names. Only
 * wrappers that ride on a prefix already coarse-allowed (or plausibly
 * project-added, for the Python case) are listed — e.g. `yarn`/`pnpm` are
 * omitted since neither appears in `ALLOWED_TOOLS`, so a bare `Bash(yarn:*)`
 * call is already blocked by the allow-list, not by this deny layer.
 */
interface TestRunnerEcosystem {
  detect: RegExp;
  wrappers: string[];
  runners: string[];
}

const TEST_RUNNER_ECOSYSTEMS: TestRunnerEcosystem[] = [
  {
    detect: /^(npm|npx|node)\b/,
    wrappers: ['npx', 'npm exec'],
    runners: ['vitest', 'jest', 'mocha', 'ava', 'tap', 'jasmine'],
  },
  {
    detect: /^(uv|python3?|poetry|pytest)\b/,
    wrappers: ['uv run', 'python -m', 'python3 -m', 'poetry run'],
    runners: ['pytest'],
  },
];

/**
 * Argument-level SDK `permissions.deny` rules for a code session, derived
 * from the project's configured `test:` commands (OrchestratorConfig.test —
 * the same list test.request/testRequestLane.ts runs as the authoritative
 * test gate). A code session must not be able to run the project's tests
 * directly (see the "Flaky / Transient CI or F2 Gate Failures" section of
 * orchestrator-claudemd.ts, which routes it through test.request instead) —
 * this is what actually enforces that at the tool layer, rather than relying
 * on the injected instructions alone.
 *
 * Two layers of deny rule are generated:
 *
 * 1. Exact: each configured command becomes a `Bash(<command>:*)` prefix
 *    rule so trailing args (`-- --run`, extra flags) are still caught.
 * 2. Runner: a configured command like `npm run test -w packages/frontend`
 *    only denies that literal invocation, leaving the underlying test
 *    runner (vitest, resolved via the workspace's `package.json`, not
 *    visible here) reachable directly through the same coarse `npx`/`node`
 *    allow entries — `npx vitest run` runs the exact same suite without
 *    matching rule 1. TEST_RUNNER_ECOSYSTEMS closes that gap: once any
 *    configured command identifies a project as using an ecosystem (npm or
 *    Python), every common test-runner CLI in that ecosystem is denied
 *    across the wrapper forms (`npx <runner>`, `uv run <runner>`, bare
 *    `<runner>`, ...) that ride on already-allowed prefixes.
 *
 * Deliberately leaves the coarse `Bash(npm:*)`/`Bash(npx:*)`/`Bash(node:*)`/
 * `Bash(tsc:*)` allow entries in ALLOWED_TOOLS untouched — only the
 * specific runner binaries are denied, not the package managers themselves,
 * so install/build/typecheck commands keep working. Only meaningful for
 * `sessionType === 'standard'` (see isCodeSession) — callers should gate on
 * that before calling this with a non-empty list.
 */
export function getTestCommandDenyPatterns(testCommands: string[]): string[] {
  const trimmed = testCommands.map((cmd) => cmd.trim()).filter(Boolean);
  const exact = trimmed.map((cmd) => `Bash(${cmd}:*)`);

  const runnerPatterns: string[] = [];
  for (const eco of TEST_RUNNER_ECOSYSTEMS) {
    if (!trimmed.some((cmd) => eco.detect.test(cmd))) continue;
    for (const runner of eco.runners) {
      runnerPatterns.push(`Bash(${runner}:*)`);
      for (const wrapper of eco.wrappers) {
        runnerPatterns.push(`Bash(${wrapper} ${runner}:*)`);
      }
    }
  }

  return [...new Set([...exact, ...runnerPatterns])];
}

/** Test-script invocations denied for every project, independent of its test: list. */
const DEFAULT_TEST_SCRIPT_PREFIXES = [
  'npm test',
  'npm t',
  'npm run test',
  'npm run-script test',
  'yarn test',
  'pnpm test',
  'pnpm run test',
];

/**
 * True when `capability` is a Bash(...) capability whose command starts (on a
 * word boundary) with a test invocation: the project's configured test:
 * commands, any runner in ANY TEST_RUNNER_ECOSYSTEMS ecosystem with its
 * wrappers (not only ecosystems detected from test:), or a
 * DEFAULT_TEST_SCRIPT_PREFIXES entry.
 */
export function isTestRunnerCapability(
  capability: string,
  testCommands: string[],
): boolean {
  const m = /^Bash\((.*)\)$/s.exec(capability.trim());
  if (!m) return false;
  const command = m[1].replace(/:\*$/, '').trim().replace(/\s+/g, ' ');
  if (!command) return false;

  const prefixes = new Set<string>(DEFAULT_TEST_SCRIPT_PREFIXES);
  for (const eco of TEST_RUNNER_ECOSYSTEMS) {
    for (const runner of eco.runners) {
      prefixes.add(runner);
      for (const wrapper of eco.wrappers) prefixes.add(`${wrapper} ${runner}`);
    }
  }
  for (const p of getTestCommandDenyPatterns(testCommands)) {
    const inner = /^Bash\((.*)\)$/s.exec(p)?.[1];
    if (inner) {
      prefixes.add(inner.replace(/:\*$/, '').trim().replace(/\s+/g, ' '));
    }
  }
  for (const prefix of prefixes) {
    if (command === prefix || command.startsWith(prefix + ' ')) return true;
  }
  return false;
}

/**
 * Per-session-type baseline for the filesystem read envelope beyond a
 * dispatched session's own worktree — the `--add-dir` list passed to the CLI
 * (Docker mode: the matching set of read-only bind mounts on the `docker
 * run` invocation, since `--add-dir` inside the container only reaches
 * already-mounted paths — see DockerSessionRunner), unioned with any granted
 * `read:path:` capability (see PATH_READ_PREFIX above). Replaces the former
 * unconditional `--add-dir /` lift for every `isPlanningSession` type
 * (groom/design/ops/split/docs — and gate-verify, which dispatches as
 * sessionType 'ops'): every dispatched session ran as the same OS user, so
 * that blanket lift gave direct OS-level read access to every other
 * colocated project's secrets and to other sessions' scoped `.mcp.json`
 * credential files.
 *
 * The baseline is the central config tree's shared doc subpaths only — never
 * the config directory wholesale, since `remote-control.env`, `hooks/`, and
 * `systemd/` are credential-shaped siblings of `procedures.md`/
 * `task-writing.md` in that same tree. `projectDir` is the project checkout
 * root (== SessionRunnerOptions.worktreePath for a planning session, which
 * has no worktree of its own) — used both to resolve the central config tree
 * (resolveConfigDir) and, via its basename, as the per-project key under
 * `config/projects/<key>/`. A non-planning session type (standard/review)
 * gets no baseline at all — it stays confined to its worktree, same as
 * before this function existed.
 */
export function getSessionAddDirs(
  sessionType: string,
  granted: string[],
  projectDir: string,
): string[] {
  const baseline: string[] = [];
  if (isPlanningSession(sessionType)) {
    const configDir = resolveConfigDir(projectDir);
    if (configDir) {
      baseline.push(
        path.join(configDir, 'procedures.md'),
        path.join(configDir, 'task-writing.md'),
        path.join(configDir, 'README.md'),
        path.join(configDir, 'guidelines-baseline.json'),
      );
      const projectConfigDir = path.join(
        configDir,
        'projects',
        path.basename(projectDir),
      );
      baseline.push(
        path.join(projectConfigDir, 'context.md'),
        path.join(projectConfigDir, 'investigation-guide.md'),
        path.join(projectConfigDir, 'grooming.json'),
      );
    }
  }
  const grantedPaths = granted
    .map(parsePathReadCapability)
    .filter((p): p is string => p !== null);
  return [...new Set([...baseline, ...grantedPaths])];
}
