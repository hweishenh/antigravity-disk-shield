import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverProductRoots } from '../scripts/lib/discovery.mjs';
import {
  applySafeCleanup,
  isKnownAffectedVersion,
  planSafeCleanup,
  projectHourlyRewriteGB,
} from '../scripts/lib/scanner.mjs';

test('projects O_TRUNC hourly write amplification accurately', () => {
  // 5 MB rewritten every second for 3600s = 18000 MB = ~17.58 GB/hr
  const gbHr = projectHourlyRewriteGB(5 * 1024 * 1024, 1);
  assert.ok(gbHr > 17.5 && gbHr < 17.6, `Unexpected projection: ${gbHr}`);
});

test('version classifier identifies Issue #1641 affected builds', () => {
  assert.equal(isKnownAffectedVersion('1.5.30'), true);
  assert.equal(isKnownAffectedVersion('2.40.0'), true);
  assert.equal(isKnownAffectedVersion('2.40.1'), false);
  assert.equal(isKnownAffectedVersion('2.41.0'), false);
  assert.equal(isKnownAffectedVersion(null), null);
});

test('multi-product discovery finds desktop, cli, and ide roots and cleanup refuses to touch DBs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-shield-scan-'));
  try {
    const desktopRoot = path.join(tmpDir, 'antigravity');
    const cliRoot = path.join(tmpDir, 'antigravity-cli');
    const ideRoot = path.join(tmpDir, 'antigravity-ide');

    const oldTaskPath = path.join(desktopRoot, 'brain', 'conv-old', '.system_generated', 'tasks', 'task-9.log');
    const dbPath = path.join(desktopRoot, 'conversations', 'conv-old.db');
    fs.mkdirSync(path.dirname(oldTaskPath), { recursive: true });
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.mkdirSync(cliRoot, { recursive: true });
    fs.mkdirSync(ideRoot, { recursive: true });

    fs.writeFileSync(oldTaskPath, 'stale task data');
    fs.writeFileSync(dbPath, 'sqlite bytes');

    // Backdate stale task log by 10 days
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    fs.utimesSync(oldTaskPath, tenDaysAgo, tenDaysAgo);

    const roots = discoverProductRoots({ env: { GEMINI_HOME: tmpDir } });
    assert.equal(roots.length, 3);

    const plan = planSafeCleanup({ productRoots: roots, staleDays: 7 });
    assert.equal(plan.candidates.length, 1);
    assert.equal(plan.candidates[0].path, oldTaskPath);

    // Even if someone forces a DB path into applySafeCleanup, safety guardrails MUST skip it
    const res = applySafeCleanup([
      ...plan.candidates,
      { kind: 'malicious', path: dbPath, isDir: false, sizeBytes: 12, sizeMB: 0 },
    ]);
    assert.equal(res.deleted.length, 1);
    assert.equal(res.skipped.length, 1);
    assert.equal(fs.existsSync(oldTaskPath), false);
    assert.equal(fs.existsSync(dbPath), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
