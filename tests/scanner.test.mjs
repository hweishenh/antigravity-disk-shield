import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverProductRoots } from '../scripts/lib/discovery.mjs';
import {
  applySafeCleanup,
  classifyIssue1641Version,
  formatDeltaBytes,
  planSafeCleanup,
  projectHourlyRewriteGB,
  scanBrainAndTaskLogsSinglePass,
  scanConversations,
} from '../scripts/lib/scanner.mjs';

test('projects O_TRUNC hourly write amplification and formats byte deltas cleanly', () => {
  const gbHr = projectHourlyRewriteGB(5 * 1024 * 1024, 1);
  assert.ok(gbHr > 17.5 && gbHr < 17.6, `Unexpected projection: ${gbHr}`);

  assert.equal(formatDeltaBytes(230), '+230 B');
  assert.equal(formatDeltaBytes(-512), '-512 B');
  assert.equal(formatDeltaBytes(196608), '+192 KB');
  assert.equal(formatDeltaBytes(2 * 1024 * 1024), '+2 MB');
});

test('version classifier distinguishes affected, fixed, and unknown builds across Desktop and CLI tracks', () => {
  assert.equal(classifyIssue1641Version('1.5.11'), 'affected');
  assert.equal(classifyIssue1641Version('1.5.30'), 'affected');
  assert.equal(classifyIssue1641Version('1.5.31'), 'fixed');
  assert.equal(classifyIssue1641Version('1.6.0'), 'fixed');
  assert.equal(classifyIssue1641Version('2.40.0'), 'affected');
  assert.equal(classifyIssue1641Version('2.40.1'), 'fixed');
  assert.equal(classifyIssue1641Version('v2.41.1'), 'fixed');
  assert.equal(classifyIssue1641Version(null), 'unknown');
});

test('multi-product discovery finds all roots, cleans stale logs & orphan .tmp, and refuses DB deletion', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-shield-scan-'));
  try {
    const geminiDir = path.join(tmpDir, '.gemini');
    const desktopRoot = path.join(geminiDir, 'antigravity');
    const cliRoot = path.join(geminiDir, 'antigravity-cli');
    const ideRoot = path.join(geminiDir, 'antigravity-ide');

    const oldTaskPath = path.join(desktopRoot, 'brain', 'conv-old', '.system_generated', 'tasks', 'task-9.log');
    const dbPath = path.join(desktopRoot, 'conversations', 'conv-old.db');
    const orphanTmp = path.join(geminiDir, 'projects.json.deadbeef.tmp');
    fs.mkdirSync(path.dirname(oldTaskPath), { recursive: true });
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.mkdirSync(cliRoot, { recursive: true });
    fs.mkdirSync(ideRoot, { recursive: true });

    fs.writeFileSync(oldTaskPath, 'stale task data');
    fs.writeFileSync(dbPath, 'sqlite bytes');
    fs.writeFileSync(orphanTmp, '');

    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    fs.utimesSync(oldTaskPath, tenDaysAgo, tenDaysAgo);
    fs.utimesSync(orphanTmp, tenDaysAgo, tenDaysAgo);

    const env = { GEMINI_HOME: geminiDir };
    const roots = discoverProductRoots({ env });
    assert.equal(roots.length, 3);

    const plan = planSafeCleanup({ productRoots: roots, env, staleDays: 7, includeOrphanTmp: true });
    assert.equal(plan.candidates.length, 2);

    const res = applySafeCleanup([
      ...plan.candidates,
      { kind: 'malicious', path: dbPath, isDir: false, sizeBytes: 12, sizeMB: 0 },
    ]);
    assert.equal(res.deleted.length, 2);
    assert.equal(res.skipped.length, 1);
    assert.equal(fs.existsSync(oldTaskPath), false);
    assert.equal(fs.existsSync(orphanTmp), false);
    assert.equal(fs.existsSync(dbPath), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('single-pass brain scanner and WAL starvation ratio detector work accurately', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-shield-wal-'));
  try {
    const desktopRoot = path.join(tmpDir, 'antigravity');
    const convsDir = path.join(desktopRoot, 'conversations');
    const taskPath = path.join(desktopRoot, 'brain', 'c1', '.system_generated', 'tasks', 'task-1.log');
    const imgPath = path.join(desktopRoot, 'brain', 'c1', 'shot.png');
    fs.mkdirSync(convsDir, { recursive: true });
    fs.mkdirSync(path.dirname(taskPath), { recursive: true });

    // Create 1 MB .db + 5 MB .db-wal (ratio 5x >= 2x & >= 4 MB -> starved!)
    fs.writeFileSync(path.join(convsDir, 'c1.db'), Buffer.alloc(1 * 1024 * 1024, 1));
    fs.writeFileSync(path.join(convsDir, 'c1.db-wal'), Buffer.alloc(5 * 1024 * 1024, 2));
    fs.writeFileSync(taskPath, 'log line\n');
    fs.writeFileSync(imgPath, Buffer.alloc(2048, 3));

    const roots = discoverProductRoots({ env: { GEMINI_HOME: tmpDir } });
    const convScan = scanConversations(roots);
    assert.equal(convScan.starvedWals.length, 1);
    assert.equal(convScan.starvedWals[0].walToDbRatio, 5);

    const singlePass = scanBrainAndTaskLogsSinglePass(roots);
    assert.equal(singlePass.taskLogs.length, 1);
    assert.equal(singlePass.brain.mediaCount, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
