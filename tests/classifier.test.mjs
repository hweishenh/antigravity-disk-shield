import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSafeRipgrepOverwrite, classifyCommand } from '../scripts/lib/classifier.mjs';

test('allows normal safe commands with zero false positives', () => {
  const safeCommands = [
    'git status',
    'npm test',
    'node --version',
    'rg --max-filesize 2M "TODO" src/',
    'rg -l "needle" src/',
    'grep -rn "foo" src/ | head -n 50',
    'Get-ChildItem C:\\Projects -Recurse -File | Measure-Object Length -Sum',
    'Get-ChildItem C:\\Projects -Recurse | Select-Object -First 20',
    'npm run dev > ./dev.log 2>&1',
    'vite dev *> ./vite.log',
    'tail -f /var/log/app.log | head -n 100',
    'npm run dev --help',
  ];

  for (const cmd of safeCommands) {
    const res = classifyCommand({ command: cmd, isDaemon: false });
    assert.equal(res.risk, 'none', `Expected SAFE for: ${cmd}, got ${res.code}`);
  }
});

test('flags unredirected background daemon as high risk', () => {
  const res = classifyCommand({ command: 'node server.js', isDaemon: true });
  assert.equal(res.risk, 'high');
  assert.equal(res.code, 'UNREDIRECTED_DAEMON');
});

test('allows redirected background daemon', () => {
  const resPosix = classifyCommand({ command: 'node server.js > ./server.log 2>&1', isDaemon: true });
  assert.equal(resPosix.risk, 'none');

  const resPs = classifyCommand({ command: 'node server.js *> ./server.log', isDaemon: true });
  assert.equal(resPs.risk, 'none');
});

test('flags unredirected streaming and watch commands', () => {
  const risky = [
    'npm run dev',
    'pnpm dev',
    'vite --watch',
    'tail -f app.log',
    'Get-Content app.log -Wait',
    'docker logs -f api',
    'ping -t 1.1.1.1',
    'cargo watch -x test',
  ];

  for (const cmd of risky) {
    const res = classifyCommand({ command: cmd, isDaemon: false });
    assert.equal(res.risk, 'high', `Expected HIGH risk for: ${cmd}`);
    assert.equal(res.code, 'LONG_RUNNING_STREAMER');
  }
});

test('auto-bounds simple standalone ripgrep and respects bypass tag', () => {
  const res = classifyCommand({ command: 'rg "LogProgress" src/', autoBoundRipgrep: true });
  assert.equal(res.risk, 'medium');
  assert.equal(res.code, 'UNBOUNDED_RIPGREP');
  assert.equal(
    res.safeOverwrite,
    'rg --max-columns 300 --max-columns-preview --max-filesize 2M "LogProgress" src/',
  );

  // Piped or chained rg should not be blindly overwritten
  assert.equal(buildSafeRipgrepOverwrite('rg "foo" | sort'), null);

  // Explicit bypass marker always wins
  const bypassed = classifyCommand({ command: 'npm run dev # disk-shield: allow', isDaemon: true });
  assert.equal(bypassed.risk, 'none');
  assert.equal(bypassed.code, 'BYPASS_MARKER');
});
