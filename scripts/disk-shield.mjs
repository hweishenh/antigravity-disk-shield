#!/usr/bin/env node
/**
 * Antigravity Disk Shield CLI (Zero external dependencies, Node.js >= 18).
 *
 * Universal across Antigravity 2.0 Desktop, Antigravity IDE, and Antigravity CLI (agy)
 * on Windows, macOS, and Linux.
 *
 * Subcommands:
 *   doctor    Full cross-product & host SSD risk audit (--json)
 *   io        Disambiguates Chromium Renderer<->GPU RAM IPC vs real physical SSD writes
 *   watch     Real-time task-*.log & .db-wal amplification monitor (--interval 2 --duration 30)
 *   clean     Safe cleanup of stale task logs & optional staging/tmp files (dry-run by default; --apply to delete)
 *   check-bug Checks installed Antigravity version against Issue #1641
 *   harden    OS-specific SSD hardening checklist (--disable-win-notifications / --enable-win-notifications)
 *   config    Show or update Disk Shield policy config (--mode guard|strict|audit|off --warn-mb 2)
 */
import { getConfigPath, loadConfig, saveConfig } from './lib/config.mjs';
import { discoverProductRoots } from './lib/discovery.mjs';
import {
  applySafeCleanup,
  classifyIssue1641Version,
  collectHostTelemetry,
  formatDeltaBytes,
  inspectProcessVsDiskIO,
  planSafeCleanup,
  projectHourlyRewriteGB,
  runDoctorAudit,
  scanAllTaskLogs,
  scanConversations,
  scanWindowsNotifications,
  setWindowsNotificationState,
} from './lib/scanner.mjs';

function parseArgs(argv) {
  const args = argv.slice(2);
  const command = args[0] && !args[0].startsWith('-') ? args[0] : 'doctor';
  const flags = {};
  for (let i = command === args[0] ? 1 : 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq !== -1) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
    } else if (args[i + 1] && !args[i + 1].startsWith('--')) {
      flags[token.slice(2)] = args[i + 1];
      i += 1;
    } else {
      flags[token.slice(2)] = true;
    }
  }
  return { command, flags };
}

function severityIcon(sev) {
  if (sev === 'critical') return '[CRITICAL]';
  if (sev === 'warn') return '[WARN]    ';
  if (sev === 'ok') return '[OK]      ';
  return '[INFO]    ';
}

function printDoctorHuman(report) {
  console.log('============================================================');
  console.log('  Antigravity Disk Shield — Universal SSD Health Doctor');
  console.log('============================================================');
  console.log(`Timestamp : ${report.timestamp}`);
  console.log(`Platform  : ${report.host.platform} ${report.host.release} (${report.host.arch})`);
  console.log(
    `RAM       : ${report.host.totalRamGB} GB total, ${report.host.freeRamGB} GB free (${report.host.usedRamPct}% used)`,
  );
  if (report.host.antigravityVersion) {
    console.log(`Version   : Antigravity ${report.host.antigravityVersion}`);
  }
  if (typeof report.host.languageServerRamMB === 'number') {
    console.log(`LS RAM    : ${report.host.languageServerRamMB} MB`);
  }
  if (report.host.trimEnabled !== null) {
    console.log(`SSD TRIM  : ${report.host.trimEnabled ? 'Enabled' : 'Disabled'}`);
  }
  if (report.host.physicalDisks.length > 0) {
    console.log('Disks     :');
    for (const d of report.host.physicalDisks) {
      const details = [d.BusType, d.SizeGB ? `${d.SizeGB} GB` : null, d.HealthStatus].filter(Boolean).join(', ');
      console.log(`  - ${d.FriendlyName || 'Disk'}${details ? ` (${details})` : ''}`);
    }
  }

  console.log('\nDiscovered Antigravity Product Roots:');
  if (report.productRoots.length === 0) {
    console.log('  (none found under ~/.gemini)');
  } else {
    for (const r of report.productRoots) {
      console.log(`  - ${r.label}: ${r.rootPath}`);
    }
  }

  console.log('\nStorage & Write-Risk Summary:');
  console.log(
    `  task-*.log files : ${report.summary.taskLogCount} total (largest: ${report.summary.largestTaskLogMB} MB)`,
  );
  console.log(
    `  conversations/   : ${report.summary.conversationsTotalMB} MB (largest .db: ${report.summary.largestConversationDbMB} MB, largest .db-wal: ${report.summary.largestWalMB} MB)`,
  );
  console.log(
    `  brain/           : ${report.summary.brainTotalMB} MB (media screenshots/videos: ${report.summary.brainMediaMB} MB across ${report.summary.brainMediaCount} files)`,
  );
  console.log(`  Electron caches  : ${report.summary.electronCacheTotalMB} MB`);
  console.log(`  Orphan .tmp      : ${report.summary.orphanTmpCount} file(s) in ~/.gemini`);
  if (report.windowsNotifications) {
    console.log(
      `  Windows WPN WAL  : ${report.windowsNotifications.walSizeMB} MB (Antigravity notifications: ${report.windowsNotifications.notificationEnabled})`,
    );
  }

  console.log('\nFindings:');
  for (const f of report.findings) {
    console.log(`  ${severityIcon(f.severity)} ${f.message}`);
  }

  if (report.brain.heavySubfolders.length > 0) {
    console.log('\nLargest Non-Critical Brain Subfolders (staging/downloads):');
    for (const sub of report.brain.heavySubfolders.slice(0, 5)) {
      console.log(`  - ${sub.sizeMB} MB (${sub.kind}) -> ${sub.path}`);
    }
  }
  console.log('============================================================');
}

function cmdDoctor(flags, config) {
  const report = runDoctorAudit({ config, fast: Boolean(flags.fast) });
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printDoctorHuman(report);
  }
}

function cmdIO(flags) {
  const res = inspectProcessVsDiskIO();
  if (flags.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log('[Disk Shield — Process IPC vs Real Physical SSD Writes]');
  if (!res.supported) {
    console.log(`  ${res.note}`);
    return;
  }
  console.log(`  Antigravity Processes : ${res.processCount} (Total RAM: ${res.totalRamMB} MB, language_server: ${res.languageServerRamMB ?? 'N/A'} MB)`);
  console.log(`  Renderer WriteTransfer: ${res.rendererWriteGB} GB`);
  console.log(`  GPU Proc ReadTransfer : ${res.gpuReadGB} GB`);
  console.log(`  language_server Write : ${res.languageServerWriteMB} MB`);
  console.log(`  PhysicalDisk Avg Write: ${res.physicalDiskAvgWriteKBps ?? 'N/A'} KB/s`);
  console.log(`  Verdict               : ${res.explanation}`);
}

async function cmdWatch(flags) {
  const intervalSec = Math.max(1, Number(flags.interval) || 2);
  const durationSec = Math.max(intervalSec, Number(flags.duration) || 20);
  const roots = discoverProductRoots();

  console.log(
    `[Disk Shield Watch] Monitoring ${roots.length} product root(s) every ${intervalSec}s for ${durationSec}s...`,
  );

  const prevTaskSizes = new Map();
  const prevWalSizes = new Map();
  const endAt = Date.now() + durationSec * 1000;
  let sample = 0;

  while (Date.now() <= endAt) {
    sample += 1;
    const tasks = scanAllTaskLogs(roots);
    const convs = scanConversations(roots);
    const changes = [];

    for (const t of tasks) {
      const prev = prevTaskSizes.get(t.path);
      if (prev !== undefined && t.sizeBytes !== prev) {
        const deltaStr = formatDeltaBytes(t.sizeBytes - prev);
        const estGBHr = projectHourlyRewriteGB(t.sizeBytes, 1 / intervalSec);
        changes.push(
          `TASK ${t.name}: ${t.sizeMB} MB (${deltaStr}) [O_TRUNC est: ${estGBHr} GB/hr]`,
        );
      }
      prevTaskSizes.set(t.path, t.sizeBytes);
    }

    for (const w of convs.largestWals) {
      const prev = prevWalSizes.get(w.path);
      if (prev !== undefined && w.sizeBytes !== prev) {
        const deltaStr = formatDeltaBytes(w.sizeBytes - prev);
        changes.push(`WAL ${w.name}: ${w.sizeMB} MB (${deltaStr})`);
      }
      prevWalSizes.set(w.path, w.sizeBytes);
    }

    const ts = new Date().toISOString().slice(11, 19);
    if (changes.length > 0) {
      console.log(`[${ts}] Sample #${sample} — Active writes detected:`);
      for (const c of changes) console.log(`  * ${c}`);
    } else {
      console.log(
        `[${ts}] Sample #${sample} — Quiet (largest task log: ${tasks[0]?.sizeMB ?? 0} MB, largest WAL: ${convs.largestWals[0]?.sizeMB ?? 0} MB)`,
      );
    }

    if (Date.now() + intervalSec * 1000 > endAt) break;
    await new Promise((r) => setTimeout(r, intervalSec * 1000));
  }
}

function cmdClean(flags, config) {
  const roots = discoverProductRoots();
  const staleDays = Number(flags['stale-days'] ?? config.staleDays);
  const includeHeavyStaging = Boolean(flags['include-staging']);
  const includeOrphanTmp = Boolean(flags['include-tmp']);
  const minStagingMB = Number(flags['min-mb'] ?? config.cleanArtifactMinMB);
  const apply = Boolean(flags.apply);

  const plan = planSafeCleanup({
    productRoots: roots,
    staleDays,
    includeHeavyStaging,
    includeOrphanTmp,
    minStagingMB,
  });

  if (flags.json && !apply) {
    console.log(JSON.stringify({ mode: 'dry-run', ...plan }, null, 2));
    return;
  }

  console.log(
    `[Disk Shield Clean] Mode: ${apply ? 'APPLY (DELETING)' : 'DRY-RUN (preview only)'}`,
  );
  console.log(
    `Criteria: stale task-*.log > ${staleDays}d${includeHeavyStaging ? ` + inactive staging/downloads >= ${minStagingMB} MB` : ''}${includeOrphanTmp ? ' + orphaned ~/.gemini/*.tmp' : ''}`,
  );
  console.log(`Found ${plan.candidates.length} safe candidate(s), total ${plan.totalMB} MB.`);

  for (const item of plan.candidates.slice(0, 25)) {
    console.log(`  - [${item.kind}] ${item.sizeMB} MB :: ${item.path}`);
  }
  if (plan.candidates.length > 25) {
    console.log(`  ... and ${plan.candidates.length - 25} more.`);
  }

  if (!apply) {
    console.log('\nNo files were deleted. Pass `--apply` to execute cleanup.');
    if (!includeHeavyStaging) {
      console.log('Tip: Pass `--include-staging` for large inactive downloads/scratch, or `--include-tmp` for orphaned .tmp files.');
    }
    return;
  }

  const res = applySafeCleanup(plan.candidates);
  if (flags.json) {
    console.log(JSON.stringify({ mode: 'apply', ...res }, null, 2));
  } else {
    console.log(`\nReclaimed ${res.reclaimedMB} MB across ${res.deleted.length} item(s).`);
    if (res.skipped.length > 0) {
      console.log(`Skipped ${res.skipped.length} item(s) due to safety guardrails or locks.`);
    }
  }
}

function cmdCheckBug(flags) {
  const host = collectHostTelemetry();
  const status = classifyIssue1641Version(host.antigravityVersion);
  const roots = discoverProductRoots();
  const tasks = scanAllTaskLogs(roots);

  const statusMap = {
    affected: 'AFFECTED (Desktop <= 2.40.0 / CLI <= 1.5.30 — upgrade & keep Disk Shield active)',
    fixed: 'FIXED UPSTREAM (Desktop >= 2.40.1 / CLI >= 1.5.31 uses incremental O_APPEND)',
    unknown: 'UNKNOWN_VERSION',
  };

  const result = {
    antigravityVersion: host.antigravityVersion || 'unknown',
    statusCode: status,
    issue1641Status: statusMap[status],
    largestObservedTaskLogMB: tasks[0]?.sizeMB ?? 0,
    activeRecentTaskLogs: tasks.filter((t) => t.ageSeconds < 120).length,
    recommendation:
      status === 'affected'
        ? 'Upgrade Antigravity to Desktop >= 2.40.1 or CLI >= 1.5.31 and keep Disk Shield hooks enabled.'
        : status === 'fixed'
          ? 'Issue #1641 O_TRUNC rewrite bug is fixed in this version. Keep Disk Shield enabled to guard against SQLite .db-wal churn, Windows WPN WAL, noisy background output, and brain/ storage bloat.'
          : 'Run `disk-shield watch` during a short streaming command to empirically check write behavior.',
  };

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log('[Disk Shield Bug Probe — GitHub Issue #1641]');
    console.log(`  Detected Version : ${result.antigravityVersion}`);
    console.log(`  Status           : ${result.issue1641Status}`);
    console.log(`  Largest Task Log : ${result.largestObservedTaskLogMB} MB`);
    console.log(`  Recommendation   : ${result.recommendation}`);
  }
}

function cmdHarden(flags) {
  if (flags['disable-win-notifications']) {
    const res = setWindowsNotificationState(false);
    console.log(
      res.supported
        ? `[Disk Shield Harden] Disabled Windows notifications for: ${res.keys.join(', ')}`
        : `[Disk Shield Harden] ${res.message}`,
    );
    return;
  }
  if (flags['enable-win-notifications']) {
    const res = setWindowsNotificationState(true);
    console.log(
      res.supported
        ? `[Disk Shield Harden] Re-enabled Windows notifications for: ${res.keys.join(', ')}`
        : `[Disk Shield Harden] ${res.message}`,
    );
    return;
  }

  const host = collectHostTelemetry();
  const wpn = scanWindowsNotifications();

  console.log('[Disk Shield — OS Hardening Checklist]');
  console.log(`Host: ${host.platform} | RAM: ${host.totalRamGB} GB | Physical Disks: ${host.physicalDisks.length}`);

  if (host.platform === 'win32') {
    console.log('\n1. Windows Notifications (prevents wpndatabase.db-wal churn):');
    console.log(`   Current status: ${wpn?.notificationEnabled ?? 'unknown'} (WAL: ${wpn?.walSizeMB ?? 0} MB)`);
    console.log('   One-click fix : node scripts/disk-shield.mjs harden --disable-win-notifications');
    console.log('   Or manually   : Settings -> System -> Notifications -> Antigravity -> OFF');
    console.log('\n2. Check true NVMe TBW & wear percentage (Run PowerShell as Administrator):');
    console.log('   Get-PhysicalDisk | Get-StorageReliabilityCounter | Select-Object DeviceId, Temperature, Wear, PowerOnHours');
    console.log('   Or inspect "Total Host Writes" in CrystalDiskInfo / HWiNFO.');
    console.log('\n3. TRIM check:');
    console.log(`   Current status: ${host.trimEnabled === true ? 'Enabled (good)' : 'Check with `fsutil behavior query DisableDeleteNotify`'}`);
  } else if (host.platform === 'darwin') {
    console.log('\n1. Check NVMe SMART health:');
    console.log('   brew install smartmontools && smartctl -a /dev/disk0 | grep -E "Percentage Used|Data Units Written"');
    console.log('\n2. Monitor live language_server disk writes:');
    console.log('   Activity Monitor -> Disk tab -> sort by "Bytes Written"');
  } else {
    console.log('\n1. Check NVMe SMART health:');
    console.log('   sudo nvme smart-log /dev/nvme0n1 | grep -E "percentage_used|data_units_written"');
    console.log('\n2. Check fstrim timer:');
    console.log('   systemctl status fstrim.timer');
  }

  console.log('\n4. Memory & Disk Topology Advice:');
  if (!host.ramDiskSafe) {
    console.log(
      `   [IMPORTANT] Your system has ${host.totalRamGB} GB RAM. Do NOT move .gemini to a RAM disk — doing so increases OS pagefile/swap SSD writes.`,
    );
  } else {
    console.log(
      `   Your system has ${host.totalRamGB} GB RAM (sufficient headroom if you choose to run temporary scratch workspaces in tmpfs/RAM).`,
    );
  }
  if (host.physicalDisks.length === 1) {
    console.log(
      '   [IMPORTANT] You have a single physical SSD. Moving folders between partitions (e.g., C: -> D:) does NOT reduce SSD wear.',
    );
  }
}

function cmdConfig(flags) {
  const updates = {};
  if (flags.mode && ['guard', 'strict', 'audit', 'off'].includes(flags.mode)) {
    updates.mode = flags.mode;
  }
  if (flags['warn-mb']) {
    const n = Number(flags['warn-mb']);
    if (Number.isFinite(n) && n > 0) updates.taskLogWarnMB = n;
  }
  if (flags['wal-warn-mb']) {
    const n = Number(flags['wal-warn-mb']);
    if (Number.isFinite(n) && n > 0) updates.walWarnMB = n;
  }
  if (flags['auto-bound-rg'] !== undefined) {
    updates.autoBoundRipgrep = !['0', 'false', 'off'].includes(String(flags['auto-bound-rg']).toLowerCase());
  }

  if (Object.keys(updates).length > 0) {
    const { configPath, config } = saveConfig(updates);
    console.log(`Updated Disk Shield config at ${configPath}:`);
    console.log(JSON.stringify(config, null, 2));
  } else {
    console.log(`Config path: ${getConfigPath()}`);
    console.log(JSON.stringify(loadConfig(), null, 2));
  }
}

async function main() {
  const { command, flags } = parseArgs(process.argv);
  const config = loadConfig();

  switch (command) {
    case 'doctor':
      cmdDoctor(flags, config);
      break;
    case 'io':
      cmdIO(flags);
      break;
    case 'watch':
      await cmdWatch(flags);
      break;
    case 'clean':
      cmdClean(flags, config);
      break;
    case 'check-bug':
      cmdCheckBug(flags);
      break;
    case 'harden':
      cmdHarden(flags);
      break;
    case 'config':
      cmdConfig(flags);
      break;
    case 'help':
    default:
      console.log(`Antigravity Disk Shield CLI
Usage:
  node scripts/disk-shield.mjs doctor [--fast] [--json]
  node scripts/disk-shield.mjs io [--json]
  node scripts/disk-shield.mjs watch [--interval 2] [--duration 20]
  node scripts/disk-shield.mjs clean [--stale-days 7] [--include-staging] [--include-tmp] [--min-mb 25] [--apply]
  node scripts/disk-shield.mjs check-bug [--json]
  node scripts/disk-shield.mjs harden [--disable-win-notifications | --enable-win-notifications]
  node scripts/disk-shield.mjs config [--mode guard|strict|audit|off] [--warn-mb 2] [--wal-warn-mb 16] [--auto-bound-rg true|false]`);
      break;
  }
}

main().catch((err) => {
  console.error(`[Disk Shield Error] ${err.message}`);
  process.exitCode = 1;
});
