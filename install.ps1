#Requires -Version 5.1
<#
.SYNOPSIS
  Installs remote-access-mcp on Windows (Windows PowerShell 5.1 or PowerShell 7+).

.DESCRIPTION
  Uses an existing Node.js >= 22 + npm. When Node.js is missing, downloads the
  official Node.js 22 LTS Windows zip from nodejs.org, verifies its SHA-256
  checksum and installs it per-user under %LOCALAPPDATA%\Programs\nodejs (no
  administrator rights required). Installs the CLI via npm and prints next steps.
  It does NOT start a gateway or expose anything.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
  pwsh -NoProfile -File .\install.ps1
#>
[CmdletBinding()]
param(
  [string]$Package = '',
  [string]$NodeLine = '',
  [string]$NodeMirror = '',
  [switch]$Help
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if ($Help) {
  @'
remote-access-mcp installer (Windows)

Usage:
  powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
  pwsh -NoProfile -File .\install.ps1

Options:
  -Package <spec>      npm package spec (default: remote-access-mcp)
  -NodeLine <n>        Node.js LTS line to download when missing (default: 22)
  -NodeMirror <url>    Node distribution base URL (default: https://nodejs.org/dist)
  -Help                Show this help

Environment overrides: RAMCP_PACKAGE_SPEC, NODE_VERSION_LINE, NODE_MIRROR
'@
  return
}

function Write-Ok([string]$Message) { Write-Host "[ok] $Message" -ForegroundColor Green }
function Write-Warn([string]$Message) { Write-Host "[warn] $Message" -ForegroundColor Yellow }
function Fail([string]$Message) { Write-Error $Message; exit 1 }

$isWindowsOS = ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT)
if (-not $isWindowsOS) {
  Fail 'install.ps1 installs the Windows build. On Linux/macOS use install.sh; on any OS you can run: npm install -g remote-access-mcp'
}
if (-not $Package) { $Package = if ($env:RAMCP_PACKAGE_SPEC) { $env:RAMCP_PACKAGE_SPEC } else { 'remote-access-mcp' } }
if (-not $NodeLine) { $NodeLine = if ($env:NODE_VERSION_LINE) { $env:NODE_VERSION_LINE } else { '22' } }
if (-not $NodeMirror) { $NodeMirror = if ($env:NODE_MIRROR) { $env:NODE_MIRROR } else { 'https://nodejs.org/dist' } }
$NodeMirror = $NodeMirror.TrimEnd('/')

function Get-NodeMajor {
  param([string]$NodeExe)
  try {
    # Parse `node --version` rather than evaluating JavaScript with -p. Under
    # Windows PowerShell 5.1 a native stderr record with ErrorActionPreference
    # = Stop can turn a successful probe into a terminating error.
    $ErrorActionPreference = 'Continue'
    $value = & $NodeExe --version 2>$null
    if (-not $value) { return 0 }
    foreach ($line in @($value)) {
      if ([string]$line -match '^v?(\d+)\.') { return [int]$Matches[1] }
    }
    return 0
  } catch { return 0 }
}

function Test-NodeVersion {
  param([string]$NodeExe)
  try {
    $ErrorActionPreference = 'Continue'
    $value = & $NodeExe --version 2>$null
    if (-not $value) { return $false }
    foreach ($line in @($value)) {
      if ([string]$line -match '^v?(\d+)\.(\d+)\.') {
        $major = [int]$Matches[1]; $minor = [int]$Matches[2]
        return ($major -gt 22) -or ($major -eq 22 -and $minor -ge 12)
      }
    }
    return $false
  } catch { return $false }
}

function Add-ToProcessAndUserPath([string]$Directory) {
  $Directory = $Directory.TrimEnd('\')
  if (($env:Path -split ';') -notcontains $Directory) {
    $env:Path = "$Directory;$env:Path"
  }
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not $userPath) { $userPath = '' }
  if (($userPath -split ';') -notcontains $Directory) {
    $newUserPath = if ($userPath) { "$Directory;$userPath" } else { $Directory }
    [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
  }
}

Write-Host ''
Write-Host 'Remote Access MCP - Windows installer' -ForegroundColor Cyan
Write-Host ''

$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
$npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue | Select-Object -First 1
$nodeCompatible = $false
if ($nodeCmd -and $npmCmd) { $nodeCompatible = Test-NodeVersion $nodeCmd.Source }

if ($nodeCompatible) {
  Write-Ok "Node.js $(& $nodeCmd.Source --version) and npm are available"
} else {
  Write-Warn 'Node.js >= 22.12 with npm was not found; downloading the official Node.js LTS zip.'

  if ($PSVersionTable.PSVersion.Major -lt 6) {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }
  }
  $arch = [string][Runtime.InteropServices.RuntimeInformation]::OSArchitecture
  $nodeArch = switch ($arch) {
    'X64'   { 'x64' }
    'Arm64' { 'arm64' }
    default { Fail "Unsupported Windows architecture '$arch'. Install Node.js >= 22 manually from https://nodejs.org and rerun." }
  }
  $baseUrl = "$NodeMirror/latest-v$NodeLine.x"
  $sumsUrl = "$baseUrl/SHASUMS256.txt"
  try {
    $sums = (Invoke-WebRequest -Uri $sumsUrl -UseBasicParsing).Content
  } catch {
    Fail "Could not fetch Node.js checksums from $sumsUrl. Check connectivity or install Node.js >= 22 manually, then rerun. $($_.Exception.Message)"
  }
  $archive = ''; $expected = ''
  foreach ($line in ($sums -split "`r?`n")) {
    if ($line -match '^([0-9a-fA-F]{64})\s+(node-v[^\s]+-win-' + [regex]::Escape($nodeArch) + '\.zip)$') {
      $expected = $Matches[1].ToLowerInvariant()
      $archive = $Matches[2]
      break
    }
  }
  if (-not $archive -or -not $expected) { Fail "No official Node.js $NodeLine.x Windows-$nodeArch zip was listed in SHASUMS256.txt." }

  $tmpDir = Join-Path ([IO.Path]::GetTempPath()) ("ramcp-install-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
  try {
    $zipPath = Join-Path $tmpDir $archive
    Write-Host "Downloading $archive ..."
    try {
      Invoke-WebRequest -Uri "$baseUrl/$archive" -OutFile $zipPath -UseBasicParsing
    } catch {
      Fail "Failed to download $archive. Check connectivity to $NodeMirror or install Node.js >= 22 manually. $($_.Exception.Message)"
    }
    $actual = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $expected) { Fail "SHA-256 mismatch for $archive. Refusing to install an unverified Node.js build." }
    $nodeBase = Join-Path $env:LOCALAPPDATA 'Programs\nodejs'
    New-Item -ItemType Directory -Path $nodeBase -Force | Out-Null
    Expand-Archive -Path $zipPath -DestinationPath $nodeBase -Force
    $nodeDir = Join-Path $nodeBase ($archive -replace '\.zip$', '')
    $nodeExe = Join-Path $nodeDir 'node.exe'
    $npmExe = Join-Path $nodeDir 'npm.cmd'
    if (-not (Test-Path $nodeExe) -or -not (Test-Path $npmExe)) { Fail "Unexpected Node.js archive layout under $nodeDir." }
    Add-ToProcessAndUserPath $nodeDir
    $nodeMajor = Get-NodeMajor $nodeExe
    if ($nodeMajor -lt 22) { Fail "The downloaded Node.js build at $nodeDir did not run correctly on this machine (detected major: $nodeMajor)." }
    Write-Ok "Installed Node.js $(& $nodeExe --version) to $nodeDir"
  } finally {
    Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

$nodeCmd = Get-Command node.exe -ErrorAction Stop | Select-Object -First 1
$npmCmd = Get-Command npm.cmd -ErrorAction Stop | Select-Object -First 1
if (-not (Test-NodeVersion $nodeCmd.Source)) {
  Fail 'The Node.js on PATH is older than 22.12. Open a new terminal (or install Node.js 22.12+ manually from https://nodejs.org) and rerun.'
}

$installPrefix = (& $npmCmd.Source prefix -g 2>$null | Select-Object -First 1)
if (-not $installPrefix) { $installPrefix = Join-Path $env:APPDATA 'npm' }
Write-Host "Installing $Package with npm (prefix: $installPrefix) ..."
$oldErrorAction = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
& $npmCmd.Source install -g $Package --no-audit --no-fund
$npmExit = $LASTEXITCODE
$ErrorActionPreference = $oldErrorAction

if ($npmExit -ne 0) {
  $fallbackPrefix = Join-Path $env:LOCALAPPDATA 'Programs\ramcp'
  Write-Warn "Global npm install failed (exit $npmExit); retrying in a per-user prefix: $fallbackPrefix"
  New-Item -ItemType Directory -Path $fallbackPrefix -Force | Out-Null
  & $npmCmd.Source install -g $Package --prefix $fallbackPrefix --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { Fail 'npm install failed. Check your network/npm configuration and retry.' }
  $installPrefix = $fallbackPrefix
}

$ramcpCmd = Join-Path $installPrefix 'ramcp.cmd'
if (-not (Test-Path $ramcpCmd)) {
  $found = Get-Command ramcp.cmd -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { $ramcpCmd = $found.Source }
}
if (-not (Test-Path $ramcpCmd)) { Fail 'npm finished but ramcp.cmd was not found. Check your npm global prefix.' }
Add-ToProcessAndUserPath (Split-Path -Parent $ramcpCmd)
$version = (& $ramcpCmd version | Select-Object -Last 1)
if ($LASTEXITCODE -ne 0) { Fail "ramcp was installed at $ramcpCmd but did not start correctly." }
Write-Ok "Installed ramcp v$version -> $ramcpCmd"

Write-Host ''
Write-Host 'Next steps (PowerShell or cmd.exe):' -ForegroundColor Cyan
Write-Host '  1. ramcp init'
Write-Host '  2. ramcp policy allow "%USERPROFILE%\Projects"'
Write-Host '  3. ramcp tunnel --stable       # stable public HTTPS URL via Tailscale Funnel'
Write-Host '     or: ramcp tunnel            # ephemeral public URL'
Write-Host '  4. ramcp url'
Write-Host '  5. ramcp doctor'
Write-Host ''
Write-Host 'Persistent service: ramcp service install --tunnel --stable'
Write-Host 'Open a new terminal if `ramcp` is not recognized yet.'
Write-Host 'Docs: https://github.com/AmirAliManzar/remote-access-mcp'
