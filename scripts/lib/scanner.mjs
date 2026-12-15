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
const MAX_SCAN_DEPTH = 24;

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

function safeLstat(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch {
    return null;
  }
}

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

/**
 * Cycle-safe, depth-bounded directory size traversal (guards against NTFS junctions & symlink loops).
 */
export function getDirectorySize(dirPath, { maxDepth = MAX_SCAN_DEPTH } = {}) {
  let totalBytes = 0;
  let fileCount = 0;
  let mediaBytes = 0;
  let mediaCount = 0;
  const visitedDirs = new Set();
  const stack = [{ dir: dirPath, depth: 0 }];

  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    if (depth > maxDepth) continue;

    const dirStat = safeLstat(dir);
    if (!dirStat || dirStat.isSymbolicLink()) continue;
    const dirKey = `${dirStat.dev}:${dirStat.ino}`;
    if (dirStat.ino && visitedDirs.has(dirKey)) continue;
    if (dirStat.ino) visitedDirs.add(dirKey);

    const entries = safeReaddir(dir);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push({ dir: fullPath, depth: depth + 1 });
      } else if (entry.isFile()) {
        const st = safeLstat(fullPath);
        if (st && !st.isSymbolicLink()) {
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
  const now = Date.now();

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
      ageSeconds: Math.max(0, Math.round((now - st.mtimeMs) / 1000)),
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
      if (!conv.isDirectory() || conv.isSymbolicLink()) continue;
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
 * Single-pass traversal of brain/ across all product roots: collects task-*.log files,
 * conversation sizes, media footprint, AND heavy downloads/scratch folders WITHOUT
 * double-walking any directory (2x faster I/O).
 */
export function scanBrainAndTaskLogsSinglePass(productRoots) {
  const conversations = [];
  const heavySubfolders = [];
  const taskLogs = [];
  let totalBytes = 0;
  let totalMediaBytes = 0;
  let totalMediaCount = 0;
  const now = Date.now();

  for (const root of productRoots) {
    if (!fs.existsSync(root.brainDir)) continue;
    for (const conv of safeReaddir(root.brainDir)) {
      if (!conv.isDirectory() || conv.isSymbolicLink()) continue;
      const convDir = path.join(root.brainDir, conv.name);
      const convStat = safeLstat(convDir);
      if (!convStat || convStat.isSymbolicLink()) continue;

      const downloadsPrefix = path.join(convDir, 'browser_sandbox', 'downloads') + path.sep;
      const scratchPrefix = path.join(convDir, 'scratch') + path.sep;
      const tasksDirExact = path.join(convDir, '.system_generated', 'tasks');

      let convBytes = 0;
      let convFiles = 0;
      let convMediaBytes = 0;
      let downloadsBytes = 0;
      let downloadsFiles = 0;
      let scratchBytes = 0;
      let scratchFiles = 0;

      const visited = new Set();
      const stack = [{ dir: convDir, depth: 0 }];

      while (stack.length > 0) {
        const { dir, depth } = stack.pop();
        if (depth > MAX_SCAN_DEPTH) continue;

        const ds = safeLstat(dir);
        if (!ds || ds.isSymbolicLink()) continue;
        const key = `${ds.dev}:${ds.ino}`;
        if (ds.ino && visited.has(key)) continue;
        if (ds.ino) visited.add(key);

        const isTasksDir = dir === tasksDirExact;
        const entries = safeReaddir(dir);
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            stack.push({ dir: fullPath, depth: depth + 1 });
          } else if (entry.isFile()) {
            const st = safeLstat(fullPath);
            if (!st || st.isSymbolicLink()) continue;

            convBytes += st.size;
            convFiles += 1;

            const ext = path.extname(entry.name).toLowerCase();
            if (MEDIA_EXTS.has(ext)) {
              convMediaBytes += st.size;
              totalMediaBytes += st.size;
              totalMediaCount += 1;
            }

            if (fullPath.startsWith(downloadsPrefix)) {
              downloadsBytes += st.size;
              downloadsFiles += 1;
            } else if (fullPath.startsWith(scratchPrefix)) {
              scratchBytes += st.size;
              scratchFiles += 1;
            }

            if (isTasksDir && /^task-.*\.log$/i.test(entry.name)) {
              taskLogs.push({
                name: entry.name,
                path: fullPath,
                sizeBytes: st.size,
                sizeMB: bytesToMB(st.size),
                mtimeMs: st.mtimeMs,
                ageSeconds: Math.max(0, Math.round((now - st.mtimeMs) / 1000)),
                projectedGBPerHour: projectHourlyRewriteGB(st.size),
                productId: root.id,
                productLabel: root.label,
                conversationId: conv.name,
              });
            }
          }
        }
      }

      totalBytes += convBytes;
      conversations.push({
        productId: root.id,
        conversationId: conv.name,
        path: convDir,
        sizeBytes: convBytes,
        sizeMB: bytesToMB(convBytes),
        fileCount: convFiles,
        mediaMB: bytesToMB(convMediaBytes),
        mtimeMs: convStat.mtimeMs,
      });

      if (downloadsBytes >= 10 * MB) {
        heavySubfolders.push({
          productId: root.id,
          conversationId: conv.name,
          path: downloadsPrefix.slice(0, -1),
          kind: 'browser_downloads',
          sizeBytes: downloadsBytes,
          sizeMB: bytesToMB(downloadsBytes),
          fileCount: downloadsFiles,
        });
      }
      if (scratchBytes >= 10 * MB) {
        heavySubfolders.push({
          productId: root.id,
          conversationId: conv.name,
          path: scratchPrefix.slice(0, -1),
          kind: 'scratch',
          sizeBytes: scratchBytes,
          sizeMB: bytesToMB(scratchBytes),
          fileCount: scratchFiles,
        });
      }
    }
  }

  conversations.sort((a, b) => b.sizeBytes - a.sizeBytes);
  heavySubfolders.sort((a, b) => b.sizeBytes - a.sizeBytes);
  taskLogs.sort((a, b) => b.sizeBytes - a.sizeBytes);

  return {
    taskLogs,
    brain: {
      totalBytes,
      totalMB: bytesToMB(totalBytes),
      mediaBytes: totalMediaBytes,
      mediaMB: bytesToMB(totalMediaBytes),
      mediaCount: totalMediaCount,
      conversationCount: conversations.length,
      allConversationIds: new Set(conversations.map((c) => c.conversationId)),
      largestConversations: conversations.slice(0, 10),
      heavySubfolders: heavySubfolders.slice(0, 15),
    },
  };
}

/**
 * Backwards-compatible wrapper for brain-only storage scans.
 */
export function scanBrainStorage(productRoots) {
  return scanBrainAndTaskLogsSinglePass(productRoots).brain;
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
 * Scans SQLite conversation DBs and .db-wal sidecar files across all roots,
 * including WAL-to-DB ratio anomalies that risk slow checkpoints or corruption.
 */
export function scanConversations(productRoots) {
  const dbs = [];
  const wals = [];
  const dbSizeById = new Map();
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
        dbSizeById.set(entry.name.slice(0, -3), st.size);
      }
    }
  }

  // Flag WALs that are both >= 4 MB and >= 2x larger than their parent .db (checkpoint starvation)
  const starvedWals = [];
  for (const w of wals) {
    const convId = w.name.slice(0, -7);
    const parentBytes = dbSizeById.get(convId) || 0;
    if (w.sizeBytes >= 4 * MB && parentBytes > 0 && w.sizeBytes >= parentBytes * 2) {
      starvedWals.push({
        ...w,
        parentDbMB: bytesToMB(parentBytes),
        walToDbRatio: round2(w.sizeBytes / parentBytes),
      });
    }
  }

  dbs.sort((a, b) => b.sizeBytes - a.sizeBytes);
  wals.sort((a, b) => b.sizeBytes - a.sizeBytes);

  return {
    totalBytes,
    totalMB: bytesToMB(totalBytes),
    dbCount: dbs.length,
    walCount: wals.length,
    dbIds: new Set(dbSizeById.keys()),
    largestDbs: dbs.slice(0, 10),
    largestWals: wals.slice(0, 10),
    starvedWals,
  };
}

/**
 * Fast Windows notification registry reader using native `reg.exe` (~15ms vs ~600ms PowerShell!).
 */
function readWindowsNotificationStatusFast() {
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings', '/s', '/f', 'antigravity', '/k'],
      { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const keyLine = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /^HKEY_CURRENT_USER\\/i.test(l) && /antigravity/i.test(l));
    if (!keyLine) return 'default_on';

    const valOut = execFileSync(
      'reg.exe',
      ['query', keyLine, '/v', 'Enabled'],
      { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    if (/Enabled\s+REG_DWORD\s+0x0\b/i.test(valOut)) return 'disabled';
    if (/Enabled\s+REG_DWORD\s+0x1\b/i.test(valOut)) return 'enabled';
    return 'default_on';
  } catch {
    // Missing `Enabled` value means Windows default (enabled)
    return 'default_on';
  }
}

/**
 * Inspects Windows Push Notification SQLite WAL & Antigravity notification toggle (zero PowerShell!).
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

  return {
    directory: notifDir,
    walSizeMB,
    notificationEnabled: readWindowsNotificationStatusFast(),
    files,
  };
}

/**
 * Sets user-level HKCU Windows notification toggle for Antigravity via native `reg.exe` (~20ms, no admin).
 */
export function setWindowsNotificationState(enabled, platform = process.platform) {
  if (platform !== 'win32') {
    return { supported: false, message: 'Windows notification toggle only applies on Windows.' };
  }
  const baseKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings';
  let keys = [];
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', baseKey, '/s', '/f', 'antigravity', '/k'],
      { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    keys = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^HKEY_CURRENT_USER\\/i.test(l) && /antigravity/i.test(l));
  } catch {
    keys = [];
  }
  if (keys.length === 0) {
    keys = [`${baseKey}\\electron.app.Antigravity`];
  }

  const val = enabled ? '1' : '0';
  for (const key of keys) {
    execFileSync(
      'reg.exe',
      ['add', key, '/v', 'Enabled', '/t', 'REG_DWORD', '/d', val, '/f'],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  }

  return {
    supported: true,
    enabled: Boolean(enabled),
    keys: keys.map((k) => k.split('\\').pop()),
  };
}

/**
 * Disambiguates Chromium Renderer <-> GPU Mojo IPC (in RAM) from real physical SSD writes on Windows.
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
$rendererWrite = 0L; $gpuRead = 0L; $lsWrite = 0L; $lsRam = 0L; $totalRam = 0L
foreach ($p in $procs) {
  $totalRam += [int64]$p.WorkingSetSize
  if ($p.Name -match 'language_server') { $lsWrite += [int64]$p.WriteTransferCount; $lsRam += [int64]$p.WorkingSetSize }
  elseif ($p.CommandLine -match '--type=renderer') { $rendererWrite += [int64]$p.WriteTransferCount }
  elseif ($p.CommandLine -match '--type=gpu-process') { $gpuRead += [int64]$p.ReadTransferCount }
}
$samples = @(Get-Counter -Counter '\\PhysicalDisk(_Total)\\Disk Write Bytes/sec' -SampleInterval 1 -MaxSamples 2 -ErrorAction SilentlyContinue | ForEach-Object { $_.CounterSamples[0].CookedValue })
$avgDiskKBps = if ($samples.Count -gt 0) { [math]::Round((($samples | Measure-Object -Average).Average) / 1024, 1) } else { $null }
[PSCustomObject]@{
  processCount = $procs.Count
  totalRamMB = [math]::Round($totalRam / 1MB, 1)
  languageServerRamMB = [math]::Round($lsRam / 1MB, 1)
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
 * Reads `package.json` directly from an Electron `app.asar` binary archive in < 2ms (pure Node.js).
 */
export function readVersionFromAsar(asarPath) {
  let fd;
  try {
    fd = fs.openSync(asarPath, 'r');
    const hdr = Buffer.alloc(16);
    if (fs.readSync(fd, hdr, 0, 16, 0) < 16) return null;
    const headerPayloadSize = hdr.readUInt32LE(4);
    const jsonLen = hdr.readUInt32LE(12);
    // Sanity cap: reject corrupt or abnormally huge asar headers (> 16 MB)
    if (jsonLen === 0 || jsonLen > 16 * MB) return null;
    const jsonBuf = Buffer.alloc(jsonLen);
    if (fs.readSync(fd, jsonBuf, 0, jsonLen, 16) < jsonLen) return null;
    const tree = JSON.parse(jsonBuf.toString('utf8'));
    const pkgMeta = tree?.files?.['package.json'];
    if (!pkgMeta || !pkgMeta.size || pkgMeta.size > 256 * KB) return null;
    const pkgBuf = Buffer.alloc(pkgMeta.size);
    const dataOffset = headerPayloadSize + 8 + Number(pkgMeta.offset || 0);
    if (fs.readSync(fd, pkgBuf, 0, pkgMeta.size, dataOffset) < pkgMeta.size) return null;
    const pkg = JSON.parse(pkgBuf.toString('utf8'));
    const v = pkg.productVersion || pkg.version;
    return v ? String(v) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

/**
 * Fast version probe without spawning PowerShell: checks unpacked package.json,
 * Electron app.asar (pure Node.js, <2ms), macOS Info.plist, and Windows Uninstall registry.
 */
function readVersionFromManifest(platform, env) {
  const candidates = [];
  if (env.ANTIGRAVITY_INSTALL_DIR) {
    candidates.push(
      path.join(env.ANTIGRAVITY_INSTALL_DIR, 'resources', 'app', 'package.json'),
      path.join(env.ANTIGRAVITY_INSTALL_DIR, 'resources', 'app.asar'),
    );
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(localAppData, 'Programs', 'antigravity', 'resources', 'app', 'package.json'),
      path.join(localAppData, 'Programs', 'antigravity', 'resources', 'app.asar'),
      'C:\\Program Files\\Antigravity\\resources\\app\\package.json',
      'C:\\Program Files\\Antigravity\\resources\\app.asar',
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Antigravity.app/Contents/Info.plist',
      '/Applications/Antigravity.app/Contents/Resources/app.asar',
      path.join(os.homedir(), 'Applications', 'Antigravity.app', 'Contents', 'Info.plist'),
    );
  } else {
    candidates.push(
      ...discoverInstalledBinaries(platform, env),
      '/usr/share/antigravity/resources/app.asar',
      '/opt/Antigravity/resources/app.asar',
    );
  }

  for (const p of candidates) {
    try {
      if (p.endsWith('.asar')) {
        const v = readVersionFromAsar(p);
        if (v) return v;
        continue;
      }
      const txt = fs.readFileSync(p, 'utf8');
      if (p.endsWith('package.json')) {
        const pkg = JSON.parse(txt);
        const v = pkg.productVersion || pkg.version;
        if (v) return String(v);
      } else if (p.endsWith('Info.plist')) {
        const m = txt.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
        if (m) return m[1];
      }
    } catch {
      // Try next candidate
    }
  }

  // Fast Windows Uninstall registry fallback (~15ms, no PowerShell)
  if (platform === 'win32') {
    try {
      const out = execFileSync(
        'reg.exe',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', '/s', '/f', 'Antigravity', '/d'],
        { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const m = out.match(/DisplayName\s+REG_SZ\s+Antigravity\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)/i);
      if (m) return m[1];
    } catch {
      // Non-fatal
    }
  }

  return null;
}

/**
 * Fast Windows physical disk discovery via `reg.exe` (~20ms, zero PowerShell).
 */
function readWindowsDisksFast() {
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\disk\\Enum'],
      { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const disks = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.trim().match(/^\d+\s+REG_SZ\s+(.+)$/);
      if (!m) continue;
      const rawId = m[1].trim();
      const isUsb = /^USBSTOR\\/i.test(rawId);
      const venMatch = rawId.match(/Ven_([^&\\]+)/i);
      const prodMatch = rawId.match(/Prod_([^&\\]+)/i);
      const vendor = venMatch ? venMatch[1].replace(/_/g, ' ').trim() : '';
      const prod = prodMatch ? prodMatch[1].replace(/_/g, ' ').trim() : rawId;
      const friendly = `${vendor ? `${vendor} ` : ''}${prod}`.trim();
      const busType = isUsb ? 'USB' : /NVMe/i.test(rawId) ? 'NVMe' : 'SATA/SCSI';
      if (!isUsb) {
        disks.push({
          FriendlyName: friendly,
          BusType: busType,
          HealthStatus: 'Detected',
        });
      }
    }
    return disks;
  } catch {
    return [];
  }
}

/**
 * Fast Windows language_server.exe RAM usage via `tasklist.exe` (~250ms, zero PowerShell).
 */
function readWindowsLanguageServerRamFast() {
  try {
    const out = execFileSync(
      'tasklist.exe',
      ['/FI', 'IMAGENAME eq language_server.exe', '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let totalKB = 0;
    for (const line of out.split(/\r?\n/)) {
      if (!/language_server\.exe/i.test(line)) continue;
      const cols = line.split('","');
      const memCol = cols[4] || '';
      const digits = memCol.replace(/[^\d]/g, '');
      if (digits) totalKB += Number.parseInt(digits, 10);
    }
    return round2(totalKB / 1024);
  } catch {
    return null;
  }
}

/**
 * Collects cross-platform host memory, physical disk topology, TRIM status,
 * Antigravity version, and live language_server RAM usage with ZERO PowerShell overhead.
 */
export function collectHostTelemetry(platform = process.platform, env = process.env, { fast = false } = {}) {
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
    antigravityVersion: readVersionFromManifest(platform, env),
    languageServerRamMB: null,
  };

  if (platform === 'win32') {
    try {
      const trimOut = execFileSync('fsutil.exe', ['behavior', 'query', 'DisableDeleteNotify'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      telemetry.trimEnabled = /NTFS DisableDeleteNotify\s*=\s*0/i.test(trimOut);
    } catch {
      // Non-fatal
    }

    telemetry.physicalDisks = readWindowsDisksFast();
    if (!fast) {
      telemetry.languageServerRamMB = readWindowsLanguageServerRamFast();
    }
  } else {
    try {
      const out = execFileSync('ps', ['-eo', 'rss,comm'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let kb = 0;
      for (const line of out.split('\n')) {
        if (/language_server/i.test(line)) {
          const m = line.trim().match(/^(\d+)/);
          if (m) kb += Number.parseInt(m[1], 10);
        }
      }
      telemetry.languageServerRamMB = round2(kb / 1024);
    } catch {
      // Non-fatal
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
  if (major < 1) return 'affected';

  // Desktop / language_server track (2.x+): fixed in 2.40.1+ (empirically verified on 2.41.1)
  if (major === 2 && (minor < 40 || (minor === 40 && patch === 0))) {
    return 'affected';
  }
  return 'fixed';
}

export function isKnownAffectedVersion(versionStr) {
  const status = classifyIssue1641Version(versionStr);
  if (status === 'affected') return true;
  if (status === 'fixed') return false;
  return null;
}

/**
 * Runs a full doctor audit across all Antigravity products and OS risk factors.
 */
export function runDoctorAudit({
  config,
  env = process.env,
  platform = process.platform,
  extraRoots = [],
  fast = false,
}) {
  const productRoots = discoverProductRoots({ env, extraRoots });
  const { taskLogs, brain } = scanBrainAndTaskLogsSinglePass(productRoots);
  const orphanTmps = scanOrphanTmpFiles(env);
  const conversations = scanConversations(productRoots);
  const electronDirs = discoverElectronCacheDirs(platform, env).map((dir) => {
    const s = getDirectorySize(dir);
    return { path: dir, sizeMB: bytesToMB(s.totalBytes), fileCount: s.fileCount };
  });
  const windowsNotifications = scanWindowsNotifications(platform, env);
  const host = collectHostTelemetry(platform, env, { fast });

  // Detect split-brain / orphaned brain folders that have no matching conversation .db
  let orphanBrainCount = 0;
  for (const id of brain.allConversationIds) {
    if (!conversations.dbIds.has(id)) orphanBrainCount += 1;
  }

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

  // 2. Task logs (version-aware & activity-aware — avoids false alarms on fixed builds!)
  const bloatedLogs = taskLogs.filter((l) => l.sizeMB >= config.taskLogWarnMB);
  if (bloatedLogs.length > 0) {
    const top = bloatedLogs[0];
    if (versionStatus === 'fixed' && top.sizeMB < config.taskLogCriticalMB) {
      findings.push({
        severity: 'info',
        code: 'LARGE_TASK_LOG_STORAGE',
        message: `Found ${bloatedLogs.length} task-*.log file(s) >= ${config.taskLogWarnMB} MB (largest: ${top.sizeMB} MB). Since Issue #1641 O_TRUNC is fixed on v${host.antigravityVersion}, this is storage footprint only.`,
      });
    } else {
      findings.push({
        severity: top.sizeMB >= config.taskLogCriticalMB ? 'critical' : 'warn',
        code: 'BLOATED_TASK_LOG',
        message: `Found ${bloatedLogs.length} task-*.log file(s) >= ${config.taskLogWarnMB} MB (largest: ${top.sizeMB} MB${versionStatus !== 'fixed' ? `, projected up to ${top.projectedGBPerHour} GB/hr if actively writing` : ''}).`,
      });
    }
  } else {
    findings.push({
      severity: 'ok',
      code: 'TASK_LOGS_HEALTHY',
      message: `All ${taskLogs.length} task-*.log file(s) are small (largest: ${taskLogs[0]?.sizeMB ?? 0} MB).`,
    });
  }

  // 3. SQLite WAL & checkpoint starvation check
  const bloatedWals = conversations.largestWals.filter((w) => w.sizeMB >= config.walWarnMB);
  if (bloatedWals.length > 0) {
    findings.push({
      severity: 'warn',
      code: 'BLOATED_SQLITE_WAL',
      message: `Found ${bloatedWals.length} conversation .db-wal file(s) >= ${config.walWarnMB} MB (largest: ${bloatedWals[0].sizeMB} MB). Restart Antigravity cleanly or use /compact so SQLite can checkpoint.`,
    });
  } else if (conversations.starvedWals.length > 0) {
    const top = conversations.starvedWals[0];
    findings.push({
      severity: 'info',
      code: 'SQLITE_WAL_RATIO_HIGH',
      message: `Conversation WAL ${top.name} (${top.sizeMB} MB) is ${top.walToDbRatio}x larger than its .db (${top.parentDbMB} MB). A clean Antigravity restart lets SQLite checkpoint safely.`,
    });
  }

  // 4. language_server RAM bloat check
  const lsWarnMB = config.languageServerRamWarnMB || 2048;
  if (typeof host.languageServerRamMB === 'number' && host.languageServerRamMB >= lsWarnMB) {
    findings.push({
      severity: 'warn',
      code: 'LANGUAGE_SERVER_RAM_HIGH',
      message: `language_server is using ${host.languageServerRamMB} MB RAM (threshold: ${lsWarnMB} MB). Narrowing workspace scope or restarting Antigravity reduces OS pagefile/swap SSD writes.`,
    });
  }

  // 5. Windows Notifications WAL
  if (windowsNotifications) {
    if (windowsNotifications.walSizeMB >= config.wpnWalWarnMB) {
      findings.push({
        severity: 'warn',
        code: 'WPN_WAL_BLOAT',
        message: `Windows wpndatabase.db-wal is ${windowsNotifications.walSizeMB} MB. Run \`disk-shield harden --disable-win-notifications\` to stop notification WAL churn.`,
      });
    } else if (windowsNotifications.notificationEnabled !== 'disabled') {
      findings.push({
        severity: 'info',
        code: 'WPN_NOTIFICATIONS_ON',
        message: `Antigravity Windows notifications appear enabled (${windowsNotifications.notificationEnabled}, WAL: ${windowsNotifications.walSizeMB} MB). Run \`disk-shield harden --disable-win-notifications\` to prevent background WAL churn.`,
      });
    }
  }

  // 6. Brain storage & media breakdown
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

  // 7. Orphaned .tmp files
  if (orphanTmps.length > 0) {
    findings.push({
      severity: 'info',
      code: 'ORPHAN_TMP_FILES',
      message: `Found ${orphanTmps.length} orphaned .tmp file(s) in ~/.gemini (cleanable via \`disk-shield clean --include-tmp\`).`,
    });
  }

  // 8. Single-disk & RAM pressure advice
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
      starvedWalCount: conversations.starvedWals.length,
      brainTotalMB: brain.totalMB,
      brainMediaMB: brain.mediaMB,
      brainMediaCount: brain.mediaCount,
      orphanBrainCount,
      electronCacheTotalMB: round2(electronDirs.reduce((acc, d) => acc + d.sizeMB, 0)),
      orphanTmpCount: orphanTmps.length,
    },
    taskLogs: taskLogs.slice(0, 15),
    orphanTmps,
    conversations: {
      totalBytes: conversations.totalBytes,
      totalMB: conversations.totalMB,
      dbCount: conversations.dbCount,
      walCount: conversations.walCount,
      largestDbs: conversations.largestDbs,
      largestWals: conversations.largestWals,
      starvedWals: conversations.starvedWals,
    },
    brain: {
      totalBytes: brain.totalBytes,
      totalMB: brain.totalMB,
      mediaBytes: brain.mediaBytes,
      mediaMB: brain.mediaMB,
      mediaCount: brain.mediaCount,
      conversationCount: brain.conversationCount,
      largestConversations: brain.largestConversations,
      heavySubfolders: brain.heavySubfolders,
    },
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
      if (!conv.isDirectory() || conv.isSymbolicLink()) continue;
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
          const st = safeLstat(t.dir);
          if (!st || st.isSymbolicLink() || st.mtimeMs >= activeCutoff) continue;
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
