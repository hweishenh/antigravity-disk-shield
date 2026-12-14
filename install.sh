#!/usr/bin/env bash
# Universal macOS / Linux installer for Antigravity Disk Shield.
# Works for Antigravity 2.0 Desktop, Antigravity IDE, and Antigravity CLI (agy).
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/hweishenh/antigravity-disk-shield/main/install.sh | bash
#   ./install.sh --workspace /path/to/project
set -euo pipefail

PLUGIN_NAME="antigravity-disk-shield"
REPO_URL="${DISK_SHIELD_REPO:-https://github.com/hweishenh/antigravity-disk-shield.git}"
BRANCH="${DISK_SHIELD_BRANCH:-main}"
WORKSPACE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --workspace)
      WORKSPACE="$2"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done

if [[ -n "$WORKSPACE" ]]; then
  TARGET_BASE="${WORKSPACE}/.agents/plugins"
else
  TARGET_BASE="${HOME}/.gemini/config/plugins"
fi
TARGET_DIR="${TARGET_BASE}/${PLUGIN_NAME}"

echo "[Disk Shield] Installing to: ${TARGET_DIR}"

if ! command -v node >/dev/null 2>&1; then
  echo "[Disk Shield] Warning: Node.js (>=18) not found in PATH. Rules & Skill will load, but hooks/CLI need Node.js." >&2
fi

mkdir -p "${TARGET_BASE}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [[ -n "${SCRIPT_DIR}" && -f "${SCRIPT_DIR}/plugin.json" && "${SCRIPT_DIR}" != "${TARGET_DIR}" ]]; then
  rm -rf "${TARGET_DIR}"
  mkdir -p "${TARGET_DIR}"
  for item in plugin.json hooks.json LICENSE README.md README.zh-CN.md assets rules skills scripts; do
    if [[ -e "${SCRIPT_DIR}/${item}" ]]; then
      cp -R "${SCRIPT_DIR}/${item}" "${TARGET_DIR}/${item}"
    fi
  done
elif [[ -d "${TARGET_DIR}/.git" ]]; then
  echo "[Disk Shield] Updating existing clone..."
  git -C "${TARGET_DIR}" pull --ff-only origin "${BRANCH}"
else
  rm -rf "${TARGET_DIR}"
  git clone --depth 1 --branch "${BRANCH}" "${REPO_URL}" "${TARGET_DIR}"
fi

echo "[Disk Shield] Installed successfully!"
echo "Next steps:"
echo "  1. Antigravity Desktop / IDE / CLI discovers ${TARGET_DIR} automatically."
echo "  2. Run a health check now: node \"${TARGET_DIR}/scripts/disk-shield.mjs\" doctor"
