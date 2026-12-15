import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSafeRipgrepOverwrite, classifyCommand, splitStatements } from '../scripts/lib/classifier.mjs';

test('allows normal safe and scientific/modeling commands with zero false positives', () => {
  const safeCommands = [
    'git status',
    'npm test',
    'node --version',
    'python solve_model.py --epochs 100',
    'pytest tests/',
    'npx vitest run',
    'rg --max-filesize=2M "TODO" src/',
    'rg -l "needle" src/',
    'grep -rn "foo" src/ | head -n 50',
    'Get-ChildItem C:\\Projects -Recurse -File | Measure-Object Length -Sum',
    'Get-ChildItem C:\\Projects -Recurse -Depth 2',
    'Get-ChildItem C:\\Projects -Recurse -Filter "*.py"',
    'Get-ChildItem C:\\Projects -Recurse | Select-Object -First 20',
    'Select-String -Path notes.txt -Pattern "TODO"',
    'npm run dev > ./dev.log 2>&1',
    'vite dev *> ./vite.log',
    'tail -f /var/log/app.log | head -n 100',
    'npm run dev --help',
  ];

  for (const cmd of safeCommands) {
    const res = classifyCommand({ command: cmd, isDaemon: false, platform: 'win32' });
    assert.equal(res.risk, 'none', `Expected SAFE for: ${cmd}, got ${res.code}`);
  }
});

test('prevents multiline redirection bypass when a later line is unredirected', () => {
  const multiline = [
    'echo "starting server" > start.txt',
    'npm run dev',
  ].join('\n');

  const stmts = splitStatements(multiline);
  assert.equal(stmts.length, 2);

  const res = classifyCommand({ command: multiline, isDaemon: false });
  assert.equal(res.risk, 'high');
  assert.equal(res.code, 'LONG_RUNNING_STREAMER');

  const multilineDaemon = [
    'echo "prep" > prep.log',
    'node server.js',
  ].join('\n');
  const resDaemon = classifyCommand({ command: multilineDaemon, isDaemon: true });
  assert.equal(resDaemon.risk, 'high');
  assert.equal(resDaemon.code, 'UNREDIRECTED_DAEMON');
});

test('flags unredirected background daemon and allows redirected daemon', () => {
  const unredir = classifyCommand({ command: 'node server.js', isDaemon: true });
  assert.equal(unredir.risk, 'high');
  assert.equal(unredir.code, 'UNREDIRECTED_DAEMON');

  assert.equal(classifyCommand({ command: 'node server.js > ./server.log 2>&1', isDaemon: true }).risk, 'none');
  assert.equal(classifyCommand({ command: 'node server.js *> ./server.log', isDaemon: true }).risk, 'none');
});

test('flags streaming, watch, infinite loop, and OS-specific infinite ping commands', () => {
  const riskyWin = [
    'npm run dev',
    'pnpm dev',
    'vite --watch',
    'vitest',
    'jest --watch',
    'tail -f app.log',
    'Get-Content app.log -Wait',
    'docker logs -f api',
    'ping -t 1.1.1.1',
    'cargo watch -x test',
    'streamlit run app.py',
    'jupyter lab',
    'while ($true) { Get-Date }',
    'while true; do date; done',
  ];

  for (const cmd of riskyWin) {
    const res = classifyCommand({ command: cmd, isDaemon: false, platform: 'win32' });
    assert.equal(res.risk, 'high', `Expected HIGH risk for: ${cmd}`);
    assert.equal(res.code, 'LONG_RUNNING_STREAMER');
  }

  // Unix ping without -c is infinite; Windows ping without -t stops after 4 packets
  assert.equal(classifyCommand({ command: 'ping 8.8.8.8', platform: 'linux' }).risk, 'high');
  assert.equal(classifyCommand({ command: 'ping -c 4 8.8.8.8', platform: 'linux' }).risk, 'none');
  assert.equal(classifyCommand({ command: 'ping 8.8.8.8', platform: 'win32' }).risk, 'none');
});

test('flags unbounded PowerShell Select-String and Get-ChildItem -Recurse', () => {
  const sls = classifyCommand({ command: 'Get-ChildItem -Recurse | Select-String "secret"', platform: 'win32' });
  assert.equal(sls.risk, 'medium');
  assert.equal(sls.code, 'UNBOUNDED_RECURSIVE_SEARCH');

  const gci = classifyCommand({ command: 'Get-ChildItem C:\\ -Recurse', platform: 'win32' });
  assert.equal(gci.risk, 'medium');
  assert.equal(gci.code, 'UNBOUNDED_TREE_DUMP');

  const dirS = classifyCommand({ command: 'dir /s C:\\', platform: 'win32' });
  assert.equal(dirS.risk, 'medium');
  assert.equal(dirS.code, 'UNBOUNDED_TREE_DUMP');
});

test('eliminates false positives on quoted literals, commit messages, finite timeouts, and bounded rg', () => {
  const mustBeSafe = [
    'git commit -m "fix npm run dev and tail -f bug"',
    'echo "Run npm run dev to start"',
    'Write-Output "vite --watch and Get-Content -Wait"',
    'gh release create v1.0.0 --notes "handles npm run dev and ping -t"',
    'node -e "console.log(\'vite --watch\')"',
    'timeout 10 tail -f app.log',
    'gtimeout 5 npm run dev',
    'rg --stats "TODO" src/',
    'rg -q "needle" src/',
  ];
  for (const cmd of mustBeSafe) {
    const res = classifyCommand({ command: cmd, isDaemon: false });
    assert.equal(res.risk, 'none', `Expected ZERO false positive for: ${cmd}, got ${res.code}`);
  }

  // Wrapper prefixes like `sudo`, `env`, `npx`, `cd &&` MUST still be detected when unredirected!
  assert.equal(classifyCommand({ command: 'cd app && npm run dev' }).risk, 'high');
  assert.equal(classifyCommand({ command: 'sudo tail -f /var/log/syslog' }).risk, 'high');
  assert.equal(classifyCommand({ command: 'env PORT=3000 npm run dev' }).risk, 'high');
});

test('auto-bounds simple standalone ripgrep and respects bypass tag', () => {
  const res = classifyCommand({ command: 'rg "LogProgress" src/', autoBoundRipgrep: true });
  assert.equal(res.risk, 'medium');
  assert.equal(res.code, 'UNBOUNDED_RIPGREP');
  assert.equal(
    res.safeOverwrite,
    'rg --max-columns 300 --max-columns-preview --max-filesize 2M "LogProgress" src/',
  );

  assert.equal(buildSafeRipgrepOverwrite('rg "foo" | sort'), null);

  const bypassed = classifyCommand({ command: 'npm run dev # disk-shield: allow', isDaemon: true });
  assert.equal(bypassed.risk, 'none');
  assert.equal(bypassed.code, 'BYPASS_MARKER');
});
