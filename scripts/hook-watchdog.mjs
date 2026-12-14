#!/usr/bin/env node
/**
 * Antigravity Disk Shield — Debounced SessionStart & PreInvocation watchdog.
 *
 * Design invariants:
 * - Zero disk writes on healthy turns (does not create state files when clear).
 * - Strict protojson output: `{}` when healthy, or `{ "injectSteps": [...] }`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './lib/config.mjs';
import {
  discoverProductRoots,
  getWindowsNotificationDir,
  inferProductRootFromArtifactDir,
} from './lib/discovery.mjs';
import { bytesToMB, scanAllTaskLogs, scanConversationTaskLogs } from './lib/scanner.mjs';
import { computeAlertBucket, getStateFilePath, shouldEmitAndSyncState } from './lib/state.mjs';

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) {
    data += chunk;
  }
  return data;
}

function getFileSizeMB(filePath) {
  try {
    return bytesToMB(fs.statSync(filePath).size);
  } catch {
    return 0;
  }
}

export function evaluateWatchdogPayload(payload, config = loadConfig(), env = process.env) {
  if (!payload || typeof payload !== 'object' || config.mode === 'off') {
    return {};
  }

  const eventName = payload.hookEventName || 'PreInvocation';
  const invocationNum = Number(payload.invocationNum ?? 0);
  const interval = Math.max(1, Number(config.preInvocationInterval) || 5);

  // Debounce PreInvocation cadence to keep hot-path latency minimal
  if (eventName === 'PreInvocation' && invocationNum > 0 && invocationNum % interval !== 0) {
    return {};
  }

  const artifactDir = payload.artifactDirectoryPath || '';
  const conversationId = payload.conversationId || '';
  const inferredRoot = inferProductRootFromArtifactDir(artifactDir);

  const alerts = [];
  const sigParts = [];

  // 1. Check active conversation task-*.log bloat (fast O(tasks) scan)
  const localTasks = scanConversationTaskLogs(artifactDir);
  const bloatedLocal = localTasks.filter((t) => t.sizeMB >= config.taskLogWarnMB);
  if (bloatedLocal.length > 0) {
    const top = bloatedLocal[0];
    const bucket = computeAlertBucket(top.sizeMB, config.taskLogWarnMB);
    sigParts.push(`task:${top.name}:b${bucket}`);
    alerts.push(
      `- Active task log \`${top.name}\` is **${top.sizeMB} MB** (last modified ${top.ageSeconds}s ago). If still producing output under the LogProgress O_TRUNC bug, this can write up to **~${top.projectedGBPerHour} GB/hr** to SSD. Stop the background task or redirect its stdout to an external log file.`,
    );
  }

  // 2. Check active conversation SQLite .db-wal bloat
  if (inferredRoot && conversationId) {
    const walPath = path.join(inferredRoot, 'conversations', `${conversationId}.db-wal`);
    const walMB = getFileSizeMB(walPath);
    if (walMB >= config.walWarnMB) {
      const bucket = computeAlertBucket(walMB, config.walWarnMB);
      sigParts.push(`wal:${bucket}`);
      alerts.push(
        `- Current conversation SQLite WAL (\`${conversationId}.db-wal\`) reached **${walMB} MB**. Consider finishing this turn cleanly or using \`/compact\` / starting a new conversation.`,
      );
    }
  }

  // 3. On SessionStart only: check cross-product orphaned task logs & Windows WPN WAL
  if (eventName === 'SessionStart') {
    const roots = discoverProductRoots({
      env,
      extraRoots: inferredRoot ? [inferredRoot] : [],
    });
    const allTasks = scanAllTaskLogs(roots);
    const otherBloated = allTasks.filter(
      (t) => t.sizeMB >= config.taskLogCriticalMB && t.conversationId !== conversationId,
    );
    if (otherBloated.length > 0) {
      const top = otherBloated[0];
      sigParts.push(`orphan:${computeAlertBucket(top.sizeMB, config.taskLogCriticalMB)}`);
      alerts.push(
        `- Detected oversized task log in another session (${top.productLabel}, \`${top.name}\`: **${top.sizeMB} MB**). Run Disk Shield \`doctor\` or \`clean\` to inspect.`,
      );
    }

    const wpnDir = getWindowsNotificationDir(process.platform, env);
    if (wpnDir) {
      const wpnWalMB = getFileSizeMB(path.join(wpnDir, 'wpndatabase.db-wal'));
      if (wpnWalMB >= config.wpnWalWarnMB) {
        sigParts.push(`wpn:${computeAlertBucket(wpnWalMB, config.wpnWalWarnMB)}`);
        alerts.push(
          `- Windows notification WAL (\`wpndatabase.db-wal\`) is **${wpnWalMB} MB**. Disable Antigravity in Windows Settings -> System -> Notifications to prevent background SSD churn.`,
        );
      }
    }
  }

  const signature = sigParts.join('|');
  const statePath = getStateFilePath(artifactDir);
  const shouldEmit = shouldEmitAndSyncState(statePath, signature);

  if (!shouldEmit || alerts.length === 0) {
    return {};
  }

  const message = [
    '[Disk Shield Warning] Potential SSD write-amplification detected:',
    ...alerts,
    'Use the `disk-shield` skill (or run `node scripts/disk-shield.mjs doctor`) for full diagnostics.',
  ].join('\n');

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: message,
        },
      },
    ],
  };
}

async function main() {
  try {
    const raw = await readStdin();
    if (!raw.trim()) {
      process.stdout.write('{}');
      return;
    }
    const payload = JSON.parse(raw);
    const result = evaluateWatchdogPayload(payload, loadConfig(), process.env);
    process.stdout.write(JSON.stringify(result));
  } catch {
    process.stdout.write('{}');
  }
}

const isDirectRun =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());

if (isDirectRun) {
  main();
}
