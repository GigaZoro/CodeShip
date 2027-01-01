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
        [IO.File]::WriteAllText((Join-Path $directory 'started'), '')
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
    try {
        $boot = (Get-CimInstance Win32_OperatingSystem -Property LastBootUpTime -OperationTimeoutSec 4).LastBootUpTime
        if ($boot -and $boot.Year -ge 2000 -and $boot.ToUniversalTime() -le [DateTime]::UtcNow) {
            "T3_CI_WINDOWS_BOOT=$(([DateTimeOffset]$boot).ToUnixTimeMilliseconds())" >> $env:GITHUB_ENV
        }
    } catch {
        Write-Output '::notice::Windows diagnostics could not read boot time. Using the job clock.'
    }
    "T3_CI_WINDOWS_JOB_START=$started" >> $env:GITHUB_ENV
    "T3_WINDOWS_DIAGNOSTICS_CLOCK=$source" >> $env:GITHUB_ENV
    return
}

function Measure-Launch {
    param([scriptblock]$StartChild = { param($info) [Diagnostics.Process]::Start($info) })
    $ErrorActionPreference = 'Stop'
    $info = [Diagnostics.ProcessStartInfo]::new([IO.Path]::Combine([Environment]::SystemDirectory, 'cmd.exe'), '/d /c exit 0')
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $child = & $StartChild $info
    $launch = $clock.ElapsedMilliseconds
    if (!$child) { throw 'Launch failed' }
    try {
        $status = 'ok'
        if (!$child.WaitForExit(5000)) {
            $status = 'timeout'
            if (!$child.HasExited) { $child.Kill() }
            if (!$child.WaitForExit(1000)) { $status = 'unconfirmed' }
        } elseif ($child.ExitCode -ne 0) {
            $status = 'nonzero'
        }
    } catch {
        # Do not start a second child if we could not confirm the first one's exit.
        $status = 'unconfirmed'
        try { if ($child.HasExited) { $status = 'timeout' } } catch { }
    } finally { $child.Dispose() }
    return @{ ms = $launch; status = $status }
}

# Process creation can itself stall. Keep at most one launch in a separate runspace.
function New-LaunchProbe {
    if (!$IsWindows) { return }
    $probe = [System.Management.Automation.PowerShell]::Create()
    return $probe.AddScript(${function:Measure-Launch})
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
        $probe = $null
        $pending = $null
        $nextProbe = 0
        $probeFailures = 0
        $probeEnabled = $true
        # The job itself has a six-hour limit.
        while ($clock.Elapsed.TotalHours -lt 6 -and !(Test-Path $stopFile)) {
            $at = UtcMs
            $elapsed = $clock.ElapsedMilliseconds
            $clockGap = $elapsed - $previousClock
            $wallGap = $at - $previousWall
            $launchMs = $null
            $pendingMs = $null
            $launchStatus = $null
            if ($probeEnabled) {
                try {
                    if ($pending -and $pending.IsCompleted) {
                        $result = $probe.EndInvoke($pending)[0]
                        $pending = $null
                        if ($null -eq $result.ms) { throw 'Launch probe unavailable' }
                        $launchMs = $result.ms
                        $launchStatus = $result.status
                        $probeFailures = 0
                        if ($launchStatus -eq 'unconfirmed') { $probeEnabled = $false }
                    }
                    if ($pending) {
                        $pendingMs = $elapsed - $probeStart
                    } elseif ($probeEnabled -and $elapsed -ge $nextProbe) {
                        $probeStart = $elapsed
                        # Limit process churn on the hours-long shards after the startup window.
                        $nextProbe = $elapsed + $(if ($elapsed -lt 660000) { $intervalMs } else { 30000 })
                        if (!$probe) { $probe = New-LaunchProbe }
                        if ($probe) { $pending = $probe.BeginInvoke() }
                        else { $probeEnabled = $false }
                    }
                } catch {
                    if ($probe) { $probe.Dispose() }
                    $probe = $null
                    $pending = $null
                    $probeFailures++
                    $probeEnabled = $probeFailures -lt 3
                    if (!$probeEnabled) { $launchStatus = 'disabled' }
                    elseif ($null -eq $launchMs) { $launchStatus = 'failed' }
                }
            }
            $current = @{}
            $startedNames = [Collections.Generic.List[string]]::new()
            $processes = @()
            try {
                $processes = @(Get-CimInstance Win32_Process -Property ProcessId, Name, CreationDate, KernelModeTime, UserModeTime, ReadTransferCount, WriteTransferCount -OperationTimeoutSec 4)
            } catch {
                # A CIM timeout can be part of the stall. Keep recording clock gaps and retry next sample.
            }
            $services = @{}
            if ($processes.Name -contains 'svchost.exe') {
                try {
                    foreach ($service in (Get-CimInstance Win32_Service -Property ProcessId, Name -Filter 'ProcessId > 0' -OperationTimeoutSec 4)) {
                        $id = [string]$service.ProcessId
                        if ($services[$id].Count -lt 4) { $services[$id] += @((SafeName $service.Name)) }
                    }
                } catch { }
            }
            $processSeconds = [Math]::Max(0.001, ($elapsed - $previousProcessClock) / 1000)
            $usage = foreach ($process in $processes) {
                if ($process.ProcessId -eq 0) { continue }
                $key = "$($process.ProcessId):$($process.CreationDate.Ticks)"
                $cpu = [double]$process.KernelModeTime + [double]$process.UserModeTime
                $io = [double]$process.ReadTransferCount + [double]$process.WriteTransferCount
                $label = ('{0}({1})' -f (SafeName $process.Name), $process.ProcessId)
                $names = $services[[string]$process.ProcessId]
                if ($process.Name -eq 'svchost.exe' -and $names) { $label += " [$($names -join ',')]" }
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
            $diskRate = $null
            try {
                $disk = Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk -Filter "Name='_Total'" -Property DiskReadBytesPersec, DiskWriteBytesPersec, Timestamp_Sys100NS -OperationTimeoutSec 4
                if ($disk.Timestamp_Sys100NS -gt 0 -and $null -ne $disk.DiskReadBytesPersec -and $null -ne $disk.DiskWriteBytesPersec) {
                    $bytes = [double]$disk.DiskReadBytesPersec + [double]$disk.DiskWriteBytesPersec
                    $ticks = [long]$disk.Timestamp_Sys100NS
                    if ($previousDisk -and $ticks -gt $previousDisk.ticks -and $bytes -ge $previousDisk.bytes) {
                        $diskRate = [Math]::Round(($bytes - $previousDisk.bytes) * 10000000 / 1024 / ($ticks - $previousDisk.ticks))
                    }
                    $previousDisk = @{ bytes = $bytes; ticks = $ticks }
                }
            } catch { }
            $memory = $null
            try {
                $memory = Get-CimInstance Win32_OperatingSystem -Property FreePhysicalMemory, FreeVirtualMemory -OperationTimeoutSec 4
            } catch { }
            $row = @{
                at = $at
                wallGapMs = $wallGap
                clockGapMs = $clockGap
                disk = $diskRate
                freePhysicalKiB = $memory.FreePhysicalMemory
                freeVirtualKiB = $memory.FreeVirtualMemory
                launchMs = $launchMs
                launchPendingMs = $pendingMs
                launchStatus = $launchStatus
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
            $previousWall = $at
            $previousClock = $elapsed
            if (Test-Path $stopFile) { break }
            $remaining = $intervalMs - ($clock.ElapsedMilliseconds - $elapsed)
            if ($remaining -gt 0) { Start-Sleep -Milliseconds $remaining }
        }
    } catch {
        'Process sampling stopped after a Windows counter or file error.' | Set-Content (Join-Path $directory 'sampler-error.txt')
    } finally {
        $writer.Dispose()
        [IO.File]::WriteAllText((Join-Path $directory 'done'), '')
        if ($probe -and (!$pending -or $pending.IsCompleted)) { $probe.Dispose() }
    }
    return
}

Write-Output 'Windows job diagnostics'
Write-Output "Runner image $(SafeName $env:ImageOS) $(SafeName $env:ImageVersion)"
try {
    $os = Get-CimInstance Win32_OperatingSystem -Property LastBootUpTime -OperationTimeoutSec 5
    Write-Output "Boot (UTC) $(ShowTime $os.LastBootUpTime)"
} catch {
    Write-Output 'Boot time unavailable'
}
try {
    $defender = Get-MpComputerStatus | Select-Object -Property RealTimeProtectionEnabled, BehaviorMonitorEnabled, QuickScanStartTime, QuickScanEndTime, FullScanStartTime, FullScanEndTime, AMProductVersion, AntivirusSignatureVersion, AntivirusSignatureLastUpdated
    Write-Output "Defender real-time=$($defender.RealTimeProtectionEnabled) behavior-monitor=$($defender.BehaviorMonitorEnabled)"
    Write-Output "Defender version $(SafeName $defender.AMProductVersion) signatures $(SafeName $defender.AntivirusSignatureVersion) updated (UTC) $(ShowTime $defender.AntivirusSignatureLastUpdated)"
    Write-Output "Defender quick scan (UTC) $(ShowTime $defender.QuickScanStartTime) → $(ShowTime $defender.QuickScanEndTime)"
    Write-Output "Defender full scan (UTC) $(ShowTime $defender.FullScanStartTime) → $(ShowTime $defender.FullScanEndTime)"
} catch {
    Write-Output 'Defender status unavailable'
}
if (!$env:T3_CI_WINDOWS_JOB_START) {
    Write-Output 'Scheduled task window unavailable'
    return
}
$since = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$env:T3_CI_WINDOWS_JOB_START)
if ($env:T3_CI_WINDOWS_BOOT -and [long]$env:T3_CI_WINDOWS_BOOT -gt 0) {
    $boot = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$env:T3_CI_WINDOWS_BOOT)
    if ($boot -lt $since) { $since = $boot }
}
$jobEnd = [DateTimeOffset]::UtcNow
try {
    # Event payloads can contain file paths and settings. Only publish event numbers and times.
    $filter = @{
        LogName = 'Microsoft-Windows-Windows Defender/Operational'
        Id = @(1000, 1001, 2000, 2002, 2010, 5007)
        StartTime = $since.UtcDateTime
        EndTime = $jobEnd.UtcDateTime
    }
    Get-WinEvent -FilterHashtable $filter -MaxEvents 30 -ErrorAction Stop | ForEach-Object {
        Write-Output "$(ShowTime $_.TimeCreated) Defender event $([int]$_.Id)"
    }
} catch {
    Write-Output 'No Defender events found or event history unavailable'
}
try {
    # LastRunTime survives when the Task Scheduler Operational log is off on the runner.
    $missed = 0
    $tasks = @(Get-ScheduledTask | ForEach-Object {
        try { $_ | Get-ScheduledTaskInfo -ErrorAction Stop } catch { $missed++ }
    } | Where-Object {
        $_.LastRunTime -and ([DateTimeOffset]$_.LastRunTime) -ge $since -and
        ([DateTimeOffset]$_.LastRunTime) -le $jobEnd
    } | Sort-Object LastRunTime)
    Write-Output "Scheduled tasks since $($since.ToString('o')) ($($tasks.Count), $missed unreadable, showing up to 30)"
    $tasks | Select-Object -First 30 | ForEach-Object {
        Write-Output "$(ShowTime $_.LastRunTime) $(SafeName ($_.TaskPath + $_.TaskName))"
    }
} catch {
    Write-Output 'Scheduled task history unavailable'
}
