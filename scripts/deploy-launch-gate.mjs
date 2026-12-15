#!/usr/bin/env node
// Claude Code PreToolUse hook (matcher: Bash): only the operator launches
// deploys. Denies a command containing /api/deploy/launch unless the latest
// genuine operator message invoked /deploy or plainly instructs a deploy. Every other command passes.
//
// Exit 0 = allow. Exit 2 = block (reason on stderr). Fail-open for commands
// that do not match; fail-closed for a matching command whose transcript
// cannot be read.
//
// Global location: ~/.claude/scripts/deploy-launch-gate.mjs (copy).
// Source: scripts/deploy-launch-gate.mjs in the claude-orchestrator repo.

import { readFileSync } from 'node:fs';

const REASON =
  'Deploys are launched by the operator. Say that a deploy is needed and what it unblocks, then stop. Never ask the operator to run /deploy or any other skill.';
const NEGATED =
  /\b(don'?t|do not|never|no need to|not|without|hold off)\b(\s+[\w']+){0,3}\s+(deploy|run|launch|start|trigger)/i;
const IMPERATIVE = [
  /^\W*(please\s+)?(deploy|(run|launch|start|trigger)\s+(the\s+|a\s+)?deploy)\b/i,
  /\b(run|launch|start|trigger)\s+it\b/i,
  /\b(you must|you should|please|go ahead and|and then|then)\s+deploy\b/i,
];

function isDeployInstruction(text) {
  const t = text.trim();
  if (t.length > 2000 || /\?\s*$/.test(t)) return false;
  if (!/\bdeploy/i.test(t) || NEGATED.test(t)) return false;
  return IMPERATIVE.some((re) => re.test(t));
}
const NON_OPERATOR = /^\s*<(task-notification|system-reminder)[\s>]/;

function textOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  if (content.some((b) => b?.type === 'tool_result')) return null;
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function latestOperatorIntent(transcriptPath) {
  const lines = readFileSync(transcriptPath, 'utf-8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const message = entry?.message;
    if (!message || message.role !== 'user' || entry.isMeta === true) continue;
    const text = textOf(message);
    if (text === null || text.trim() === '' || NON_OPERATOR.test(text))
      continue;
    const m = text.match(/<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/);
    if (m) return m[1] === 'deploy';
    return isDeployInstruction(text);
  }
  return false;
}

let raw = '';
try {
  for await (const chunk of process.stdin) raw += chunk;
} catch {
  process.exit(0);
}

let input;
try {
  input = JSON.parse(raw);
} catch {
  process.exit(0);
}

const command = input?.tool_input?.command;
if (typeof command !== 'string' || !command.includes('/api/deploy/launch')) {
  process.exit(0);
}

const path = input?.transcript_path;
if (typeof path !== 'string' || !path) {
  console.error(REASON);
  process.exit(2);
}
try {
  if (latestOperatorIntent(path)) process.exit(0);
} catch {
  // unreadable transcript: fail closed
}
console.error(REASON);
process.exit(2);
