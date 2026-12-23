import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

export interface RotatingFileSinkOptions {
  readonly filePath: string;
  readonly maxBytes: number;
  readonly maxFiles: number;
}

export class RotatingFileSinkConfigurationError extends Schema.TaggedError<RotatingFileSinkConfigurationError>()(
  "RotatingFileSinkConfigurationError",
  {
    option: Schema.Literals(["maxBytes", "maxFiles"]),
    received: Schema.Number,
    minimum: Schema.Number,
  },
) {
  override get message(): string {
    return `${this.option} must be >= ${this.minimum} (received ${this.received})`;
  }
}

export class RotatingFileSinkError extends Schema.TaggedError<RotatingFileSinkError>()(
  "RotatingFileSinkError",
  {
    operation: Schema.Literals(["initialize", "read", "write", "rotate", "prune"]),
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} rotating log file ${this.filePath}`;
  }
}

/**
 * Lets a finalizer wait for its last writes, but not for a disk that never answers. A sink's write cannot be
 * interrupted, so it has to run in a detached fiber whose `Fiber.await` is passed here.
 */
export const awaitLastWrites = <E, R>(log: string, writes: Effect.Effect<unknown, E, R>) =>
  writes.pipe(
    Effect.timeoutOption("10 seconds"),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.logWarning("Stopped without the last log lines", { log }),
        onSome: () => Effect.void,
      }),
    ),
  );

export const makeAsyncRotatingFileSink = Effect.fnUntraced(function* (
  options: RotatingFileSinkOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (options.maxBytes < 1)
    return yield* new RotatingFileSinkConfigurationError({
      option: "maxBytes",
      received: options.maxBytes,
      minimum: 1,
    });
  if (options.maxFiles < 1)
    return yield* new RotatingFileSinkConfigurationError({
      option: "maxFiles",
      received: options.maxFiles,
      minimum: 1,
    });
  const failure = (operation: RotatingFileSinkError["operation"]) => (cause: unknown) =>
    new RotatingFileSinkError({ operation, filePath: options.filePath, cause });
  const directory = path.dirname(options.filePath);
  const basename = path.basename(options.filePath);
  yield* fs
    .makeDirectory(directory, { recursive: true })
    .pipe(Effect.mapError(failure("initialize")));
  yield* Effect.gen(function* () {
    for (const entry of yield* fs.readDirectory(directory)) {
      if (!entry.startsWith(`${basename}.`)) continue;
      const suffixText = entry.slice(basename.length + 1);
      const suffix = Number(suffixText);
      if (!Number.isInteger(suffix) || String(suffix) !== suffixText || suffix <= options.maxFiles)
        continue;
      yield* fs.remove(path.join(directory, entry), { force: true });
    }
  }).pipe(Effect.mapError(failure("prune")));
  const readSize = fs.stat(options.filePath).pipe(
    Effect.map((stat) => Number(stat.size)),
    Effect.catch((cause) =>
      cause.reason._tag === "NotFound" ? Effect.succeed(0) : Effect.fail(failure("read")(cause)),
    ),
  );
  let currentSize = yield* readSize;
  const semaphore = yield* Semaphore.make(1);
  const rotate = Effect.gen(function* () {
    yield* fs.remove(`${options.filePath}.${options.maxFiles}`, { force: true });
    for (let index = options.maxFiles - 1; index >= 1; index--) {
      const source = `${options.filePath}.${index}`;
      if (yield* fs.exists(source)) yield* fs.rename(source, `${options.filePath}.${index + 1}`);
    }
    if (yield* fs.exists(options.filePath))
      yield* fs.rename(options.filePath, `${options.filePath}.1`);
    currentSize = 0;
  }).pipe(Effect.mapError(failure("rotate")));
  // A full disk can leave part of a chunk, which would join the next line. Until it is cut
  // back to the last whole chunk, nothing more is appended.
  let torn = false;
  const repair = Effect.suspend(() => fs.truncate(options.filePath, currentSize)).pipe(
    Effect.catch((cause) =>
      cause.reason._tag === "NotFound" ? Effect.void : Effect.fail(failure("write")(cause)),
    ),
    Effect.tap(() =>
      Effect.sync(() => {
        torn = false;
      }),
    ),
  );
  const write = (chunk: string | Buffer) =>
    semaphore
      .withPermits(1)(
        Effect.gen(function* () {
          const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          if (buffer.length === 0) return;
          if (torn) yield* repair;
          if (currentSize > 0 && currentSize + buffer.length > options.maxBytes) yield* rotate;
          yield* fs.writeFile(options.filePath, buffer, { flag: "a" }).pipe(
            Effect.mapError(failure("write")),
            Effect.tapError(() => {
              torn = true;
              return repair.pipe(Effect.ignore({ log: "Warn" }));
            }),
          );
          currentSize += buffer.length;
        }).pipe(
          Effect.tapError(() =>
            // A torn file keeps its last whole size, where the repair cuts it.
            torn
              ? Effect.void
              : readSize.pipe(
                  Effect.tap((size) =>
                    Effect.sync(() => {
                      currentSize = size;
                    }),
                  ),
                  Effect.ignore,
                ),
          ),
        ),
      )
      .pipe(Effect.uninterruptible);
  return { write };
});
