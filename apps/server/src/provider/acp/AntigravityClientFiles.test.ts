import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { linkDirectory } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { makeAntigravityLoginProfiles } from "../antigravityAuthSupport.ts";
import { prepareAntigravityToolFiles } from "./AntigravityClientFiles.ts";

const instanceId = ProviderInstanceId.make("test");
const sessionId = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
const tool = "t3_command_run.json";

const login = Effect.fn("AntigravityClientFilesTest.login")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const base = path.join(root, "instance");
  const profiles = yield* makeAntigravityLoginProfiles(base, instanceId);
  const { home } = yield* profiles.stage("d81024f1-0675-4660-9f22-e04c8ed0bd32");
  const acp = path.join(home, "antigravity-acp");
  return { fs, path, base, home, acp, brain: path.join(acp, "brain") };
});

it.layer(NodeServices.layer)("Antigravity tool files", (it) => {
  it.effect(
    "reads only the active session's tool JSON through the sign-in link or its target",
    () =>
      Effect.gen(function* () {
        const { fs, path, base, home, acp, brain } = yield* login();
        const alias = path.join(yield* fs.makeTempDirectoryScoped(), "providers");
        yield* linkDirectory(path.dirname(base), alias);
        const viaAlias = (file: string) =>
          path.join(alias, path.relative(path.dirname(base), file));
        const files = yield* prepareAntigravityToolFiles(
          instanceId,
          viaAlias(base),
          viaAlias(home),
        );
        const read = (file: string) => files.read({ sessionId, path: file }, sessionId);
        const dir = path.join(brain, sessionId, "mcp", "t3-code");
        const file = path.join(dir, tool);
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(file, "{}");

        yield* files.preflight(sessionId);
        for (const candidate of [viaAlias(file), file, yield* fs.realPath(file)]) {
          const request = read(candidate);
          assert.isDefined(request);
          expect(yield* request).toEqual({ content: "{}" });
        }
        expect(files.read({ sessionId: "other", path: file }, sessionId)).toBeUndefined();
        expect(read(path.join(brain, "other", "mcp", "t3-code", tool))).toBeUndefined();
        expect(read(path.join(acp, "acp_token.json"))).toBeUndefined();
        expect(read(path.join(brain, sessionId, "transcript.json"))).toBeUndefined();
        expect(read(path.join(dir, "secret.txt"))).toBeUndefined();
      }),
  );

  it.effect("keeps a fresh profile local and checks the profile-level catalog once generated", () =>
    Effect.gen(function* () {
      const { fs, path, base } = yield* login();
      const files = yield* prepareAntigravityToolFiles(instanceId, base, base);
      expect(files.additionalDirectory).toBeUndefined();
      yield* files.preflight(sessionId);
      const dir = path.join(base, "antigravity-acp", "mcp", "t3-code");
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(path.join(dir, tool), "\0");
      expect(yield* Effect.isFailure(files.preflight(sessionId))).toBe(true);
    }),
  );

  it.effect("opens while another chat on the same login removes the tools it lacks", () =>
    Effect.gen(function* () {
      const { fs, path, base, home, acp } = yield* login();
      const dir = path.join(acp, "mcp", "t3-code");
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(path.join(dir, "ci_logs.json"), "{}");
      yield* fs.writeFileString(path.join(dir, tool), "{}");
      const files = yield* prepareAntigravityToolFiles(instanceId, base, home).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readDirectory: () =>
            fs
              .remove(path.join(dir, "ci_logs.json"), { force: true })
              .pipe(Effect.as(["ci_logs.json", tool])),
        }),
      );

      yield* files.preflight(sessionId);
      expect(yield* fs.readDirectory(dir)).toEqual([tool]);
      // The tools that stay must still be readable.
      yield* fs.writeFileString(path.join(dir, tool), "\0");
      expect(yield* Effect.isFailure(files.preflight(sessionId))).toBe(true);
      // A link to nowhere is not a removed file.
      yield* fs.remove(path.join(dir, tool));
      yield* linkDirectory(path.join(home, "nowhere"), path.join(dir, tool));
      expect(yield* Effect.isFailure(files.preflight(sessionId))).toBe(true);
    }),
  );

  it.effect("does not replace a missing sign-in link with a separate brain", () =>
    Effect.gen(function* () {
      const { fs, base, home, brain } = yield* login();
      yield* fs.remove(brain);
      expect(yield* Effect.isFailure(prepareAntigravityToolFiles(instanceId, base, home))).toBe(
        true,
      );
      expect(yield* fs.exists(brain)).toBe(false);
    }),
  );

  it.effect("refuses a redirected brain or a tool directory linked into another profile", () =>
    Effect.gen(function* () {
      const { fs, path, base, home, brain } = yield* login();
      const other = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(other, tool), "{}");
      const files = yield* prepareAntigravityToolFiles(instanceId, base, home);
      yield* fs.makeDirectory(path.join(brain, "mcp"));
      const dir = path.join(brain, "mcp", "t3-code");
      yield* linkDirectory(other, dir);

      expect(yield* Effect.isFailure(files.preflight(sessionId))).toBe(true);
      const read = files.read({ sessionId, path: path.join(dir, tool) }, sessionId);
      assert.isDefined(read);
      expect(yield* Effect.isFailure(read)).toBe(true);
      yield* fs.remove(brain);
      yield* linkDirectory(other, brain);
      expect(yield* Effect.isFailure(prepareAntigravityToolFiles(instanceId, base, home))).toBe(
        true,
      );
    }),
  );
});
