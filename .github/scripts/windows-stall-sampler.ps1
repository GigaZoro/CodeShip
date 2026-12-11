param(
    [Parameter(Mandatory)]
    [ValidateSet('Start', 'Sample', 'Diagnostics')]
    [string]$Mode
)

$ErrorActionPreference = 'Stop'
$directory = Join-Path $env:RUNNER_TEMP 'windows-stall'

function SafeName([string]$name) {
    $name = $name -replace '[^a-zA-Z0-9 ._()\\/-]', '?'
    return $name.Substring(0, [Math]::Min(100, $name.Length))
}

function UtcMs {
    return [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
}

function ShowTime($value) {
    if (!$value -or $value.Year -lt 2000) { return 'unavailable' }
    return $value.ToUniversalTime().ToString('o')
}

if ($Mode -eq 'Start') {
    $started = UtcMs
    $source = 'first sampler step (approximate)'
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
    $token = $env:WINDOWS_DIAGNOSTICS_TOKEN
    Remove-Item Env:WINDOWS_DIAGNOSTICS_TOKEN -ErrorAction SilentlyContinue
    # The runner cleans up this process at job teardown even if the final step cannot run.
    try {
        Start-Process -FilePath (Join-Path $PSHOME 'pwsh.exe') -ArgumentList @(
            '-NoProfile', '-NonInteractive', '-File', ('"' + $PSCommandPath + '"'), '-Mode', 'Sample'
        ) -WindowStyle Hidden
    } catch {
        Write-Output '::notice::Windows diagnostics could not start process sampling.'
    }
    try {
        $jobsUri = "$env:GITHUB_API_URL/repos/$env:GITHUB_REPOSITORY/actions/runs/$env:GITHUB_RUN_ID/attempts/$env:GITHUB_RUN_ATTEMPT/jobs?per_page=100"
        $jobs = Invoke-RestMethod -Uri $jobsUri -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 5 -MaximumRetryCount 0
        $job = $jobs.jobs | Where-Object name -CEQ $env:WINDOWS_DIAGNOSTICS_JOB | Select-Object -First 1
        if (!$job.started_at) { throw 'Job start timestamp missing' }
        $started = ([DateTimeOffset]$job.started_at).ToUnixTimeMilliseconds()
        $source = 'GitHub job started_at'
    } catch {
        Write-Output '::notice::Windows diagnostics could not read the GitHub job start. Job minutes are approximate.'
    }
    "T3_TEST_WINDOWS_JOB_START=$started" >> $env:GITHUB_ENV
    "T3_WINDOWS_DIAGNOSTICS_CLOCK=$source" >> $env:GITHUB_ENV
    return
}

if ($Mode -eq 'Sample') {
    $intervalMs = 5000
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $previousClock = 0
    $previousWall = UtcMs
    $previous = @{}
    $previousProcessClock = 0
    $previousProcessWall = $previousWall
    $previousDisk = $null
    $stopFile = Join-Path $directory 'stop'
    $writer = [IO.StreamWriter]::new((Join-Path $directory 'samples.jsonl'), $false)
    $writer.AutoFlush = $true
    try {
        # The job itself has a six-hour limit. No sampling iteration starts any processes.
        while ($clock.Elapsed.TotalHours -lt 6 -and !(Test-Path $stopFile)) {
            $at = UtcMs
            $elapsed = $clock.ElapsedMilliseconds
            $clockGap = $elapsed - $previousClock
            $wallGap = $at - $previousWall
            $current = @{}
            $startedNames = [Collections.Generic.List[string]]::new()
            $processes = @()
            try {
                $processes = @(Get-CimInstance Win32_Process -Property ProcessId, Name, CreationDate, KernelModeTime, UserModeTime, ReadTransferCount, WriteTransferCount -OperationTimeoutSec 4)
            } catch {
                # A CIM timeout can be part of the stall. Keep recording clock gaps and retry next sample.
            }
            $processSeconds = [Math]::Max(0.001, ($elapsed - $previousProcessClock) / 1000)
            $usage = foreach ($process in $processes) {
                if ($process.ProcessId -eq 0) { continue }
                $key = "$($process.ProcessId):$($process.CreationDate.Ticks)"
                $cpu = [double]$process.KernelModeTime + [double]$process.UserModeTime
                $io = [double]$process.ReadTransferCount + [double]$process.WriteTransferCount
                $label = ('{0}({1})' -f (SafeName $process.Name), $process.ProcessId)
                $current[$key] = @{ cpu = $cpu; io = $io }
                $old = $previous[$key]
                if (!$old) {
                    if ($previous.Count -eq 0 -or !$process.CreationDate -or
                        ([DateTimeOffset]$process.CreationDate).ToUnixTimeMilliseconds() -lt $previousProcessWall) { continue }
                    $startedNames.Add($label)
                }
                [pscustomobject]@{
                    label = $label
                    cpu = [Math]::Round(($cpu - $old.cpu) / 100000 / $processSeconds)
                    io = [Math]::Round(($io - $old.io) / 1024 / $processSeconds)
                }
            }
            $disk = Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk -Filter "Name='_Total'" -Property DiskReadBytesPersec, DiskWriteBytesPersec -OperationTimeoutSec 4 -ErrorAction SilentlyContinue
            $diskBytes = if ($disk) { [double]$disk.DiskReadBytesPersec + [double]$disk.DiskWriteBytesPersec }
            $diskRate = if ($null -ne $previousDisk -and $null -ne $diskBytes -and $clockGap -gt 0) {
                [Math]::Round(($diskBytes - $previousDisk) / 1024 / ($clockGap / 1000))
            }
            $row = @{
                at = $at
                wallGapMs = $wallGap
                clockGapMs = $clockGap
                disk = $diskRate
                cpu = @($usage | Where-Object cpu -GT 0 | Sort-Object cpu -Descending -Top 3 | ForEach-Object { "$($_.label) $($_.cpu)%" })
                io = @($usage | Where-Object io -GT 0 | Sort-Object io -Descending -Top 3 | ForEach-Object { "$($_.label) $($_.io)" })
                started = @($startedNames | Select-Object -First 8)
                startedCount = $startedNames.Count
                queryMs = $clock.ElapsedMilliseconds - $elapsed
                processCountersMissing = $processes.Count -eq 0
            }
            $writer.WriteLine(($row | ConvertTo-Json -Compress))
            if ($processes.Count -gt 0) {
                $previous = $current
                $previousProcessClock = $elapsed
                $previousProcessWall = $at
            }
            $previousDisk = $diskBytes
            $previousWall = $at
            $previousClock = $elapsed
            $remaining = $intervalMs - ($clock.ElapsedMilliseconds - $elapsed)
            if ($remaining -gt 0) { Start-Sleep -Milliseconds $remaining }
        }
    } catch {
        'Process sampling stopped after a Windows counter or file error.' | Set-Content (Join-Path $directory 'sampler-error.txt')
    } finally {
        $writer.Dispose()
    }
    return
}

Write-Output 'Windows job diagnostics'
try {
    $os = Get-CimInstance Win32_OperatingSystem -Property LastBootUpTime -OperationTimeoutSec 5
    Write-Output "Boot (UTC) $(ShowTime $os.LastBootUpTime)"
} catch {
    Write-Output 'Boot time unavailable'
}
try {
    $defender = Get-MpComputerStatus | Select-Object -Property RealTimeProtectionEnabled, BehaviorMonitorEnabled, QuickScanStartTime, QuickScanEndTime, FullScanStartTime, FullScanEndTime
    Write-Output "Defender real-time=$($defender.RealTimeProtectionEnabled) behavior-monitor=$($defender.BehaviorMonitorEnabled)"
    Write-Output "Defender quick scan (UTC) $(ShowTime $defender.QuickScanStartTime) → $(ShowTime $defender.QuickScanEndTime)"
    Write-Output "Defender full scan (UTC) $(ShowTime $defender.FullScanStartTime) → $(ShowTime $defender.FullScanEndTime)"
} catch {
    Write-Output 'Defender status unavailable'
}
if (!$env:T3_TEST_WINDOWS_JOB_START) {
    Write-Output 'Scheduled task window unavailable'
    return
}
$jobStart = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$env:T3_TEST_WINDOWS_JOB_START)
$jobEnd = [DateTimeOffset]::UtcNow
try {
    # LastRunTime survives when the Task Scheduler Operational log is off on the runner.
    $tasks = @(Get-ScheduledTask | Get-ScheduledTaskInfo | Where-Object {
        $_.LastRunTime -and ([DateTimeOffset]$_.LastRunTime) -ge $jobStart -and
        ([DateTimeOffset]$_.LastRunTime) -le $jobEnd
    } | Sort-Object LastRunTime)
    Write-Output "Scheduled tasks with a last run in this job ($($tasks.Count); showing up to 30)"
    $tasks | Select-Object -First 30 | ForEach-Object {
        Write-Output "$(ShowTime $_.LastRunTime) $(SafeName ($_.TaskPath + $_.TaskName))"
    }
} catch {
    Write-Output 'Scheduled task history unavailable'
}
