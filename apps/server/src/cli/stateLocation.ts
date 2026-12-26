import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import { resolveBaseDir } from "../os-jank.ts";
import type { CliAuthLocationFlags } from "./config.ts";

const envT3Home = Config.String("T3CODE_HOME").pipe(Config.option);
const envDevUrl = Config.URL("VITE_DEV_SERVER_URL").pipe(Config.option);

/**
 * Finds a command's home and state paths without creating or repairing them, so a command that
 * only inspects state leaves the home as it found it.
 */
export const resolveStateLocation = Effect.fn("cli.resolveStateLocation")(function* (
  flags: CliAuthLocationFlags,
  bootstrapHome?: string,
) {
  const envHome = yield* envT3Home;
  const envDev = yield* envDevUrl;
  const explicitBaseDir = Option.orElse(flags.baseDir, () => envHome).pipe(
    Option.filter((value) => value.trim().length > 0),
  );
  const baseDir = yield* resolveBaseDir(Option.getOrElse(explicitBaseDir, () => bootstrapHome));
  const devUrl = Option.getOrUndefined(Option.orElse(flags.devUrl ?? Option.none(), () => envDev));
  const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, devUrl, {
    baseDirIsExplicit: Option.isSome(explicitBaseDir),
  });
  return { baseDir, devUrl, derivedPaths };
});
