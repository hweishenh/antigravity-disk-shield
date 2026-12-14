/**
 * Original cross-platform shell command risk analyzer for Antigravity Disk Shield.
 *
 * Evaluates commands per statement/line (preventing multiline bypasses) across
 * Windows PowerShell, cmd.exe, and POSIX shells (bash/zsh/sh) to prevent
 * quadratic SSD write amplification (O(T^2)) in Antigravity task-*.log files.
 */

const BYPASS_RE = /#\s*disk-shield:\s*allow\b/i;

// Output redirections that keep high-volume stdout out of Antigravity's task-*.log
const OUTPUT_REDIR_RE =
  /(?:^|[\s;|&])(?:[12\*]?>{1,2}\s*\S|2>&1\s*>|\|\s*(?:Out-File|Set-Content|Add-Content|Tee-Object)\b)/i;

// Downstream pipeline limiters / aggregators that keep final stdout tiny
const PIPELINE_BOUND_RE =
  /\|\s*(?:head|tail|wc|uniq|cut|awk|jq|Select-Object\s+[^\n|]*-(?:First|Last)|Measure-Object|Group-Object|Where-Object[^|]*\|\s*(?:Select-Object\s+[^\n|]*-(?:First|Last)|Measure-Object|Group-Object))\b/i;

// Known continuous streaming / watch / dev-server / infinite-loop patterns
const STREAMING_PATTERNS = [
  { id: 'tail-follow', re: /\btail\b[^\n;|&]*(?:\s-(?:[a-zA-Z]*f[a-zA-Z]*|F)\b|--follow\b)/i, label: 'tail -f' },
  { id: 'ps-wait', re: /\b(?:Get-Content|gc|cat)\b[^\n;|&]*\s-Wait\b/i, label: 'Get-Content -Wait' },
  { id: 'docker-follow', re: /\b(?:docker|podman)\s+(?:compose\s+)?logs\b[^\n;|&]*(?:\s-f\b|--follow\b)/i, label: 'container logs -f' },
  { id: 'kubectl-follow', re: /\bkubectl\s+logs\b[^\n;|&]*(?:\s-f\b|--follow\b)/i, label: 'kubectl logs -f' },
  { id: 'journalctl-follow', re: /\bjournalctl\b[^\n;|&]*(?:\s-f\b|--follow\b)/i, label: 'journalctl -f' },
  { id: 'ping-infinite-win', re: /\bping(?:\.exe)?\b[^\n;|&]*\s-t\b/i, label: 'ping -t' },
  { id: 'js-dev-server', re: /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start:dev|watch|serve)\b/i, label: 'dev/watch server' },
  { id: 'bundler-watch', re: /\b(?:vite|next\s+dev|nuxt\s+dev|webpack|esbuild|rollup|tsc|tailwindcss)\b[^\n;|&]*(?:\bdev\b|--watch\b|\s-w\b)/i, label: 'watcher/dev server' },
  { id: 'test-watch', re: /\b(?:jest|pytest-watch|ptw)\b[^\n;|&]*(?:--watch\b|--watchAll\b|\s-f\b)|^\s*(?:npx\s+)?vitest(?:\s+(?!run\b|bench\b|--run\b)[^\n;|&]*)?$/i, label: 'test watcher' },
  { id: 'cargo-dotnet-watch', re: /\b(?:cargo|dotnet)\s+watch\b|\bgradle\b[^\n;|&]*--continuous\b/i, label: 'build watcher' },
  { id: 'nodemon', re: /\b(?:nodemon|ts-node-dev|tsx\s+watch|air)\b/i, label: 'file watcher' },
  { id: 'python-server', re: /\b(?:uvicorn|flask\s+run|manage\.py\s+runserver|streamlit\s+run|tensorboard|jupyter\s+(?:lab|notebook)|python3?\s+-m\s+http\.server)\b/i, label: 'long-running server' },
  { id: 'infinite-loop', re: /^\s*(?:while\s+(?:true\b|:|\(\s*\$true\s*\))|for\s*\(\s*;\s*;\s*\))/i, label: 'infinite shell loop' },
];

// Harmless metadata / help queries that should never trigger
const HELP_OR_VERSION_RE = /(?:^|\s)(?:--help|-h|--version|-V|-v|\/\?)\b/;

/**
 * Splits a shell script into top-level executable statements/lines while
 * respecting single/double quotes and skipping full-line comments.
 */
export function splitStatements(command) {
  const statements = [];
  let current = '';
  let quote = null;
  let escape = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    // Split on newlines, `;`, `&&`, `||` (but NOT single `|` pipeline)
    if (ch === '\n' || ch === '\r' || ch === ';') {
      if (current.trim()) statements.push(current.trim());
      current = '';
      continue;
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      if (current.trim()) statements.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    current += ch;
  }
  if (current.trim()) statements.push(current.trim());

  return statements.filter((s) => !s.startsWith('#') && !/^REM\b/i.test(s));
}

/**
 * Extracts normalized command text and daemon flag from PreToolUse toolCall args.
 */
export function extractCommandArgs(args = {}) {
  const commandKey =
    'CommandLine' in args ? 'CommandLine'
    : 'commandLine' in args ? 'commandLine'
    : 'command' in args ? 'command'
    : 'CommandLine';

  const command = typeof args[commandKey] === 'string' ? args[commandKey] : '';
  const isDaemon = Boolean(args.IsDaemon ?? args.isDaemon ?? false);
  return { commandKey, command, isDaemon };
}

/**
 * Checks if a simple standalone `rg` invocation can be safely auto-bounded via overwrite.
 */
export function buildSafeRipgrepOverwrite(command) {
  const trimmed = command.trim();
  // Only rewrite clean standalone `rg ...` without pipes, redirections, or shell chaining
  if (!/^rg(?:\.exe)?\s+/i.test(trimmed)) return null;
  if (/[|;&<>`$\r\n]/.test(trimmed)) return null;
  if (HELP_OR_VERSION_RE.test(trimmed)) return null;

  const missingFlags = [];
  if (!/--max-columns(?:[=\s]|$)/i.test(trimmed)) {
    missingFlags.push('--max-columns', '300', '--max-columns-preview');
  }
  if (!/--max-filesize(?:[=\s]|$)/i.test(trimmed)) {
    missingFlags.push('--max-filesize', '2M');
  }
  if (missingFlags.length === 0) return null;

  return trimmed.replace(/^(rg(?:\.exe)?)\s+/i, `$1 ${missingFlags.join(' ')} `);
}

function classifySingleStatement(stmt, { platform = process.platform, autoBoundRipgrep = true } = {}) {
  if (HELP_OR_VERSION_RE.test(stmt)) {
    return { risk: 'none', code: 'HELP_QUERY', reason: '' };
  }

  const hasRedirection = OUTPUT_REDIR_RE.test(stmt);
  const hasPipelineBound = PIPELINE_BOUND_RE.test(stmt);

  // 1. Streaming / watch / dev-server / infinite loop commands
  if (!hasRedirection && !hasPipelineBound) {
    for (const pat of STREAMING_PATTERNS) {
      if (pat.re.test(stmt)) {
        return {
          risk: 'high',
          code: 'LONG_RUNNING_STREAMER',
          reason: `Detected unredirected streaming/watch command (${pat.label}). Continuous output inside Antigravity task logs risks severe SSD write amplification.`,
          suggestion:
            'Redirect stdout/stderr to a log file (`> ./watch.log 2>&1` or `*> ./watch.log`), bound output with `head`/`Select-Object -First`, run in an external terminal, or append `# disk-shield: allow`.',
        };
      }
    }

    // Unix `ping <host>` without `-c <count>` runs forever (unlike Windows default 4 pings)
    if (
      platform !== 'win32' &&
      /^\s*ping6?\s+\S+/i.test(stmt) &&
      !/\s-c\s*\d+/i.test(stmt)
    ) {
      return {
        risk: 'high',
        code: 'LONG_RUNNING_STREAMER',
        reason: 'Detected unbounded Unix `ping` without `-c <count>`, which streams indefinitely into Antigravity task logs.',
        suggestion: 'Add `-c 4` (e.g., `ping -c 4 host`) or redirect output to a file.',
      };
    }
  }

  // 2. Unbounded ripgrep (`rg`)
  if (/^\s*rg(?:\.exe)?\s+/i.test(stmt) && !hasRedirection && !hasPipelineBound) {
    const hasRgBound =
      /--max-filesize(?:[=\s]|$)/i.test(stmt) ||
      /--max-count(?:[=\s]|$)|\s-m\s*\d+/i.test(stmt) ||
      /--files-with-matches\b|\s-l\b|--files\b|--count\b|\s-c\b/i.test(stmt);

    if (!hasRgBound) {
      const safeOverwrite = autoBoundRipgrep ? buildSafeRipgrepOverwrite(stmt) : null;
      return {
        risk: 'medium',
        code: 'UNBOUNDED_RIPGREP',
        reason:
          'Unbounded `rg` search can emit multi-megabyte minified lines into Antigravity task logs and amplify SSD writes.',
        suggestion:
          'Add `--max-columns 300 --max-columns-preview --max-filesize 2M` or pipe through `head -n 200` / `Select-Object -First 200`.',
        safeOverwrite,
      };
    }
  }

  // 3. Unbounded recursive grep / git grep / findstr / PowerShell Select-String
  const isRecursiveSearch =
    /^\s*grep\s+[^\n|]*\s-(?:[a-zA-Z]*[rR][a-zA-Z]*)\b/i.test(stmt) ||
    /^\s*git\s+grep\b/i.test(stmt) ||
    /^\s*findstr(?:\.exe)?\s+[^\n|]*\/s\b/i.test(stmt) ||
    /(?:^|\|\s*)(?:Select-String|sls)\b/i.test(stmt);

  if (isRecursiveSearch && !hasRedirection && !hasPipelineBound) {
    const hasSearchBound =
      /\s-(?:m\s*\d+|l|c)\b|--max-count\b|--files-with-matches\b|\s-List\b/i.test(stmt);
    // Single-file Select-String without wildcard/Recurse is fine; flag piped/wildcard/recursive Select-String
    const isSelectString = /(?:^|\|\s*)(?:Select-String|sls)\b/i.test(stmt);
    const selectStringIsBroad =
      !isSelectString ||
      /Get-ChildItem|gci|\-Recurse|\*|\s-Path\s+[^\s|]*\*/i.test(stmt);

    if (!hasSearchBound && selectStringIsBroad) {
      return {
        risk: 'medium',
        code: 'UNBOUNDED_RECURSIVE_SEARCH',
        reason:
          'Unbounded recursive text search can flood Antigravity task logs with megabytes of output from minified or large files.',
        suggestion:
          'Add `-m 50` / `-List`, exclude build directories, or pipe through `head -n 200` / `Select-Object -First 200` (or append `# disk-shield: allow`).',
      };
    }
  }

  // 4. Unbounded whole-tree / recursive directory dumps directly to stdout
  const isPowerShellUnboundedRecurse =
    /^\s*(?:Get-ChildItem|gci)\b[^\n|]*\s-(?:Recurse|r)\b/i.test(stmt) &&
    !/\s-Depth\s+\d+/i.test(stmt) &&
    !/\s-Filter\s+/i.test(stmt) &&
    !/\|\s*ForEach-Object\b/i.test(stmt);

  const isUnboundedTreeDump =
    /^\s*find\s+(?:\/|~|C:\\)\s*(?!.*(?:-maxdepth\b|-quit\b))/i.test(stmt) ||
    /^\s*tree(?:\.com)?\s*(?:\/[fa]\s*)*$/i.test(stmt) ||
    /^\s*dir\b[^\n|]*\/s\b/i.test(stmt) ||
    isPowerShellUnboundedRecurse;

  if (isUnboundedTreeDump && !hasRedirection && !hasPipelineBound) {
    return {
      risk: 'medium',
      code: 'UNBOUNDED_TREE_DUMP',
      reason:
        'Unbounded recursive directory listing can write megabytes of paths directly into Antigravity task logs.',
      suggestion:
        'Add `-Depth 3` / `-maxdepth 3` / `-Filter`, redirect to a file, or pipe through `Select-Object -First 200` / `Measure-Object` / `head -n 200`.',
    };
  }

  return { risk: 'none', code: 'SAFE', reason: '' };
}

/**
 * Classifies a `run_command` invocation for SSD write-amplification risk.
 */
export function classifyCommand({
  command = '',
  isDaemon = false,
  autoBoundRipgrep = true,
  platform = process.platform,
} = {}) {
  const trimmed = command.trim();
  if (!trimmed) {
    return { risk: 'none', code: 'EMPTY', reason: '' };
  }

  if (BYPASS_RE.test(trimmed)) {
    return { risk: 'none', code: 'BYPASS_MARKER', reason: 'Explicitly bypassed via # disk-shield: allow.' };
  }

  const statements = splitStatements(trimmed);
  if (statements.length === 0) {
    return { risk: 'none', code: 'COMMENTS_ONLY', reason: '' };
  }

  // Explicit background daemon: the final/active daemon statement MUST redirect its output
  if (isDaemon) {
    const lastStmt = statements[statements.length - 1];
    if (!OUTPUT_REDIR_RE.test(lastStmt)) {
      return {
        risk: 'high',
        code: 'UNREDIRECTED_DAEMON',
        reason:
          'Unredirected background daemon (IsDaemon=true) writes continuously to Antigravity task-*.log, which can trigger quadratic O(T^2) SSD write amplification on affected language_server builds.',
        suggestion:
          'Redirect output to a file (POSIX: `> ./daemon.log 2>&1`, PowerShell: `*> ./daemon.log`), run the server in an external terminal, or append `# disk-shield: allow` to override.',
      };
    }
  }

  // Evaluate every statement individually; return the highest risk found
  const rank = { none: 0, medium: 1, high: 2 };
  let worst = { risk: 'none', code: 'SAFE', reason: '' };

  for (const stmt of statements) {
    const verdict = classifySingleStatement(stmt, {
      platform,
      autoBoundRipgrep: autoBoundRipgrep && statements.length === 1,
    });
    if (rank[verdict.risk] > rank[worst.risk]) {
      worst = verdict;
      if (worst.risk === 'high') break;
    }
  }

  return worst;
}
