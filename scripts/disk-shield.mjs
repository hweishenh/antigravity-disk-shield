#!/usr/bin/env node
/**
 * Antigravity Disk Shield CLI (Zero external dependencies, Node.js >= 18).
 *
 * Universal across Antigravity 2.0 Desktop, Antigravity IDE, and Antigravity CLI (agy)
 * on Windows, macOS, and Linux.
 *
 * Subcommands:
 *   doctor    Full cross-product & host SSD risk audit (--json)
 *   watch     Real-time task-*.log & .db-wal amplification monitor (--interval 2 --duration 30)
 *   clean     Safe cleanup of stale task logs & optional heavy staging dirs (dry-run by default; --apply to delete)
 *   check-bug Checks installed Antigravity version against Issue #1641 & runs a safe local probe
 *   harden    OS-specific SSD hardening checklist & Windows notification status check
 *   config    Show or update Disk Shield policy config (--mode guard|strict|audit|off --warn-mb 2)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfigPath, loadConfig, saveConfig } from './lib/config.mjs';
import { discoverProductRoots } from './lib/discovery.mjs';
import {
  applySafeCleanup,
  bytesToMB,
  collectHostTelemetry,
  isKnownAffectedVersion,
  planSafeCleanup,
  projectHourlyRewriteGB,
  runDoctorAudit,
  scanAllTaskLogs,
  scanConversations,
  scanWindowsNotifications,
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
  if (report.host.trimEnabled !== null) {
    console.log(`SSD TRIM  : ${report.host.trimEnabled ? 'Enabled' : 'Disabled'}`);
  }
  if (report.host.physicalDisks.length > 0) {
    console.log('Disks     :');
    for (const d of report.host.physicalDisks) {
      console.log(
        `  - ${d.FriendlyName || 'Disk'} (${d.BusType || 'Unknown'}, ${d.SizeGB || '?'} GB, ${d.HealthStatus || 'Unknown'})`,
      );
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
  console.log(`  brain/           : ${report.summary.brainTotalMB} MB`);
  console.log(`  Electron caches  : ${report.summary.electronCacheTotalMB} MB`);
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
  const report = runDoctorAudit({ config });
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printDoctorHuman(report);
  }
}

async function cmdWatch(flags, config) {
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
        const deltaKB = Math.round((t.sizeBytes - prev) / 1024);
        const estGBHr = projectHourlyRewriteGB(t.sizeBytes, 1 / intervalSec);
        changes.push(
          `TASK ${t.name}: ${t.sizeMB} MB (${deltaKB >= 0 ? '+' : ''}${deltaKB} KB) [O_TRUNC est: ${estGBHr} GB/hr]`,
        );
      }
      prevTaskSizes.set(t.path, t.sizeBytes);
    }

    for (const w of convs.largestWals) {
      const prev = prevWalSizes.get(w.path);
      if (prev !== undefined && w.sizeBytes !== prev) {
        const deltaKB = Math.round((w.sizeBytes - prev) / 1024);
        changes.push(`WAL ${w.name}: ${w.sizeMB} MB (${deltaKB >= 0 ? '+' : ''}${deltaKB} KB)`);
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
  const minStagingMB = Number(flags['min-mb'] ?? config.cleanArtifactMinMB);
  const apply = Boolean(flags.apply);

  const plan = planSafeCleanup({
    productRoots: roots,
    staleDays,
    includeHeavyStaging,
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
    `Criteria: stale task-*.log > ${staleDays}d${includeHeavyStaging ? ` + inactive staging/downloads >= ${minStagingMB} MB` : ''}`,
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
      console.log('Tip: Pass `--include-staging` to also include large inactive downloads/scratch folders.');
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
  const affected = isKnownAffectedVersion(host.antigravityVersion);
  const roots = discoverProductRoots();
  const tasks = scanAllTaskLogs(roots);

  const result = {
    antigravityVersion: host.antigravityVersion || 'unknown',
    issue1641Status:
      affected === true
        ? 'AFFECTED (<= 2.40.0 — keep Disk Shield active)'
        : affected === false
          ? 'NEWER_THAN_2.40.0 (verify upstream release notes before disabling Disk Shield)'
          : 'UNKNOWN_VERSION',
    largestObservedTaskLogMB: tasks[0]?.sizeMB ?? 0,
    activeRecentTaskLogs: tasks.filter((t) => t.ageSeconds < 120).length,
    recommendation:
      affected === true
        ? 'Keep Antigravity Disk Shield enabled. Avoid unredirected background daemons and unbounded recursive searches.'
        : 'Run `disk-shield watch` during a 10-second streaming test command to empirically verify whether task-*.log rewrites grow linearly (O_APPEND) or quadratically (O_TRUNC).',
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

function cmdHarden() {
  const host = collectHostTelemetry();
  const wpn = scanWindowsNotifications();

  console.log('[Disk Shield — OS Hardening Checklist]');
  console.log(`Host: ${host.platform} | RAM: ${host.totalRamGB} GB | Physical Disks: ${host.physicalDisks.length}`);

  if (host.platform === 'win32') {
    console.log('\n1. Windows Notifications (prevents wpndatabase.db-wal churn):');
    console.log(`   Current status: ${wpn?.notificationEnabled ?? 'unknown'} (WAL: ${wpn?.walSizeMB ?? 0} MB)`);
    console.log('   Action: Open Settings -> System -> Notifications -> Antigravity -> OFF');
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
    case 'watch':
      await cmdWatch(flags, config);
      break;
    case 'clean':
      cmdClean(flags, config);
      break;
    case 'check-bug':
      cmdCheckBug(flags);
      break;
    case 'harden':
      cmdHarden();
      break;
    case 'config':
      cmdConfig(flags);
      break;
    case 'help':
    default:
      console.log(`Antigravity Disk Shield CLI
Usage:
  node scripts/disk-shield.mjs doctor [--json]
  node scripts/disk-shield.mjs watch [--interval 2] [--duration 20]
  node scripts/disk-shield.mjs clean [--stale-days 7] [--include-staging] [--min-mb 25] [--apply]
  node scripts/disk-shield.mjs check-bug [--json]
  node scripts/disk-shield.mjs harden
  node scripts/disk-shield.mjs config [--mode guard|strict|audit|off] [--warn-mb 2] [--auto-bound-rg true|false]`);
      break;
  }
}

main().catch((err) => {
  console.error(`[Disk Shield Error] ${err.message}`);
  process.exitCode = 1;
});
