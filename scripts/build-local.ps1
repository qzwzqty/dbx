# Build the release MSI for this repo (normally from the `local` branch).
#
# Usage (PowerShell 7):
#   pwsh -File scripts\build-local.ps1                # build the current branch as-is
#   pwsh -File scripts\build-local.ps1 -Sync          # sync upstream main, merge into local, then build
#   pwsh -File scripts\build-local.ps1 -NoBundle      # compile the exe only, no MSI
#   pwsh -File scripts\build-local.ps1 -Clean         # cargo clean the release profile first
#
# What it does: redirects TEMP/TMP into <repo>/.tmp, checks the branch, optionally
# syncs main, then runs `tauri build --bundles msi` through pnpm (falling back to
# `npx pnpm@10.34.7` when no global pnpm is installed), and prints the artifacts.

param(
  [switch]$Sync,
  [switch]$NoBundle,
  [switch]$Clean
)

$ErrorActionPreference = "Stop"

$repo = (& git -C $PSScriptRoot rev-parse --show-toplevel 2>$null)
if (-not $repo) { throw "Not inside a git repository." }
Set-Location $repo

# Keep every temporary file inside the project.
$tmp = Join-Path $repo ".tmp"
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$env:TEMP = $tmp
$env:TMP = $tmp

function Write-Step([string]$text) { Write-Host "==> $text" -ForegroundColor Cyan }

if ($Sync) {
  Write-Step "Sync upstream main"
  git checkout main
  git fetch upstream main
  git merge --ff-only upstream/main
  git push origin main
  Write-Step "Merge main into local"
  git checkout local
  git merge main
}

$branch = (& git rev-parse --abbrev-ref HEAD).Trim()
Write-Step "Branch: $branch"
if ($branch -ne "local") {
  Write-Warning "Daily builds normally come from 'local'; continuing on '$branch'."
}

# Line-ending churn from the toolchain is not a real change; do not warn about it.
$noise = '^\s*M\s+(vendor/|crates/dbx-core/assets/database-drivers\.manifest\.json|src-tauri/Cargo\.toml)'
$status = & git status --porcelain | Where-Object { $_ -notmatch $noise }
if ($status) {
  Write-Warning "Working tree has uncommitted changes (they will be compiled in):"
  $status | Select-Object -First 10 | ForEach-Object { Write-Host "    $_" }
}

if ($Clean) {
  Write-Step "cargo clean --release"
  cargo clean --release
}

# Prefer a global pnpm; otherwise pin the version through npx.
$pnpm = Get-Command pnpm.cmd -ErrorAction SilentlyContinue
if (-not $pnpm) { $pnpm = Get-Command pnpm -ErrorAction SilentlyContinue }
$pnpmArgs = @("tauri", "build")
if ($NoBundle) { $pnpmArgs += "--no-bundle" } else { $pnpmArgs += @("--bundles", "msi") }
$prefix = if ($pnpm) { "pnpm" } else { "npx pnpm@10.34.7" }

Write-Step ("Build: " + $prefix + " " + ($pnpmArgs -join " "))
Write-Host "    Frontend takes ~40s; the Rust release build uses fat LTO and usually takes 20-40 min." -ForegroundColor DarkGray
Write-Host "    Pause rust-analyzer's cargo check first: it shares the target lock and the CPU." -ForegroundColor DarkGray

if ($pnpm) {
  & $pnpm.Source @pnpmArgs
} else {
  & npx --yes pnpm@10.34.7 @pnpmArgs
}
if ($LASTEXITCODE -ne 0) { throw "Build failed with exit code $LASTEXITCODE" }

Write-Step "Artifacts"
Get-Item target/release/dbx.exe |
  Select-Object FullName, @{n = "SizeMB"; e = { [math]::Round($_.Length / 1MB, 1) } }, LastWriteTime |
  Format-List
if (-not $NoBundle) {
  $msi = Get-ChildItem target/release/bundle/msi/*.msi |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 1
  if (-not $msi) { throw "No MSI produced (target/release/bundle/msi/*.msi)." }
  $msi |
    Select-Object FullName, @{n = "SizeMB"; e = { [math]::Round($_.Length / 1MB, 1) } }, LastWriteTime |
    Format-List
}
Write-Step "Done"
