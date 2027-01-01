// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  checkoutCache,
  copyCache,
  recordedGroups,
  replayedChecks,
  splitVerboseRun,
} from "./cache-records.ts";
import { EDITED_TEST, TEST_GROUP_RUNNER } from "./cached-tests.ts";
import { ANY_ORDER_FLAG } from "./test-groups.ts";
import {
  cachedOutputs,
  commandKey,
  createViteCacheDb,
  testGroupKey,
  tracedTempDir,
} from "./vite-task-cache.testkit.ts";

const tempDirectoryIn = (parent: string) =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(parent, "cache-records-"))),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
const tempDirectory = tempDirectoryIn(NodeOS.tmpdir());

describe("recordedGroups", () => {
  it.effect("names the files each pass ran once and in order, from every cache version", () =>
    Effect.gen(function* () {
      const cache = yield* tempDirectory;
      const value = "a pass";
      createViteCacheDb(cache, "v22", [{ key: testGroupKey(["z.test.ts"]), value }]);
      createViteCacheDb(cache, "v23", [
        { key: testGroupKey(["scripts/b.test.ts", "scripts/a.test.ts"], "scripts", "1"), value },
        { key: testGroupKey(["scripts/b.test.ts", "scripts/a.test.ts"], "scripts", "2"), value },
        { key: testGroupKey(["apps/web/src/é.test.tsx"], "apps/web"), value },
        { key: testGroupKey([ANY_ORDER_FLAG, "scripts/a.test.ts"], "scripts"), value },
        { key: testGroupKey(["scripts/a.test.ts"], "scripts"), value },
      ]);
      const { groups, unreadable } = recordedGroups(cache);
      assert.sameDeepMembers(groups, [
        ["z.test.ts"],
        ["scripts/b.test.ts", "scripts/a.test.ts"],
        ["apps/web/src/é.test.tsx"],
        // What passed in random order is another pass than the same file's in its own order.
        [ANY_ORDER_FLAG, "scripts/a.test.ts"],
        ["scripts/a.test.ts"],
      ]);
      assert.strictEqual(unreadable, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("counts each pass whose files it cannot tell", () =>
    Effect.gen(function* () {
      const cache = yield* tempDirectory;
      const whole = testGroupKey(["a.test.ts"]);
      const runner = `scripts/lib/${TEST_GROUP_RUNNER}`;
      const mode = "--allow-excluded";
      createViteCacheDb(
        cache,
        "v23",
        [
          "a key of another kind",
          whole.subarray(0, 60),
          commandKey("scripts", "node_modules/.bin/tsc", ["--noEmit"]),
          commandKey("", "node", [runner, mode, "./a.test.ts"]),
          commandKey("", "node", [runner, mode, "--"]),
          commandKey("", "node", [runner, mode, ANY_ORDER_FLAG, "--"]),
          commandKey("", "node", [runner, mode, "./a.ts", "--"]),
          // Each of these ran its file in a way the comparison would not repeat.
          commandKey("", "node", [runner, "./a.test.ts", "--"]),
          commandKey("", "node", [runner, mode, "--another-way", "./a.test.ts", "--"]),
          commandKey("", "node", [runner, mode, "--another=way.test.ts", "./a.test.ts", "--"]),
          commandKey("scripts", "node", [
            runner,
            mode,
            "./a.test.ts",
            "--another=way.test.ts",
            "--",
          ]),
          commandKey("", "node", [
            runner,
            mode,
            ANY_ORDER_FLAG,
            "./a.test.ts",
            "./b.test.ts",
            "--",
          ]),
          commandKey("", "node", [runner, mode, "./a.test.ts", ANY_ORDER_FLAG, "--"]),
          commandKey("", "node", [runner, "--require-all", `${EDITED_TEST}./a.test.ts`, "--"]),
        ].map((key) => ({ key, value: "a pass" })),
      );
      assert.deepStrictEqual(recordedGroups(cache), { groups: [], unreadable: 14 });
    }).pipe(Effect.scoped),
  );

  it.effect("fails on a cache whose tables it does not know", () =>
    Effect.gen(function* () {
      const cache = yield* tempDirectory;
      NodeFS.mkdirSync(NodePath.join(cache, "v99"));
      {
        using database = new NodeSqlite.DatabaseSync(NodePath.join(cache, "v99", "cache.db"));
        database.exec("CREATE TABLE results (id INTEGER PRIMARY KEY, output BLOB)");
      }
      assert.throws(() => recordedGroups(cache), /keeps its passes in a way this audit does not/);
    }).pipe(Effect.scoped),
  );
});

describe("copyCache", () => {
  it.effect("copies every pass, and fails on a cache it cannot read", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory;
      const source = NodePath.join(directory, "source");
      createViteCacheDb(source, "v23", [{ task: "t", key: "1", value: "pass" }]);
      const copy = NodePath.join(directory, "copy");
      yield* copyCache(source, copy);
      assert.deepStrictEqual(cachedOutputs(NodePath.join(copy, "v23", "cache.db")), ["pass"]);

      NodeFS.writeFileSync(NodePath.join(source, "v23", "cache.db"), "not a database".repeat(99));
      const error = yield* copyCache(source, NodePath.join(directory, "none")).pipe(Effect.flip);
      assert.include(error, `${source} could not be copied`);
    }).pipe(Effect.scoped),
  );
});

describe("replayedChecks", () => {
  const plan = (tasks: Record<string, ReadonlyArray<string>>) =>
    JSON.stringify({
      version: 1,
      plan: Object.fromEntries(
        Object.entries(tasks).map(([check, statuses]) => [
          check,
          { name: check, steps: statuses.map((status) => ({ program: "p", cache: { status } })) },
        ]),
      ),
    });

  it.effect("names the tasks whose every step would be replayed", () =>
    Effect.gen(function* () {
      const output = `note: planning\n${plan({
        "packages/a#typecheck": ["hit"],
        "packages/b#typecheck": ["changed"],
        "licenses:check": ["hit", "hit"],
        "knip:check:files": ["hit", "noBaseline"],
        "test-cache": [],
      })}\n`;
      assert.deepStrictEqual(yield* replayedChecks(output), [
        "packages/a#typecheck",
        "licenses:check",
      ]);
    }),
  );

  it.effect.each<[string, string, string]>([
    ["no plan", "error: Task not found", "vp printed no run plan: error: Task not found"],
    ["a plan of another shape", '{"tasks":[]}', "vp's run plan has another shape"],
  ])("fails on %s instead of finding nothing cached", ([, output, reason]) =>
    Effect.gen(function* () {
      assert.include(yield* replayedChecks(output).pipe(Effect.flip), reason);
    }),
  );
});

describe("checkoutCache", () => {
  it.effect(
    "holds the passes of one epoch, which a run says it replays, a copy still has and another epoch does not",
    () =>
      Effect.gen(function* () {
        const checkout = NodeFS.realpathSync(yield* tempDirectoryIn(tracedTempDir()));
        const write = (file: string, content: object | string) => {
          const target = NodePath.join(checkout, file);
          NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
          NodeFS.writeFileSync(
            target,
            typeof content === "string" ? content : JSON.stringify(content),
          );
        };
        const packages = ["acp", "acp-registry"];
        write("pnpm-workspace.yaml", 'packages: ["packages/*"]\n');
        write("package.json", { name: "root", scripts: { "licenses:check": "node check.mjs" } });
        write("check.mjs", "");
        for (const name of packages) {
          write(`packages/${name}/package.json`, {
            name,
            scripts: { typecheck: "node check.mjs" },
          });
          write(`packages/${name}/check.mjs`, "");
        }
        const vp = (cache: string, ...args: Array<string>) =>
          NodeChildProcess.execFileSync(
            process.execPath,
            [
              NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin")),
              "run",
              "--cache",
              ...args,
            ],
            {
              cwd: checkout,
              encoding: "utf8",
              env: { ...process.env, VP_REMOTE_CACHE: "off", VITE_CACHE_PATH: cache },
              stdio: ["ignore", "pipe", "pipe"],
              timeout: 120_000,
            },
          );
        const plans = [
          [...packages.flatMap((name) => ["--filter", name]), "typecheck"],
          ["licenses:check"],
        ];
        const replayed = (cache: string) =>
          Effect.forEach(plans, (args) =>
            replayedChecks(vp(cache, "--dry-run", "--json", ...args)),
          ).pipe(Effect.map((checks) => checks.flat()));
        const cache = checkoutCache(checkout, "one");
        /** Whether each task's pass came from the cache, by what the run and its summary printed. */
        const saysReplayed = (args: ReadonlyArray<string>) => {
          const { output, replayed } = splitVerboseRun({
            stdout: vp(cache, "--verbose", ...args),
            stderr: "",
          });
          assert.include(output, "$ node check.mjs");
          assert.notInclude(output, "Statistics:");
          // Without its summary it proves nothing, not even that it ran.
          assert.deepStrictEqual(splitVerboseRun({ stdout: output, stderr: "" }), {
            output,
            replayed: true,
          });
          return replayed;
        };
        for (const args of plans) assert.isFalse(saysReplayed(args));
        const everything = [
          "packages/acp#typecheck",
          "packages/acp-registry#typecheck",
          "licenses:check",
        ];
        assert.sameMembers(yield* replayed(cache), everything);
        assert.deepStrictEqual(yield* replayed(checkoutCache(checkout, "two")), []);
        for (const args of plans) assert.isTrue(saysReplayed(args));
        // One task replayed beside one that ran.
        write("packages/acp/check.mjs", "// edited");
        assert.isTrue(saysReplayed(plans[0]!));
        write("check.mjs", "// edited");
        assert.isFalse(saysReplayed(plans[1]!));

        for (const args of plans) vp(cache, ...args);
        const copy = NodePath.join(checkout, "copy");
        yield* copyCache(cache, copy);
        assert.sameMembers(yield* replayed(copy), everything);
      }).pipe(Effect.scoped),
  );
});

describe("splitVerboseRun", () => {
  const rule = "\u2501".repeat(40);
  const summary = (statistics: string, newline = "\n") =>
    ["", rule, "    Vite+ Task Runner \u2022 Execution Summary", rule, "", statistics, ""].join(
      newline,
    );
  const count = (hits: string, misses: string) =>
    `Statistics:   12 tasks \u2022 ${hits} \u2022 ${misses}`;

  it("takes only a count of no hits for proof that nothing was replayed", () => {
    const replayed = (printed: string) =>
      splitVerboseRun({ stdout: `$ tsc\n${printed}`, stderr: "" }).replayed;
    assert.isFalse(replayed(summary(count("0 cache hits", "12 cache misses"))));
    assert.isFalse(replayed(summary(count("\u001b[1m0\u001b[0m cache hits", "12 cache misses"))));
    assert.isTrue(replayed(summary(count("1 cache hit", "11 cache misses"))));
    assert.isTrue(replayed(summary(count("10 cache hits", "2 cache misses"))));
    // Cut short, reworded, or printed by a task and not by the runner.
    assert.isTrue(replayed(summary("")));
    assert.isTrue(replayed(summary("Statistics:   12 tasks")));
    assert.isTrue(replayed(count("0 cache hits", "12 cache misses")));
    assert.isTrue(replayed(""));
  });

  it("keeps what the tasks printed, without the summary", () => {
    for (const newline of ["\n", "\r\n"]) {
      const printed = `$ tsc${newline}error${newline}`;
      const { output } = splitVerboseRun({
        stdout: printed + summary(count("0 cache hits", "1 cache miss"), newline),
        stderr: `cannot find tsconfig.json${newline}`,
      });
      assert.deepStrictEqual(output.split(/[\r\n]+/).filter(Boolean), [
        "$ tsc",
        "error",
        "cannot find tsconfig.json",
      ]);
    }
    assert.strictEqual(splitVerboseRun({ stdout: "$ tsc\n", stderr: "no" }).output, "$ tsc\nno");
  });
});
