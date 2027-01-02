#!/usr/bin/env node
// PreToolUse hook, matcher: Bash|SendMessage. LOG ONLY: it never prints anything,
// so it cannot block or change a tool call.
//
// Two habits dominate token spend, because every step re-reads the whole history:
//   steps - sending more work to an agent that already has a very long history
//   wait  - an agent sitting in a sleep/watch loop
// Each row records what a future blocking guard WOULD have stopped, so the limits
// in policy.json can be judged on real calls before anything is enforced.

import { openSync, readSync, closeSync, realpathSync } from 'node:fs';
import { dirname, basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStdin, parseJson, loadPolicy, ledger } from './lib.mjs';

const DEFAULT_BASH_TIMEOUT_MS = 120000;
const LOOP_LIMIT = 100000;

/** Blank out quoted text and heredoc bodies, so a quoted "sleep 300" is not a wait. */
function shellCode(command) {
  return command
    .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/g, ' ')
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

const UNITS = { s: 1, m: 60, h: 3600, d: 86400 };
function sleepSeconds(text) {
  let total = 0;
  for (const m of text.matchAll(/(?:^|[\s;&|(])sleep\s+(\d+(?:\.\d+)?)([smhd]?)/g)) {
    total += Number(m[1]) * (UNITS[m[2]] ?? 1);
  }
  return total;
}

/** How many times a `for` header loops, or null when it cannot be read off. */
function iterations(header) {
  const seq = header.match(/\bseq\s+(?:(\d+)\s+)?(?:(\d+)\s+)?(\d+)/);
  if (seq) {
    const last = Number(seq[3]);
    const first = seq[1] === undefined ? 1 : Number(seq[1]);
    const step = seq[2] === undefined ? 1 : Number(seq[2]) || 1;
    return Math.max(0, Math.floor((last - first) / step) + 1);
  }
  const range = header.match(/\{(\d+)\.\.(\d+)\}/);
  if (range) return Math.abs(Number(range[2]) - Number(range[1])) + 1;
  const words = header.match(/\bin\s+([^;\n]+)/);
  if (words && !/[$`*?]/.test(words[1])) return words[1].trim().split(/\s+/).length;
  return null;
}

/**
 * Longest time a command may spend purely waiting, in seconds. Infinity when a
 * loop or watcher has no readable end. Nested loops are not multiplied out: this
 * is an estimate for a log row, not a shell parser.
 */
export function waitEstimate(command) {
  const code = shellCode(String(command));
  if (/\bgh\s[^;|&\n]*(?:\s--watch\b|\brun\s+watch\b)/.test(code) || /(?:^|[;&|\s])tail\s+(?:-\w+\s+)*(?:-\w*[fF]\b|--follow)/.test(code)) {
    return Infinity;
  }
  let total = 0;
  const rest = code.replace(/\b(for|while|until)\b([\s\S]*?)[;\n]\s*do\b([\s\S]*?)[;\n]\s*done\b/g, (_, kind, header, body) => {
    const each = sleepSeconds(body) + (kind === 'for' ? 0 : sleepSeconds(header));
    if (each > 0) {
      const n = kind === 'for' ? iterations(header) : null;
      total += n === null ? Infinity : each * Math.min(n, LOOP_LIMIT);
    }
    return ' ';
  });
  return total + sleepSeconds(rest);
}

/**
 * Count an agent's steps: distinct API message ids in its transcript. Streamed in
 * chunks, because these files pass 100 MB and this runs before every message.
 */
export function countSteps(path) {
  const ids = new Set();
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
    let carry = '';
    for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) {
      const text = carry + buf.toString('latin1', 0, n);
      // Text quoted inside a tool result has escaped quotes, so it cannot match.
      for (const m of text.matchAll(/"id":"(msg_\w+)"/g)) ids.add(m[1]);
      carry = text.slice(-200);
    }
  } finally {
    closeSync(fd);
  }
  return ids.size;
}

function checkWait(input, limit) {
  const t = input.tool_input || {};
  if (!input.agent_id || typeof t.command !== 'string') return null;
  const estimate = waitEstimate(t.command);
  const background = t.run_in_background === true;
  // A foreground command cannot outlast its timeout.
  const timeout = (Number(t.timeout) || DEFAULT_BASH_TIMEOUT_MS) / 1000;
  const seconds = background ? estimate : Math.min(estimate, timeout);
  if (seconds < limit) return null;
  return {
    guard: 'wait', limit, background,
    seconds: Number.isFinite(seconds) ? Math.round(seconds) : null, // null = no readable end
    command: t.command.replace(/\s+/g, ' ').slice(0, 200),
  };
}

function checkSteps(input, limit) {
  const to = String(input.tool_input?.to ?? '');
  // Agent ids only. Other recipients are separate sessions, not resumed agents.
  if (!/^a[0-9a-f]{15,}$/.test(to) || typeof input.transcript_path !== 'string') return null;
  const session = String(input.session_id ?? '') || basename(input.transcript_path, '.jsonl');
  const steps = countSteps(join(dirname(input.transcript_path), session, 'subagents', `agent-${to}.jsonl`));
  if (steps < limit) return null;
  return {
    guard: 'steps', limit, steps, to,
    summary: String(input.tool_input.summary ?? '').slice(0, 120),
  };
}

async function main() {
  const input = parseJson(await readStdin());
  if (!input) return;
  const policy = loadPolicy();
  const guards = policy?.usageGuards;
  if (guards?.enabled !== true) return;

  let hit = null;
  if (input.tool_name === 'Bash' && guards.waitSeconds > 0) hit = checkWait(input, guards.waitSeconds);
  else if (input.tool_name === 'SendMessage' && guards.maxSteps > 0) hit = checkSteps(input, guards.maxSteps);
  if (!hit) return;

  ledger({
    event: 'guard',
    session_id: input.session_id ?? null,
    agent_id: input.agent_id ?? null,
    agent_type: input.agent_type ?? null,
    action: 'logged',
    ...hit,
  }, policy.limits?.ledgerMaxBytes);
}

// Run only as a hook, so tests can import the helpers.
let direct = false;
try { direct = realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { /* imported */ }
if (direct) main().catch(() => { /* fail open */ });
