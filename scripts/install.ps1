# CodePilot installer (Windows PowerShell)
#
#   irm https://raw.githubusercontent.com/dtssv/CodePilot/main/scripts/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/dtssv/CodePilot/main/scripts/install.ps1))) -Version v1.0.0
#
# Installs self-contained CodePilot binaries (TUI + CLI) into %USERPROFILE%\.codepilot\bin.
# No Node.js or npm required - the binaries embed their own runtime. Mirrors scripts/install.sh.
#
# Install from a local build (for testing a release before it is published):
#   $env:PACKAGE_TARGETS="win"; corepack pnpm package:cli
#   $env:CODEPILOT_DIST_DIR="dist/release"; .\scripts\install.ps1

[CmdletBinding()]
param(
  [Alias('v')]
  [string]$Version = "",
  [switch]$NoModifyPath,
  [switch]$Help
)

$ErrorActionPreference = "Stop"

$Repo      = if ($env:CODEPILOT_REPO) { $env:CODEPILOT_REPO } else { "dtssv/CodePilot" }
$Prefix    = if ($env:CODEPILOT_INSTALL_DIR) { $env:CODEPILOT_INSTALL_DIR } else { Join-Path $HOME ".codepilot" }
$BinDir    = Join-Path $Prefix "bin"
$GithubApi = if ($env:GITHUB_API) { $env:GITHUB_API } else { "https://api.github.com" }
$GithubDl  = if ($env:GITHUB_DL) { $env:GITHUB_DL } else { "https://github.com" }
# Point at a local dist/release tree to install from a local build (no network).
$DistDir   = if ($env:CODEPILOT_DIST_DIR) { $env:CODEPILOT_DIST_DIR } else { "" }

function Show-Usage {
  @"
Install CodePilot (self-contained TUI + CLI binaries - no Node.js required)

Usage:
  irm .../install.ps1 | iex
  & ([scriptblock]::Create((irm .../install.ps1))) -Version v1.0.0

Options:
  -Version <tag>    Install a specific release (e.g. v1.0.0). Default: latest
  -NoModifyPath     Do not edit the user PATH
  -Help             Show this help

Environment:
  CODEPILOT_REPO          GitHub owner/repo (default: dtssv/CodePilot)
  CODEPILOT_INSTALL_DIR   Install prefix (default: %USERPROFILE%\.codepilot)
  CODEPILOT_DIST_DIR      Install from a local dist/release tree instead of a
                          GitHub release (for testing an unpublished build)
"@ | Write-Host
}

if ($Help) { Show-Usage; exit 0 }

function Fail($msg) { Write-Host "Error: $msg" -ForegroundColor Red; exit 1 }

# Map the host to CodePilot's binary suffix (matches scripts/package _util.mjs):
# win-<arch>.exe. Windows releases ship x64 and arm64 binaries.
function Resolve-Target {
  $arch = $env:PROCESSOR_ARCHITECTURE
  switch -Wildcard ($arch) {
    "ARM64" { return "win-arm64" }
    "AMD64" { return "win-x64" }
    "x86"   { return "win-x64" }  # 32-bit shell on 64-bit OS; ship x64
    default { Fail "Unsupported architecture: $arch" }
  }
}

function Resolve-Tag {
  if ($Version) {
    if ($Version.StartsWith("v")) { return $Version }
    return "v$Version"
  }
  $json = Invoke-RestMethod -Uri "$GithubApi/repos/$Repo/releases/latest" -Headers @{ "User-Agent" = "codepilot-install" }
  if (-not $json.tag_name) { Fail "Failed to resolve latest release for $Repo" }
  return $json.tag_name
}

function Read-Checksums([string]$Path) {
  $map = @{}
  foreach ($line in Get-Content -Path $Path) {
    $trimmed = $line.Trim()
    if (-not $trimmed) { continue }
    if ($trimmed -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
      $map[$Matches[2].Trim()] = $Matches[1].ToLowerInvariant()
    } else {
      Fail "Malformed line in SHA256SUMS.txt: $trimmed"
    }
  }
  return $map
}

function Assert-Checksum([string]$Path, [hashtable]$Sums) {
  $name = Split-Path $Path -Leaf
  if (-not $Sums.ContainsKey($name)) { Fail "No SHA-256 entry for $name in SHA256SUMS.txt" }
  $actual = (Get-FileHash -Path $Path -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $Sums[$name]) {
    Fail "Checksum mismatch for $name (expected $($Sums[$name]), got $actual)"
  }
  Write-Host "  verified $name"
}

function Install-FromDist {
  $target = Resolve-Target
  $cliSrc = Join-Path $DistDir "cli\codepilot-$target.exe"
  if (-not (Test-Path $cliSrc)) { Fail "Missing $cliSrc - run: corepack pnpm package:cli" }

  Write-Host "Installing CodePilot (local dist, $target) -> $Prefix"
  New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
  Copy-Item $cliSrc (Join-Path $BinDir "codepilot.exe") -Force
  $helperSrc = Join-Path $DistDir "cli\codepilot-jobobject-$target.exe"
  if (Test-Path $helperSrc) {
    Copy-Item $helperSrc (Join-Path $BinDir "codepilot-jobobject.exe") -Force
  }
  $flockSrc = Join-Path $DistDir "cli\codepilot-$target-session_flock.node"
  if (Test-Path $flockSrc) {
    Copy-Item $flockSrc (Join-Path $BinDir "session_flock.node") -Force
  }
}

function Install-FromRelease {
  $target = Resolve-Target
  $tag = Resolve-Tag
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("codepilot-install-" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))
  New-Item -ItemType Directory -Path $tmp -Force | Out-Null
  try {
    Write-Host "Installing CodePilot $tag ($target) -> $Prefix"
    $base = "$GithubDl/$Repo/releases/download/$tag"
    $sumsPath = Join-Path $tmp "SHA256SUMS.txt"
    Write-Host "  downloading SHA256SUMS.txt"
    try {
      Invoke-WebRequest -Uri "$base/SHA256SUMS.txt" -OutFile $sumsPath -UseBasicParsing
    } catch {
      Fail "Download failed: $base/SHA256SUMS.txt`nSee $GithubDl/$Repo/releases"
    }
    $sums = Read-Checksums $sumsPath

    $mainOut = Join-Path $tmp "codepilot.exe"
    Write-Host "  downloading codepilot-$target.exe"
    try {
      Invoke-WebRequest -Uri "$base/codepilot-$target.exe" -OutFile $mainOut -UseBasicParsing
    } catch {
      Fail "Download failed: $base/codepilot-$target.exe`nSee $GithubDl/$Repo/releases"
    }
    Assert-Checksum $mainOut $sums

    # Native Windows sandbox helper: download next to the main binary's
    # canonical install name. Best-effort like install.sh so an older release
    # without the helper still installs (WSL bwrap remains the fallback).
    $helperTmp = Join-Path $tmp "codepilot-jobobject.exe"
    try {
      Write-Host "  downloading codepilot-jobobject-$target.exe"
      Invoke-WebRequest -Uri "$base/codepilot-jobobject-$target.exe" -OutFile $helperTmp -UseBasicParsing
      Assert-Checksum $helperTmp $sums
    } catch {
      if ($helperTmp -and (Test-Path $helperTmp) -and $_.Exception.Message -like "Checksum mismatch*") { throw }
      Write-Warning "Jobobject sandbox helper not available for $target; native Windows sandbox will be unavailable unless WSL bwrap is installed."
      $helperTmp = $null
    }

    # Session writer lock addon: sidecar beside the unified binary. Best-effort
    # so an older release without it still installs.
    $flockTmp = Join-Path $tmp "session_flock.node"
    try {
      Write-Host "  downloading codepilot-$target-session_flock.node"
      Invoke-WebRequest -Uri "$base/codepilot-$target-session_flock.node" -OutFile $flockTmp -UseBasicParsing
      Assert-Checksum $flockTmp $sums
    } catch {
      if ($flockTmp -and (Test-Path $flockTmp) -and $_.Exception.Message -like "Checksum mismatch*") { throw }
      Write-Warning "Session lock addon not available for $target; install continues without it."
      $flockTmp = $null
    }

    New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
    Copy-Item (Join-Path $tmp "codepilot.exe") (Join-Path $BinDir "codepilot.exe") -Force
    if ($helperTmp -and (Test-Path $helperTmp)) {
      Copy-Item $helperTmp (Join-Path $BinDir "codepilot-jobobject.exe") -Force
    }
    if ($flockTmp -and (Test-Path $flockTmp)) {
      Copy-Item $flockTmp (Join-Path $BinDir "session_flock.node") -Force
    }
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
}

function Confirm-Install {
  $cli = Join-Path $BinDir "codepilot.exe"
  if (-not (Test-Path $cli)) {
    Fail "Install finished but $cli is missing"
  }
  Write-Host "Bins:"
  Get-ChildItem (Join-Path $BinDir "codepilot*") | ForEach-Object { Write-Host "  $($_.FullName)" }
}

function Add-ToUserPath {
  if ($NoModifyPath) { return }
  $target = $BinDir
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if ($userPath -and ($userPath.Split(';') -contains $target)) { return }
  $newPath = if ($userPath) { "$userPath;$target" } else { $target }
  [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
  $env:Path = "$env:Path;$target"
  Write-Host "Added $target to your user PATH (restart the terminal for it to take effect everywhere)."
}

$script:DaemonWasRunning = $false
$script:DaemonRestartPort = 18765
$script:DaemonRestartHost = ""

function Send-DaemonShutdown($Info) {
  try {
    $url = [string]$Info.url
    if (-not $url) { return $false }
    if ($Info.token) {
      $sep = if ($url.Contains("?")) { "&" } else { "?" }
      $url = "$url$sep" + "token=" + [uri]::EscapeDataString([string]$Info.token)
    }
    $ws = New-Object System.Net.WebSockets.ClientWebSocket
    $cts = New-Object System.Threading.CancellationTokenSource
    try {
      $cts.CancelAfter(4000)
      $ws.ConnectAsync([Uri]$url, $cts.Token).GetAwaiter().GetResult()
      $payload = [System.Text.Encoding]::UTF8.GetBytes('{"jsonrpc":"2.0","id":1,"method":"daemon/shutdown","params":{}}')
      $segment = New-Object 'System.ArraySegment[byte]' -ArgumentList (,$payload)
      $ws.SendAsync($segment, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $cts.Token).GetAwaiter().GetResult()
      $buffer = New-Object byte[] 8192
      $recvSegment = New-Object 'System.ArraySegment[byte]' -ArgumentList (,$buffer)
      while (-not $cts.IsCancellationRequested) {
        $res = $ws.ReceiveAsync($recvSegment, $cts.Token).GetAwaiter().GetResult()
        if ($res.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) { break }
        $text = [System.Text.Encoding]::UTF8.GetString($buffer, 0, $res.Count)
        if ($text -match '"id"\s*:\s*1' -and $text -match '"ok"\s*:\s*true') { return $true }
      }
    } finally {
      try { $ws.Dispose() } catch { }
      try { $cts.Dispose() } catch { }
    }
  } catch { }
  return $false
}

function Stop-Daemon {
  $infoPath = Join-Path $Prefix "serve.json"
  if (Test-Path $infoPath) {
    try {
      $info = Get-Content $infoPath -Raw | ConvertFrom-Json
      if ($info.port) { $script:DaemonRestartPort = [int]$info.port }
      if ($info.host -and $info.host -ne "127.0.0.1" -and $info.host -ne "localhost") {
        $script:DaemonRestartHost = [string]$info.host
      }
      if ($info.pid) {
        $proc = Get-Process -Id $info.pid -ErrorAction SilentlyContinue
        if ($proc) {
          $script:DaemonWasRunning = $true
          Write-Host "Stopping running daemon (pid $($info.pid))..."
          if (Send-DaemonShutdown $info) {
            Write-Host "  requested graceful shutdown; waiting for active work to drain..."
            for ($i = 0; $i -lt 150; $i++) {
              if (-not (Get-Process -Id $info.pid -ErrorAction SilentlyContinue)) { break }
              Start-Sleep -Milliseconds 200
            }
          }
          if (Get-Process -Id $info.pid -ErrorAction SilentlyContinue) {
            Write-Host "  daemon did not stop in time; forcing stop..."
            Stop-Process -Id $info.pid -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 500
          }
        }
      }
    } catch { }
  }
  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match 'codepilot.*serve --daemon' } |
    ForEach-Object {
      $script:DaemonWasRunning = $true
      Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
  Remove-Item (Join-Path $Prefix "serve.json") -Force -ErrorAction SilentlyContinue
  Remove-Item (Join-Path $Prefix "server.json") -Force -ErrorAction SilentlyContinue
}

function Restart-DaemonIfNeeded {
  if (-not $script:DaemonWasRunning) { return }
  $cli = Join-Path $BinDir "codepilot.exe"
  if (-not (Test-Path $cli)) { return }
  Write-Host "Restarting shared daemon..."
  $startArgs = @("serve", "--daemon", "--port", "$script:DaemonRestartPort")
  if ($script:DaemonRestartHost) { $startArgs += @("--host", $script:DaemonRestartHost) }
  Start-Process -FilePath $cli -ArgumentList $startArgs -WindowStyle Hidden
}

Stop-Daemon
if ($DistDir) { Install-FromDist } else { Install-FromRelease }
Confirm-Install
Add-ToUserPath
Restart-DaemonIfNeeded

Write-Host ""
Write-Host "Done. Start with:"
Write-Host "  codepilot          # interactive TUI"
Write-Host "  codepilot web      # open the web UI"
Write-Host "  codepilot --help"
Write-Host ""
