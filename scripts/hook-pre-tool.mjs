#!/usr/bin/env node
/**
 * Antigravity Disk Shield — PreToolUse hook for `run_command` (v1.3.0).
 *
 * Reliability guarantees:
 * - Caps stdin at 2 MB and strips UTF-8 BOM so gigantic/malformed payloads never stall.
 * - Strictly emits protojson-compatible PreToolUse keys ONLY (`decision`, `reason`, `overwrite`).
 * - Always exits 0 with valid JSON (`{"decision":"allow"}` on unexpected errors).
 */
import { loadConfig } from './lib/config.mjs';
import { classifyCommand, extractCommandArgs } from './lib/classifier.mjs';

const MAX_STDIN_BYTES = 2 * 1024 * 1024;

async function readBoundedStdin() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_STDIN_BYTES) {
      return null; // Fail open on abnormally large payload
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
}

export function evaluatePreToolPayload(payload, config = loadConfig()) {
  if (!payload || typeof payload !== 'object' || config.mode === 'off') {
    return { decision: 'allow' };
  }

  const toolCall = payload.toolCall || {};
  const toolName = String(toolCall.name || '').toLowerCase();
  if (toolName && toolName !== 'run_command') {
    return { decision: 'allow' };
  }

  const { commandKey, command, isDaemon } = extractCommandArgs(toolCall.args || {});
  const verdict = classifyCommand({
    command,
    isDaemon,
    autoBoundRipgrep: Boolean(config.autoBoundRipgrep),
  });

  if (verdict.risk === 'none' || config.mode === 'audit') {
    return { decision: 'allow' };
  }

  // Safe auto-bounding for simple standalone `rg` calls in guard/strict mode
  if (verdict.safeOverwrite && config.autoBoundRipgrep) {
    return {
      decision: 'allow',
      reason: '[Disk Shield] Auto-bounded ripgrep output (--max-columns 300 --max-filesize 2M) to keep task logs lean.',
      overwrite: {
        [commandKey]: verdict.safeOverwrite,
      },
    };
  }

  const reason = `[Disk Shield:${verdict.code}] ${verdict.reason}${verdict.suggestion ? ` Recommendation: ${verdict.suggestion}` : ''}`;

  if (config.mode === 'strict' && verdict.risk === 'high') {
    return { decision: 'deny', reason };
  }

  return { decision: 'ask', reason };
}

async function main() {
  try {
    const raw = await readBoundedStdin();
    if (!raw || !raw.trim()) {
      process.stdout.write('{"decision":"allow"}');
      return;
    }
    const payload = JSON.parse(raw);
    const result = evaluatePreToolPayload(payload, loadConfig());
    process.stdout.write(JSON.stringify(result));
  } catch {
    process.stdout.write('{"decision":"allow"}');
  }
}

const isDirectRun =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());

if (isDirectRun) {
  main();
}
