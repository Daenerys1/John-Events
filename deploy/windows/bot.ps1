<#
  Day-to-day control of the John-Events bot on this PC (after setup.ps1).
    .\deploy\windows\bot.ps1 status | logs | start | stop | restart | update | backup | uninstall
  If PowerShell blocks scripts: powershell -ExecutionPolicy Bypass -File deploy\windows\bot.ps1 status
#>
param(
  [Parameter(Position = 0)][ValidateSet('status', 'logs', 'start', 'stop', 'restart', 'update', 'backup', 'uninstall')]
  [string]$Command = 'status'
)
. "$PSScriptRoot\common.ps1"
Set-Location $Root

switch ($Command) {
  'status' {
    if (-not (Test-Admin)) { Warn 'Not an Administrator PowerShell, so "running" may be wrong. Use an admin window for an exact answer.' }
    $task = Get-BotTask
    if (-not $task) { Warn 'Not set up on this PC (run deploy\windows\setup.ps1 as admin).' }
    else { Write-Host "Task:     $($task.State) (starts at boot)" }
    $proc = @(Get-BotProcess)
    if ($proc.Count -gt 0) { Ok "Bot:      running (pid $($proc[0].ProcessId))" } else { Warn 'Bot:      NOT running' }
    $url = Get-EnvValue 'WEBSITE_URL'
    Write-Host "Settings: $(Join-Path $Root '.env')"
    if ($url) { Write-Host "Website:  $url  (from .env)" }
    $others = @(Get-AllBotCopies | Where-Object { -not $_.CommandLine.Contains($Entry) })
    if ($others.Count -gt 0) {
      Warn "Another copy of the bot is running outside this service. Both answer buttons, each with its own settings:"
      foreach ($o in $others) { Write-Host "     pid $($o.ProcessId): $($o.CommandLine)" }
      Warn "Close that window, or run:  Stop-Process -Id <pid>   (then .\deploy\windows\bot.ps1 restart)"
    }
    $out0 = Latest-Log '.out.log'
    if ($out0) {
      $using = Select-String -Path $out0.FullName -Pattern 'website links point to (\S+)' | Select-Object -Last 1
      if ($using) {
        $live = $using.Matches[0].Groups[1].Value
        Write-Host "Running bot uses: $live"
        if ($url -and $live -ne $url.TrimEnd('/')) { Warn 'That is not what .env says. Run .\deploy\windows\bot.ps1 restart.' }
      }
    }
    $out = Latest-Log '.out.log'
    if ($out) {
      Write-Host "`nLast lines of $($out.Name):" -ForegroundColor DarkGray
      Get-Content $out.FullName -Tail 15
    }
    $err = Latest-Log '.err.log'
    if ($err -and (Get-Item $err.FullName).Length -gt 0) {
      Write-Host "`nErrors ($($err.Name)):" -ForegroundColor Yellow
      Get-Content $err.FullName -Tail 15
    }
  }
  'logs' {
    $out = Latest-Log '.out.log'
    if (-not $out) { Fail 'No logs yet.' }
    Write-Host "Watching $($out.Name) (Ctrl+C to stop watching; the bot keeps running)" -ForegroundColor DarkGray
    Get-Content $out.FullName -Tail 40 -Wait
  }
  'start' { Require-Admin; Start-Bot; Ok 'Started' }
  'stop' { Require-Admin; Stop-Bot; Ok 'Stopped (it will start again on the next boot; use uninstall to stop that)' }
  'restart' { Require-Admin; Stop-Bot; Start-Bot; Ok 'Restarted' }
  'update' {
    Require-Admin
    if (-not (Test-Path (Join-Path $Root '.git'))) {
      Fail 'This folder is not a git clone, so it cannot update itself. Install Git (winget install Git.Git) and clone the repo, or download the new ZIP and run setup.ps1 -Restore with a backup.'
    }
    Say 'Backing up first'
    & $PSCommandPath backup
    Say 'Stopping'
    Stop-Bot
    Say 'Getting the newest version'
    & git -C $Root pull --ff-only
    if ($LASTEXITCODE -ne 0) { Start-Bot; Fail 'git pull failed (see above). The old version is running again.' }
    Npm @('ci', '--no-audit', '--no-fund')
    Npm @('run', 'build')
    Start-Bot
    Ok 'Updated and restarted'
  }
  'backup' {
    $stamp = Get-Date -Format 'yyyy-MM-dd_HH-mm'
    $tmp = Join-Path $env:TEMP "john-events-backup-$(Get-Random)"
    New-Item -ItemType Directory -Force -Path $tmp, $Backups | Out-Null
    Npm @('run', '--silent', 'backup', '--', (Join-Path $tmp 'events.sqlite')) | Out-Null
    Copy-Item (Join-Path $Root '.env') (Join-Path $tmp '.env') -ErrorAction SilentlyContinue
    $zip = Join-Path $Backups "john-events-backup-$stamp.zip"
    Compress-Archive -Path (Join-Path $tmp '*') -DestinationPath $zip -Force
    Remove-Item $tmp -Recurse -Force
    Ok "Backup: $zip"
    Warn 'It contains the bot token and other secrets (.env). Move it by USB stick or a private drive, never post it in Discord, and delete extra copies.'
  }
  'uninstall' {
    Require-Admin
    Stop-Bot
    if (Get-BotTask) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }
    Ok 'Stopped and removed from startup. The folder (with .env, data and backups) is untouched; delete it yourself if this PC is done hosting.'
  }
}
