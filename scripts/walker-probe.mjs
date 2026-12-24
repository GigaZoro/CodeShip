// Throwaway probe for AB#18980, only on its probe branch. Compares the old and the new parallel-open tests of the
// Windows walker under the same conditions.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const TEST = "scripts/lib/windows-worktree-files.windows.test.ts";
const WALKER = "scripts/lib/windows-worktree-files.ts";
const NEW = "opens.files.in.parallel";
const OLD = ["concurrent.opens.in.parallel", "overlapping.hardlinks"];
const { MODE, AFFINITY = "", BURNERS = "0", RUNS = "10", OLD_COMMIT } = process.env;

function replaceOnce(file, from, to) {
  const text = readFileSync(file, "utf8");
  if (!text.includes(from)) throw new Error(`${file}: not found: ${from}`);
  writeFileSync(file, text.replaceAll(from, () => to));
}

function run(filter) {
  const started = Date.now();
  const args = ["test", "run", TEST, ...(filter ? ["-t", filter] : [])];
  const child = spawnSync("vp", args, { shell: true, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const out = `${child.stdout}${child.stderr}`.replace(/\u001b\[[0-9;]*m/g, "");
  return {
    ok: child.status === 0,
    out,
    seconds: Math.round((Date.now() - started) / 1000),
    peaks: [...out.matchAll(/PEAK (\d+)/g)].map((match) => Number(match[1])),
    passed: Number(/Tests\s+(?:\d+ failed \| )?(\d+) passed/.exec(out)?.[1] ?? 0),
    failed: Number(/Tests\s+(\d+) failed/.exec(out)?.[1] ?? 0),
  };
}

const burners = Array.from({ length: Number(BURNERS) }, () =>
  spawn(process.execPath, ["-e", "for(;;);"], { stdio: "ignore" }),
);
process.on("exit", () => burners.forEach((child) => child.kill()));
if (AFFINITY) {
  // Children inherit the mask.
  execFileSync("powershell.exe", [
    "-NoProfile",
    "-Command",
    `(Get-Process -Id ${process.pid}).ProcessorAffinity = ${AFFINITY}`,
  ]);
}

let bad = 0;
if (MODE === "old") {
  execFileSync("git", ["checkout", OLD_COMMIT, "--", TEST]);
  const assertion = "expect(done!.peakInFlight).toBeGreaterThanOrEqual(4);";
  replaceOnce(TEST, assertion, `process.stderr.write(\`PEAK \${done!.peakInFlight}\\n\`);\n    ${assertion}`);
  for (const filter of OLD) {
    const results = Array.from({ length: Number(RUNS) }, () => run(filter));
    const failed = results.filter((result) => !result.ok);
    console.log(`RESULT old ${filter}: ${failed.length} of ${results.length} failed; peaks ${results.flatMap((r) => r.peaks).join(",")}; seconds ${results.map((r) => r.seconds).join(",")}`);
    if (failed[0]) console.log(failed[0].out.split("\n").filter((line) => /AssertionError|expected|FAIL|Error:/.test(line)).slice(0, 6).join("\n"));
  }
} else if (MODE === "new") {
  const results = Array.from({ length: Number(RUNS) }, () => run(NEW));
  const good = results.filter((result) => result.ok && result.passed === 2);
  bad = results.length - good.length;
  console.log(`RESULT new: ${good.length} of ${results.length} runs passed both tests; seconds ${results.map((r) => r.seconds).join(",")}`);
  for (const result of results.filter((item) => !good.includes(item)).slice(0, 2)) console.log(result.out.slice(-6000));
} else if (MODE === "file") {
  const result = run("");
  bad = result.ok ? 0 : 1;
  console.log(`RESULT whole file: ${result.passed} passed, ${result.failed} failed; ${result.seconds} s`);
  if (bad) console.log(result.out.slice(-8000));
} else if (MODE === "broken") {
  for (const workers of [1, 3]) {
    replaceOnce(WALKER, "const WINDOWS_WALK_DEFAULT_WORKERS = 12;", `const WINDOWS_WALK_DEFAULT_WORKERS = ${workers};`);
    const result = run(NEW);
    replaceOnce(WALKER, `const WINDOWS_WALK_DEFAULT_WORKERS = ${workers};`, "const WINDOWS_WALK_DEFAULT_WORKERS = 12;");
    const caught = result.failed === 2 && result.out.includes("scan-timeout");
    if (!caught) bad += 1;
    console.log(`RESULT walker cut to ${workers} worker(s): ${result.failed} failed, ${result.passed} passed, scan-timeout ${result.out.includes("scan-timeout")}; ${result.seconds} s; caught ${caught}`);
    if (!caught) console.log(result.out.slice(-6000));
    else console.log(result.out.split("\n").filter((line) => /FAIL|Error:|scan-timeout/.test(line)).slice(0, 8).join("\n"));
  }
} else throw new Error(`Unknown MODE ${MODE}`);
process.exit(bad ? 1 : 0);
