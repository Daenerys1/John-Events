# Started by the "John-Events" scheduled task (as SYSTEM, at boot). Keeps the bot running:
# if it crashes it starts again after 10 s (60 s if it died within a minute, so a bad .env doesn't spin).
# Each run logs to logs\bot-<date-time>.out.log / .err.log; logs older than 14 days are deleted.
param([string]$Node = 'node.exe')
. "$PSScriptRoot\common.ps1"
$ErrorActionPreference = 'Continue'
Set-Location $Root
New-Item -ItemType Directory -Force -Path $Logs | Out-Null

while ($true) {
  Get-ChildItem $Logs -Filter 'bot-*.log' -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-14) } |
    Remove-Item -Force -ErrorAction SilentlyContinue

  $stamp = Get-Date -Format 'yyyy-MM-dd_HH-mm-ss'
  $out = Join-Path $Logs "bot-$stamp.out.log"
  $err = Join-Path $Logs "bot-$stamp.err.log"
  $started = Get-Date
  try {
    $p = Start-Process -FilePath $Node -ArgumentList "`"$Entry`"" -WorkingDirectory $Root `
      -RedirectStandardOutput $out -RedirectStandardError $err -NoNewWindow -PassThru -Wait
    $code = $p.ExitCode
  } catch {
    Add-Content -Path $err -Value "Could not start node: $_"
    $code = -1
  }
  Add-Content -Path $err -Value "---- $(Get-Date -Format s) bot stopped (exit code $code), restarting ----"
  $wait = if (((Get-Date) - $started).TotalSeconds -lt 60) { 60 } else { 10 }
  Start-Sleep -Seconds $wait
}
