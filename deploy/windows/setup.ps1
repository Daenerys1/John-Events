<#
  One-command setup for running John-Events 24/7 on a Windows PC (free, no hosting bill).

  Run in an Administrator PowerShell from the project folder:
      powershell -ExecutionPolicy Bypass -File deploy\windows\setup.ps1
  Moving from another PC? Bring the backup zip and run:
      powershell -ExecutionPolicy Bypass -File deploy\windows\setup.ps1 -Restore C:\path\to\john-events-backup.zip

  What it does: checks Node, restores a backup if given, makes sure .env is filled in, installs and builds,
  locks .env so only admins can read it, stops the PC from sleeping, and registers a "John-Events" task that
  starts the bot at boot (before anyone logs in) and restarts it if it crashes. Safe to run again any time.
#>
param([string]$Restore)
. "$PSScriptRoot\common.ps1"
Set-Location $Root
Require-Admin
$node = Find-Node
Ok "Node $(& $node -v) at $node"

Say 'Stopping the bot if it is already running'
Stop-Bot

if ($Restore) {
  if (-not (Test-Path $Restore)) { Fail "No file at $Restore" }
  Say "Restoring from $Restore"
  $tmp = Join-Path $env:TEMP "john-events-restore-$(Get-Random)"
  Expand-Archive -Path $Restore -DestinationPath $tmp -Force
  $envFile = Join-Path $tmp '.env'
  $dbFile = Join-Path $tmp 'events.sqlite'
  if (Test-Path $envFile) {
    if (Test-Path (Join-Path $Root '.env')) { Copy-Item (Join-Path $Root '.env') (Join-Path $Root '.env.before-restore') -Force }
    Copy-Item $envFile (Join-Path $Root '.env') -Force
    Ok 'Restored .env'
  }
  if (Test-Path $dbFile) {
    $dbPath = Get-EnvValue 'DATABASE_PATH'
    if (-not $dbPath) { $dbPath = '.\data\events.sqlite' }
    if (-not [IO.Path]::IsPathRooted($dbPath)) { $dbPath = Join-Path $Root $dbPath }
    New-Item -ItemType Directory -Force -Path (Split-Path $dbPath) | Out-Null
    foreach ($ext in '', '-wal', '-shm') { Remove-Item "$dbPath$ext" -Force -ErrorAction SilentlyContinue }
    Copy-Item $dbFile $dbPath -Force
    Ok "Restored the database to $dbPath"
  }
  Remove-Item $tmp -Recurse -Force
}

$envPath = Join-Path $Root '.env'
if (-not (Test-Path $envPath)) {
  Copy-Item (Join-Path $Root '.env.example') $envPath
  Start-Process notepad.exe $envPath
  Fail '.env was missing, so I made one and opened it in Notepad. Fill it in (at least DISCORD_TOKEN, GUILD_ID and the channel IDs), save, and run setup again.'
}
foreach ($k in 'DISCORD_TOKEN', 'GUILD_ID', 'EVENTS_CHANNEL_ID', 'NEW_EVENTS_CHANNEL_ID') {
  if (-not (Get-EnvValue $k)) { Start-Process notepad.exe $envPath; Fail "$k is empty in .env (opened in Notepad). Fill it in, save, and run setup again." }
}
if (-not (Get-EnvValue 'HOST')) {
  # The website is reached through the tunnel, so it only needs to listen on this PC.
  Add-Content -Path $envPath -Value "`r`nHOST=127.0.0.1"
  Ok 'Website set to listen on this PC only (HOST=127.0.0.1)'
}

Say 'Installing packages (a minute or two the first time)'
Npm @('ci', '--no-audit', '--no-fund')
Say 'Building'
Npm @('run', 'build')
Ok 'Built'

Say 'Locking down secrets'
Lock-Secrets $envPath
New-Item -ItemType Directory -Force -Path $Backups | Out-Null
Lock-Secrets $Backups
Ok '.env and backups\ are readable only by admins and SYSTEM'

Say 'Keeping the PC awake when plugged in'
& powercfg /change standby-timeout-ac 0
& powercfg /change hibernate-timeout-ac 0
Ok 'Sleep and hibernate off (on AC power). The screen can still turn off.'

Say "Registering the '$TaskName' task (starts at boot, restarts on crash)"
$runner = Join-Path $PSScriptRoot 'run.ps1'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runner`" -Node `"$node`"" -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
  -Description 'John-Events Discord bot (deploy\windows\setup.ps1)' -Force | Out-Null
Start-Bot
Ok 'Task registered and started'

Say 'Waiting for the bot to come up'
Start-Sleep -Seconds 15
& (Join-Path $PSScriptRoot 'bot.ps1') status
Write-Host ''
Write-Host 'Done. The bot now starts by itself whenever this PC boots. Day to day:' -ForegroundColor Green
Write-Host '  .\deploy\windows\bot.ps1 status     is it running? last log lines'
Write-Host '  .\deploy\windows\bot.ps1 logs       live log (Ctrl+C to stop watching)'
Write-Host '  .\deploy\windows\bot.ps1 restart    after editing .env'
Write-Host '  .\deploy\windows\bot.ps1 update     pull the newest version and restart'
Write-Host '  .\deploy\windows\bot.ps1 backup     zip the database + .env for moving PCs'
