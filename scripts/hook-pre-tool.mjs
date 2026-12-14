#!/usr/bin/env node
/**
 * Antigravity Disk Shield — PreToolUse hook for `run_command`.
 *
 * Strictly emits protojson-compatible PreToolUse output:
 *   { "decision": "allow" | "ask" | "deny", "reason"?: string, "overwrite"?: object }
 */
import { loadConfig } from './lib/config.mjs';
import { classifyCommand, extractCommandArgs } from './lib/classifier.mjs';

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) {
    data += chunk;
  }
  return data;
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
      reason: `[Disk Shield] Auto-bounded ripgrep output (--max-columns 300 --max-filesize 2M) to prevent task-*.log bloat.`,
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
    const raw = await readStdin();
    if (!raw.trim()) {
      process.stdout.write(JSON.stringify({ decision: 'allow' }));
      return;
    }
    const payload = JSON.parse(raw);
    const result = evaluatePreToolPayload(payload, loadConfig());
    process.stdout.write(JSON.stringify(result));
  } catch {
    // Fail open on unexpected parse/runtime errors
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  }
}

const isDirectRun =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());

if (isDirectRun) {
  main();
}
