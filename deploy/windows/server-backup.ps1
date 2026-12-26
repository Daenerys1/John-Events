<#
  Daily backup of the bot's server (Hetzner etc.) to this PC. Run it on your own PC, in a normal PowerShell:

    powershell -ExecutionPolicy Bypass -File deploy\windows\server-backup.ps1 setup <server IP>
    powershell -ExecutionPolicy Bypass -File deploy\windows\server-backup.ps1 status | run | remove

  setup    checks the connection, makes the first backup, and adds a scheduled task (no admin needed).
  run      makes a backup right now.
  status   when the last good backup was, and what the log says.
  remove   stops the daily backup. The backups you have are kept.

  The task looks once an hour while you're logged in and does nothing if today's backup is already here, so a PC that
  was off or offline catches up by itself. If there's been no good backup for 3 days, it shows a message.
  Each backup is the zip from `john-events backup` (database + .env), so setup.sh --restore and setup.ps1 -Restore take it.
#>
param(
  [Parameter(Position = 0)][ValidateSet('setup', 'run', 'status', 'remove', 'auto')]
  [string]$Command = 'status',
  [Parameter(Position = 1)][string]$Server,
  [string]$User = 'root',
  # Not Desktop or Documents: OneDrive often uploads those, and the zips hold the bot token.
  [string]$Folder = (Join-Path $env:USERPROFILE 'John-Events-Backups'),
  [int]$Keep = 30
)
$ErrorActionPreference = 'Stop'

# The task runs its own copy of this script, so moving or deleting the project folder doesn't break the backups.
$AppDir = Join-Path $env:LOCALAPPDATA 'John-Events'
$ConfigFile = Join-Path $AppDir 'server-backup.json'
$Installed = Join-Path $AppDir 'server-backup.ps1'
$LogFile = Join-Path $AppDir 'server-backup.log'
$TaskName = 'John-Events server backup'
$AlertAfterDays = 3

function Say([string]$m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Ok([string]$m) { Write-Host " OK $m" -ForegroundColor Green }
function Warn([string]$m) { Write-Host " !! $m" -ForegroundColor Yellow }
function Fail([string]$m) { Write-Host " XX $m" -ForegroundColor Red; exit 1 }

function Write-Log([string]$m) {
  Add-Content -Path $LogFile -Value "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $m"
  $lines = @(Get-Content $LogFile)
  if ($lines.Count -gt 500) { Set-Content -Path $LogFile -Value $lines[-300..-1] }
}

function Get-Config {
  if (-not (Test-Path $ConfigFile)) { Fail 'Not set up yet. Run:  powershell -ExecutionPolicy Bypass -File deploy\windows\server-backup.ps1 setup <server IP>' }
  return Get-Content $ConfigFile -Raw | ConvertFrom-Json
}

# Finished backups, newest first (the name holds the server's date and time, so name order is age order).
function Get-Zips([string]$Dir) {
  if (-not (Test-Path $Dir)) { return }
  Get-ChildItem $Dir -Filter 'john-events-backup-*.zip' | Where-Object { $_.Extension -eq '.zip' } | Sort-Object Name -Descending
}

# Runs ssh/scp without ever stopping to ask a question. Returns its output; throws if it failed.
function Invoke-Remote([string]$Exe, [string[]]$Arguments) {
  $options = @('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4')
  # Windows PowerShell turns anything a program writes to stderr into an error; only the exit code counts here.
  $ErrorActionPreference = 'Continue'
  $out = @(& $Exe @options @Arguments 2>&1 | ForEach-Object { "$_" })
  if ($LASTEXITCODE -ne 0) { throw "$Exe failed (exit $LASTEXITCODE): $(($out | Select-Object -Last 3) -join ' | ')" }
  return $out
}

# Makes a backup on the server, downloads it, checks it, then drops the oldest ones here. Returns the zip's path.
function Invoke-Backup($Config) {
  $target = "$($Config.User)@$($Config.Server)"
  $out = Invoke-Remote 'ssh' @('-n', $target, '/usr/local/bin/john-events backup')
  $match = [regex]::Match(($out -join "`n"), '/[\w./-]*/(john-events-backup-[\d_-]+\.zip)')
  if (-not $match.Success) { throw "The server didn't say where the backup is: $($out -join ' | ')" }
  $remote = $match.Value

  New-Item -ItemType Directory -Force -Path $Config.Folder | Out-Null
  $dest = Join-Path $Config.Folder $match.Groups[1].Value
  $part = "$dest.part"
  try {
    Invoke-Remote 'scp' @('-q', "${target}:$remote", $part) | Out-Null
    $sum = ((Invoke-Remote 'ssh' @('-n', $target, "sha256sum $remote")) -join "`n")
    $local = (Get-FileHash $part -Algorithm SHA256).Hash
    if ($sum -notmatch "(?i)\b$local\b") { throw 'The downloaded file does not match the one on the server.' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($part)
    try { $db = $zip.Entries | Where-Object { $_.FullName -eq 'events.sqlite' -and $_.Length -gt 0 } } finally { $zip.Dispose() }
    if (-not $db) { throw 'The backup has no database in it.' }
    Move-Item $part $dest -Force
  } finally {
    if (Test-Path $part) { Remove-Item $part -Force }
  }
  # "Last good backup" goes by file time, so make sure it says when this one arrived.
  (Get-Item $dest).LastWriteTime = Get-Date
  Get-Zips $Config.Folder | Select-Object -Skip $Config.Keep | Remove-Item -Force
  return $dest
}

function Show-Alert([string]$m) {
  # 48 = warning icon, 4096 = on top of other windows. Closes by itself after 30 minutes.
  (New-Object -ComObject WScript.Shell).Popup($m, 1800, 'John-Events backup', 48 + 4096) | Out-Null
}

switch ($Command) {
  'setup' {
    if (-not $Server) { Fail 'Add the server IP:  ... server-backup.ps1 setup 5.75.123.45' }
    if ($Server -notmatch '^[A-Za-z0-9][A-Za-z0-9.-]*$') { Fail "'$Server' doesn't look like an IP address or server name." }
    if ($User -notmatch '^[a-z_][a-z0-9_-]*$') { Fail "'$User' doesn't look like a user name." }
    if ($Keep -lt 1) { Fail '-Keep must be 1 or more.' }
    foreach ($exe in 'ssh', 'scp') {
      if (-not (Get-Command $exe -ErrorAction SilentlyContinue)) { Fail "$exe is missing. Windows Settings > System > Optional features > add 'OpenSSH Client', then open a new PowerShell." }
    }

    Say "Connecting to $Server (type yes if it asks about a fingerprint)"
    & ssh -o ConnectTimeout=20 "$User@$Server" 'test -x /usr/local/bin/john-events || exit 42'
    if ($LASTEXITCODE -eq 42) { Fail 'Connected, but the bot is not installed on that server yet. Finish deploy/linux/setup.sh there first.' }
    if ($LASTEXITCODE -ne 0) { Fail "Couldn't log in. Check that  ssh $User@$Server  works, then run this again." }
    try { Invoke-Remote 'ssh' @('-n', "$User@$Server", 'true') | Out-Null } catch {
      Warn $_.Exception.Message
      Fail @'
You can log in, but not without typing something, so it can't run by itself. Your SSH key most likely has a passphrase.
Let Windows remember it: open PowerShell as administrator and run
    Set-Service ssh-agent -StartupType Automatic; Start-Service ssh-agent
then in a normal PowerShell run  ssh-add  , type the passphrase once, and run this setup again.
'@
    }
    Ok 'Connected without a password'

    New-Item -ItemType Directory -Force -Path $AppDir, $Folder | Out-Null
    $config = [pscustomobject]@{ Server = $Server; User = $User; Folder = (Resolve-Path $Folder).Path; Keep = $Keep }

    Say 'Making the first backup'
    try { $zip = Invoke-Backup $config } catch { Fail "Backup failed: $($_.Exception.Message)" }
    Ok "Saved $zip"
    $config | ConvertTo-Json | Set-Content -Path $ConfigFile -Encoding UTF8
    Write-Log "OK $zip"

    Say 'Adding the daily task'
    if ($PSCommandPath -ne $Installed) { Copy-Item $PSCommandPath $Installed -Force }
    # conhost --headless: no console window popping up every hour.
    $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$Installed`" auto"
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Hours 1)
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 1)
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Downloads a daily backup of the John-Events bot from its server.' -Force | Out-Null
    Ok "On. One backup a day in $($config.Folder), newest $Keep kept"
    Warn 'The zips hold the bot token and other secrets (.env). Never post or share them.'
  }
  'run' {
    $config = Get-Config
    Say "Backing up $($config.Server)"
    try { $zip = Invoke-Backup $config } catch { Write-Log "FAILED $($_.Exception.Message)"; Fail "Backup failed: $($_.Exception.Message)" }
    Write-Log "OK $zip"
    Ok "Saved $zip"
  }
  'auto' {
    # What the scheduled task runs.
    $config = Get-Config
    $last = Get-Zips $config.Folder | Select-Object -First 1
    if ($last -and $last.LastWriteTime.Date -eq (Get-Date).Date) { exit 0 }
    try { Write-Log "OK $(Invoke-Backup $config)" } catch {
      $problem = $_.Exception.Message
      Write-Log "FAILED $problem"
      $lastText = if ($last) { $last.LastWriteTime.ToString('ddd MMM d') } else { 'never' }
      # At most one message a day.
      $alertFile = Join-Path $AppDir 'server-backup.alerted'
      $today = Get-Date -Format 'yyyy-MM-dd'
      $alerted = (Test-Path $alertFile) -and ((Get-Content $alertFile -Raw).Trim() -eq $today)
      if (-not $alerted -and (-not $last -or $last.LastWriteTime -lt (Get-Date).AddDays(-$AlertAfterDays))) {
        Set-Content -Path $alertFile -Value $today
        Show-Alert "The Discord bot's server hasn't been backed up to this PC lately (last good one: $lastText).`n`n$problem"
      }
      exit 1
    }
  }
  'status' {
    $config = Get-Config
    $zips = @(Get-Zips $config.Folder)
    Write-Host "Server:   $($config.User)@$($config.Server)"
    Write-Host "Folder:   $($config.Folder) ($($zips.Count) backups, newest $($config.Keep) kept)"
    if ($zips.Count -eq 0) { Warn 'Last:     no backups yet' }
    elseif ($zips[0].LastWriteTime -lt (Get-Date).AddDays(-$AlertAfterDays)) { Warn "Last:     $($zips[0].LastWriteTime) (too old, see the log below)" }
    else { Ok "Last:     $($zips[0].LastWriteTime)" }
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Write-Host 'Task:     on (looks every hour, one backup a day)' }
    else { Warn 'Task:     missing (run setup again)' }
    if (Test-Path $LogFile) { Write-Host "`nLast lines of the log:"; Get-Content $LogFile -Tail 8 }
  }
  'remove' {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }
    foreach ($f in $ConfigFile, $Installed) { if (Test-Path $f) { Remove-Item $f -Force } }
    Ok 'The daily backup is off. The backups you already have are still there.'
  }
}
