#!/usr/bin/env node
// Claude Code PreToolUse hook (matcher: Skill): a skill runs only when the
// operator invoked it. Allows Skill(<name>) only when the latest genuine
// operator message invoked the slash command /<name> (a plugin:name skill
// matches /plugin:name or /name). Everything else is denied.
//
// Exit 0 = allow. Exit 2 = block (reason on stderr). Fail-closed: a missing or
// unreadable transcript denies.
//
// Global location: ~/.claude/scripts/skill-invocation-gate.mjs (copy).
// Source: scripts/skill-invocation-gate.mjs in the claude-orchestrator repo.

import { readFileSync } from 'node:fs';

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

// Returns the slash command (without the leading "/") the operator's latest
// genuine message invoked, or null. Throws when the transcript is unreadable.
function latestOperatorCommand(transcriptPath) {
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
    if (!message || (entry.type !== 'user' && message.role !== 'user'))
      continue;
    if (message.role !== 'user' || entry.isMeta === true) continue;
    const text = textOf(message);
    if (text === null || text.trim() === '' || NON_OPERATOR.test(text))
      continue;
    const m = text.match(/<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/);
    return m ? m[1] : null;
  }
  return null;
}

function deny(reason) {
  console.error(reason);
  process.exit(2);
}

function skillMatches(command, skill) {
  if (!command || !skill) return false;
  const bare = (s) => s.slice(s.lastIndexOf(':') + 1);
  return command === skill || bare(command) === bare(skill);
}

let raw = '';
try {
  for await (const chunk of process.stdin) raw += chunk;
} catch {
  // fall through to fail-closed below
}
let input = null;
try {
  input = JSON.parse(raw);
} catch {
  // fall through
}
const skill = (
  typeof input?.tool_input?.skill === 'string' ? input.tool_input.skill : ''
).replace(/^\//, '');
const reason = `Skills run only when the operator invokes them (/${skill || '<name>'}). Do the work directly, or tell the operator which skill would fit and let them invoke it.`;
const path = input?.transcript_path;
if (typeof path !== 'string' || !path) deny(reason);
let command;
try {
  command = latestOperatorCommand(path);
} catch {
  deny(reason);
}
if (!skillMatches(command, skill)) deny(reason);
process.exit(0);
