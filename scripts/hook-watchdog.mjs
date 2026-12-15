#!/usr/bin/env node
/**
 * Antigravity Disk Shield — Ultra-lean debounced SessionStart & PreInvocation watchdog (v1.3.0).
 *
 * Performance & reliability invariants:
 * - Zero disk writes on healthy turns (never writes state files when clear).
 * - PreInvocation hot path avoids loading `child_process` or `scanner.mjs` (lazy-loaded on SessionStart only).
 * - Caps stdin at 2 MB, strips UTF-8 BOM, and always exits 0 with strict protojson (`{}` or `{"injectSteps":[...]}`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './lib/config.mjs';
import { computeAlertBucket, getStateFilePath, shouldEmitAndSyncState } from './lib/state.mjs';

const MB = 1024 * 1024;
const GB = 1024 * MB;
const MAX_STDIN_BYTES = 2 * 1024 * 1024;

function round2(n) {
  return Math.round(n * 100) / 100;
}

function getFileSizeMB(filePath) {
  try {
    return round2(fs.statSync(filePath).size / MB);
  } catch {
    return 0;
  }
}

function inferProductRoot(artifactDirectoryPath) {
  if (!artifactDirectoryPath) return null;
  const resolved = path.resolve(artifactDirectoryPath);
  const parent = path.dirname(resolved);
  return path.basename(parent).toLowerCase() === 'brain' ? path.dirname(parent) : null;
}

function scanLocalTasksFast(artifactDirectoryPath) {
  if (!artifactDirectoryPath) return [];
  const tasksDir = path.join(artifactDirectoryPath, '.system_generated', 'tasks');
  let entries;
  try {
    entries = fs.readdirSync(tasksDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const now = Date.now();
  const out = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^task-.*\.log$/i.test(entry.name)) continue;
    try {
      const st = fs.statSync(path.join(tasksDir, entry.name));
      out.push({
        name: entry.name,
        sizeBytes: st.size,
        sizeMB: round2(st.size / MB),
        ageSeconds: Math.max(0, Math.round((now - st.mtimeMs) / 1000)),
        projectedGBPerHour: round2((st.size * 3600) / GB),
      });
    } catch {
      // Ignore transient/deleted files
    }
  }
  return out.sort((a, b) => b.sizeBytes - a.sizeBytes);
}

async function readBoundedStdin() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_STDIN_BYTES) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
}

export async function evaluateWatchdogPayload(payload, config = loadConfig(), env = process.env) {
  if (!payload || typeof payload !== 'object' || config.mode === 'off') {
    return {};
  }

  const eventName = payload.hookEventName || 'PreInvocation';
  const artifactDir = payload.artifactDirectoryPath || '';
  const conversationId = payload.conversationId || '';
  const inferredRoot = inferProductRoot(artifactDir);

  const alerts = [];
  const sigParts = [];

  // 1. Hot-path O(tasks) check of current conversation's task-*.log (zero subprocesses)
  const localTasks = scanLocalTasksFast(artifactDir);
  const bloatedLocal = localTasks.filter(
    (t) =>
      (t.sizeMB >= config.taskLogWarnMB && t.ageSeconds <= 120) ||
      t.sizeMB >= config.taskLogCriticalMB,
  );
  if (bloatedLocal.length > 0) {
    const top = bloatedLocal[0];
    const bucket = computeAlertBucket(top.sizeMB, config.taskLogWarnMB);
    sigParts.push(`task:${top.name}:b${bucket}`);
    const activityNote =
      top.ageSeconds <= 120
        ? `actively written ${top.ageSeconds}s ago (up to ~${top.projectedGBPerHour} GB/hr on unpatched O_TRUNC builds)`
        : `finished ${top.ageSeconds}s ago — consider cleaning large output logs`;
    alerts.push(
      `- Task log \`${top.name}\` is **${top.sizeMB} MB** (${activityNote}). Redirect chatty commands to external log files to keep task buffers lean.`,
    );
  }

  // 2. Hot-path single O(1) stat of current conversation's SQLite .db-wal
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

  // 3. Lazy-loaded cross-product & Windows WPN WAL check ONLY on SessionStart
  if (eventName === 'SessionStart') {
    const [{ discoverProductRoots, getWindowsNotificationDir }, { scanAllTaskLogs }] = await Promise.all([
      import('./lib/discovery.mjs'),
      import('./lib/scanner.mjs'),
    ]);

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
          `- Windows notification WAL (\`wpndatabase.db-wal\`) is **${wpnWalMB} MB**. Run \`disk-shield harden --disable-win-notifications\` to prevent background SSD churn.`,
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
    const raw = await readBoundedStdin();
    if (!raw || !raw.trim()) {
      process.stdout.write('{}');
      return;
    }
    const payload = JSON.parse(raw);
    const result = await evaluateWatchdogPayload(payload, loadConfig(), process.env);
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
