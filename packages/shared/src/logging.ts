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

interface RotationFileSystem<E> {
  exists(path: string): Effect.Effect<boolean, E>;
  isDirectory(path: string): Effect.Effect<boolean, E>;
  rename(source: string, target: string): Effect.Effect<void, E>;
  remove(path: string): Effect.Effect<void, E>;
  read(path: string): Effect.Effect<string, E>;
  write(path: string, content: string): Effect.Effect<void, E>;
}

const RotationPlan = Schema.fromJsonString(
  Schema.Struct({ oldest: Schema.Finite, backups: Schema.Array(Schema.Finite) }),
);
const decodeRotationPlan = Schema.decodeUnknownEffect(RotationPlan);
const encodeRotationPlan = Schema.encodeEffect(RotationPlan);

const ROTATION_SUFFIX = ".rotating";

export function rotationSidecarBase(fileName: string): string | undefined {
  const index = fileName.lastIndexOf(ROTATION_SUFFIX);
  if (index < 0) return undefined;
  const suffix = fileName.slice(index + ROTATION_SUFFIX.length);
  if (suffix === "" || suffix === ".oldest" || suffix === ".json" || suffix === ".json.tmp") {
    return fileName.slice(0, index);
  }
}

function makeRotation<E>(fs: RotationFileSystem<E>, filePath: string, maxFiles: number) {
  const backup = (index: number) => `${filePath}.${index}`;
  const staged = filePath + ROTATION_SUFFIX;
  const journal = `${staged}.json`;
  const draft = `${journal}.tmp`;
  const parked = `${staged}.oldest`;
  const target = (index: number, oldest: number) => (index === oldest ? parked : backup(index + 1));

  const settle = Effect.gen(function* () {
    if (!(yield* fs.exists(journal))) return true;
    if (!(yield* fs.exists(staged))) {
      // Publication committed. Cleanup may wait, but the parked slot cannot be reused yet.
      return yield* Effect.andThen(fs.remove(parked), fs.remove(journal)).pipe(Effect.isSuccess);
    }
    const { oldest, backups } = yield* decodeRotationPlan(yield* fs.read(journal));
    // Undo in reverse order. An occupied source means that move has not run or was already undone.
    for (const index of [...backups].reverse()) {
      const moved = target(index, oldest);
      if (!(yield* fs.exists(backup(index))) && (yield* fs.exists(moved))) {
        yield* fs.rename(moved, backup(index));
      }
    }
    yield* fs.remove(journal);
    return true;
  });

  const publish = Effect.gen(function* () {
    const backups: number[] = [];
    for (let index = maxFiles; index >= 1; index--) {
      const source = backup(index);
      if (!(yield* fs.exists(source))) continue;
      if (index === maxFiles && (yield* fs.isDirectory(source))) yield* fs.remove(source);
      backups.push(index);
    }
    yield* fs.write(draft, yield* encodeRotationPlan({ oldest: maxFiles, backups }));
    yield* fs.rename(draft, journal);
    for (const index of backups) yield* fs.rename(backup(index), target(index, maxFiles));
    yield* fs.rename(staged, backup(1));
    return yield* settle;
  });

  const restoreActive = Effect.gen(function* () {
    if ((yield* fs.exists(staged)) && !(yield* fs.exists(filePath))) {
      yield* fs.rename(staged, filePath);
    }
  });

  const recover = Effect.gen(function* () {
    if (!(yield* settle)) return false;
    if (!(yield* fs.exists(staged))) return true;
    yield* fs.remove(draft);
    if (yield* fs.exists(filePath)) return yield* publish;
    yield* restoreActive;
    return true;
  });

  const rotate = Effect.gen(function* () {
    if (!(yield* fs.exists(filePath))) return true;
    // A denied active-file rename must leave the backups untouched.
    yield* fs.rename(filePath, staged);
    return yield* publish.pipe(
      Effect.tapError(() =>
        Effect.andThen(settle, Effect.andThen(fs.remove(draft), restoreActive)).pipe(Effect.ignore),
      ),
    );
  });

  return { recover, rotate };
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
  const rotation = makeRotation(
    {
      exists: fs.exists,
      isDirectory: (path) => fs.lstat(path).pipe(Effect.map((stat) => stat.type === "Directory")),
      rename: fs.rename,
      remove: (path) => fs.remove(path, { force: true }),
      read: fs.readFileString,
      write: fs.writeFileString,
    },
    options.filePath,
    options.maxFiles,
  );
  let needsRecovery = yield* rotation.recover.pipe(
    Effect.orElseSucceed(() => false),
    Effect.map((ready) => !ready),
  );
  const pruneOverflowBackups = Effect.gen(function* () {
    for (const entry of yield* fs.readDirectory(directory)) {
      if (!entry.startsWith(`${basename}.`)) continue;
      const suffixText = entry.slice(basename.length + 1);
      const suffix = Number(suffixText);
      if (!Number.isInteger(suffix) || String(suffix) !== suffixText || suffix <= options.maxFiles)
        continue;
      yield* fs.remove(path.join(directory, entry), { force: true });
    }
  }).pipe(Effect.mapError(failure("prune")));
  if (!needsRecovery) yield* pruneOverflowBackups;
  const readSize = fs.stat(options.filePath).pipe(
    Effect.map((stat) => Number(stat.size)),
    Effect.catch((cause) =>
      cause.reason._tag === "NotFound" ? Effect.succeed(0) : Effect.fail(failure("read")(cause)),
    ),
  );
  let currentSize = yield* readSize;
  const semaphore = yield* Semaphore.make(1);
  const runRotation = (operation: typeof rotation.rotate) =>
    operation.pipe(
      Effect.mapError(failure("rotate")),
      Effect.tapError(() =>
        Effect.sync(() => {
          needsRecovery = true;
        }),
      ),
    );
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
          if (needsRecovery) {
            const recovered = yield* runRotation(rotation.recover);
            if (recovered) yield* pruneOverflowBackups;
            currentSize = yield* readSize;
            needsRecovery = !recovered;
          }
          if (!needsRecovery && currentSize > 0 && currentSize + buffer.length > options.maxBytes) {
            needsRecovery = !(yield* runRotation(rotation.rotate));
            currentSize = 0;
          }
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
