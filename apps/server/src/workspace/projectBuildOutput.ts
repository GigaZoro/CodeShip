import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

const INSPECTION_LIMIT_BYTES = 64 * 1024;
const MAX_INSPECTED_ENTRIES = 200_000;

/** An example holds no secret; every other environment file may be the only copy of one. */
const isPrivateName = (name: string) =>
  name === ".git" ||
  (/^\.env(?:$|[.-])/.test(name) && !/\.(?:example|sample|template)$/.test(name));

const trimSlash = (name: string) => name.replace(/\/$/, "");

/**
 * Which of a checkout's ignored files are build output that the project's `t3.json` names, and the
 * first one that is not. The project folder's own `t3.json` decides, so a checkout made before the
 * file named anything is covered too.
 */
export const inspectBuildOutput = Effect.fn("ProjectBuildOutput.inspect")(function* (input: {
  readonly cwd: string;
  /** Null for a checkout of another repository, whose output the project does not name. */
  readonly projectRoot: string | null;
  /** Ignored files as Git lists them, a folder that is ignored as a whole ending in a slash. */
  readonly ignored: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const refused = (name: string) => ({ named: [] as string[], other: name });
  const [first] = input.ignored;
  if (first === undefined) return { named: [] as string[], other: null };
  const patterns =
    input.projectRoot === null
      ? []
      : (parseT3ProjectFile(
          yield* fs
            .readFileString(path.join(input.projectRoot, T3_PROJECT_FILE_NAME))
            .pipe(Effect.orElseSucceed(() => "")),
        )?.buildOutput ?? []);
  if (patterns.length === 0) return refused(first);
  const listed = yield* git.execute({
    operation: "ProjectBuildOutput.inspect",
    cwd: input.cwd,
    args: [
      "--literal-pathspecs",
      "ls-files",
      "--others",
      "--ignored",
      "--directory",
      "-z",
      ...patterns.map((pattern) => `--exclude=${pattern}`),
      "--",
      ...input.ignored.map(trimSlash),
    ],
    maxOutputBytes: INSPECTION_LIMIT_BYTES,
    appendTruncationMarker: true,
  });
  const matched = new Set(
    listed.stdoutTruncated ? [] : listed.stdout.split("\0").filter(Boolean).map(trimSlash),
  );
  const other = input.ignored.find((name) => !matched.has(trimSlash(name)));
  if (other !== undefined) return refused(other);
  // A name in t3.json covers what a build writes. Someone's own secret or repository inside it is
  // still the only copy.
  const pending = input.ignored.map(trimSlash);
  let inspected = 0;
  while (pending.length > 0) {
    const name = pending.pop()!;
    if (++inspected > MAX_INSPECTED_ENTRIES || isPrivateName(path.basename(name)))
      return refused(name);
    const target = path.join(input.cwd, name);
    if ((yield* fs.lstat(target)).type !== "Directory") continue;
    for (const child of yield* fs.readDirectory(target)) pending.push(`${name}/${child}`);
  }
  return { named: input.ignored.map(trimSlash), other: null };
});
