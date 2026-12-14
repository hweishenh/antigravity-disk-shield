/**
 * Original cross-platform shell command risk analyzer for Antigravity Disk Shield.
 *
 * Prevents quadratic SSD write amplification (O(T^2)) caused by unredirected
 * chatty background daemons and unbounded high-volume stdout commands across
 * Windows PowerShell, cmd.exe, and POSIX shells (bash/zsh/sh).
 */

const BYPASS_RE = /#\s*disk-shield:\s*allow\b/i;

// Output redirections that keep high-volume stdout out of Antigravity's task-*.log
const OUTPUT_REDIR_RE = /(?:^|[\s;|&])(?:[12\*]?>{1,2}\s*\S|2>&1\s*>|\|?\s*(?:Out-File|Set-Content|Add-Content|Tee-Object)\b)/i;

// Downstream pipeline limiters / aggregators that keep final stdout tiny
const PIPELINE_BOUND_RE = /\|\s*(?:head|tail|wc|uniq|cut|awk|jq|Select-Object\s+[^\n|]*-(?:First|Last)|Measure-Object|Group-Object|Where-Object[^|]*\|\s*(?:Select-Object\s+[^\n|]*-(?:First|Last)|Measure-Object))\b/i;

// Known continuous streaming / watch / dev-server patterns
const STREAMING_PATTERNS = [
  { id: 'tail-follow', re: /\btail\b[^\n;|&]*(?:\s-(?:[a-zA-Z]*f[a-zA-Z]*|F)\b|--follow\b)/i, label: 'tail -f' },
  { id: 'ps-wait', re: /\b(?:Get-Content|gc|cat)\b[^\n;|&]*\s-Wait\b/i, label: 'Get-Content -Wait' },
  { id: 'docker-follow', re: /\b(?:docker|podman)\s+(?:compose\s+)?logs\b[^\n;|&]*(?:\s-f\b|--follow\b)/i, label: 'container logs -f' },
  { id: 'kubectl-follow', re: /\bkubectl\s+logs\b[^\n;|&]*(?:\s-f\b|--follow\b)/i, label: 'kubectl logs -f' },
  { id: 'journalctl-follow', re: /\bjournalctl\b[^\n;|&]*(?:\s-f\b|--follow\b)/i, label: 'journalctl -f' },
  { id: 'ping-infinite-win', re: /\bping(?:\.exe)?\b[^\n;|&]*\s-t\b/i, label: 'ping -t' },
  { id: 'js-dev-server', re: /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start:dev|watch|serve)\b/i, label: 'dev/watch server' },
  { id: 'bundler-watch', re: /\b(?:vite|next\s+dev|nuxt\s+dev|webpack|esbuild|rollup|tsc|tailwindcss)\b[^\n;|&]*(?:\bdev\b|--watch\b|\s-w\b)/i, label: 'watcher/dev server' },
  { id: 'cargo-watch', re: /\bcargo\s+watch\b/i, label: 'cargo watch' },
  { id: 'nodemon', re: /\b(?:nodemon|ts-node-dev|tsx\s+watch|pytest-watch|ptw)\b/i, label: 'file watcher' },
  { id: 'uvicorn-reload', re: /\b(?:uvicorn|flask\s+run|manage\.py\s+runserver)\b/i, label: 'Python web server' },
];

// Harmless metadata / help queries that should never trigger
const HELP_OR_VERSION_RE = /(?:^|\s)(?:--help|-h|--version|-V|-v|\/\?)\b/;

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
  if (!/--max-columns\b/i.test(trimmed)) {
    missingFlags.push('--max-columns', '300', '--max-columns-preview');
  }
  if (!/--max-filesize\b/i.test(trimmed)) {
    missingFlags.push('--max-filesize', '2M');
  }
  if (missingFlags.length === 0) return null;

  return trimmed.replace(/^(rg(?:\.exe)?)\s+/i, `$1 ${missingFlags.join(' ')} `);
}

/**
 * Classifies a `run_command` invocation for SSD write-amplification risk.
 *
 * Returns:
 * {
 *   risk: 'none' | 'medium' | 'high',
 *   code: string,
 *   reason: string,
 *   suggestion?: string,
 *   safeOverwrite?: string
 * }
 */
export function classifyCommand({ command = '', isDaemon = false, autoBoundRipgrep = true } = {}) {
  const trimmed = command.trim();
  if (!trimmed) {
    return { risk: 'none', code: 'EMPTY', reason: '' };
  }

  if (BYPASS_RE.test(trimmed)) {
    return { risk: 'none', code: 'BYPASS_MARKER', reason: 'Explicitly bypassed via # disk-shield: allow.' };
  }

  const hasRedirection = OUTPUT_REDIR_RE.test(trimmed);
  const hasPipelineBound = PIPELINE_BOUND_RE.test(trimmed);

  // 1. Explicit background daemon without stdout/stderr redirection -> highest O(T^2) risk
  if (isDaemon && !hasRedirection) {
    return {
      risk: 'high',
      code: 'UNREDIRECTED_DAEMON',
      reason:
        'Unredirected background daemon (IsDaemon=true) writes continuously to Antigravity task-*.log, which can trigger quadratic O(T^2) SSD write amplification on affected language_server builds.',
      suggestion:
        'Redirect output to a file (POSIX: `> ./daemon.log 2>&1`, PowerShell: `*> ./daemon.log`), run the server in an external terminal, or append `# disk-shield: allow` to override.',
    };
  }

  if (HELP_OR_VERSION_RE.test(trimmed)) {
    return { risk: 'none', code: 'HELP_QUERY', reason: '' };
  }

  // 2. Known streaming / watch / dev-server commands without output redirection
  if (!hasRedirection && !hasPipelineBound) {
    for (const pat of STREAMING_PATTERNS) {
      if (pat.re.test(trimmed)) {
        return {
          risk: 'high',
          code: 'LONG_RUNNING_STREAMER',
          reason: `Detected unredirected streaming/watch command (${pat.label}). Continuous output inside Antigravity task logs risks severe SSD write amplification.`,
          suggestion:
            'Redirect stdout/stderr to a log file (`> ./watch.log 2>&1` or `*> ./watch.log`), bound output with `head`/`Select-Object -First`, run in an external terminal, or append `# disk-shield: allow`.',
        };
      }
    }
  }

  // 3. Unbounded recursive content searches (can dump multi-MB minified JS/JSON into task-*.log)
  const isRipgrep = /(?:^|[;&\s])rg(?:\.exe)?\s+/i.test(trimmed);
  if (isRipgrep && !hasRedirection && !hasPipelineBound) {
    const hasRgBound =
      /--max-filesize\b/i.test(trimmed) ||
      /--max-count\b|\s-m\s*\d+/i.test(trimmed) ||
      /--files-with-matches\b|\s-l\b|--files\b|--count\b|\s-c\b/i.test(trimmed);

    if (!hasRgBound) {
      const safeOverwrite = autoBoundRipgrep ? buildSafeRipgrepOverwrite(trimmed) : null;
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

  const isRecursiveGrep =
    /(?:^|[;&\s])grep\s+[^\n|]*\s-(?:[a-zA-Z]*[rR][a-zA-Z]*)\b/i.test(trimmed) ||
    /(?:^|[;&\s])git\s+grep\b/i.test(trimmed) ||
    /(?:^|[;&\s])findstr(?:\.exe)?\s+[^\n|]*\/s\b/i.test(trimmed);

  if (isRecursiveGrep && !hasRedirection && !hasPipelineBound) {
    const hasGrepBound =
      /\s-(?:m\s*\d+|l|c)\b|--max-count\b|--files-with-matches\b/i.test(trimmed);
    if (!hasGrepBound) {
      return {
        risk: 'medium',
        code: 'UNBOUNDED_RECURSIVE_SEARCH',
        reason:
          'Unbounded recursive text search can flood Antigravity task logs with megabytes of output from minified or binary-like files.',
        suggestion:
          'Add `-m 50` / `-l`, exclude build directories, or pipe through `head -n 200` / `Select-Object -First 200` (or append `# disk-shield: allow`).',
      };
    }
  }

  // 4. Unbounded whole-filesystem tree/find dumps directly to stdout
  const isUnboundedRootDump =
    /(?:^|[;&\s])find\s+(?:\/|~|C:\\)\s*(?!.*(?:-maxdepth\b|-quit\b))/i.test(trimmed) ||
    /(?:^|[;&\s])tree(?:\.com)?\s*(?:\/[fa]\s*)*$/i.test(trimmed);

  if (isUnboundedRootDump && !hasRedirection && !hasPipelineBound) {
    return {
      risk: 'medium',
      code: 'UNBOUNDED_TREE_DUMP',
      reason:
        'Unbounded recursive filesystem listing can write megabytes of directory output directly into Antigravity task logs.',
      suggestion:
        'Add `-maxdepth 3` / `-Depth 3`, redirect to a file, or pipe through `head -n 200` / `Select-Object -First 200`.',
    };
  }

  return { risk: 'none', code: 'SAFE', reason: '' };
}
