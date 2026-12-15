import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  discoverElectronCacheDirs,
  discoverInstalledBinaries,
  discoverProductRoots,
  getGeminiHome,
  getWindowsNotificationDir,
} from './discovery.mjs';

const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;

const MEDIA_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.mp4', '.webm', '.gif']);

export function round2(n) {
  return Math.round(n * 100) / 100;
}

export function bytesToMB(bytes) {
  return round2(bytes / MB);
}

export function bytesToGB(bytes) {
  return round2(bytes / GB);
}

export function formatDeltaBytes(deltaBytes) {
  const sign = deltaBytes >= 0 ? '+' : '-';
  const abs = Math.abs(deltaBytes);
  if (abs < KB) return `${sign}${abs} B`;
  if (abs < MB) return `${sign}${Math.round(abs / KB)} KB`;
  return `${sign}${round2(abs / MB)} MB`;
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
  let mediaBytes = 0;
  let mediaCount = 0;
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
          const ext = path.extname(entry.name).toLowerCase();
          if (MEDIA_EXTS.has(ext)) {
            mediaBytes += st.size;
            mediaCount += 1;
          }
        }
      }
    }
  }

  return { totalBytes, fileCount, mediaBytes, mediaCount };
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
 * Scans orphaned temporary files directly under ~/.gemini (e.g. projects.json.*.tmp).
 */
export function scanOrphanTmpFiles(env = process.env) {
  const geminiHome = getGeminiHome(env);
  const results = [];
  for (const entry of safeReaddir(geminiHome)) {
    if (!entry.isFile() || !/\.tmp$/i.test(entry.name)) continue;
    const fullPath = path.join(geminiHome, entry.name);
    const st = safeStat(fullPath);
    if (!st) continue;
    results.push({
      name: entry.name,
      path: fullPath,
      sizeBytes: st.size,
      sizeMB: bytesToMB(st.size),
      mtimeMs: st.mtimeMs,
    });
  }
  return results;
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
 * Audits brain/ directories to find largest conversations, media bloat, and heavy staging folders.
 */
export function scanBrainStorage(productRoots) {
  const conversations = [];
  const heavySubfolders = [];
  let totalBytes = 0;
  let totalMediaBytes = 0;
  let totalMediaCount = 0;

  for (const root of productRoots) {
    if (!fs.existsSync(root.brainDir)) continue;
    for (const conv of safeReaddir(root.brainDir)) {
      if (!conv.isDirectory()) continue;
      const convDir = path.join(root.brainDir, conv.name);
      const stats = getDirectorySize(convDir);
      totalBytes += stats.totalBytes;
      totalMediaBytes += stats.mediaBytes;
      totalMediaCount += stats.mediaCount;

      const st = safeStat(convDir);
      conversations.push({
        productId: root.id,
        conversationId: conv.name,
        path: convDir,
        sizeBytes: stats.totalBytes,
        sizeMB: bytesToMB(stats.totalBytes),
        fileCount: stats.fileCount,
        mediaMB: bytesToMB(stats.mediaBytes),
        mtimeMs: st ? st.mtimeMs : 0,
      });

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
    mediaBytes: totalMediaBytes,
    mediaMB: bytesToMB(totalMediaBytes),
    mediaCount: totalMediaCount,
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
 * Sets user-level HKCU Windows notification toggle for Antigravity (no admin required).
 */
export function setWindowsNotificationState(enabled, platform = process.platform) {
  if (platform !== 'win32') {
    return { supported: false, message: 'Windows notification toggle only applies on Windows.' };
  }
  const value = enabled ? 1 : 0;
  const script = `
$root = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings'
$keys = @(Get-ChildItem $root -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match 'antigravity' })
if ($keys.Count -eq 0) {
  $newKey = Join-Path $root 'electron.app.Antigravity'
  New-Item -Path $newKey -Force | Out-Null
  $keys = @(Get-Item $newKey)
}
$updated = @()
foreach ($k in $keys) {
  New-ItemProperty -Path $k.PSPath -Name 'Enabled' -Value ${value} -PropertyType DWord -Force | Out-Null
  $updated += $k.PSChildName
}
$updated | ConvertTo-Json -Compress
`;
  const raw = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
  const parsed = raw ? JSON.parse(raw) : [];
  const keys = Array.isArray(parsed) ? parsed : [parsed];
  return {
    supported: true,
    enabled: Boolean(enabled),
    keys,
  };
}

/**
 * Disambiguates Chromium Renderer <-> GPU Mojo IPC (in RAM) from real physical SSD writes
 * on Windows so users aren't misled by Task Manager's combined I/O Write Bytes column.
 */
export function inspectProcessVsDiskIO(platform = process.platform) {
  if (platform !== 'win32') {
    return {
      supported: false,
      note: 'Process IPC vs PhysicalDisk sampling is currently implemented for Windows. On macOS use Activity Monitor -> Disk; on Linux use iotop or /proc/<pid>/io.',
    };
  }

  try {
    const psScript = `
$procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'antigravity|language_server' })
$rendererWrite = 0L; $gpuRead = 0L; $lsWrite = 0L; $totalRam = 0L
foreach ($p in $procs) {
  $totalRam += [int64]$p.WorkingSetSize
  if ($p.Name -match 'language_server') { $lsWrite += [int64]$p.WriteTransferCount }
  elseif ($p.CommandLine -match '--type=renderer') { $rendererWrite += [int64]$p.WriteTransferCount }
  elseif ($p.CommandLine -match '--type=gpu-process') { $gpuRead += [int64]$p.ReadTransferCount }
}
$samples = @(Get-Counter -Counter '\\PhysicalDisk(_Total)\\Disk Write Bytes/sec' -SampleInterval 1 -MaxSamples 2 -ErrorAction SilentlyContinue | ForEach-Object { $_.CounterSamples[0].CookedValue })
$avgDiskKBps = if ($samples.Count -gt 0) { [math]::Round((($samples | Measure-Object -Average).Average) / 1024, 1) } else { $null }
[PSCustomObject]@{
  processCount = $procs.Count
  totalRamMB = [math]::Round($totalRam / 1MB, 1)
  rendererWriteGB = [math]::Round($rendererWrite / 1GB, 3)
  gpuReadGB = [math]::Round($gpuRead / 1GB, 3)
  languageServerWriteMB = [math]::Round($lsWrite / 1MB, 2)
  physicalDiskAvgWriteKBps = $avgDiskKBps
} | ConvertTo-Json -Compress
`;
    const raw = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();

    if (!raw) return { supported: false, note: 'Could not read Windows process I/O counters.' };
    const data = JSON.parse(raw);

    // Heuristic: if rendererWriteGB >= 0.5 GB and gpuReadGB is within 25% of it,
    // virtually all of renderer's WriteTransferCount is in-RAM Chromium Mojo IPC.
    const ratio = data.rendererWriteGB > 0 ? data.gpuReadGB / data.rendererWriteGB : 0;
    const likelyRamIpc = data.rendererWriteGB >= 0.5 && ratio >= 0.75 && ratio <= 1.25;

    return {
      supported: true,
      ...data,
      likelyRamIpc,
      explanation: likelyRamIpc
        ? `Antigravity renderer WriteTransferCount (${data.rendererWriteGB} GB) closely matches gpu-process ReadTransferCount (${data.gpuReadGB} GB). This is in-RAM Chromium Mojo IPC traffic, NOT physical SSD wear.`
        : `No large Renderer<->GPU IPC mirror detected. Physical disk average write rate during sample: ${data.physicalDiskAvgWriteKBps ?? 'N/A'} KB/s.`,
    };
  } catch {
    return { supported: false, note: 'Failed to sample Windows I/O counters.' };
  }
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
 * Classifies an installed Antigravity version string against GitHub Issue #1641
 * (LogProgress O_TRUNC full-buffer rewrite -> fixed with O_APPEND in Desktop >= 2.40.1 / CLI >= 1.5.31).
 *
 * Returns: 'affected' | 'fixed' | 'unknown'
 */
export function classifyIssue1641Version(versionStr) {
  if (!versionStr) return 'unknown';
  const parts = String(versionStr)
    .trim()
    .replace(/^v/i, '')
    .split('.')
    .map((p) => Number.parseInt(p, 10));
  if (parts.length < 2 || parts.some((n) => Number.isNaN(n))) return 'unknown';
  const [major, minor, patch = 0] = parts;

  // CLI track (1.x): fixed in 1.5.31+
  if (major === 1) {
    if (minor < 5 || (minor === 5 && patch <= 30)) return 'affected';
    return 'fixed';
  }
  // Pre-1.0 builds
  if (major < 1) return 'affected';

  // Desktop / language_server track (2.x+): fixed in 2.40.1+ (empirically verified on 2.41.1)
  if (major === 2 && (minor < 40 || (minor === 40 && patch === 0))) {
    return 'affected';
  }
  return 'fixed';
}

/**
 * Backwards-compatible boolean helper: true when confirmed affected, false when fixed, null when unknown.
 */
export function isKnownAffectedVersion(versionStr) {
  const status = classifyIssue1641Version(versionStr);
  if (status === 'affected') return true;
  if (status === 'fixed') return false;
  return null;
}

/**
 * Runs a full doctor audit across all Antigravity products and OS risk factors.
 */
export function runDoctorAudit({ config, env = process.env, platform = process.platform, extraRoots = [] }) {
  const productRoots = discoverProductRoots({ env, extraRoots });
  const taskLogs = scanAllTaskLogs(productRoots);
  const orphanTmps = scanOrphanTmpFiles(env);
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
  const versionStatus = classifyIssue1641Version(host.antigravityVersion);
  if (versionStatus === 'affected') {
    findings.push({
      severity: 'warn',
      code: 'AFFECTED_VERSION',
      message: `Installed Antigravity v${host.antigravityVersion} is affected by the LogProgress O_TRUNC task-log rewrite bug (GitHub Issue #1641). Upgrade to Desktop >= 2.40.1 / CLI >= 1.5.31 and keep Disk Shield hooks enabled.`,
    });
  } else if (versionStatus === 'fixed') {
    findings.push({
      severity: 'ok',
      code: 'ISSUE_1641_FIXED',
      message: `Installed Antigravity v${host.antigravityVersion} includes the upstream Issue #1641 O_APPEND fix (Desktop >= 2.40.1 / CLI >= 1.5.31). Disk Shield continues protecting against SQLite WAL churn, Windows WPN WAL, and runaway output/storage bloat.`,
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
      message: `Found ${bloatedWals.length} conversation .db-wal file(s) >= ${config.walWarnMB} MB (largest: ${bloatedWals[0].sizeMB} MB). Restart Antigravity cleanly or start a new conversation so SQLite can checkpoint.`,
    });
  }

  // 4. Windows Notifications WAL
  if (windowsNotifications) {
    if (windowsNotifications.walSizeMB >= config.wpnWalWarnMB) {
      findings.push({
        severity: 'warn',
        code: 'WPN_WAL_BLOAT',
        message: `Windows wpndatabase.db-wal is ${windowsNotifications.walSizeMB} MB. Run \`disk-shield harden --disable-win-notifications\` or disable Antigravity in Windows Settings -> System -> Notifications.`,
      });
    } else if (windowsNotifications.notificationEnabled !== 'disabled') {
      findings.push({
        severity: 'info',
        code: 'WPN_NOTIFICATIONS_ON',
        message: `Antigravity Windows notifications appear enabled (${windowsNotifications.notificationEnabled}, WAL: ${windowsNotifications.walSizeMB} MB). Run \`disk-shield harden --disable-win-notifications\` to prevent background WAL churn.`,
      });
    }
  }

  // 5. Brain storage & media breakdown
  if (brain.totalMB >= config.brainBloatWarnMB && brain.heavySubfolders.length > 0) {
    const top = brain.heavySubfolders[0];
    findings.push({
      severity: 'info',
      code: 'BRAIN_STAGING_BLOAT',
      message: `brain/ uses ${brain.totalMB} MB across ${brain.conversationCount} conversations (${brain.mediaMB} MB in ${brain.mediaCount} images/videos). Largest non-critical subfolder: ${top.sizeMB} MB (${top.kind}) in ${top.conversationId}.`,
    });
  } else if (brain.mediaMB >= 200) {
    findings.push({
      severity: 'info',
      code: 'BRAIN_MEDIA_FOOTPRINT',
      message: `brain/ stores ${brain.mediaMB} MB across ${brain.mediaCount} screenshot/video artifacts (total brain/: ${brain.totalMB} MB).`,
    });
  }

  // 6. Orphaned .tmp files
  if (orphanTmps.length > 0) {
    findings.push({
      severity: 'info',
      code: 'ORPHAN_TMP_FILES',
      message: `Found ${orphanTmps.length} orphaned .tmp file(s) in ~/.gemini (cleanable via \`disk-shield clean --include-tmp\`).`,
    });
  }

  // 7. Single-disk & RAM pressure advice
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
      brainMediaMB: brain.mediaMB,
      brainMediaCount: brain.mediaCount,
      electronCacheTotalMB: round2(electronDirs.reduce((acc, d) => acc + d.sizeMB, 0)),
      orphanTmpCount: orphanTmps.length,
    },
    taskLogs: taskLogs.slice(0, 15),
    orphanTmps,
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
  env = process.env,
  staleDays = 7,
  includeHeavyStaging = false,
  includeOrphanTmp = false,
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

  if (includeOrphanTmp) {
    for (const tmp of scanOrphanTmpFiles(env)) {
      if (tmp.mtimeMs < activeCutoff) {
        candidates.push({
          kind: 'orphan_tmp',
          path: tmp.path,
          isDir: false,
          sizeBytes: tmp.sizeBytes,
          sizeMB: tmp.sizeMB,
          conversationId: 'global',
          reason: 'Orphaned temporary file in ~/.gemini',
        });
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

    if (
      lower.includes(`${path.sep}conversations${path.sep}`) ||
      lower.endsWith('.db') ||
      lower.endsWith('.db-wal') ||
      lower.endsWith('.db-shm')
    ) {
      skipped.push({ ...item, skipReason: 'Protected database path' });
      continue;
    }

    const isSafeBrainTarget = lower.includes(`${path.sep}brain${path.sep}`);
    const isSafeGeminiTmp =
      item.kind === 'orphan_tmp' &&
      lower.endsWith('.tmp') &&
      path.basename(path.dirname(normalized)).toLowerCase() === '.gemini';

    if (!isSafeBrainTarget && !isSafeGeminiTmp) {
      skipped.push({ ...item, skipReason: 'Outside permitted cleanup scope' });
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
