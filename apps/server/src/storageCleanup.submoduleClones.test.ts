// @effect-diagnostics nodeBuiltinImport:off - Checkouts are built and compared by the native paths, links and processes the service reports, outside any Effect layer.
import { GitCommandError } from "@t3tools/contracts/git";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as Effect from "effect/Effect";
import type { PlatformError } from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { gitHasReftable } from "./vcs/GitVcsDriverCore.testkit.ts";
import { describe, expect, it } from "@effect/vitest";
import { runCleanupTest, submoduleCleanupFixture } from "./storageCleanup.testkit.ts";

it.live("keeps a submodule repository that another worktree uses", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, command } = yield* submoduleCleanupFixture();
      const second = NodePath.join(
        yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "second-" })),
        "second",
      );
      yield* command(submodule, ["worktree", "add", "--detach", second, "HEAD"]);
      yield* fs.writeFileString(`${second}/tracked.txt`, "staged only\n");
      yield* command(second, ["add", "tracked.txt"]);
      yield* command(second, ["restore", "--source=HEAD", "--worktree", "tracked.txt"]);

      const entry = (yield* service.runNow).entries.find(({ path }) => path === worktree);

      expect(entry).toMatchObject({
        outcome: "kept",
        reason: "Submodule repository is in use by another worktree",
      });
      expect((yield* command(second, ["show", ":tracked.txt"])).stdout).toBe("staged only\n");
    }),
  ),
);

it.live("keeps a submodule repository with a tag, ref or setting that no clone would have", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      let isOffline = true;
      const { service, fs, repo, worktree, submodule, command } =
        yield* submoduleCleanupFixture().pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            executeRemote: (input) =>
              git.executeRemote(
                isOffline && input.args[0] === "ls-remote"
                  ? { ...input, args: ["ls-remote", "--", "file:///unreachable"] }
                  : input,
              ),
          }),
        );
      const outcomeOf = Effect.map(service.runNow, ({ entries }) => {
        const entry = entries.find(({ path }) => path === worktree);
        return entry?.outcome === "kept" ? entry.reason : entry?.outcome;
      });
      yield* command(repo, ["tag", "-a", "v1", "-m", "release"]);
      yield* command(submodule, ["fetch", "--tags"]);
      expect(yield* outcomeOf).toBe("Submodule tags could not be compared with the remote");

      isOffline = false;
      const elsewhere = "https://example.test/private.git";
      for (const [what, arrange, undo] of [
        ["tag (refs/tags/note)", ["tag", "-a", "note", "-m", "only copy"], ["tag", "-d", "note"]],
        ["tag (refs/tags/draft)", ["tag", "draft", "HEAD:tracked.txt"], ["tag", "-d", "draft"]],
        ["tag (refs/tags/v1)", ["tag", "-f", "v1", "HEAD"], ["fetch", "--tags", "--force"]],
        [
          "ref (refs/private/draft)",
          ["update-ref", "refs/private/draft", "HEAD:tracked.txt"],
          ["update-ref", "-d", "refs/private/draft"],
        ],
        [
          "configuration (user.email)",
          ["config", "user.email", "work@example.test"],
          ["config", "--unset", "user.email"],
        ],
        [
          "configuration (remote.private.url)",
          ["remote", "add", "private", elsewhere],
          ["remote", "remove", "private"],
        ],
        [
          "configuration (remote.origin.url)",
          ["remote", "set-url", "origin", elsewhere],
          ["remote", "set-url", "origin", repo],
        ],
        [
          "configuration (submodule.child.url)",
          ["config", "submodule.child.url", elsewhere],
          ["config", "submodule.child.url", repo],
        ],
      ] as const) {
        yield* command(submodule, [...arrange]);
        expect(yield* outcomeOf).toBe(`Submodule repository has local ${what}`);
        yield* command(submodule, [...undo]);
      }
      expect(yield* outcomeOf).toBe("removed");
      expect(yield* fs.exists(worktree)).toBe(false);
    }),
  ),
);

describe("proving what a fresh submodule clone would restore", () => {
  type Fixture = Effect.Success<ReturnType<typeof submoduleCleanupFixture>>;
  const inSubmodule =
    (...args: string[]) =>
    ({ command, submodule }: Fixture) =>
      command(submodule, args);
  const adminOf = ({ command, submodule }: Fixture) =>
    Effect.map(command(submodule, ["rev-parse", "--absolute-git-dir"]), ({ stdout }) =>
      stdout.trim(),
    );
  /** A second submodule of the same worktree, cloned from another URL or with other settings. */
  const addSubmodule = Effect.fnUntraced(function* (
    { command, worktree }: Fixture,
    url: string,
    name: string,
    ...options: string[]
  ) {
    const allowed = ["-c", "protocol.file.allow=always", ...options];
    yield* command(worktree, [...allowed, "submodule", "add", url, name]);
    yield* command(worktree, ["commit", "-m", `record ${name}`]);
    return `${worktree}/${name}`;
  });
  const outcomeOf = ({ service, worktree }: Fixture) =>
    Effect.map(service.runNow, ({ entries }) => {
      const entry = entries.find(({ path }) => path === worktree);
      return entry?.outcome === "kept" ? `kept: ${entry.reason}` : entry?.outcome;
    });

  it.live.each(["sha1", "sha256"] as const)(
    "removes a checkout whose submodules are plain %s clones",
    (objectFormat) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* submoduleCleanupFixture(objectFormat);
          expect(
            (yield* inSubmodule("rev-parse", "--show-object-format")(fixture)).stdout.trim(),
          ).toBe(objectFormat);
          yield* addSubmodule(fixture, fixture.repo, "second");
          expect(yield* outcomeOf(fixture)).toBe("removed");
        }),
      ),
  );

  it.live.each(["shallow", "deepened", "shared URL"] as const)(
    "removes an ordinary clone made by submodule update (%s)",
    (kind) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* submoduleCleanupFixture();
          const { command, repo, worktree } = fixture;
          const url = NodeURL.pathToFileURL(repo).href;
          const link = (yield* command(repo, ["rev-parse", "main"])).stdout.trim();
          const declare = (key: string, value: string) =>
            command(worktree, ["config", "-f", ".gitmodules", "submodule.named." + key, value]);
          yield* declare("path", "second");
          yield* declare("url", kind === "shared URL" ? url + "-old" : url);
          if (kind !== "shared URL") yield* declare("shallow", "true");
          else {
            yield* command(repo, ["config", "submodule.named.url", url]);
            yield* command(repo, ["tag", "published", link]);
          }
          yield* command(worktree, ["add", ".gitmodules"]);
          yield* command(worktree, [
            "update-index",
            "--add",
            "--cacheinfo",
            `160000,${link},second`,
          ]);
          yield* command(worktree, ["commit", "-m", "declare a named submodule"]);
          yield* command(worktree, [
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "update",
            "--init",
            "second",
          ]);
          const second = NodePath.join(worktree, "second");
          expect((yield* command(second, ["config", "remote.origin.url"])).stdout.trim()).toBe(url);
          if (kind !== "shared URL") {
            expect(
              (yield* command(second, ["rev-parse", "--is-shallow-repository"])).stdout.trim(),
            ).toBe("true");
            const fetch = (yield* command(second, ["config", "remote.origin.fetch"])).stdout.trim();
            expect(fetch).toBe("+refs/heads/main:refs/remotes/origin/main");
            if (kind === "deepened") {
              yield* command(second, ["-c", "protocol.file.allow=always", "fetch", "--unshallow"]);
              expect(
                (yield* command(second, ["rev-parse", "--is-shallow-repository"])).stdout.trim(),
              ).toBe("false");
            } else {
              yield* command(second, [
                "config",
                "remote.origin.fetch",
                "+refs/heads/other:refs/remotes/origin/other",
              ]);
              expect(yield* outcomeOf(fixture)).toContain(
                "local configuration (remote.origin.fetch)",
              );
              yield* command(second, ["config", "remote.origin.fetch", fetch]);
            }
          } else {
            expect((yield* command(second, ["tag", "--list"])).stdout.trim()).toBe("published");
          }
          expect(yield* outcomeOf(fixture)).toBe("removed");
        }),
      ),
  );

  it.live.each(["origin", "upstream"] as const)(
    "matches Git's SSH-relative URL after deinit using the parent branch remote %s",
    (remote) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* submoduleCleanupFixture();
          const { command, worktree, submodule } = fixture;
          yield* command(worktree, ["remote", "add", remote, "git@example.test:Org/project.git"]);
          yield* command(worktree, ["config", "branch.feature.remote", remote]);
          yield* command(worktree, [
            "config",
            "-f",
            ".gitmodules",
            "submodule.module.url",
            "../../Other/module.git",
          ]);
          yield* command(worktree, ["commit", "-am", "set relative URL"]);
          yield* command(worktree, ["config", "--unset", "submodule.module.url"]);
          yield* command(worktree, ["submodule", "init", "module"]);
          const url = (yield* command(worktree, ["config", "submodule.module.url"])).stdout.trim();
          expect(url).toBe("git@example.test:Other/module.git");
          yield* command(submodule, ["remote", "set-url", "origin", url]);
          yield* command(worktree, ["submodule", "deinit", "--force", "module"]);
          expect(yield* outcomeOf(fixture)).toBe("removed");
        }),
      ),
  );

  const onlyCopies: ReadonlyArray<
    readonly [
      string,
      (fixture: Fixture) => Effect.Effect<unknown, GitCommandError | PlatformError, Scope.Scope>,
    ]
  > = [
    ["core.logallrefupdates=always", inSubmodule("config", "core.logallrefupdates", "always")],
    [
      "a changed filemode setting",
      Effect.fnUntraced(function* (fixture: Fixture) {
        // The test runner overrides core.filemode for every command. Inspect the clone's own file.
        const read = inSubmodule("config", "--local", "--bool", "core.filemode")(fixture);
        const original = (yield* read).stdout.trim();
        const changed = original === "true" ? "false" : "true";
        yield* inSubmodule("config", "--local", "core.filemode", changed)(fixture);
        expect((yield* read).stdout.trim()).toBe(changed);
      }),
    ],
    [
      "a repeated origin URL",
      (fixture) => inSubmodule("config", "--add", "remote.origin.url", fixture.repo)(fixture),
    ],
    ["a local nested update strategy", inSubmodule("config", "submodule.child.update", "rebase")],
    ["a nested URL override", inSubmodule("config", "submodule.child.url", "file:///private")],
    [
      "a custom fetch mapping",
      inSubmodule("config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/other"),
    ],
    [
      "an origin superseded by the parent's shared URL",
      ({ command, repo }) => command(repo, ["config", "submodule.module.url", "file:///another"]),
    ],
    [
      "a remote URL that only a sibling submodule declares",
      Effect.fnUntraced(function* (fixture: Fixture) {
        const other = yield* fixture.fs.makeTempDirectoryScoped({ prefix: "sibling-" });
        yield* fixture.command(fixture.repo, ["clone", "--bare", "--quiet", ".", other]);
        yield* addSubmodule(fixture, other, "second");
        yield* inSubmodule("remote", "set-url", "origin", other)(fixture);
      }),
    ],
    [
      "a draft blob under refs/remotes/origin",
      Effect.fnUntraced(function* (fixture: Fixture) {
        const draft = `${fixture.submodule}/draft.txt`;
        yield* fixture.fs.writeFileString(draft, "only copy\n");
        const { stdout } = yield* inSubmodule("hash-object", "-w", "draft.txt")(fixture);
        yield* fixture.fs.remove(draft);
        yield* inSubmodule("update-ref", "refs/remotes/origin/draft", stdout.trim())(fixture);
      }),
    ],
    [
      "a note in the fsmonitor folder",
      Effect.fnUntraced(function* (fixture: Fixture) {
        const folder = `${yield* adminOf(fixture)}/fsmonitor--daemon`;
        yield* fixture.fs.makeDirectory(folder);
        yield* fixture.fs.writeFileString(`${folder}/notes.txt`, "only copy\n");
      }),
    ],
  ];
  it.live.each(onlyCopies)("keeps a submodule repository with %s", ([, arrange]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* submoduleCleanupFixture();
        yield* arrange(fixture);
        expect(yield* outcomeOf(fixture)).toMatch(/^kept: Submodule repository has local /);
      }),
    ),
  );

  it.live("removes a nested submodule whose .gitmodules sets update = checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* submoduleCleanupFixture();
        const { command, submodule, recordSubmodules } = fixture;
        yield* command(submodule, [
          "config",
          "--file",
          ".gitmodules",
          "submodule.child.update",
          "checkout",
        ]);
        yield* recordSubmodules();
        yield* command(submodule, ["submodule", "deinit", "--force", "child"]);
        yield* command(submodule, [
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "update",
          "--init",
        ]);
        expect(
          (yield* command(submodule, ["config", "submodule.child.update"])).stdout.trim(),
        ).toBe("checkout");
        expect(yield* outcomeOf(fixture)).toBe("removed");
      }),
    ),
  );

  it.live.skipIf(!gitHasReftable)(
    "checks private refs before removing a submodule with refs in a table",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* submoduleCleanupFixture();
          const table = yield* addSubmodule(
            fixture,
            fixture.repo,
            "table",
            "-c",
            "init.defaultRefFormat=reftable",
          );
          expect(
            (yield* fixture.command(table, ["rev-parse", "--show-ref-format"])).stdout.trim(),
          ).toBe("reftable");
          yield* fixture.command(table, ["update-ref", "refs/worktree/draft", "HEAD"]);
          expect(yield* outcomeOf(fixture)).toContain("refs/worktree/draft");
          yield* fixture.command(table, ["update-ref", "-d", "refs/worktree/draft"]);
          yield* fixture.command(table, ["update-ref", "MERGE_AUTOSTASH", "HEAD"]);
          expect(yield* outcomeOf(fixture)).toContain("unfinished merge");
          yield* fixture.command(table, ["update-ref", "-d", "MERGE_AUTOSTASH"]);
          expect(yield* outcomeOf(fixture)).toBe("removed");
        }),
      ),
  );
});
