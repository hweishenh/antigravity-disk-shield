---
name: disk-shield
description: >-
  Diagnoses, monitors, and mitigates SSD write amplification, task-*.log bloat
  (Issue #1641), SQLite WAL churn, Windows wpndatabase.db-wal overhead, and
  brain storage bloat across Antigravity Desktop, IDE, and CLI. Use when the
  user asks about SSD wear, high disk writes, disk space used by Antigravity,
  cleaning stale Antigravity caches/logs, or checking if the LogProgress bug
  affects their machine.
---

# Disk Shield

Universal SSD write-amplification protection and diagnostics for **Antigravity 2.0 Desktop**, **Antigravity IDE**, and **Antigravity CLI (`agy`)** on Windows, macOS, and Linux.

All CLI helpers live inside this plugin's `scripts/disk-shield.mjs` (zero external npm dependencies; requires only Node.js 18+). Resolve `<PLUGIN_ROOT>` from the directory two levels above this `SKILL.md` (typically `~/.gemini/config/plugins/antigravity-disk-shield` or `.agents/plugins/antigravity-disk-shield`).

## Core Workflows

### 1. Full SSD & Antigravity Health Audit (`doctor`) & Process IPC Check (`io`)
Run a read-only cross-product audit inspecting `antigravity`, `antigravity-cli`, `antigravity-ide`, Electron caches, media footprint, orphan `.tmp` files, Windows `wpndatabase.db-wal`, host RAM/disk topology, and Antigravity version:

```bash
node "<PLUGIN_ROOT>/scripts/disk-shield.mjs" doctor
```

If Task Manager shows high `Antigravity.exe` I/O writes on Windows, disambiguate Chromium Renderer↔GPU RAM IPC from real physical SSD writes:

```bash
node "<PLUGIN_ROOT>/scripts/disk-shield.mjs" io
```

Pass `--json` when structured parsing is preferred.

### 2. Live Write-Amplification Watch (`watch`)
Monitor active `task-*.log` and `.db-wal` growth in real time and project hourly `O_TRUNC` write amplification (`GB/hr`):

```bash
node "<PLUGIN_ROOT>/scripts/disk-shield.mjs" watch --interval 2 --duration 20
```

### 3. Safe Cleanup (`clean`)
Always preview first (dry-run is the default). Never delete active sessions or `conversations/*.db*`:

```bash
# Preview stale task logs (> 7 days) + orphaned ~/.gemini/*.tmp files
node "<PLUGIN_ROOT>/scripts/disk-shield.mjs" clean --include-tmp

# Also preview large inactive browser downloads & scratch staging folders (>= 25 MB)
node "<PLUGIN_ROOT>/scripts/disk-shield.mjs" clean --include-staging --include-tmp --min-mb 25

# Apply ONLY after the user confirms the dry-run list
node "<PLUGIN_ROOT>/scripts/disk-shield.mjs" clean --apply
```

### 4. Issue #1641 Status & OS Hardening (`check-bug` / `harden`)
Check whether the installed Antigravity version is affected by the `LogProgress` `O_TRUNC` rewrite bug and display OS-tailored hardening steps (or toggle Antigravity's Windows notifications cleanly without admin rights):

```bash
node "<PLUGIN_ROOT>/scripts/disk-shield.mjs" check-bug
node "<PLUGIN_ROOT>/scripts/disk-shield.mjs" harden
node "<PLUGIN_ROOT>/scripts/disk-shield.mjs" harden --disable-win-notifications
```

### 5. Adjust Hook Policy (`config`)
Disk Shield ships in `guard` mode by default (auto-bounds standalone `rg` searches and prompts before unredirected background daemons). Adjust via:

```bash
node "<PLUGIN_ROOT>/scripts/disk-shield.mjs" config --mode guard   # guard | strict | audit | off
```

To allow a single intentional command without changing global policy, append `# disk-shield: allow` to the command line.
