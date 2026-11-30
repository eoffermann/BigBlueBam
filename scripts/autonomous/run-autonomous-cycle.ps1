<#
.SYNOPSIS
  Windows Task Scheduler entry point for the BigBlueBam "Startup in a Box"
  autonomous cycle. Launches Claude Code headless to run ONE full
  brainstorm -> spec-harden -> build -> deploy -> test cycle on the
  suite-brainstorm branch. Never merges to main (the cycle enforces that).

.NOTES
  Registered by scripts/autonomous/register-autonomous-task.ps1 to run once
  daily at 8pm, independent of any interactive Claude session.

  The wrapper WATCHES PROGRESS, not just the process (Eddie, 2026-11-28: a hung
  process is alive and never exits, so "alive" and "exited" are not watching).
  Progress is any of these moving:
    - the run's Claude transcripts (~/.claude/projects/<repo dir>/, subagents included);
    - anything written under .autonomous-logs (build logs, the cycle skill's lock);
    - the CPU time of the Claude process tree.
  Every $PollSeconds it checks; every $ReportMinutes it logs the last progress
  seen, where and when. If nothing moves for $StallMinutes, the run is HUNG: it
  writes HUNG_<stamp>.txt with the evidence (last progress and its time, minutes
  since, the process tree with CPU and state, the tail of the newest transcript),
  kills the whole Claude process tree, and exits 3 (Task Scheduler's "last run
  result" shows 3). The next scheduled run resumes from the cycle skill's lock.

  The stall limit: the longest normal quiet step in a cycle is a docker image
  build (15 to 45 min), and even then the build's log under .autonomous-logs and
  the tree's CPU keep moving. 60 min with no transcript write, no log write and
  no CPU growth is about 3x the longest normal gap, so it means hung.

  The wrapper owns the Claude process for the whole run: it no longer relies on
  Task Scheduler's time limit, which killed only the wrapper and left Claude
  running unsupervised (2026-11-26: the wrapper died at 5h45m, Claude ran on
  for about 33 hours, then stopped, and nothing noticed). Register the task
  with a long limit (register-autonomous-task.ps1 sets 3 days); a run that keeps
  making progress is never killed, and one that stops is killed within the
  stall limit.
#>

$ErrorActionPreference = 'Stop'
$RepoRoot   = 'V:\github\BigBlueBam-autonomous'   # dedicated worktree on suite-brainstorm
$ClaudeExe  = 'C:\Users\eoffe\.local\bin\claude.exe'
$LogDir     = Join-Path $RepoRoot '.autonomous-logs'
$LockFile   = Join-Path $LogDir 'cycle.lock'
$Prompt     = 'Use the autonomous-cycle skill to run one full Startup-in-a-Box cycle now: brainstorm and harden a new app spec, then build, deploy to the local Docker dev stack, and test it, all on the suite-brainstorm branch. Never merge to main.'
# Claude Code keeps a project's transcripts under ~/.claude/projects/<path with ':' and '\' turned into '-'>.
$TranscriptDir = Join-Path $env:USERPROFILE ('.claude\projects\' + ($RepoRoot -replace '[:\\]', '-'))

$PollSeconds    = 60
$ReportMinutes  = 10
$StallMinutes   = 60     # see .NOTES: about 3x the longest normal quiet step
# The cycle skill caps review rounds at 3 (autonomous-cycle step 4b) and records the current
# round as review_round in its lock. The wrapper only reports it: past the cap it writes
# OVER_REVIEW_CAP_<stamp>.txt once so a cycle ignoring its cap is visible. It never kills for this;
# the stall rule above stays the only kill rule.
$ReviewRoundCap = 3

# Rehearsal overrides (scripts/autonomous/test-watch.ps1 uses them; unset in the scheduled task):
# another repo root, another command in place of Claude, and short limits.
if ($env:AUTOCYCLE_ROOT) {
  $RepoRoot = $env:AUTOCYCLE_ROOT
  $LogDir = Join-Path $RepoRoot '.autonomous-logs'
  $LockFile = Join-Path $LogDir 'cycle.lock'
  $TranscriptDir = Join-Path $RepoRoot 'transcripts'
}
if ($env:AUTOCYCLE_EXE)            { $ClaudeExe = $env:AUTOCYCLE_EXE }
if ($env:AUTOCYCLE_POLL_SECONDS)   { $PollSeconds = [int]$env:AUTOCYCLE_POLL_SECONDS }
if ($env:AUTOCYCLE_REPORT_MINUTES) { $ReportMinutes = [double]$env:AUTOCYCLE_REPORT_MINUTES }
if ($env:AUTOCYCLE_STALL_MINUTES)  { $StallMinutes = [double]$env:AUTOCYCLE_STALL_MINUTES }
if ($env:AUTOCYCLE_REVIEW_CAP)     { $ReviewRoundCap = [int]$env:AUTOCYCLE_REVIEW_CAP }
$CpuMoveSeconds = 5      # tree CPU growth below this between polls does not count as progress
$LockStaleMinutes = 10   # the wrapper refreshes cycle.lock every poll; older than this means no live wrapper

function Log([string]$msg) {
  $line = ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg)
  Write-Output $line
  if ($script:RunLog) { Add-Content -Path $script:RunLog -Value $line -Encoding utf8 }
}

# Every process descended from $rootPid (inclusive), from one snapshot of the process table.
function Get-Tree([int]$rootPid) {
  $all = Get-CimInstance Win32_Process
  $ids = [System.Collections.Generic.HashSet[int]]::new()
  [void]$ids.Add($rootPid)
  do {
    $added = 0
    foreach ($p in $all) {
      if ($ids.Contains([int]$p.ParentProcessId) -and $ids.Add([int]$p.ProcessId)) { $added++ }
    }
  } while ($added -gt 0)
  $all | Where-Object { $ids.Contains([int]$_.ProcessId) }
}

# Total CPU seconds of the tree (kernel + user time are reported in 100 ns units).
function Get-TreeCpu($tree) {
  $sum = 0.0
  foreach ($p in $tree) { $sum += ([double]$p.KernelModeTime + [double]$p.UserModeTime) / 1e7 }
  $sum
}

# The newest write among the progress files: transcripts and .autonomous-logs (except the wrapper's own lock and log).
function Get-LastWrite([datetime]$since) {
  $files = @()
  if (Test-Path $TranscriptDir) { $files += Get-ChildItem -Path $TranscriptDir -Recurse -File -ErrorAction SilentlyContinue }
  $files += Get-ChildItem -Path $LogDir -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -ne $LockFile -and $_.FullName -ne $script:RunLog }
  $newest = $files | Where-Object { $_.LastWriteTime -ge $since } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  $newest
}

# The review round the cycle skill recorded in its lock (autonomous-cycle step 4b), or $null.
function Get-ReviewRound {
  $skillLock = Join-Path $LogDir 'autonomous-cycle.lock.json'
  try { $r = (Get-Content -Raw -Path $skillLock -ErrorAction Stop | ConvertFrom-Json).review_round } catch { return $null }
  if ($null -eq $r) { return $null }
  [int]$r
}

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd_HHmmss'
$script:RunLog = Join-Path $LogDir ("cycle_$stamp.log")

Log "=== autonomous cycle wrapper starting (pid $PID) ==="
Log "repo=$RepoRoot log=$RunLog transcripts=$TranscriptDir"
Log "watching progress: poll ${PollSeconds}s, report every ${ReportMinutes} min, HUNG after ${StallMinutes} min with no progress"

# --- Overlap guard: a live wrapper refreshes the lock every poll ------------------
if (Test-Path $LockFile) {
  $lockAgeMin = ((Get-Date) - (Get-Item $LockFile).LastWriteTime).TotalMinutes
  if ($lockAgeMin -lt $LockStaleMinutes) {
    Log ("another wrapper refreshed cycle.lock {0:N1} min ago; a run is active - SKIPPING this window." -f $lockAgeMin)
    exit 0
  }
  Log ("cycle.lock last refreshed {0:N0} min ago (no live wrapper) - taking it over." -f $lockAgeMin)
  Remove-Item $LockFile -Force -ErrorAction SilentlyContinue
}
Set-Content -Path $LockFile -Value "$stamp pid $PID" -Encoding utf8

$exitCode = 0
$proc = $null
try {
  Set-Location $RepoRoot

  # Docker Desktop is needed for the deploy/test phases. Warn but do NOT abort:
  # the cycle still brainstorms, hardens the spec, and builds/typechecks, and it
  # writes a HUMAN_SETUP note for anything it cannot finish unattended.
  $docker = Get-Process -Name 'com.docker.backend','Docker Desktop' -ErrorAction SilentlyContinue
  if (-not $docker) {
    Log 'WARNING: Docker Desktop does not appear to be running; deploy/test phases may be skipped by the cycle.'
  } else {
    Log 'Docker Desktop detected.'
  }

  $cliLog = Join-Path $LogDir ("claude_$stamp.log")
  $cliErr = Join-Path $LogDir ("claude_$stamp.err.log")

  # A cycle spawns background agents (spec-writer, five adversaries, per-milestone
  # builders) that legitimately run far longer than the CLI's default 600s
  # background-task ceiling. Without this, `claude -p` prints its foreground result,
  # waits 600s, then TERMINATES the run while those agents are still working - which
  # killed the 2026-07-18 20:00 Bulwark cycle mid spec-draft. 0 = wait indefinitely
  # for background tasks; the stall watch below is what catches a run that stops.
  $env:CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS = '0'

  # Headless, unattended: bypass permission prompts (no human present). Started as a
  # child we hold by PID, so the wrapper can watch it and kill its whole tree.
  $started = Get-Date
  $argLine = "-p `"$Prompt`" --dangerously-skip-permissions --add-dir `"$RepoRoot`""
  if ($env:AUTOCYCLE_ARGS) { $argLine = $env:AUTOCYCLE_ARGS }
  Log 'launching Claude Code headless (a long run; progress is reported below every few minutes) ...'
  $proc = Start-Process -FilePath $ClaudeExe -ArgumentList $argLine -WorkingDirectory $RepoRoot `
    -RedirectStandardOutput $cliLog -RedirectStandardError $cliErr -NoNewWindow -PassThru
  Log "claude pid $($proc.Id); stdout $cliLog"

  $lastProgress = $started
  $lastSource   = 'launch'
  $lastCpu      = 0.0
  $lastReport   = $started
  $lastRound    = $null
  $overCapNoted = $false
  while (-not $proc.HasExited) {
    Start-Sleep -Seconds $PollSeconds
    if ($proc.HasExited) { break }
    (Get-Item $LockFile).LastWriteTime = Get-Date   # this wrapper is alive

    $tree = @(Get-Tree $proc.Id)
    $cpu  = Get-TreeCpu $tree
    $write = Get-LastWrite $lastProgress
    if ($write -and $write.LastWriteTime -gt $lastProgress) {
      $lastProgress = $write.LastWriteTime
      $lastSource   = "write: $($write.FullName)"
    }
    if (($cpu - $lastCpu) -ge $CpuMoveSeconds) {
      if ((Get-Date) -gt $lastProgress) { $lastProgress = Get-Date; $lastSource = ("CPU: tree +{0:N0}s" -f ($cpu - $lastCpu)) }
    }
    $lastCpu = $cpu
    $idleMin = ((Get-Date) - $lastProgress).TotalMinutes

    $round = Get-ReviewRound
    if ($null -ne $round -and $round -ne $lastRound) {
      Log "review round $round of $ReviewRoundCap started (from the cycle skill's lock)"
      $lastRound = $round
    }
    if ($null -ne $round -and $round -gt $ReviewRoundCap -and -not $overCapNoted) {
      $capReport = Join-Path $LogDir ("OVER_REVIEW_CAP_$stamp.txt")
      $capLine = "OVER REVIEW CAP: the cycle started review round $round, past the cap of $ReviewRoundCap (autonomous-cycle step 4b), at $((Get-Date).ToString('s')). Not killed; the stall rule still applies."
      Set-Content -Path $capReport -Value $capLine -Encoding utf8
      Log $capLine
      $overCapNoted = $true
    }

    if (((Get-Date) - $lastReport).TotalMinutes -ge $ReportMinutes) {
      $roundText = if ($null -ne $round) { "; review round $round/$ReviewRoundCap" } else { '' }
      Log ("progress: last at {0:HH:mm:ss} ({1:N0} min ago) from {2}; tree {3} processes, {4:N0} CPU s total{5}" -f $lastProgress, $idleMin, $lastSource, $tree.Count, $cpu, $roundText)
      $lastReport = Get-Date
    }

    if ($idleMin -ge $StallMinutes) {
      $report = Join-Path $LogDir ("HUNG_$stamp.txt")
      $lines = @(
        "HUNG: no progress for $([int]$idleMin) min (limit $StallMinutes) in the autonomous cycle started $($started.ToString('s')).",
        "Last progress: $($lastProgress.ToString('s')) from $lastSource",
        "Claude pid $($proc.Id); process tree ($($tree.Count)), CPU seconds and state:"
      )
      foreach ($p in $tree) {
        $lines += ("  pid {0} {1} cpu {2:N1}s started {3} cmd {4}" -f $p.ProcessId, $p.Name, (([double]$p.KernelModeTime + [double]$p.UserModeTime) / 1e7), $p.CreationDate, ("$($p.CommandLine)".Substring(0, [Math]::Min(160, "$($p.CommandLine)".Length))))
      }
      $transcript = $null
      if (Test-Path $TranscriptDir) { $transcript = Get-ChildItem $TranscriptDir -Recurse -Filter *.jsonl -File | Sort-Object LastWriteTime -Descending | Select-Object -First 1 }
      if ($transcript) {
        $lines += "Newest transcript: $($transcript.FullName) (written $($transcript.LastWriteTime.ToString('s'))); last 5 entries, truncated:"
        foreach ($l in (Get-Content $transcript.FullName -Tail 5)) { $lines += ('  ' + $l.Substring(0, [Math]::Min(400, $l.Length))) }
      }
      Set-Content -Path $report -Value $lines -Encoding utf8
      foreach ($l in $lines) { Log $l }
      Log "killing the claude process tree (taskkill /T /F /PID $($proc.Id)); the next scheduled run resumes from the cycle skill's lock"
      & taskkill.exe /T /F /PID $proc.Id | Out-Null
      $exitCode = 3
      break
    }
  }

  if ($exitCode -eq 0) {
    $proc.WaitForExit()
    Log "claude exited with code $($proc.ExitCode) (stdout: $cliLog)"
    $exitCode = $proc.ExitCode
  }
}
catch {
  Log ("ERROR: " + $_.Exception.Message)
  if ($proc -and -not $proc.HasExited) {
    Log "killing the claude process tree after the wrapper error (pid $($proc.Id))"
    & taskkill.exe /T /F /PID $proc.Id | Out-Null
  }
  $exitCode = 2
}
finally {
  Remove-Item $LockFile -Force -ErrorAction SilentlyContinue
  Log "=== autonomous cycle wrapper finished (exit $exitCode) ==="
}
exit $exitCode
