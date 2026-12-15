/**
 * Original cross-platform shell command risk analyzer for Antigravity Disk Shield (v1.3.0).
 *
 * Key properties:
 * - Splits multiline / chained scripts per statement (prevents multiline redirection bypass).
 * - Strips quoted string literals before matching command patterns (eliminates false positives
 *   on `git commit -m "fix npm run dev"`, `echo "tail -f"`, `gh release --notes`, etc.).
 * - Respects finite wrappers (`timeout N ...`, `gtimeout N ...`) and bounded pipelines.
 * - Works identically across Windows PowerShell, cmd.exe, and POSIX shells (bash/zsh/sh).
 */

const BYPASS_RE = /#\s*disk-shield:\s*allow\b/i;

// Output redirections that keep high-volume stdout out of Antigravity's task-*.log
const OUTPUT_REDIR_RE =
  /(?:^|[\s;|&])(?:[12\*]?>{1,2}\s*\S|2>&1\s*>|\|\s*(?:Out-File|Set-Content|Add-Content|Tee-Object)\b)/i;

// Downstream pipeline limiters / aggregators that keep final stdout tiny
const PIPELINE_BOUND_RE =
  /\|\s*(?:head|tail|wc|uniq|cut|awk|jq|Select-Object\s+[^\n|]*-(?:First|Last)|Measure-Object|Group-Object|Where-Object[^|]*\|\s*(?:Select-Object\s+[^\n|]*-(?:First|Last)|Measure-Object|Group-Object))\b/i;

// Harmless commands whose arguments are pure data/messages (never streaming daemons)
const NON_EXEC_PREFIX_RE =
  /^\s*(?:echo|Write-Output|Write-Host|printf|git\s+(?:commit|tag|log|show|status|diff|branch|add|push|pull|fetch)|gh\s+(?:release|issue|pr|repo)\s+(?:create|edit|comment|view)|Set-Content|Add-Content)\b/i;

// Finite execution wrappers (`timeout 10 tail -f ...` is bounded by design)
const FINITE_TIMEOUT_PREFIX_RE = /^\s*(?:g?timeout)\s+(?:-[a-zA-Z]+\s+\S+\s+)*\d+[smhd]?\s+/i;

// Transparent execution prefixes stripped before matching the actual invoked command
const WRAPPER_PREFIX_RE =
  /^(?:(?:sudo|env(?:\s+[A-Za-z_][A-Za-z0-9_]*=\S+)*|nohup|time|command|exec|npx|pnpx|bunx|&\s*)\s+)+/i;

// Known continuous streaming / watch / dev-server / infinite-loop patterns (matched against stripped command head)
const STREAMING_PATTERNS = [
  { id: 'tail-follow', re: /^tail\b[^\n;|&]*(?:\s-(?:[a-zA-Z]*f[a-zA-Z]*|F)\b|--follow\b)/i, label: 'tail -f' },
  { id: 'ps-wait', re: /^(?:Get-Content|gc|cat)\b[^\n;|&]*\s-Wait\b/i, label: 'Get-Content -Wait' },
  { id: 'docker-follow', re: /^(?:docker|podman)\s+(?:compose\s+)?logs\b[^\n;|&]*(?:\s-f\b|--follow\b)/i, label: 'container logs -f' },
  { id: 'kubectl-follow', re: /^kubectl\s+logs\b[^\n;|&]*(?:\s-f\b|--follow\b)/i, label: 'kubectl logs -f' },
  { id: 'journalctl-follow', re: /^journalctl\b[^\n;|&]*(?:\s-f\b|--follow\b)/i, label: 'journalctl -f' },
  { id: 'ping-infinite-win', re: /^ping(?:\.exe)?\b[^\n;|&]*\s-t\b/i, label: 'ping -t' },
  { id: 'js-dev-server', re: /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start:dev|watch|serve)\b/i, label: 'dev/watch server' },
  { id: 'bundler-watch', re: /^(?:vite|next\s+dev|nuxt\s+dev|webpack|esbuild|rollup|tsc|tailwindcss)\b[^\n;|&]*(?:\bdev\b|--watch\b|\s-w\b)/i, label: 'watcher/dev server' },
  { id: 'test-watch', re: /^(?:jest|pytest-watch|ptw)\b[^\n;|&]*(?:--watch\b|--watchAll\b|\s-f\b)|^vitest(?:\s+(?!run\b|bench\b|--run\b)[^\n;|&]*)?$/i, label: 'test watcher' },
  { id: 'cargo-dotnet-watch', re: /^(?:cargo|dotnet)\s+watch\b|^gradle\b[^\n;|&]*--continuous\b/i, label: 'build watcher' },
  { id: 'nodemon', re: /^(?:nodemon|ts-node-dev|tsx\s+watch|air)\b/i, label: 'file watcher' },
  { id: 'python-server', re: /^(?:uvicorn|flask\s+run|manage\.py\s+runserver|streamlit\s+run|tensorboard|jupyter\s+(?:lab|notebook)|python3?\s+-m\s+http\.server)\b/i, label: 'long-running server' },
  { id: 'infinite-loop', re: /^(?:while\s+(?:true\b|:|\(\s*\$true\s*\))|for\s*\(\s*;\s*;\s*\))/i, label: 'infinite shell loop' },
];

// Harmless metadata / help queries that should never trigger
const HELP_OR_VERSION_RE = /(?:^|\s)(?:--help|-h|--version|-V|-v|\/\?)\b/;

/**
 * Replaces single- and double-quoted string contents with empty placeholders so
 * words inside commit messages, echo strings, or inline code arguments never
 * trigger false-positive command detections.
 */
export function stripQuotedLiterals(str) {
  let out = '';
  let quote = null;
  let escape = false;

  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === '\\' && quote === '"') {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
        out += '""';
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Splits a shell script into top-level executable statements/lines while
 * respecting single/double quotes and PowerShell here-strings, skipping comments.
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
    if (ch === '\\' && quote === '"') {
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
  // Strip quoted strings before command-structure analysis to eliminate string-literal false positives
  const unquoted = stripQuotedLiterals(stmt).trim();
  if (!unquoted || HELP_OR_VERSION_RE.test(unquoted)) {
    return { risk: 'none', code: 'HELP_QUERY', reason: '' };
  }

  // Commands like `git commit -m "..."`, `echo "..."`, `gh release create --notes "..."` are never streamers
  if (NON_EXEC_PREFIX_RE.test(unquoted)) {
    return { risk: 'none', code: 'SAFE_MESSAGE_CMD', reason: '' };
  }

  // Explicitly time-bounded commands (`timeout 10 tail -f ...`) are finite
  if (FINITE_TIMEOUT_PREFIX_RE.test(unquoted)) {
    return { risk: 'none', code: 'FINITE_TIMEOUT', reason: '' };
  }

  const hasRedirection = OUTPUT_REDIR_RE.test(unquoted);
  const hasPipelineBound = PIPELINE_BOUND_RE.test(unquoted);

  // Strip transparent wrappers (`sudo`, `env FOO=1`, `npx`, `nohup`, `time`) to inspect the true executable
  const normalizedHead = unquoted.replace(WRAPPER_PREFIX_RE, '').trim();

  // 1. Streaming / watch / dev-server / infinite loop commands
  if (!hasRedirection && !hasPipelineBound) {
    for (const pat of STREAMING_PATTERNS) {
      if (pat.re.test(normalizedHead)) {
        return {
          risk: 'high',
          code: 'LONG_RUNNING_STREAMER',
          reason: `Detected unredirected streaming/watch command (${pat.label}). Continuous output inside Antigravity task logs risks excessive disk writes.`,
          suggestion:
            'Redirect stdout/stderr to a log file (`> ./watch.log 2>&1` or `*> ./watch.log`), bound output with `head`/`Select-Object -First`, run in an external terminal, or append `# disk-shield: allow`.',
        };
      }
    }

    // Unix `ping <host>` without `-c <count>` runs forever (unlike Windows default 4 pings)
    if (
      platform !== 'win32' &&
      /^ping6?\s+\S+/i.test(normalizedHead) &&
      !/\s-c\s*\d+/i.test(normalizedHead)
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
  if (/^rg(?:\.exe)?\s+/i.test(normalizedHead) && !hasRedirection && !hasPipelineBound) {
    const hasRgBound =
      /--max-filesize(?:[=\s]|$)/i.test(normalizedHead) ||
      /--max-count(?:[=\s]|$)|\s-m\s*\d+/i.test(normalizedHead) ||
      /--files-with-matches\b|\s-l\b|--files\b|--count\b|\s-c\b|--quiet\b|\s-q\b|--stats\b/i.test(normalizedHead);

    if (!hasRgBound) {
      const safeOverwrite = autoBoundRipgrep ? buildSafeRipgrepOverwrite(stmt) : null;
      return {
        risk: 'medium',
        code: 'UNBOUNDED_RIPGREP',
        reason:
          'Unbounded `rg` search can emit multi-megabyte minified lines into Antigravity task logs.',
        suggestion:
          'Add `--max-columns 300 --max-columns-preview --max-filesize 2M` or pipe through `head -n 200` / `Select-Object -First 200`.',
        safeOverwrite,
      };
    }
  }

  // 3. Unbounded recursive grep / git grep / findstr / PowerShell Select-String
  const isRecursiveSearch =
    /^grep\s+[^\n|]*\s-(?:[a-zA-Z]*[rR][a-zA-Z]*)\b/i.test(normalizedHead) ||
    /^git\s+grep\b/i.test(normalizedHead) ||
    /^findstr(?:\.exe)?\s+[^\n|]*\/s\b/i.test(normalizedHead) ||
    /(?:^|\|\s*)(?:Select-String|sls)\b/i.test(normalizedHead);

  if (isRecursiveSearch && !hasRedirection && !hasPipelineBound) {
    const hasSearchBound =
      /\s-(?:m\s*\d+|l|c|q)\b|--max-count\b|--files-with-matches\b|--quiet\b|\s-List\b/i.test(normalizedHead);
    const isSelectString = /(?:^|\|\s*)(?:Select-String|sls)\b/i.test(normalizedHead);
    const selectStringIsBroad =
      !isSelectString ||
      /Get-ChildItem|gci|\-Recurse|\*|\s-Path\s+[^\s|]*\*/i.test(unquoted);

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
    /^(?:Get-ChildItem|gci)\b[^\n|]*\s-(?:Recurse|r)\b/i.test(normalizedHead) &&
    !/\s-Depth\s+\d+/i.test(normalizedHead) &&
    !/\s-Filter\s+/i.test(normalizedHead) &&
    !/\|\s*ForEach-Object\b/i.test(normalizedHead);

  const isUnboundedTreeDump =
    /^find\s+(?:\/|~|C:\\)\s*(?!.*(?:-maxdepth\b|-quit\b))/i.test(normalizedHead) ||
    /^tree(?:\.com)?\s*(?:\/[fa]\s*)*$/i.test(normalizedHead) ||
    /^dir\b[^\n|]*\/s\b/i.test(normalizedHead) ||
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
    const lastStmt = stripQuotedLiterals(statements[statements.length - 1]);
    if (!OUTPUT_REDIR_RE.test(lastStmt)) {
      return {
        risk: 'high',
        code: 'UNREDIRECTED_DAEMON',
        reason:
          'Unredirected background daemon (IsDaemon=true) writes continuously to Antigravity task-*.log, risking runaway log growth or write amplification.',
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
