# Disk Shield — SSD Write-Amplification Safety Rules

These lightweight guidelines protect the host SSD from quadratic write amplification (`task-*.log` full-buffer rewrites), SQLite WAL churn, and runaway scratch storage across Antigravity Desktop, IDE, and CLI.

## 1. Never Leave Chatty Background Commands Unredirected
- Do **not** start long-running or streaming commands (`npm run dev`, `vite`, `next dev`, `webpack --watch`, `tsc --watch`, `tail -f`, `docker logs -f`, `Get-Content -Wait`, `ping -t`) as unredirected background tasks.
- Always redirect daemon stdout/stderr to an explicit log file (e.g., `> ./dev-server.log 2>&1` on POSIX, or `*> ./dev-server.log` on PowerShell) or ask the user to run persistent dev servers in an external terminal.
- Terminate finished or stuck background tasks promptly instead of leaving them idle.

## 2. Bound Search and Inspection Output
- Always cap recursive text searches so minified bundles or huge logs cannot flood task output buffers:
  - `rg`: prefer `--max-columns 300 --max-columns-preview --max-filesize 2M` and `-m` / head limits when exploring.
  - `grep -r` / `git grep`: exclude `node_modules`, `.git`, `dist`, `build`, and pipe through `head -n 200` (or `head -c 65536`).
  - Windows PowerShell (`Select-String`, `Get-ChildItem -Recurse`): use `-Depth`, `-Filter`, or pipe into `Select-Object -First 100` / `Measure-Object`.
- Avoid printing multi-megabyte files directly to stdout; read targeted line ranges or inspect summaries instead.

## 3. Keep Sessions and Artifacts Lean
- Do not copy large archives or binaries repeatedly inside `.gemini/*/brain/` or `scratch/` when they can stay in-place or be streamed.
- When a session becomes very long, suggest `/compact` or starting a fresh conversation to reduce SQLite `.db-wal` page churn.
- If a Disk Shield warning reports an active `task-*.log` exceeding 2 MB, stop the offending background task immediately and inform the user.
