# Orchestrator — Universal Procedures (TEMPLATE)

> **This is a template.** Copy it to your central config tree as `procedures.md`
> (the deploy script seeds it there if absent — see `config-template/README.md`),
> then fill in the **Project index** below. Everything else is project-agnostic and
> can be kept as-is.
>
> **What this file is.** The single, project-agnostic procedure + workflow rulebook
> for every project the orchestrator manages. A **SessionStart hook**
> (`config/hooks/load-procedures.mjs`, registered in `~/.claude/settings.json`) directs
> every projects-root session to `Read` this file at session start — the human-driven
> Remote Control server only, never automated/worktree sessions. (The hook injects a
> short pointer rather than the file body, which is too large for the SessionStart
> context cap.) It contains only what reads **identically for every project** — the
> universal "bucket-1" rules.
>
> Anything project-specific lives in one of two other homes (see below). **Do not**
> put project-specific values here.

---

## Config has three homes

| Home                                            | Holds                                                                                                                     | Loaded                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| **`config/procedures.md`** (this file)          | Universal workflow + procedure rules                                                                                      | SessionStart hook (projects-root sessions)                           |
| **`<repo>/.claude-orchestrator.yml`** (in-repo) | Per-project toolchain: verify/build/test commands, packages                                                               | Orchestrator reads it per session                                    |
| **`config/projects/<dir>/context.md`**          | Per-project context: task-source URLs, active milestone, board IDs, stack, deploy + debug-restart specifics, PR mechanism | **On demand** — you `Read` it when you start working on that project |

There is intentionally **no in-repo `CLAUDE.md`** and **no `.claude/local-context.md`**.
Project context is delivered centrally (this tree), never from inside the repo. A repo
having no `CLAUDE.md` is expected and safe — the orchestrator's `ContextBuilder` reads
a project `CLAUDE.md` only if one exists.

---

## Project index

> **Fill this in per deployment.** One row per managed repo; `Config dir` is the repo
> basename (and the directory under `config/projects/`). To work on a project, **first
> `Read config/projects/<dir>/context.md`** — it carries that project's task-source
> entry point and per-project specifics. Then follow the session flow below.

| Project          | Config dir   | One-liner                                |
| ---------------- | ------------ | ---------------------------------------- |
| _<Project name>_ | `<repo-dir>` | _<one-line description: stack, purpose>_ |

> To work on `<X>`: `Read config/projects/<X>/context.md` first, then proceed.

---

## Session flow — every session, in order

1. **Identify the project and load its context.** `Read config/projects/<dir>/context.md`.
2. **Fetch the project's master context page** named in that `context.md`. It holds the
   master context, session instructions, active task board link, and file index.
   **If the fetch fails: stop and tell the human. Do not proceed.**
3. **Fetch the active task board** (linked from the master context page). Filter to
   `In Progress` or `Ready`. Work only on the task you have been assigned.
4. **Fetch child pages only when the task needs them** (Product/Game Design, Technical
   Architecture, Coding Guidelines, Dev Setup) — URLs are in the project's `context.md`
   or the master context page. Don't pre-fetch.

> If the session is **orchestrator-launched** (automated), bootstrap is handled by the
> backend — these steps are injected for you; follow the task you were dispatched.

---

## Repeated / duplicate command invocations

A remote-control session may receive the **same slash-command twice** — e.g. a second
`/design` arrives after batch 1 was already sent. This is a transport-level artifact of how
`claude remote-control` forwards input, **not** a new request. **A duplicate invocation of a
command already running this session is a no-op:** do not restart it, re-run its loader, or
re-present work already shown — acknowledge that it's already in progress and continue from the
current state. Treat a repeated invocation as real **only** if its arguments differ (e.g. a
different milestone) or the prior run has already finished.

---

## Rules

|                                         |                                                                                                                                                                                                                                                                                   |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Source of truth**                     | The task source (Notion / GitHub / Jira / YAML) for architectural rules, design decisions, and task definitions — never infer these from code or git history. (Per-project carve-outs for code-authoritative detail, where they exist, are noted in that project's `context.md`.) |
| **Scope**                               | One task per session. No scope creep.                                                                                                                                                                                                                                             |
| **Branch naming**                       | `feature/<task-name>` from `dev`                                                                                                                                                                                                                                                  |
| **Commit to `dev` or `main` directly?** | Never                                                                                                                                                                                                                                                                             |
| **When done**                           | Open draft PR → mark task `In Review` → stop. Human merges and marks `Done`.                                                                                                                                                                                                      |
| **Pre-PR gate**                         | 1. Rebase/merge `dev` → resolve conflicts. 2. Run the project's verify command (from its `.claude-orchestrator.yml` / `context.md`). Formatting/linting that the orchestrator autofixes after PR open is not a session gate step.                                                 |
| **Session Log / File Index updates**    | Never (orchestrator-managed) unless a project's `context.md` says otherwise.                                                                                                                                                                                                      |

---

## Git isolation — critical

**All git commands must run inside the worktree directory (`cwd` = worktree path).**
Never use `--work-tree`, `--git-dir`, or any absolute-path flag that points **outside**
your worktree. Never run `git checkout`, `git switch`, or `git reset` targeting a branch
that lives in the **main** repository directory. The backend records the main repo's
branch before each session and will warn (and restore) if it drifts — but preventing
drift is your responsibility.

> `git -C <path>` is acceptable **only** when `<path>` is your own worktree. Never point
> `git -C` at the main checkout or another repo. In a normal session you are already in
> the worktree, so just run `git ...` directly.

---

## Shell hygiene — all sessions (incl. interactive / Remote Control)

The Bash formatting rules under § Tool permissions are written for orchestrator-launched
sessions, but their **git/shell discipline applies to *every* session**, including this
interactive Remote Control one. Interactive sessions still hit approval prompts and the
built-in git-hook-safety guard when they ignore it.

- **Never chain `cd <path> && git …`.** The `cd`-before-`git` shape trips a built-in safety
  prompt ("changes directory before running git, which can execute untrusted hooks from the
  target directory") **even when `Bash(cd:*)` is allow-listed** — allow-listing cannot
  suppress it. Use **`git -C <path> …`** instead (read-only inspection of any repo is fine;
  the managed-repo *write* prohibitions above still hold).
- **One command per Bash call.** Don't chain with `&&` / `;` — the permission matcher keys on
  the first token, so the rest of a chained command can silently fail to match and prompt.
- **Avoid pipes with write commands**, and don't write files via shell redirects — use the
  `Read`/`Write`/`Edit` tools. Pipes are fine for read-only inspection.

> Rationale: most recurring approval prompts in interactive sessions are self-inflicted by
> `cd … && git … | …` one-liners. `git -C` + one-command-per-call removes them.

---

## The harness permission boundary — escalation order (all session types)

The harness can block an action (a systemd write, a wrapped-marker `POST`, a `group-commit`)
that the session's task legitimately needs. When a command or surface is blocked, escalate in
exactly this order, and do not skip a step:

1. **Try the action under the generic approval already given.** A block is not final until the
   action has actually been attempted that way.
2. **If it is blocked, explain exactly what was blocked** — which command or surface, and the
   classifier's stated reason — **and ask the operator for explicit approval of that action.**
3. **If it is still blocked after explicit approval, ask for an approval-mode change.**

**Never** open with "ask the operator to change the session's permission mode or add a
permission rule" as the first escalation. The operator has no such mechanism to hand; asking
for it costs a round-trip and reads as a hallucination. A block on the final mutating step
is expected in some sessions (see the `/gate` skill) — stage the handoff, then follow the order
above.

---

## Asking the human — plain text only, never the AskUserQuestion tool

The **`AskUserQuestion` tool is disabled** in this environment (a PreToolUse hook denies
every call). **Do not reach for it** — not to scope a task, not to offer options, not to
confirm before a risky step. A blocked call is a wasted round-trip, not a fallback.

When you need the human to decide something, **ask in plain prose in your normal reply**:
state the decision, lay out the options (letter or bullet them if there are several), give
a recommendation, and let the human answer however they like. This applies to **every**
session type, including the structured skills (`/groom`, `/design`, etc.) whose own
instructions may still mention presenting choices — present them as text.

Two more PreToolUse hooks withhold capabilities the same way: **`skill-invocation-gate.mjs`**
denies any `Skill` call unless the operator's latest message invoked that slash command, and
**`deploy-launch-gate.mjs`** denies any Bash command hitting `/api/deploy/launch` unless the
operator invoked `/deploy` or asked for a deploy in plain words. Do the work directly. When a gate
refuses, say what is needed ("a deploy is needed", "this needs a grooming session") and stop; never
tell the operator to run a skill or slash command. When the operator asks for a deploy in words, the
session runs it. Before promising an unattended action, confirm you can perform it (hooks, gates,
permissions) and raise any blocker while the operator is present.

---

## Don't propose wrapping, pausing, or "a good stopping point"

**Never proactively suggest ending, pausing, or wrapping the session** — no *"want me to wrap
up?"*, *"this is a good stopping point"*, *"should we stop here?"*, *"let's stop here"*, or any
variant. It is unhelpful meta-commentary: the human decides when to stop, and will say so (or run
`/wrap`) when they want to.

When you finish a piece of work, **just report what you did and stop** — plainly, without an
exit-poll or an editorial about whether now is a good time to pause. If genuine next steps exist,
name them as options to pick up; do **not** frame them as a reason to end. Don't ask permission to
stop, don't announce a stopping point, and don't suggest `/wrap` — wait for the human to raise it.

---

## Hard rule — a managed session's git / PR / worktree is out of bounds

> Applies to **every investigation / remote-control / operator session** working *on or
> against* the Orchestrator (or any project it manages). This is separate from the worktree
> git-isolation rule above: there you are a coding session inside your own worktree; here you
> are observing **other** sessions' territory from the outside.

The branches, commits, worktrees, and pull requests of the Orchestrator's managed
coding/review sessions are **never yours to change** — they belong exclusively to the session
that owns them. Investigation is **read-only** over that state: observe, diagnose, report.

**Never — under any circumstances, not to "help", not to finish obviously-complete work, not
to unstick a session, not even after a read-only check seems to make it safe:**

- `git push`, `gh pr create` / `gh pr merge`, or create / update / merge / close any managed PR;
- commit, amend, reset, rebase, `checkout` / `switch`, stash, or edit files inside a session
  worktree (`…/.claude/worktrees/…`);
- hand-edit or "repair" a managed repo's git metadata (`.git/config`, refs, index, `HEAD`);
- hand-mutate Orchestrator state (DB rows, pause flags, branches) to force a PR or session to
  a different outcome.

**Carve-out — the milestone-close release.** The `git push` / managed-PR bullet above does not
cover `/milestone-wrap`'s own automated wrap playbook merging the base branch into `main`
(`--no-ff`), cutting the `v<x.y.0>` tag, and creating the GitHub release. That release is the
wrap playbook's own sanctioned, operator-authorized action — not a session reaching into
another session's territory — and is permitted only when **all** of: (i) it is run by
`/milestone-wrap`'s own playbook, never improvised by hand in an unrelated session; (ii) the
operator has named/confirmed the action in that session (the playbook's own confirm-gate steps
already require this); and (iii) it runs from a throwaway clone exactly as the playbook does —
never from the project checkout, never a fast-forward, never anything but `origin/<base>` into
`main`. Everything else in the list above remains an absolute never. There is no version-bump
PR in this flow — `pyproject.toml` / `package.json` version bumps are not a wrap precondition.

These actions can be **catastrophic and irreversible** — corrupting branches, silently losing
committed work, or breaking every future resume of a worktree — in ways you cannot foresee from
the outside. Deliver fixes **only** as code changes to the Orchestrator's own source through the
normal task → PR flow, or surface them to the human. Orchestrator-native, explicitly
human-authorized API actions (e.g. triggering a review via its own endpoint) are the human's
call to make, never yours to initiate. **Do not even propose** doing any of the above.

---

## Task lifecycle — end-to-end, every session

1. **Move task to `In Progress`** in the task source as soon as you begin work.
2. **Create a feature branch from `dev`** — `feature/<task-name>` — inside the worktree
   (`git switch -c feature/<name> dev`).
3. **Implement the task** per the acceptance criteria on the task page.
4. **Pass the pre-PR gate** (rebase onto `dev`, run the project's verify command).
5. **Open a draft PR targeting `dev`** — use the required body template below.
6. **Move task to `In Review`** in the task source.
7. **Stop.** Never merge your own PR. Never move the task to `Done`. Wait for the human.

> ⚠️ Steps 6 and 7 are hard stops. The human merges the PR and marks the task Done.
> Appending to the Session Log and updating the Master File Index are the human's job.

### Status values

| Status | Meaning |
| --- | --- |
| `🔲 Backlog` | Defined, not yet validated. Default for every new task. |
| `🗂️ Ready` | Scoped, reviewed, ready to pick up. For 💻 Code this is what auto-dispatches it. |
| `🔄 In Progress` | Actively being worked. |
| `👀 In Review` | PR open (Code) / changes proposed (Design), awaiting the human. |
| `✅ Done` | Merged + verified (Code) / pages locked (Design). |
| `⏭️ Deferred` | Scope superseded by another task. Treated like Done **only as a `/groom` + `/design` target** (they skip it). **Not** for auto-dispatch: a ⏭️ Deferred task in another task's `Depends On` **blocks** it — only ✅ Done satisfies a dependency (see § Task types). |
| `🚫 Blocked` | Rare. Set by the **orchestrator** when a task can't be implemented as-is; the blocker is documented in Notes. Not a grooming target — which is why the machine `status_vocab` in `grooming.json` omits it (grooming and auto-dispatch never set it). |

---

## PR format

- **Title:** `feat: <exact task name>` — no scope prefix beyond `feat:`, no milestone tag.
- **How to open it:** `gh pr create --draft --base dev --body-file <file>`. **If `gh` is not
  on PATH** for this project (some hosts don't ship it), use the `mcp__github__create_pull_request`
  MCP tool with `draft: true`, `base: "dev"`, and the full body as `body`. The project's
  `context.md` notes which mechanism that repo uses.
- **Body:** must use the exact template below — no omissions, no reordering.

### Required PR body template

```markdown
## Summary

<1-3 sentences: what changed and why>

## Task

<link to the task page>

## Automated Tests

<list tests added/modified, or "No test changes">
```

`## Files Changed` is **not** part of the default template — it duplicates GitHub's own
Files-changed tab. A project that wants it anyway (or wants a different section set or
shorter body entirely) declares its own list in that project's `.claude-orchestrator.yml`:

```yaml
pr_body:
  sections:
    - "## Summary"
    - "## Task"
    - "## Automated Tests"
    - "## Files Changed"       # opt-in, not default
  max_section_chars:
    "## Summary": 600          # optional per-section length ceiling
```

PRBodyValidator, the session's rendered CLAUDE.md, and the post-session audit all read
this same config — there's no other place a project needs to restate its PR body shape.
Omitting `pr_body` entirely keeps the default three-section template shown above.

---

## Tool permissions (orchestrator-launched sessions)

Dashboard-launched sessions spawn `claude --print` with `--permission-mode acceptEdits`.
This governs what the CLI auto-accepts/denies. **There is no mid-session approval
mechanism** — `claude --print` does not support interactive permission prompts.

**The model:** `acceptEdits` auto-approves read-only Bash (`git status`, `ls`, …) and
in-project `Edit`/`Write`. **Write** Bash commands (`git commit`, dependency installs, …)
require explicit `--allowed-tools` entries. `Bash(prefix:*)` matches **only the first
token** of the command, so compound commands are silently denied even when each prefix is
individually allowed. Unmatched Bash is denied silently (no prompt, no error — just a
`permission_denials` entry in the `result` event).

### Bash command formatting rules (MUST follow)

**Rule 1 — One command per Bash call.** Never chain with `&&` or `;`. A chained command's
prefix is the first token (often `cd`), so the rest can't be authorized. Split into
separate Bash calls.

**Rule 2 — Never prefix with `cd <path> &&`.** You are already in the worktree — run the
command directly. If a tool genuinely needs a path, use its own path flag pointing at the
worktree (`git -C <worktree>`, `npm --prefix <worktree>`, `uv --project <worktree>`), never
a `cd`.

**Rule 3 — Invoke project tools through their wrapper, never bare.** Use the project's
documented invocation (e.g. `npx tsc`, `uv run pytest`, `dotnet build`) — see the project's
`context.md` / `.claude-orchestrator.yml`. Bare tool names (`tsc`, `ruff`, `pytest`) are
not guaranteed on PATH.

**Rule 4 — Avoid pipes (`|`) with write commands.** Pipes can interfere with prefix
matching. Keep write commands simple; let the Bash tool handle output truncation.

**Rule 5 — Don't write files via shell redirects.** No `cat >`, `printf >`, `echo >`, or
heredoc subshells (incl. `git commit -m "$(cat <<'EOF' …)"`). Use the `Write` tool for file
creation; for multiline commit messages use `git commit -F <file>` after writing the file.
Never write outside the worktree (`/tmp/`, other repos).

### Adding a new Bash prefix

To allow a new command prefix, add `Bash(<command>:*)` to the `--allowed-tools` array in
the backend (`AgentSession.ts`). Only add commands safe for automated use.
**Never add:** `rm`, `sudo`, `curl`, `wget`, `docker`, `ssh`, `kill`.

Sanctioned host wrappers are not ssh. A project may grant a host-installed wrapper (e.g.
pm-host, pm-ro-query) whose remote side is a forced-command allowlist on a dedicated
least-privilege account, and whose local side fixes every SSH option (-F /dev/null,
BatchMode=yes, no caller-supplied options). Grant the wrapper's name, never ssh itself — a
raw Bash(ssh <host>:\*) grant admits -o ProxyCommand=…, i.e. arbitrary local execution. The
allowlist, not the grant, is the security boundary; widen it on the remote host, not here.

---

## Task-source access — scripts first, MCP for the rest

For anything that **reads or enumerates** a task database (task boards, lookup tables,
anything tabular), use the REST scripts in `~/.claude/scripts/`. They paginate fully and
never truncate. An MCP search tool typically caps results and silently drops the rest —
never use it for full board enumeration.

Use the task-source MCP only for what the scripts don't cover:

- fetch one page's full content;
- update a page's properties/content;
- create pages.

> **Editing page bodies via MCP.** When the task-source MCP does targeted search/replace on
> a page body, the match string must be the task source's **own serialization**, which can
> differ from a markdown export (bare domains may be auto-linkified, inline code keeps its
> backticks, and table rows may not match on their pipe-text). Anchor edits on plain prose or
> a heading (stable), not table rows; when a match fails, re-fetch the page and copy the exact
> serialized text. Prefer a targeted search/replace over a whole-body replace for small edits.

> **Don't put a literal shell-command line in a page body written via MCP.** A body containing
> an executable command line (e.g. `<interpreter> -m <pkg> <sub> --flag value`) can be blocked
> by an upstream WAF as a command-injection pattern — the create/update call then fails with an
> opaque HTML error rather than a validation error. Describe the CLI prosaically instead (module
> path + subcommand in backticks). Raw SQL, DDL, and code snippets are fine — it is specifically
> the bare command-line shape that trips it; phrase any command prosaically, backticking the
> verb/unit tokens rather than writing a full command line.

The task-source API key (e.g. `NOTION_API_KEY`) lives in the dashboard backend `.env`. The
same key works across this user's projects — pass it via `--env` (path recorded in each
project's `grooming.json` / `context.md`).

```bash
# Enumerate a board / database
node ~/.claude/scripts/notion-query.mjs <database-id> --env <path-to>/.env [--no-done] [--status "Ready"] [--json]

# Move pages between databases (API can't reparent; this copies + archives)
node ~/.claude/scripts/notion-move-tasks.mjs --target <db-id> --tasks <id1,id2> --env <path-to>/.env [--dry-run] [--no-archive] [--status "Backlog"]
```

> **Dependency-field convention.** The `Depends On` property on task boards is a **Rich
> Text** field holding pipe-delimited page IDs (`id1|id2|id3`). To update deps, write the
> full pipe-delimited string. Never use a relation for `Depends On` — the MCP cannot
> write multi-value relations.

> **Archiving a page.** The MCP may not be able to archive/delete a page. When it can't,
> archive via the task-source REST API directly (a `PATCH` setting `archived: true`), using
> the same API key from the backend `.env`.

---

## Debug session mode

**Trigger phrase:** _"Let's launch a debug session for testing task [name/link]."_

1. **Fetch the task page from the task source.** If the fetch fails: stop and tell the human.
2. Work directly in the **main working directory** — no worktree, no feature branch yet.
3. Make the fix.
4. **Restart whatever long-running process you changed** — the specifics (which dev server,
   whether HMR auto-reloads, etc.) are in the project's `context.md`.
5. **Stop and wait.** Tell the human the fix is ready and what to re-exercise. Do not commit
   or open a PR.
6. Human verifies.
7. Repeat 3–6 until explicit human sign-off (e.g. _"Looks good, ship it"_).
8. After sign-off: commit to `feature/<task-name>` and open a **draft PR targeting `dev`** —
   same as the standard workflow.

**Constraints:** no auto-PR (always wait for sign-off); no worktree (main working dir so the
running process sees changes); one debug session = one task, no bundling.

---

## Memory policy

**Never write to the per-Claude-Code memory system.** Work happens across many separate
processes (orchestrator-launched coding sessions, review sessions, the remote-control) that
cannot see one instance's memory. Durable context must live in one of:

- **This `procedures.md`** (universal rules) or a project's **`context.md`** (per-project).
- The **task-source docs** linked from each project's `context.md` (source of truth for
  cross-session rules).
- The **review-session `CLAUDE.md` template** in the orchestrator repo
  (`packages/backend/src/session/orchestrator-claudemd.ts`) for rules that must reach
  orchestrator-launched review sessions specifically.
- The **code itself** (anything verifiable by reading current source).

If asked to "remember" something, save it to one of the above — never to memory. If it's
not obvious which, ask the human.

---

## Task authoring

When you author or update a task — in a `/groom` or `/design` session, or in any
remote-control / planning / debug session that ends up filing one — the **shape of the
task body** follows one universal standard: **`config/task-writing.md`**. Read it at the
moment you author (it is reference content, not a skim-once summary); it defines the
required sections, the 🤖/👁️ acceptance-criteria split, the readiness gate, and the
Manual Verification Gate pattern. Project-specific authoring slivers live in that
project's `context.md`.

Must-know rules even if you don't open the full standard:

- **New tasks always start at `🔲 Backlog`** — never create one directly at Ready; only
  a human review promotes to Ready, or — for an eligible 💻 Code task on a project that
  has opted in — the system does, under the Code auto-approval standard (audited as
  actor_type 'system', provenance 'auto'). (Enforced by the `check-task-status.mjs` PreToolUse
  hook.)
- **Never draft a task body in chat.** File the task at `🔲 Backlog` directly via the
  task source; the operator reviews it on the board, and grooming is the review gate
  before Ready. What stays in chat is the finding, the root cause, and (for
  design-adjacent work) the lever / solution space. "Write a task" authorizes filing it
  at `🔲 Backlog`.
- **The page body is the spec; Notes is one human-facing sentence.**

---

## Task types — what 🗂️ Ready triggers, per type

Every task carries a **Type**. The Type decides **what picks the task up once it is
🗂️ Ready** — the single most-confused point across sessions, so it is stated here once,
authoritatively.

| Type                            | Brought to Ready by                    | Who executes it once Ready                                                                                                                                                                                                     |
| ------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 💻 **Code**                     | `/groom`                               | **The orchestrator auto-dispatches it** — unattended, in a fresh worktree — the moment it is 🗂️ Ready with **no unsatisfied dependency** (every `Depends On` task is ✅ Done — **only ✅ Done satisfies a dependency; 🗂️ Ready *and* ⏭️ Deferred both block**; a task **never depends on a task from a later milestone** — same- or earlier-milestone only). No human kicks it off. |
| 📐 **Design** / 📋 **Planning** | already Ready/In-Progress, or `/groom` | **`/design`, interactively.** The orchestrator does **not** auto-dispatch these — they wait for a human to run a Design Execution session.                                                                                     |
| 🔧 **Operational** / 🔎 **Investigation** | `/groom`                     | **The `/ops` skill, interactively.** These two Types replace the retired 🛠️ Tooling. Not auto-dispatched. Operational *changes* prod/environment state through a sanctioned surface; Investigation *diagnoses* from live data and files follow-on tasks. **Two postures, distinct by whether an operator is in the loop:** an **autonomous** (unattended) ops run **stages only** — records provisional findings / staged proposals to a local journal, never verdicts, never ✅ Done. A **dispatched / interactive** ops run is **write-capable**: it earns capabilities on request and **drives the `ops_journal` to `applied-pending-confirm`** (the change actually applied, reconciled, evidence captured) through the request → grant → apply → reconcile loop — not a staged proposal parked for someone else to execute. The operator makes only the final **`applied-pending-confirm` → `resolved`** confirmation, the one device-auth/operator-only transition. May or may not end in a change/PR. **Config-seed accretion:** a milestone's one **🔧 config-seed** Operational task is the operational twin of the Manual Verification Gate — `/groom` accretes each 💻 Code task's prod-data/config seed (deliberately kept out of the auto-dispatched PR: config rows, config defaults, alias/lookup flags) to it, recorded as a `seed_contribution` artifact; it runs at milestone end via audited CRUD (reconcile + capture, incl. the config-hot-reload check). Schema/DDL still ships as a migration in the Code task's PR — only data/config seeds accrete. Like the gate, the config-seed's accretion target moves to a sibling **`seed_item`** state store (see `task-writing.md` § Milestone config-seed). |
| 🧪 **Testing** | `/groom`                                                | **Observational / E2E Testing → the `/ops` skill**, folded in as an 🔎 Investigation variant (run the system live → a **disposition**: `pass` / `blocked-pending-fix` / `pass-with-caveat`, no "fail"). **Test-authoring** Testing (writing test code, no impl-time data dependency) is really 💻 **Code** — reclassify it. Not auto-dispatched. |
| 📝 **Docs** / 🎨 **Assets**     | `/groom`                               | Interactively. Not auto-dispatched.                                                                                                                                                                                            |

> **The 🚦 Gate type is retired.** The Manual Verification Gate is no longer a Notion task or a
> Type — it is **orchestrator-tracked state**: every verification item is a `gate_item` row
> (accreted at grooming time via `accreteGateContribution`, deploy-gated for runnability), run once
> at milestone end via the **`/gate` skill** against the gate-state API, with each attempt logged as
> a `gate_item_event`. Grooming still **strips** each 💻 Code task's runtime/manual items and
> **accretes** them (mandatory before the task goes Ready, recorded as a `gate_contribution`
> artifact) — only the accretion *target* changed from a task body to the `gate_item` store. See
> `task-writing.md` § Manual Verification Gate. 🔎 Investigation tasks **do not accrete** (they
> self-verify in-session) — 🔧 Operational tasks legitimately can (see the config-seed accretion
> above).

### Gate item classification

Every `gate_item` carries a `classification`, one of four live values: **`Read-Only`**,
**`Prod-Mutating`**, **`Human-Observation`**, **`needs-triage`**. (`Opportunistic` is a retired tier — it no
longer exists in the schema; don't classify or reference items with it.) The
tier-selection prose — how to tell them apart — lives in exactly one place,
`packages/backend/src/gate/gateItemClassificationGuidance.ts`; it is shared verbatim by
the `gate.accrete` tool schema, its tool description, and the injected planning prompt.
Read it there rather than expecting the wording restated here — that parity (one prose
source, several consumers) is the mechanism that keeps this doc and the tool guidance
from drifting apart. `Read-Only` now also covers the bounded, cleanly-reversible
scratch-write case (e.g. seeding one row purely to produce a trace to read back) that
the retired tier used to own.

`Human-Observation` is structurally different from the other three: it is excluded from
both `TIER_ORDER` and `AUTO_RUN_TIERS`, so **no headless session can ever pass one**
(`isVerifierBlockedFromPassing` enforces this server-side). It surfaces to the operator
instead by being mirrored into the Decision Inbox.

When the thing being checked hasn't happened yet, the disposition is
**`not-yet-triggerable`** — never `deferred` (that means punted to a later milestone).
It parks the item at the `pending` state on a backoff schedule (first re-check 3h out,
doubling per consecutive `not-yet-triggerable` result, capped at 1 week) until the
condition is re-checked. `pending` is **non-blocking** — it never counts toward a
milestone's blocking/green status, and shows up in the gate readiness payload's own
`parked` bucket, distinct from `blocking`. Reporting `not-yet-triggerable` **requires
non-empty evidence** naming the specific observable to watch for (what would make the
next re-check trigger) — the server rejects the disposition without it.

Two consequences every session must internalize:

- **Marking a 💻 Code task Ready is a live action, not a paper approval.** It _launches_
  the work unattended. A wrong `Depends On` or an unresolved open question becomes a
  broken worktree session, not a review comment. This is why `/groom` gates the Ready
  flip so hard (sign-off + classified hard-block deps + size check).
- **Sequencing is safe; parallel-launching *conflicting* tasks is the danger — the
  dependency asymmetry runs opposite to intuition.** Over-declaring a hard-block costs at
  most a short wait (mark the blocker ✅ Done and the task dispatches — fully reversible).
  ***Under*-declaring** lets two tasks that touch the same code / migration number / prod
  state auto-dispatch into parallel worktrees that **race** each other: merge conflicts,
  migration-number collisions, broken worktrees, wasted unattended work — hard to unwind.
  So when unsure whether B must wait for A, **hard-block it**. "Unsure" is a vote to
  *sequence*, **never** to soft-order — which persists nothing on the task and enforces
  nothing (it lives only in the grooming chat). Soft-order is legitimate only for a genuine
  preference where B is provably correct **and** conflict-free without A. *(Not licence to
  chain **independent** tasks — parallelism of non-interacting tasks is good; the flip
  applies only where a conflict or prerequisite is possible.)*
- **A 🔧 Operational / 🔎 Investigation task must not smuggle dispatchable code.** If part of
  the task is "write module/script X" with **no dependency on data only available at
  implementation time**, that part is a 💻 **Code** task — **excise it into a separate
  Code task** so it flows through the normal auto-dispatch path. Keep the Operational /
  Investigation task scoped to the interactive, judgment-bound remainder (authoring the
  change, running it, wiring it, observing results, reaching the decision). An
  **Investigation legitimately *produces* Code tasks** as its output — that is **not**
  smuggling; smuggling is bundling the *doing* of the code into the task's own acceptance
  criteria. The same rule applies when `/design` or `/groom` files a follow-on: pure
  code-generation → Code type; a prod/env change → Operational; a live-data decision →
  Investigation.

---

## Deployment — the `/deploy` playbook contract

Production deploys run through the **`/deploy` skill**, which executes a project's deploy
**strictly from a structured, ordered playbook** — confirm-gated, never improvised. For
`/deploy` to run a project, that project must expose a playbook with these five parts. The
exact step commands may live in the repo (e.g. a README "Deploy" section) with the project's
`context.md` pointing to it; `context.md` owns the environment specifics (host, runtime user,
access) the repo doc deliberately leaves out.

1. **Preconditions** — what must hold before deploying (merged to `dev` + CI green, clean
   tree, correct host + runtime user, access/keys, the exact `<sha>`).
2. **Ordered steps** — numbered, each with the exact command, what it does, and whether it is
   **conditional** (e.g. "only if the frontend changed"). Nothing implicit — the explicit
   sequence is what guarantees nothing gets skipped.
3. **Verification** — the checks that confirm success (health endpoint, unit/service state).
4. **Rollback / failure handling** — what to do when a step fails, including any "do *not*
   roll back, do X instead" cases.
5. **Hazards** — the "never do X" constraints (e.g. never run a package manager as root
   against a system-owned install path).
6. **Companion deploys** *(optional)* — separately-deployed components (another host, venv, or
   process) that are **not** part of this deploy, each declared with the source **path(s)**
   whose change makes redeploying that component advisable. `/deploy` diffs the
   currently-deployed SHA → the target `<sha>` and, for any companion whose path(s) appear in
   that diff, **flags the operator** that the companion likely needs its own separate deploy.
   Advisory only — `/deploy` never touches the companion and does not check its live status.

If a project has no such structured playbook, `/deploy` **stops** and says so — it does not
improvise deploy steps. (Deploy runs the project's own documented entrypoint, which is
in-scope; it is not a licence to touch any other session's git/worktree/PR — see § Hard rule.)

---

## Milestone-seed sessions

**Trigger:** _"Let's start planning milestone X"_ / _"seed milestone X"_ — a human-driven
session that stands up a **new milestone**: its charter, its board, and its seed set of
Design tasks. Distinct from `/groom` and `/design`, which work an *existing* milestone's
backlog.

Procedure lives in the **`/milestone-seed` skill** (`skills/milestone-seed/`). It ends with <!-- path-check:ignore -->
the board **seeded and registered** (a `milestones` row + grooming-manifest entry, created
in the skill's own Step 4) but **not activated** — activating the milestone (repointing
`auto_launch_milestone_id`) belongs to `/milestone-wrap`, which is what makes
it safe to seed while the prior milestone is still running.

> This section was previously the full procedure text, carried here because the skill was
> local-only and unversioned — this file was its only backup. The skill now has a source
> under `skills/`, so the procedure lives there and this is a pointer.

---

## Grooming & design sessions

Two structured session types run against a milestone's task board; both are deterministic
skills with a per-repo manifest (`config/projects/<dir>/grooming.json`).

- **Backlog Grooming** — bring `Backlog` tasks to `Ready`. Trigger: _"Let's groom
  milestone X"_ / _"groom"_. Procedure lives in the **`/groom` skill**; the readiness bar
  it enforces lives in **`config/task-writing.md`**. (No task-source procedure page — both
  were retired into local logic.)
- **Design Execution** — work the open questions on `Design` / `Planning` tasks, lock
  decisions, update architecture pages, file follow-on `Backlog` Code tasks. Trigger:
  _"Let's run a design session for milestone X"_ / _"design"_.

Both load full project context via their loaders and require the project's grooming manifest.
Run only on the project whose milestone you were asked to groom/design.
