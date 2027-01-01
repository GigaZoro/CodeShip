const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { isWindowsHost } = require("../../packages/shared/src/testing/hostPlatform.ts");

const probe = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], {
  timeout: 15_000,
});

const requiresPwsh = {
  skip: probe.error?.code === "ENOENT" && "pwsh is required to exercise the sampler",
};

function runSampler(t, source) {
  assert.equal(probe.status, 0, String(probe.error ?? probe.stderr));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stall-sampler-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "windows-stall");
  fs.mkdirSync(directory);
  const fixture = path.join(root, "fixture.ps1");
  fs.writeFileSync(fixture, source);
  const result = spawnSync(
    "pwsh",
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      fixture,
      path.join(__dirname, "windows-stall-sampler.ps1"),
    ],
    {
      env: { ...process.env, RUNNER_TEMP: root, GITHUB_ENV: path.join(root, "env") },
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  return { root, directory, output: result.stdout };
}

test(
  "the sampler exports boot time and retains pre-job tasks and event times after an unreadable task",
  requiresPwsh,
  (t) => {
    const { root, output } = runSampler(
      t,
      String.raw`
param([string]$Sampler)
$ErrorActionPreference = 'Stop'
$env:WINDOWS_DIAGNOSTICS_JOB = 'Fixture'
$env:ImageOS = 'win25'
$env:ImageVersion = '20261111.1'
function Get-FixtureBoot { [DateTime]::Parse('2026-11-11T17:00:00Z').ToUniversalTime() }
function Get-CimInstance { [pscustomobject]@{ LastBootUpTime = Get-FixtureBoot } }
function Start-Process {}
function Invoke-RestMethod { @{ jobs = @(@{ name = 'Fixture'; started_at = (Get-FixtureBoot).AddMinutes(6) }) } }
function Get-MpComputerStatus { @{ AMProductVersion = 'fixture' } }
function Get-WinEvent($FilterHashtable, $MaxEvents) {
    @{
        start = $FilterHashtable.StartTime.ToString('o')
        log = $FilterHashtable.LogName
        ids = $FilterHashtable.Id
        limit = $MaxEvents
    } | ConvertTo-Json | Set-Content (Join-Path $env:RUNNER_TEMP 'event-filter.json')
    [pscustomobject]@{ TimeCreated = (Get-FixtureBoot).AddMinutes(3); Id = 1001; Message = 'private-payload' }
}
function Get-ScheduledTask { 'broken', 'before-boot', 'pre-job', 'in-job' }
function Get-ScheduledTaskInfo {
    param([Parameter(ValueFromPipeline)]$Task)
    process {
        if ($Task -eq 'broken') { throw 'private-payload' }
        $minutes = @{ 'before-boot' = -1; 'pre-job' = 4; 'in-job' = 7 }
        [pscustomobject]@{ LastRunTime = (Get-FixtureBoot).AddMinutes($minutes[$Task]); TaskPath = 'fixture/'; TaskName = $Task }
    }
}
& $Sampler -Mode Start
Get-Content $env:GITHUB_ENV | ForEach-Object {
    $name, $value = $_ -split '=', 2
    Set-Item "env:$name" $value
}
& $Sampler -Mode Diagnostics
`,
    );
    const env = fs.readFileSync(path.join(root, "env"), "utf8");
    assert.ok(env.includes(`T3_CI_WINDOWS_BOOT=${Date.UTC(2026, 10, 11, 17)}`));
    assert.ok(env.includes(`T3_CI_WINDOWS_JOB_START=${Date.UTC(2026, 10, 11, 17, 6)}`));
    assert.match(output, /Runner image win25 20261111.1/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "event-filter.json"), "utf8")), {
      start: "2026-11-11T17:00:00.0000000Z",
      log: "Microsoft-Windows-Windows Defender/Operational",
      ids: [1000, 1001, 2000, 2002, 2010, 5007],
      limit: 30,
    });
    assert.match(output, /2026-11-11T17:03:00\.0000000Z Defender event 1001/);
    assert.match(output, /1 unreadable/);
    assert.match(output, /fixture\/pre-job/);
    assert.match(output, /fixture\/in-job/);
    assert.doesNotMatch(output, /private-payload|before-boot/);
  },
);

test(
  "launch sampling recovers after a missing result, a timeout and a bad exit",
  requiresPwsh,
  (t) => {
    const replay = (confirmExit) =>
      runSampler(
        t,
        String.raw`
param([string]$Sampler)
$ErrorActionPreference = 'Stop'
$global:confirmExit = ${confirmExit ? "$true" : "$false"}
$global:step = 0
$global:killed = 0
$global:disposed = 0
function New-FixtureProbe {
    $probe = [pscustomobject]@{}
    $probe | Add-Member ScriptMethod BeginInvoke { @{ IsCompleted = $true } }
    $probe | Add-Member ScriptMethod EndInvoke {
        $global:step++
        if ($global:step -eq 1) { return ,@() }
        if ($global:step -ge 5) { throw 'private start error' }
        $result = Measure-Launch {
            $child = [pscustomobject]@{ ExitCode = [int]($global:step -eq 3); HasExited = $false }
            $child | Add-Member ScriptMethod WaitForExit { $global:step -ne 2 -or $this.HasExited }
            $child | Add-Member ScriptMethod Kill { $global:killed++; $this.HasExited = $global:confirmExit }
            $child | Add-Member ScriptMethod Dispose { $global:disposed++ }
            $child
        }
        return ,@($result)
    }
    $probe | Add-Member ScriptMethod Dispose {}
    $probe
}
Set-Alias New-LaunchProbe New-FixtureProbe
function Start-Sleep {}
$script:samples = 0
function Get-CimInstance($ClassName) {
    if ($ClassName -ne 'Win32_Process') { return }
    # Allow another probe on the next sample without a real five-second wait.
    Set-Variable -Scope 1 -Name nextProbe -Value 0
    $script:samples++
    if ($script:samples -eq 16) { New-Item (Join-Path $env:RUNNER_TEMP 'windows-stall/stop') | Out-Null }
}
& $Sampler -Mode Sample
Write-Output "probes=$global:step killed=$global:killed disposed=$global:disposed"
`,
      );
    const readSamples = (directory) =>
      fs
        .readFileSync(path.join(directory, "samples.jsonl"), "utf8")
        .trim()
        .split(/\r?\n/)
        .map(JSON.parse);
    const { directory, output } = replay(true);
    assert.equal(fs.existsSync(path.join(directory, "sampler-error.txt")), false);
    assert.match(output, /probes=7 killed=1 disposed=3/);
    const rows = readSamples(directory);
    assert.equal(rows.length, 16);
    const launches = rows.filter((row) => Number.isFinite(row.launchMs));
    assert.deepEqual(
      launches.map((row) => row.launchStatus),
      ["timeout", "nonzero", "ok"],
    );
    assert.ok(rows.some((row) => row.launchStatus === "disabled"));

    const uncertain = replay(false);
    assert.match(uncertain.output, /probes=2 killed=1 disposed=1/);
    const remaining = readSamples(uncertain.directory);
    assert.equal(remaining.length, 16);
    assert.ok(
      remaining.some((row) => row.launchStatus === "unconfirmed" && Number.isFinite(row.launchMs)),
    );
  },
);

test(
  "Windows sampling keeps the last good process and disk counters across failed queries",
  requiresPwsh,
  (t) => {
    const { directory } = runSampler(
      t,
      String.raw`
param([string]$Sampler)
$ErrorActionPreference = 'Stop'
$script:sample = 0
function Start-Sleep($Milliseconds) {
    if ($script:sample -eq 4 -and $pending) { $null = $pending.AsyncWaitHandle.WaitOne() }
}
function ProcessRow($id, $name, $created, $cpu, $io) {
    [pscustomobject]@{
        ProcessId = $id; Name = $name; CreationDate = $created
        KernelModeTime = $cpu; UserModeTime = 0
        ReadTransferCount = $io; WriteTransferCount = 0
    }
}
function Get-CimInstance($ClassName, $Property, $OperationTimeoutSec, $Filter, $ErrorAction) {
    if ($ClassName -eq 'Win32_PerfRawData_PerfDisk_PhysicalDisk') {
        if ($script:sample -eq 3) { throw 'fixture disk timeout' }
        return [pscustomobject]@{
            DiskReadBytesPersec = $script:sample * 32768
            DiskWriteBytesPersec = $script:sample * 98304
            Timestamp_Sys100NS = $script:sample * 20000000
        }
    }
    if ($ClassName -eq 'Win32_OperatingSystem') {
        return [pscustomobject]@{ FreePhysicalMemory = 2048000; FreeVirtualMemory = 4096000 }
    }
    if ($ClassName -eq 'Win32_Service') {
        return [pscustomobject]@{ ProcessId = 11; Name = 'SampleService' }
    }
    if ($ClassName -ne 'Win32_Process') { return }
    $script:sample++
    if ($script:sample -eq 1) { $script:firstStart = [DateTime]::UtcNow }
    if ($script:sample -eq 3) {
        $script:gapStart = [DateTime]::UtcNow
        throw 'fixture CIM timeout'
    }
    ProcessRow 10 'busy.exe' ([DateTime]::UnixEpoch) ($script:sample * 1000000) ($script:sample * 20480)
    if ($script:sample -ge 2) { ProcessRow 11 'svchost.exe' $script:firstStart 0 0 }
    if ($script:sample -ge 4) { ProcessRow 12 'gap.exe' $script:gapStart 0 0 }
    if ($script:sample -eq 5) { New-Item (Join-Path $env:RUNNER_TEMP 'windows-stall/stop') | Out-Null }
}
& $Sampler -Mode Sample
`,
    );
    assert.equal(
      fs.existsSync(path.join(directory, "sampler-error.txt")),
      false,
      "a disk timeout must not stop sampling",
    );
    const rows = fs
      .readFileSync(path.join(directory, "samples.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map(JSON.parse);
    assert.equal(rows.length, 5);
    assert.deepEqual(
      rows.map((row) => row.disk),
      [null, 64, null, 64, 64],
    );
    assert.equal(rows[1].freePhysicalKiB, 2048000);
    assert.equal(rows[1].freeVirtualKiB, 4096000);
    assert.equal(
      rows.some((row) => Number.isFinite(row.launchMs) && row.launchMs >= 0),
      isWindowsHost,
    );
    assert.equal(fs.existsSync(path.join(directory, "done")), true);
    const [, normal, missing, recovered, subsequent] = rows;
    const roundToEven = (value) => (value % 2 === 0.5 ? Math.floor(value) : Math.round(value));
    const rates = (row, gap, intervals) => {
      const elapsedMs = Math.max(1, gap);
      assert.deepEqual(row.cpu, [`busy.exe(10) ${roundToEven((10_000 * intervals) / elapsedMs)}%`]);
      assert.deepEqual(row.io, [`busy.exe(10) ${roundToEven((20_000 * intervals) / elapsedMs)}`]);
    };
    rates(normal, normal.clockGapMs, 1);
    assert.equal(missing.processCountersMissing, true);
    assert.deepEqual(
      recovered.started,
      ["gap.exe(12)"],
      "a process starting during the failed query must be listed on recovery",
    );
    rates(recovered, missing.clockGapMs + recovered.clockGapMs, 2);
    assert.deepEqual(normal.started, ["svchost.exe(11) [SampleService]"]);
    assert.deepEqual(subsequent.started, []);
    assert.deepEqual(
      rows.flatMap((row) => row.started),
      ["svchost.exe(11) [SampleService]", "gap.exe(12)"],
    );
  },
);
