<#
.SYNOPSIS
  Rehearses run-autonomous-cycle.ps1's progress watch at smoke scale, with no Claude and nothing touched in the
  repo. Two fake runs in a temporary root, with a 1 minute stall limit and 10 s polls:
    1. HUNG: a child that sleeps with no output and no CPU. Expect HUNG_*.txt, the child's tree killed, exit 3,
       within about 70 s.
    2. PROGRESSING: a child that writes a build log every 20 s for 150 s, then exits 0. Expect no HUNG and exit 0,
       even though the run outlives the stall limit.
    3. ROUNDS: a child that records review rounds 1 to 4 in the cycle skill's lock. Expect each round logged and
       one OVER_REVIEW_CAP_*.txt for round 4 (the cap is 3), with no kill.
  Usage (any PowerShell, no admin): powershell -NoProfile -ExecutionPolicy Bypass -File scripts\autonomous\test-watch.ps1
  Exit 0 = all three behaved, 1 = a check failed.
#>
$ErrorActionPreference = 'Stop'
$wrapper = Join-Path $PSScriptRoot 'run-autonomous-cycle.ps1'
$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$fail = 0
function Say([string]$m) { Write-Output ('[{0}] {1}' -f (Get-Date -Format 'HH:mm:ss'), $m) }
function Check([bool]$ok, [string]$what) { if ($ok) { Say "PASS $what" } else { Say "FAIL $what"; $script:fail++ } }

function Run-Case([string]$name, [string]$childScript, [int]$expectExit) {
  $root = Join-Path ([System.IO.Path]::GetTempPath()) ("autocycle-test-$name-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory -Force -Path (Join-Path $root '.autonomous-logs') | Out-Null
  $child = Join-Path $root 'child.ps1'
  Set-Content -Path $child -Value $childScript -Encoding utf8
  $env:AUTOCYCLE_ROOT = $root
  $env:AUTOCYCLE_EXE = $ps
  $env:AUTOCYCLE_ARGS = "-NoProfile -ExecutionPolicy Bypass -File `"$child`" `"$root`""
  $env:AUTOCYCLE_POLL_SECONDS = '10'
  $env:AUTOCYCLE_REPORT_MINUTES = '0.5'
  $env:AUTOCYCLE_STALL_MINUTES = '1'
  Say "case ${name}: starting the wrapper (root $root)"
  $t0 = Get-Date
  & $ps -NoProfile -ExecutionPolicy Bypass -File $wrapper | ForEach-Object { Say "  | $_" }
  $code = $LASTEXITCODE
  $secs = ((Get-Date) - $t0).TotalSeconds
  Say ("case {0}: wrapper exit {1} after {2:N0} s" -f $name, $code, $secs)
  Check ($code -eq $expectExit) "case $name exits $expectExit (got $code)"
  $hung = @(Get-ChildItem (Join-Path $root '.autonomous-logs') -Filter 'HUNG_*.txt' -ErrorAction SilentlyContinue)
  $orphans = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($child) })
  foreach ($v in 'AUTOCYCLE_ROOT','AUTOCYCLE_EXE','AUTOCYCLE_ARGS','AUTOCYCLE_POLL_SECONDS','AUTOCYCLE_REPORT_MINUTES','AUTOCYCLE_STALL_MINUTES') { Remove-Item "env:$v" -ErrorAction SilentlyContinue }
  return @{ root = $root; hung = $hung; orphans = $orphans; secs = $secs }
}

# 1. Hung: alive, silent, idle.
$r = Run-Case 'hung' 'Start-Sleep -Seconds 900' 3
Check ($r.hung.Count -eq 1) 'case hung wrote one HUNG_*.txt'
if ($r.hung.Count -eq 1) {
  $text = Get-Content $r.hung[0].FullName -Raw
  Check ($text -match 'HUNG: no progress for \d+ min') 'HUNG report states the idle minutes'
  Check ($text -match 'Last progress: ') 'HUNG report states the last progress and its time'
  Check ($text -match 'cpu [\d.]+s') 'HUNG report lists the process tree with CPU'
}
Check ($r.orphans.Count -eq 0) 'case hung left no child process running (tree killed)'
Check ($r.secs -lt 120) 'case hung detected within 2 min'

# 2. Progressing: writes a build log every 20 s for 150 s (longer than the 1 min stall limit), then exits 0.
$progress = @'
param($root)
$log = Join-Path $root '.autonomous-logs\build_fake.log'
for ($i = 1; $i -le 8; $i++) { Add-Content -Path $log -Value "step $i"; Start-Sleep -Seconds 20 }
exit 0
'@
$r = Run-Case 'progressing' $progress 0
Check ($r.hung.Count -eq 0) 'case progressing wrote no HUNG report'
Check ($r.secs -gt 140) 'case progressing ran past the stall limit without being killed'

# 3. Review rounds: the child records review_round 1..4 in the skill lock, 20 s apart, then exits 0.
#    Expect each round logged, one OVER_REVIEW_CAP_*.txt for round 4 (cap 3), and no kill: exit 0, no HUNG.
$rounds = @'
param($root)
$lock = Join-Path $root '.autonomous-logs\autonomous-cycle.lock.json'
for ($i = 1; $i -le 4; $i++) {
  Set-Content -Path $lock -Value ('{ "status": "running", "phase": "review", "review_round": ' + $i + ' }')
  Start-Sleep -Seconds 20
}
exit 0
'@
$r = Run-Case 'rounds' $rounds 0
$runLog = Get-ChildItem (Join-Path $r.root '.autonomous-logs') -Filter 'cycle_*.log' | Select-Object -First 1
$logText = if ($runLog) { Get-Content $runLog.FullName -Raw } else { '' }
Check (($logText -match 'review round 1 of 3 started') -and ($logText -match 'review round 3 of 3 started')) 'case rounds logged each review round'
$over = @(Get-ChildItem (Join-Path $r.root '.autonomous-logs') -Filter 'OVER_REVIEW_CAP_*.txt' -ErrorAction SilentlyContinue)
Check ($over.Count -eq 1) 'case rounds wrote one OVER_REVIEW_CAP_*.txt past the cap'
if ($over.Count -eq 1) { Check ((Get-Content $over[0].FullName -Raw) -match 'review round 4, past the cap of 3') 'OVER_REVIEW_CAP report names the round and the cap' }
Check ($r.hung.Count -eq 0) 'case rounds was not treated as hung or killed'

if ($fail -eq 0) { Say 'ALL PASSED' } else { Say "$fail check(s) FAILED" }
exit ([int]($fail -gt 0))
