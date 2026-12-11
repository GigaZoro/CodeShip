const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const probe = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], {
  timeout: 15_000,
});

test(
  "process counters recover across a failed query",
  {
    skip: probe.error?.code === "ENOENT" && "pwsh is required to exercise the sampler",
  },
  (t) => {
    assert.equal(probe.status, 0, String(probe.error ?? probe.stderr));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "stall-sampler-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const directory = path.join(root, "windows-stall");
    fs.mkdirSync(directory);
    const fixture = path.join(root, "fixture.ps1");
    fs.writeFileSync(
      fixture,
      String.raw`
param([string]$Sampler)
$ErrorActionPreference = 'Stop'
$script:sample = 0
function Start-Sleep($Milliseconds) {
    Microsoft.PowerShell.Utility\Start-Sleep -Milliseconds 25
}
function ProcessRow($id, $name, $created, $cpu, $io) {
    [pscustomobject]@{
        ProcessId = $id; Name = $name; CreationDate = $created
        KernelModeTime = $cpu; UserModeTime = 0
        ReadTransferCount = $io; WriteTransferCount = 0
    }
}
function Get-CimInstance($ClassName, $Property, $OperationTimeoutSec, $Filter, $ErrorAction) {
    if ($ClassName -ne 'Win32_Process') { return }
    $script:sample++
    if ($script:sample -eq 1) { $script:firstStart = [DateTime]::UtcNow }
    if ($script:sample -eq 3) {
        $script:gapStart = [DateTime]::UtcNow
        throw 'fixture CIM timeout'
    }
    ProcessRow 10 'busy.exe' ([DateTime]::UnixEpoch) ($script:sample * 1000000) ($script:sample * 20480)
    if ($script:sample -ge 2) { ProcessRow 11 'first.exe' $script:firstStart 0 0 }
    if ($script:sample -ge 4) { ProcessRow 12 'gap.exe' $script:gapStart 0 0 }
    if ($script:sample -eq 5) { New-Item (Join-Path $env:RUNNER_TEMP 'windows-stall/stop') | Out-Null }
}
& $Sampler -Mode Sample
`,
    );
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
        env: { ...process.env, RUNNER_TEMP: root },
        encoding: "utf8",
        timeout: 20_000,
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(directory, "sampler-error.txt")), false);
    const rows = fs
      .readFileSync(path.join(directory, "samples.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map(JSON.parse);
    assert.equal(rows.length, 5);
    const [, normal, missing, recovered, subsequent] = rows;
    const roundToEven = (value) => (value % 2 === 0.5 ? Math.floor(value) : Math.round(value));
    const rates = (row, gap, intervals) => {
      assert.deepEqual(row.cpu, [`busy.exe(10) ${roundToEven((10_000 * intervals) / gap)}%`]);
      assert.deepEqual(row.io, [`busy.exe(10) ${roundToEven((20_000 * intervals) / gap)}`]);
    };
    rates(normal, normal.clockGapMs, 1);
    assert.equal(missing.processCountersMissing, true);
    assert.deepEqual(
      recovered.started,
      ["gap.exe(12)"],
      "a process starting during the failed query must be listed on recovery",
    );
    rates(recovered, missing.clockGapMs + recovered.clockGapMs, 2);
    assert.deepEqual(normal.started, ["first.exe(11)"]);
    assert.deepEqual(subsequent.started, []);
    assert.deepEqual(
      rows.flatMap((row) => row.started),
      ["first.exe(11)", "gap.exe(12)"],
    );
  },
);
