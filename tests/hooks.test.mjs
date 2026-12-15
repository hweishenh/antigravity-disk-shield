import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRE_TOOL = path.join(ROOT, 'scripts', 'hook-pre-tool.mjs');
const WATCHDOG = path.join(ROOT, 'scripts', 'hook-watchdog.mjs');

function runHook(scriptPath, payload, envOverrides = {}) {
  const res = spawnSync(process.execPath, [scriptPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...envOverrides },
  });
  assert.equal(res.status, 0, `Hook exited non-zero: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

test('PreToolUse hook emits strictly valid protojson keys and supports overwrite/ask/deny', () => {
  const allowedKeys = new Set(['decision', 'reason', 'permissionOverrides', 'overwrite']);

  const safeOut = runHook(PRE_TOOL, {
    hookEventName: 'PreToolUse',
    toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'git status' } },
  });
  assert.equal(safeOut.decision, 'allow');
  for (const k of Object.keys(safeOut)) assert.ok(allowedKeys.has(k));

  const rgOut = runHook(PRE_TOOL, {
    hookEventName: 'PreToolUse',
    toolCall: { id: 't2', name: 'run_command', args: { CommandLine: 'rg "needle" .' } },
  });
  assert.equal(rgOut.decision, 'allow');
  assert.ok(rgOut.overwrite.CommandLine.includes('--max-filesize 2M'));

  const daemonGuard = runHook(
    PRE_TOOL,
    {
      hookEventName: 'PreToolUse',
      toolCall: { id: 't3', name: 'run_command', args: { CommandLine: 'npm run dev', IsDaemon: true } },
    },
    { DISK_SHIELD_MODE: 'guard' },
  );
  assert.equal(daemonGuard.decision, 'ask');
  assert.ok(daemonGuard.reason.includes('UNREDIRECTED_DAEMON'));

  const daemonStrict = runHook(
    PRE_TOOL,
    {
      hookEventName: 'PreToolUse',
      toolCall: { id: 't4', name: 'run_command', args: { CommandLine: 'npm run dev', IsDaemon: true } },
    },
    { DISK_SHIELD_MODE: 'strict' },
  );
  assert.equal(daemonStrict.decision, 'deny');
});

test('hooks fail open cleanly on malformed JSON, UTF-8 BOM, and empty stdin', () => {
  const runRaw = (script, input) => {
    const res = spawnSync(process.execPath, [script], { input, encoding: 'utf8' });
    assert.equal(res.status, 0, `Hook must exit 0 even on bad input: ${res.stderr}`);
    return JSON.parse(res.stdout);
  };

  assert.deepEqual(runRaw(PRE_TOOL, ''), { decision: 'allow' });
  assert.deepEqual(runRaw(PRE_TOOL, '{not valid json'), { decision: 'allow' });
  assert.deepEqual(
    runRaw(PRE_TOOL, '\uFEFF{"hookEventName":"PreToolUse","toolCall":{"id":"b1","name":"run_command","args":{"CommandLine":"git status"}}}'),
    { decision: 'allow' },
  );

  assert.deepEqual(runRaw(WATCHDOG, ''), {});
  assert.deepEqual(runRaw(WATCHDOG, '{broken'), {});
  assert.deepEqual(runRaw(WATCHDOG, '\uFEFF{"hookEventName":"PreInvocation","invocationNum":0}'), {});
});

test('Watchdog catches bloat immediately on invocationNum=1, writes zero bytes when healthy, and debounces', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-shield-hook-'));
  try {
    const convId = '11111111-2222-3333-4444-555555555555';
    const artifactDir = path.join(tmpDir, 'antigravity', 'brain', convId);
    const tasksDir = path.join(artifactDir, '.system_generated', 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.writeFileSync(path.join(tasksDir, 'task-1.log'), 'small log\n');

    // Healthy turn -> empty JSON and NO state file written!
    const healthy = runHook(
      WATCHDOG,
      {
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        conversationId: convId,
        artifactDirectoryPath: artifactDir,
      },
      { GEMINI_HOME: tmpDir, DISK_SHIELD_WARN_MB: '1' },
    );
    assert.deepEqual(healthy, {});
    const stateFile = path.join(artifactDir, 'scratch', '.disk_shield_state.json');
    assert.equal(fs.existsSync(stateFile), false, 'Healthy turns must perform zero state writes');

    // Grow task log above 1 MB right after tool call -> detected immediately on invocationNum=1!
    fs.writeFileSync(path.join(tasksDir, 'task-1.log'), Buffer.alloc(1.5 * 1024 * 1024, 'x'));
    const warn1 = runHook(
      WATCHDOG,
      {
        hookEventName: 'PreInvocation',
        invocationNum: 1,
        conversationId: convId,
        artifactDirectoryPath: artifactDir,
      },
      { GEMINI_HOME: tmpDir, DISK_SHIELD_WARN_MB: '1' },
    );
    assert.ok(Array.isArray(warn1.injectSteps) && warn1.injectSteps.length === 1);
    assert.ok(warn1.injectSteps[0].systemMessage.systemMessage.includes('task-1.log'));
    assert.equal(fs.existsSync(stateFile), true);

    // Same bucket -> debounced (no duplicate injection)
    const warn2 = runHook(
      WATCHDOG,
      {
        hookEventName: 'PreInvocation',
        invocationNum: 2,
        conversationId: convId,
        artifactDirectoryPath: artifactDir,
      },
      { GEMINI_HOME: tmpDir, DISK_SHIELD_WARN_MB: '1' },
    );
    assert.deepEqual(warn2, {});

    // Clear log -> state file cleaned up automatically
    fs.unlinkSync(path.join(tasksDir, 'task-1.log'));
    const cleared = runHook(
      WATCHDOG,
      {
        hookEventName: 'PreInvocation',
        invocationNum: 3,
        conversationId: convId,
        artifactDirectoryPath: artifactDir,
      },
      { GEMINI_HOME: tmpDir, DISK_SHIELD_WARN_MB: '1' },
    );
    assert.deepEqual(cleared, {});
    assert.equal(fs.existsSync(stateFile), false);

    // Finished moderate log (> 120s old, < critical) should NOT emit stale noise
    const finishedLog = path.join(tasksDir, 'task-2.log');
    fs.writeFileSync(finishedLog, Buffer.alloc(1.5 * 1024 * 1024, 'y'));
    const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);
    fs.utimesSync(finishedLog, fiveMinAgo, fiveMinAgo);
    const quietAfterFinish = runHook(
      WATCHDOG,
      {
        hookEventName: 'PreInvocation',
        invocationNum: 4,
        conversationId: convId,
        artifactDirectoryPath: artifactDir,
      },
      { GEMINI_HOME: tmpDir, DISK_SHIELD_WARN_MB: '1' },
    );
    assert.deepEqual(quietAfterFinish, {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
