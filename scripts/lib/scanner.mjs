import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  discoverElectronCacheDirs,
  discoverInstalledBinaries,
  discoverProductRoots,
  getWindowsNotificationDir,
} from './discovery.mjs';

const MB = 1024 * 1024;
const GB = 1024 * MB;

export function round2(n) {
  return Math.round(n * 100) / 100;
}

export function bytesToMB(bytes) {
  return round2(bytes / MB);
}

export function bytesToGB(bytes) {
  return round2(bytes / GB);
}

/**
 * Estimates hourly physical writes (GB/hr) under 1 Hz O_TRUNC full-buffer rewrite
 * if a task log of `sizeBytes` continues receiving new lines every second.
 */
export function projectHourlyRewriteGB(sizeBytes, ticksPerSec = 1) {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return 0;
  return round2((sizeBytes * ticksPerSec * 3600) / GB);
}

function safeReaddir(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

export function getDirectorySize(dirPath) {
  let totalBytes = 0;
  let fileCount = 0;
  const stack = [dirPath];

  while (stack.length > 0) {
    const current = stack.pop();
    const entries = safeReaddir(current);
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        const st = safeStat(fullPath);
        if (st) {
          totalBytes += st.size;
          fileCount += 1;
        }
      }
    }
  }

  return { totalBytes, fileCount };
}

/**
 * Fast O(tasks) scan of a single conversation's task-*.log files (used in hot hooks).
 */
export function scanConversationTaskLogs(artifactDirectoryPath) {
  if (!artifactDirectoryPath) return [];
  const tasksDir = path.join(artifactDirectoryPath, '.system_generated', 'tasks');
  const entries = safeReaddir(tasksDir);
  const results = [];

  for (const entry of entries) {
    if (!entry.isFile() || !/^task-.*\.log$/i.test(entry.name)) continue;
    const fullPath = path.join(tasksDir, entry.name);
    const st = safeStat(fullPath);
    if (!st) continue;
    results.push({
      name: entry.name,
      path: fullPath,
      sizeBytes: st.size,
      sizeMB: bytesToMB(st.size),
      mtimeMs: st.mtimeMs,
      ageSeconds: Math.max(0, Math.round((Date.now() - st.mtimeMs) / 1000)),
      projectedGBPerHour: projectHourlyRewriteGB(st.size),
    });
  }

  return results.sort((a, b) => b.sizeBytes - a.sizeBytes);
}

/**
 * Scans all task-*.log files across all discovered Antigravity product roots.
 */
export function scanAllTaskLogs(productRoots) {
  const logs = [];
  for (const root of productRoots) {
    if (!fs.existsSync(root.brainDir)) continue;
    for (const conv of safeReaddir(root.brainDir)) {
      if (!conv.isDirectory()) continue;
      const convDir = path.join(root.brainDir, conv.name);
      const found = scanConversationTaskLogs(convDir);
      for (const item of found) {
        logs.push({
          ...item,
          productId: root.id,
          productLabel: root.label,
          conversationId: conv.name,
        });
      }
    }
  }
  return logs.sort((a, b) => b.sizeBytes - a.sizeBytes);
}

/**
 * Scans SQLite conversation DBs and .db-wal sidecar files across all roots.
 */
export function scanConversations(productRoots) {
  const dbs = [];
  const wals = [];
  let totalBytes = 0;

  for (const root of productRoots) {
    if (!fs.existsSync(root.conversationsDir)) continue;
    for (const entry of safeReaddir(root.conversationsDir)) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(root.conversationsDir, entry.name);
      const st = safeStat(fullPath);
      if (!st) continue;
      totalBytes += st.size;

      const rec = {
        productId: root.id,
        name: entry.name,
        path: fullPath,
        sizeBytes: st.size,
        sizeMB: bytesToMB(st.size),
        mtimeMs: st.mtimeMs,
      };
      if (entry.name.endsWith('.db-wal')) {
        wals.push(rec);
      } else if (entry.name.endsWith('.db')) {
        dbs.push(rec);
      }
    }
  }

  dbs.sort((a, b) => b.sizeBytes - a.sizeBytes);
  wals.sort((a, b) => b.sizeBytes - a.sizeBytes);

  return {
    totalBytes,
    totalMB: bytesToMB(totalBytes),
    dbCount: dbs.length,
    walCount: wals.length,
    largestDbs: dbs.slice(0, 10),
    largestWals: wals.slice(0, 10),
  };
}

/**
 * Audits brain/ directories to find largest conversations and heavy staging/download folders.
 */
export function scanBrainStorage(productRoots) {
  const conversations = [];
  const heavySubfolders = [];
  let totalBytes = 0;

  for (const root of productRoots) {
    if (!fs.existsSync(root.brainDir)) continue;
    for (const conv of safeReaddir(root.brainDir)) {
      if (!conv.isDirectory()) continue;
      const convDir = path.join(root.brainDir, conv.name);
      const stats = getDirectorySize(convDir);
      totalBytes += stats.totalBytes;

      const st = safeStat(convDir);
      conversations.push({
        productId: root.id,
        conversationId: conv.name,
        path: convDir,
        sizeBytes: stats.totalBytes,
        sizeMB: bytesToMB(stats.totalBytes),
        fileCount: stats.fileCount,
        mtimeMs: st ? st.mtimeMs : 0,
      });

      // Check well-known non-critical bloat folders inside a conversation
      const subTargets = [
        path.join(convDir, 'browser_sandbox', 'downloads'),
        path.join(convDir, 'scratch'),
      ];
      for (const sub of subTargets) {
        if (!fs.existsSync(sub)) continue;
        const subStats = getDirectorySize(sub);
        if (subStats.totalBytes >= 10 * MB) {
          heavySubfolders.push({
            productId: root.id,
            conversationId: conv.name,
            path: sub,
            kind: sub.endsWith('downloads') ? 'browser_downloads' : 'scratch',
            sizeBytes: subStats.totalBytes,
            sizeMB: bytesToMB(subStats.totalBytes),
            fileCount: subStats.fileCount,
          });
        }
      }
    }
  }

  conversations.sort((a, b) => b.sizeBytes - a.sizeBytes);
  heavySubfolders.sort((a, b) => b.sizeBytes - a.sizeBytes);

  return {
    totalBytes,
    totalMB: bytesToMB(totalBytes),
    conversationCount: conversations.length,
    largestConversations: conversations.slice(0, 10),
    heavySubfolders: heavySubfolders.slice(0, 15),
  };
}

/**
 * Inspects Windows Push Notification SQLite WAL & Antigravity notification registry toggle.
 */
export function scanWindowsNotifications(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return null;
  const notifDir = getWindowsNotificationDir(platform, env);
  const files = [];
  let walSizeMB = 0;

  if (notifDir) {
    for (const name of ['wpndatabase.db', 'wpndatabase.db-wal', 'wpndatabase.db-shm']) {
      const fullPath = path.join(notifDir, name);
      const st = safeStat(fullPath);
      if (st) {
        const sizeMB = bytesToMB(st.size);
        if (name === 'wpndatabase.db-wal') walSizeMB = sizeMB;
        files.push({ name, path: fullPath, sizeBytes: st.size, sizeMB, mtimeMs: st.mtimeMs });
      }
    }
  }

  let notificationEnabled = 'unknown';
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Get-ChildItem 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match 'antigravity' } | ForEach-Object { $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue; if ($null -eq $p.Enabled) { 'default_on' } elseif ($p.Enabled -eq 0) { 'disabled' } else { 'enabled' } } | Select-Object -First 1`,
      ],
      { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    if (out) notificationEnabled = out;
  } catch {
    // Non-fatal
  }

  return {
    directory: notifDir,
    walSizeMB,
    notificationEnabled,
    files,
  };
}

/**
 * Collects cross-platform host memory, physical disk topology, TRIM status, and Antigravity version.
 */
export function collectHostTelemetry(platform = process.platform, env = process.env) {
  const totalRamGB = bytesToGB(os.totalmem());
  const freeRamGB = bytesToGB(os.freemem());
  const usedRamPct = round2(((os.totalmem() - os.freemem()) / os.totalmem()) * 100);

  const telemetry = {
    platform,
    release: os.release(),
    arch: os.arch(),
    totalRamGB,
    freeRamGB,
    usedRamPct,
    ramDiskSafe: totalRamGB >= 24,
    physicalDisks: [],
    trimEnabled: null,
    antigravityVersion: null,
  };

  if (platform === 'win32') {
    try {
      const psScript = `
$disks = @(Get-PhysicalDisk -ErrorAction SilentlyContinue | Select-Object FriendlyName, MediaType, BusType, HealthStatus, @{N='SizeGB';E={[math]::Round($_.Size/1GB,1)}})
$trim = (fsutil behavior query DisableDeleteNotify 2>$null) -join '; '
$exe = "$env:LOCALAPPDATA\\Programs\\antigravity\\Antigravity.exe"
$ver = if (Test-Path $exe) { (Get-Item $exe).VersionInfo.FileVersion } else { $null }
[PSCustomObject]@{ disks = $disks; trim = $trim; version = $ver } | ConvertTo-Json -Depth 4 -Compress
`;
      const raw = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { encoding: 'utf8', timeout: 6000, stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim();

      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed.disks) {
          telemetry.physicalDisks = Array.isArray(parsed.disks) ? parsed.disks : [parsed.disks];
        }
        if (typeof parsed.trim === 'string') {
          telemetry.trimEnabled = /NTFS DisableDeleteNotify\s*=\s*0/i.test(parsed.trim);
        }
        if (parsed.version) {
          telemetry.antigravityVersion = parsed.version;
        }
      }
    } catch {
      // Non-fatal
    }
  } else {
    // macOS / Linux version inspection from package.json or Info.plist
    const bins = discoverInstalledBinaries(platform, env);
    for (const binPath of bins) {
      try {
        const txt = fs.readFileSync(binPath, 'utf8');
        if (binPath.endsWith('package.json')) {
          const pkg = JSON.parse(txt);
          if (pkg.version) {
            telemetry.antigravityVersion = pkg.version;
            break;
          }
        } else if (binPath.endsWith('Info.plist')) {
          const m = txt.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
          if (m) {
            telemetry.antigravityVersion = m[1];
            break;
          }
        }
      } catch {
        // Ignore
      }
    }
  }

  return telemetry;
}

/**
 * Checks whether an installed Antigravity version string is in the known
 * LogProgress O_TRUNC affected range (<= 2.40.0).
 */
export function isKnownAffectedVersion(versionStr) {
  if (!versionStr) return null;
  const parts = String(versionStr)
    .trim()
    .split('.')
    .map((p) => Number.parseInt(p, 10));
  if (parts.length < 2 || parts.some((n) => Number.isNaN(n))) return null;
  const [major, minor, patch = 0] = parts;
  if (major < 2) return true;
  if (major === 2 && (minor < 40 || (minor === 40 && patch === 0))) return true;
  return false;
}

/**
 * Runs a full doctor audit across all Antigravity products and OS risk factors.
 */
export function runDoctorAudit({ config, env = process.env, platform = process.platform, extraRoots = [] }) {
  const productRoots = discoverProductRoots({ env, extraRoots });
  const taskLogs = scanAllTaskLogs(productRoots);
  const conversations = scanConversations(productRoots);
  const brain = scanBrainStorage(productRoots);
  const electronDirs = discoverElectronCacheDirs(platform, env).map((dir) => {
    const s = getDirectorySize(dir);
    return { path: dir, sizeMB: bytesToMB(s.totalBytes), fileCount: s.fileCount };
  });
  const windowsNotifications = scanWindowsNotifications(platform, env);
  const host = collectHostTelemetry(platform, env);

  const findings = [];

  // 1. Version risk
  const affected = isKnownAffectedVersion(host.antigravityVersion);
  if (affected === true) {
    findings.push({
      severity: 'warn',
      code: 'AFFECTED_VERSION',
      message: `Installed Antigravity v${host.antigravityVersion} is in the range affected by the LogProgress O_TRUNC task-log rewrite bug (GitHub Issue #1641). Keep Disk Shield hooks enabled until an upstream fix ships.`,
    });
  }

  // 2. Task logs
  const bloatedLogs = taskLogs.filter((l) => l.sizeMB >= config.taskLogWarnMB);
  if (bloatedLogs.length > 0) {
    const top = bloatedLogs[0];
    findings.push({
      severity: top.sizeMB >= config.taskLogCriticalMB ? 'critical' : 'warn',
      code: 'BLOATED_TASK_LOG',
      message: `Found ${bloatedLogs.length} task-*.log file(s) >= ${config.taskLogWarnMB} MB (largest: ${top.sizeMB} MB, projected up to ${top.projectedGBPerHour} GB/hr if actively writing).`,
    });
  } else {
    findings.push({
      severity: 'ok',
      code: 'TASK_LOGS_HEALTHY',
      message: `All ${taskLogs.length} task-*.log file(s) are small (largest: ${taskLogs[0]?.sizeMB ?? 0} MB). No quadratic write amplification currently active.`,
    });
  }

  // 3. SQLite WAL
  const bloatedWals = conversations.largestWals.filter((w) => w.sizeMB >= config.walWarnMB);
  if (bloatedWals.length > 0) {
    findings.push({
      severity: 'warn',
      code: 'BLOATED_SQLITE_WAL',
      message: `Found ${bloatedWals.length} conversation .db-wal file(s) >= ${config.walWarnMB} MB (largest: ${bloatedWals[0].sizeMB} MB). Restart Antigravity cleanly so SQLite can checkpoint.`,
    });
  }

  // 4. Windows Notifications WAL
  if (windowsNotifications) {
    if (windowsNotifications.walSizeMB >= config.wpnWalWarnMB) {
      findings.push({
        severity: 'warn',
        code: 'WPN_WAL_BLOAT',
        message: `Windows wpndatabase.db-wal is ${windowsNotifications.walSizeMB} MB. Disable Antigravity notifications in Windows Settings -> System -> Notifications.`,
      });
    } else if (windowsNotifications.notificationEnabled !== 'disabled') {
      findings.push({
        severity: 'info',
        code: 'WPN_NOTIFICATIONS_ON',
        message: `Antigravity Windows notifications appear enabled (${windowsNotifications.notificationEnabled}). Turning them off prevents wpndatabase.db-wal write amplification during long agent runs.`,
      });
    }
  }

  // 5. Brain bloat
  if (brain.totalMB >= config.brainBloatWarnMB && brain.heavySubfolders.length > 0) {
    const top = brain.heavySubfolders[0];
    findings.push({
      severity: 'info',
      code: 'BRAIN_STAGING_BLOAT',
      message: `brain/ uses ${brain.totalMB} MB across ${brain.conversationCount} conversations. Largest non-critical subfolder: ${top.sizeMB} MB (${top.kind}) in conversation ${top.conversationId}.`,
    });
  }

  // 6. Single-disk & RAM pressure advice
  if (host.physicalDisks.length === 1) {
    findings.push({
      severity: 'info',
      code: 'SINGLE_PHYSICAL_DISK',
      message: `Single physical SSD detected (${host.physicalDisks[0].FriendlyName || 'Disk 0'}). Moving data between partitions (e.g. C: to D:) will NOT reduce physical SSD wear.`,
    });
  }
  if (!host.ramDiskSafe) {
    findings.push({
      severity: 'info',
      code: 'RAM_PRESSURE_WARNING',
      message: `Host RAM is ${host.totalRamGB} GB (${host.usedRamPct}% in use). Do NOT create a RAM disk for .gemini — shrinking available RAM increases OS swap/pagefile SSD writes.`,
    });
  }

  return {
    timestamp: new Date().toISOString(),
    config,
    host,
    productRoots: productRoots.map((r) => ({ id: r.id, label: r.label, rootPath: r.rootPath })),
    summary: {
      taskLogCount: taskLogs.length,
      largestTaskLogMB: taskLogs[0]?.sizeMB ?? 0,
      conversationsTotalMB: conversations.totalMB,
      largestConversationDbMB: conversations.largestDbs[0]?.sizeMB ?? 0,
      largestWalMB: conversations.largestWals[0]?.sizeMB ?? 0,
      brainTotalMB: brain.totalMB,
      electronCacheTotalMB: round2(electronDirs.reduce((acc, d) => acc + d.sizeMB, 0)),
    },
    taskLogs: taskLogs.slice(0, 15),
    conversations,
    brain,
    electronDirs,
    windowsNotifications,
    findings,
  };
}

/**
 * Finds safe cleanup candidates (never touches conversations/*.db* or recently active sessions).
 */
export function planSafeCleanup({
  productRoots,
  staleDays = 7,
  includeHeavyStaging = false,
  minStagingMB = 25,
  activeProtectMinutes = 60,
}) {
  const now = Date.now();
  const staleCutoff = now - staleDays * 24 * 3600 * 1000;
  const activeCutoff = now - activeProtectMinutes * 60 * 1000;
  const candidates = [];

  for (const root of productRoots) {
    if (!fs.existsSync(root.brainDir)) continue;
    for (const conv of safeReaddir(root.brainDir)) {
      if (!conv.isDirectory()) continue;
      const convDir = path.join(root.brainDir, conv.name);

      // 1. Stale task-*.log files (always safe to remove once inactive & older than staleDays)
      const tasks = scanConversationTaskLogs(convDir);
      for (const task of tasks) {
        if (task.mtimeMs < staleCutoff && task.mtimeMs < activeCutoff) {
          candidates.push({
            kind: 'stale_task_log',
            path: task.path,
            isDir: false,
            sizeBytes: task.sizeBytes,
            sizeMB: task.sizeMB,
            conversationId: conv.name,
            reason: `Inactive task log older than ${staleDays} day(s)`,
          });
        }
      }

      // 2. Optional heavy browser_sandbox/downloads or scratch folders in inactive conversations
      if (includeHeavyStaging) {
        const subTargets = [
          { kind: 'browser_downloads', dir: path.join(convDir, 'browser_sandbox', 'downloads') },
          { kind: 'scratch_staging', dir: path.join(convDir, 'scratch') },
        ];
        for (const t of subTargets) {
          if (!fs.existsSync(t.dir)) continue;
          const st = safeStat(t.dir);
          if (!st || st.mtimeMs >= activeCutoff) continue;
          const stats = getDirectorySize(t.dir);
          if (stats.totalBytes >= minStagingMB * MB) {
            candidates.push({
              kind: t.kind,
              path: t.dir,
              isDir: true,
              sizeBytes: stats.totalBytes,
              sizeMB: bytesToMB(stats.totalBytes),
              conversationId: conv.name,
              reason: `Large ${t.kind} folder (>= ${minStagingMB} MB) in inactive conversation`,
            });
          }
        }
      }
    }
  }

  candidates.sort((a, b) => b.sizeBytes - a.sizeBytes);
  const totalBytes = candidates.reduce((acc, c) => acc + c.sizeBytes, 0);
  return {
    candidates,
    totalBytes,
    totalMB: bytesToMB(totalBytes),
  };
}

/**
 * Executes cleanup strictly on verified safe paths (refuses to touch conversations/*.db*).
 */
export function applySafeCleanup(candidates) {
  const deleted = [];
  const skipped = [];

  for (const item of candidates) {
    const normalized = path.resolve(item.path);
    const lower = normalized.toLowerCase();

    // Hardcoded safety invariants — never touch conversation SQLite DBs or WALs
    if (
      lower.includes(`${path.sep}conversations${path.sep}`) ||
      lower.endsWith('.db') ||
      lower.endsWith('.db-wal') ||
      lower.endsWith('.db-shm')
    ) {
      skipped.push({ ...item, skipReason: 'Protected database path' });
      continue;
    }

    // Must reside inside a `brain` directory
    if (!lower.includes(`${path.sep}brain${path.sep}`)) {
      skipped.push({ ...item, skipReason: 'Outside brain directory' });
      continue;
    }

    try {
      if (item.isDir) {
        fs.rmSync(normalized, { recursive: true, force: true });
      } else {
        fs.unlinkSync(normalized);
      }
      deleted.push(item);
    } catch (err) {
      skipped.push({ ...item, skipReason: err.message });
    }
  }

  const reclaimedBytes = deleted.reduce((acc, d) => acc + d.sizeBytes, 0);
  return {
    deleted,
    skipped,
    reclaimedBytes,
    reclaimedMB: bytesToMB(reclaimedBytes),
  };
}
