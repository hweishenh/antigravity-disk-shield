<#
.SYNOPSIS
  Universal Windows installer for Antigravity Disk Shield.
  Works for Antigravity 2.0 Desktop, Antigravity IDE, and Antigravity CLI (agy).
.EXAMPLE
  irm https://raw.githubusercontent.com/hweishenh/antigravity-disk-shield/main/install.ps1 | iex
  .\install.ps1 -Workspace "C:\path\to\project"
#>
param(
    [string]$Workspace = "",
    [string]$RepoUrl = "https://github.com/hweishenh/antigravity-disk-shield.git",
    [string]$Branch = "main"
)

$ErrorActionPreference = "Stop"
$PluginName = "antigravity-disk-shield"

if ($Workspace) {
    $TargetBase = Join-Path (Resolve-Path $Workspace) ".agents\plugins"
} else {
    $TargetBase = Join-Path $HOME ".gemini\config\plugins"
}
$TargetDir = Join-Path $TargetBase $PluginName

Write-Host "[Disk Shield] Installing to: $TargetDir" -ForegroundColor Cyan

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Warning "Node.js (>=18) was not found in PATH. Always-on rules and the skill will still load, but lifecycle hooks and the CLI require Node.js."
}

New-Item -ItemType Directory -Force -Path $TargetBase | Out-Null

# If running from a local git checkout, copy cleanly; otherwise git clone/pull
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if ($ScriptDir -and (Test-Path (Join-Path $ScriptDir "plugin.json")) -and ((Resolve-Path $ScriptDir).Path -ne $TargetDir)) {
    if (Test-Path $TargetDir) { Remove-Item -Recurse -Force $TargetDir }
    New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
    foreach ($item in @("plugin.json", "hooks.json", "LICENSE", "README.md", "README.zh-CN.md", "assets", "rules", "skills", "scripts")) {
        $src = Join-Path $ScriptDir $item
        if (Test-Path $src) {
            Copy-Item -Recurse -Force $src (Join-Path $TargetDir $item)
        }
    }
} elseif (Test-Path (Join-Path $TargetDir ".git")) {
    Write-Host "[Disk Shield] Updating existing git clone..." -ForegroundColor Cyan
    git -C $TargetDir pull --ff-only origin $Branch
} else {
    if (Test-Path $TargetDir) { Remove-Item -Recurse -Force $TargetDir }
    git clone --depth 1 --branch $Branch $RepoUrl $TargetDir
}

Write-Host "[Disk Shield] Installed successfully!" -ForegroundColor Green
Write-Host "Next steps:"
Write-Host "  1. Antigravity Desktop / IDE / CLI discovers ~/.gemini/config/plugins/$PluginName automatically."
Write-Host "  2. Run a health check now: node `"$TargetDir\scripts\disk-shield.mjs`" doctor"
