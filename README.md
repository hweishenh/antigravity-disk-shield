# Antigravity Disk Shield

[![CI](https://github.com/hweishenh/antigravity-disk-shield/actions/workflows/ci.yml/badge.svg)](https://github.com/hweishenh/antigravity-disk-shield/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[中文文档](./README.zh-CN.md)

**Universal, zero-dependency SSD write-amplification protection and diagnostics for the entire Google Antigravity family** — **Antigravity 2.0 Desktop**, **Antigravity IDE**, and **Antigravity CLI (`agy`)** across **Windows, macOS, and Linux**.

---

## Why This Exists

Recent Antigravity builds (up to and including `v2.40.0` / CLI `1.5.30`, tracked in `google-antigravity/antigravity-cli` Issue #1641) suffer from several real-world SSD wear amplifiers:

1. **Quadratic Task-Log Write Amplification ($O(T^2)$)**: When background shell tasks emit output, `language_server` persists `.system_generated/tasks/task-*.log` using full-file `O_TRUNC` rewrites instead of incremental `O_APPEND`. A 5 MB log updating once per second can write **~17.6 GB/hour** to your NVMe drive.
2. **SQLite WAL Churn (`conversations/*.db-wal`)**: Long sessions with streaming responses repeatedly dirty B-tree pages and flush `.db-wal`.
3. **Windows Notification WAL Amplification (`wpndatabase.db-wal`)**: Frequent toast notifications hammer Windows' `WpnUserService` SQLite WAL database.
4. **Orphaned Storage & Pagefile Pressure**: Browser downloads, scratch staging directories inside `brain/`, and tight host RAM (e.g., 16 GB laptops where RAM-disk workarounds actually *increase* SSD pagefile writes).

**Antigravity Disk Shield** addresses all four layers with a clean, original, zero-dependency Node.js (>= 18) plugin that works identically under `cmd /c` (Windows) and `sh -c` (macOS/Linux) — avoiding broken `python3` Windows Store stubs and platform-specific shell scripts.

---

## Universal Compatibility & Supported Versions

| Antigravity Product | Tested / Supported Versions | Auto-Discovered Data Root | Hooks | Always-On Rules | Interactive Skill & CLI |
| :--- | :--- | :--- | :---: | :---: | :---: |
| **Antigravity 2.0 (Desktop)** | Verified on **`v2.40.0` & `v2.41.1`** (compatible with `v2.x` supporting native `plugin.json` / `hooks.json`) | `~/.gemini/antigravity/` | Yes | Yes | Yes |
| **Antigravity CLI (`agy`)** | Compatible with **`v1.5.x`** (`1.5.11`–`1.5.31+`) and newer builds using `~/.gemini/config/plugins/` | `~/.gemini/antigravity-cli/` | Yes | Yes | Yes |
| **Antigravity IDE** | Compatible with builds using `~/.gemini/antigravity-ide/` & standard customization roots | `~/.gemini/antigravity-ide/` | Yes | Yes | Yes |
| **Custom / Workspace** | Any version supporting `.agents/plugins/` or `ANTIGRAVITY_DATA_DIR` | `ANTIGRAVITY_DATA_DIR` / `.agents/` | Yes | Yes | Yes |

* **Supported OSes**: **Windows 10/11**, **macOS**, **Linux** (CI verified across all 3 platforms on Node.js `22` & `24`).
* **Runtime**: **Node.js `>= 18`** for hooks & CLI (always-on rules and the skill still load even without Node.js).

### Upstream Issue #1641 Tracking & Future Antigravity Updates

| Antigravity Version | Issue #1641 (`LogProgress` `O_TRUNC`) Status | Recommendation |
| :--- | :--- | :--- |
| **Desktop / `language_server` `<= 2.40.0`**<br>**CLI `<= 1.5.30`** | **Affected (`O_TRUNC` full rewrite)** | Upgrade Antigravity immediately and keep Disk Shield enabled (`guard` or `strict` mode). |
| **Desktop `>= 2.40.1`** *(empirically verified on **`v2.41.1`**)*<br>**CLI `>= 1.5.31`** | **Fixed upstream (`O_APPEND` / `FILE_APPEND_DATA`)** | Quadratic `task-*.log` rewrite bug is resolved. Keep Disk Shield enabled for SQLite `.db-wal` monitoring, Windows `wpndatabase.db-wal` hardening, noisy-command hygiene, `disk-shield io` diagnostics, and safe `brain/` cleanup. |

> **Note on Future Antigravity Updates**:
> - Because Antigravity evolves rapidly, future releases may change `LogProgress` behavior, plugin manifest/hook schemas, or local directory layouts. This repository will track new Antigravity releases and update compatibility rules accordingly (version thresholds live in `scripts/lib/scanner.mjs` -> `classifyIssue1641Version`).
> - Even after Google officially patches Issue #1641, Disk Shield's SQLite `.db-wal` watchdog, Windows `wpndatabase.db-wal` hardening, `brain/` storage auditing/cleanup, and `disk-shield io` diagnostics remain useful.
> - **Updating the plugin**: Re-run the one-line installer (or `git -C ~/.gemini/config/plugins/antigravity-disk-shield pull --ff-only`). If a future Antigravity update introduces a new path or breaking hook change, please open an Issue or PR!

---

## Defense-in-Depth Architecture

1. **`PreToolUse` Guard & Smart Auto-Bounding (`scripts/hook-pre-tool.mjs`)**
   - Quote-aware, per-statement shell analyzer across PowerShell, `cmd`, and POSIX shells: strips quoted string literals before matching so `git commit -m "fix npm run dev"`, `echo "tail -f"`, and finite `timeout 10 tail -f` trigger **zero false positives**.
   - Detects unredirected background daemons (`IsDaemon=true`), streaming watchers (`npm run dev`, `vite`, `tail -f`, `docker logs -f`, `Get-Content -Wait`, `ping -t`, etc.), and unbounded recursive searches/dumps.
   - **Smart Auto-Bounding**: Automatically adds `--max-columns 300 --max-columns-preview --max-filesize 2M` to simple standalone `rg` calls via Antigravity's native `overwrite` hook contract — zero friction, zero false positives on already-bounded pipelines.
   - **Fail-Open Reliability**: Caps stdin at 2 MB, strips UTF-8 BOM, and always exits `0` with strict protojson so hooks can never lock up tool execution.
   - **Instant Escape Hatch**: Append `# disk-shield: allow` to any command to bypass cleanly.
2. **Zero-Write Debounced Watchdog (`scripts/hook-watchdog.mjs`)**
   - Ultra-lean `PreInvocation` fast path (lazy-loads cross-product modules on `SessionStart` only) with **zero SSD writes when healthy**.
   - Ignores already-finished moderate task logs (`> 120s` idle) to eliminate stale alert fatigue while immediately flagging active growth, huge logs (`>= 10 MB`), SQLite `.db-wal` (`>= 16 MB`), and Windows `wpndatabase.db-wal`.
3. **Always-On Lightweight Rules (`rules/AGENTS.md`)**
   - Concise (< 2 KB) behavioral guardrails loaded automatically while the plugin is enabled.
4. **Interactive Skill & Zero-Dep CLI (`skills/disk-shield/SKILL.md`, `scripts/disk-shield.mjs`)**
   - `doctor [--fast]` — **3×–6× faster** single-pass cross-product audit (zero-PowerShell Windows telemetry via pure Node `app.asar` + `reg.exe` + `fsutil.exe` + `tasklist.exe`) with cycle-safe directory traversal, `language_server` RAM bloat detection, SQLite WAL-to-DB checkpoint starvation check, media & orphan `.tmp` breakdown, single-SSD & ≤16 GB RAM-disk warnings.
   - `io` — Disambiguates Chromium Renderer↔GPU Mojo IPC (in RAM) from real physical SSD writes on Windows so Task Manager I/O counters don't cause false alarms.
   - `watch` — Real-time write-amplification monitor with live `O_TRUNC` `GB/hr` projection.
   - `clean` — Dry-run-by-default cleanup of stale task logs, orphan `.tmp` files (`--include-tmp`), and optional large inactive staging/download folders (`--include-staging`), with **hardcoded protection refusing to touch `conversations/*.db*`**.
   - `check-bug` — 3-state Issue #1641 version check (`affected` / `fixed` / `unknown`) covering both Desktop (`>= 2.40.1`) and CLI (`>= 1.5.31`) tracks.
   - `harden` — OS-specific SSD hardening checklist + one-click Windows notification toggle (`--disable-win-notifications`).
   - `config` — Switch policy modes (`guard` | `strict` | `audit` | `off`) or thresholds.

---

## Installation

### Option 1: Antigravity CLI (`agy`)
```bash
agy plugin install https://github.com/hweishenh/antigravity-disk-shield
```

### Option 2: Universal One-Command Install (Works for Desktop 2.0, IDE, and CLI — even without `agy` in PATH)

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/hweishenh/antigravity-disk-shield/main/install.ps1 | iex
```

**macOS / Linux:**
```bash
curl -fsSL https://raw.githubusercontent.com/hweishenh/antigravity-disk-shield/main/install.sh | bash
```

### Option 3: Manual `git clone` (Global or Team Workspace)
```bash
# Global (all Antigravity apps on this machine)
git clone https://github.com/hweishenh/antigravity-disk-shield ~/.gemini/config/plugins/antigravity-disk-shield

# Or workspace-only (checked into your project)
git clone https://github.com/hweishenh/antigravity-disk-shield .agents/plugins/antigravity-disk-shield
```

Antigravity automatically discovers plugins in `~/.gemini/config/plugins/` — no manual edits to `config.json` required.

---

## Quick Usage

Ask Antigravity directly (activates the `disk-shield` skill), or run from any terminal:

```bash
# Full cross-product & host SSD audit
node ~/.gemini/config/plugins/antigravity-disk-shield/scripts/disk-shield.mjs doctor

# Live write-amplification monitor (20s)
node ~/.gemini/config/plugins/antigravity-disk-shield/scripts/disk-shield.mjs watch --interval 2 --duration 20

# Preview safe cleanup (dry-run by default)
node ~/.gemini/config/plugins/antigravity-disk-shield/scripts/disk-shield.mjs clean --include-staging

# Apply cleanup after reviewing the preview
node ~/.gemini/config/plugins/antigravity-disk-shield/scripts/disk-shield.mjs clean --include-staging --apply

# Switch policy mode (guard | strict | audit | off)
node ~/.gemini/config/plugins/antigravity-disk-shield/scripts/disk-shield.mjs config --mode strict
```

---

## Running Tests

```bash
node --test tests/*.test.mjs
```

---

## License

[MIT](./LICENSE)
