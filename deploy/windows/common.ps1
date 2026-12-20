# Shared helpers for setup.ps1 / bot.ps1 / run.ps1. Dot-source it: . "$PSScriptRoot\common.ps1"
$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$TaskName = 'John-Events'
$Entry = Join-Path $Root 'dist\index.js'
$Logs = Join-Path $Root 'logs'
$Backups = Join-Path $Root 'backups'

function Say([string]$m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Ok([string]$m) { Write-Host " OK $m" -ForegroundColor Green }
function Warn([string]$m) { Write-Host " !! $m" -ForegroundColor Yellow }
function Fail([string]$m) { Write-Host " XX $m" -ForegroundColor Red; exit 1 }

function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  return ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
function Require-Admin {
  if (-not (Test-Admin)) {
    Fail 'This needs an Administrator PowerShell: Start menu > type PowerShell > right-click > Run as administrator. Then cd to this folder and run it again.'
  }
}

function Find-Node {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $cmd) { Fail 'Node.js is not installed. Run:  winget install OpenJS.NodeJS.LTS   then close PowerShell, open a new one, and try again.' }
  $major = [int]((& $cmd.Source -v).TrimStart('v').Split('.')[0])
  if ($major -lt 20) { Fail "Node $major is too old (need 20 or newer). Run:  winget install OpenJS.NodeJS.LTS" }
  return $cmd.Source
}
function Npm([string[]]$NpmArgs) {
  $npm = Join-Path (Split-Path (Find-Node)) 'npm.cmd'
  Push-Location $Root
  try {
    & $npm @NpmArgs
    if ($LASTEXITCODE -ne 0) { Fail "npm $($NpmArgs -join ' ') failed (see above)." }
  } finally { Pop-Location }
}

function Get-BotTask { Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
function Get-BotProcess {
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($Entry) }
}

# Every node.exe that looks like a copy of this bot, anywhere on the PC (service, npm run dev windows, other folders).
function Get-AllBotCopies {
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and ($_.CommandLine -match 'dist[\\/]index\.js' -or $_.CommandLine -match 'src[\\/]index\.ts') }
}

# Stops the scheduled task (so it doesn't restart the bot) and then the bot itself.
function Stop-Bot {
  if (Get-BotTask) { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
  foreach ($p in @(Get-BotProcess)) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
}

function Start-Bot {
  if (-not (Get-BotTask)) { Fail 'The bot is not set up on this PC yet. Run deploy\windows\setup.ps1 first.' }
  Start-ScheduledTask -TaskName $TaskName
}

function Get-EnvValue([string]$Name) {
  $file = Join-Path $Root '.env'
  if (-not (Test-Path $file)) { return $null }
  $line = Get-Content $file | Where-Object { $_ -match "^\s*$Name\s*=" } | Select-Object -Last 1
  if (-not $line) { return $null }
  return ($line -split '=', 2)[1].Trim().Trim('"')
}

# Only SYSTEM, Administrators and the person who set it up can read the secrets.
function Lock-Secrets([string]$Path) {
  if (-not (Test-Path $Path)) { return }
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $f = if (Test-Path $Path -PathType Container) { '(OI)(CI)F' } else { 'F' }
  & icacls $Path /inheritance:r /grant:r "*S-1-5-18:$f" "*S-1-5-32-544:$f" "${me}:$f" | Out-Null
  if ($LASTEXITCODE -ne 0) { Warn "Couldn't lock down $Path (icacls failed); it still works, just less private." }
}

function Latest-Log([string]$Suffix = '.out.log') {
  if (-not (Test-Path $Logs)) { return $null }
  Get-ChildItem $Logs -Filter "bot-*$Suffix" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
}
