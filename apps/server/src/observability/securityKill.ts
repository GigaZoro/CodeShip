import type { ServerSecurityKill } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";

const LOG_COMMAND = "/usr/bin/log";
const LOG_TIMEOUT = "20 seconds";
/** The samples stop with the run, a little after its app ends or, while its disk is slow, before. */
const BEFORE_LAST_SAMPLE_MS = 60_000;
const AFTER_LAST_SAMPLE_MS = 5 * 60_000;

/** How long macOS keeps launchd's lines, with room to spare. */
export const SYSTEM_LOG_KEPT_MS = 2 * 86_400_000;

/** Every job launchd saw end by a signal another process sent; launchd also kills jobs itself. */
const KILLED_JOBS = 'processID == 1 AND eventMessage BEGINSWITH "exited due to SIGKILL | sent by "';
/** Only a plain process name: this text is stored and shown, and a log line can hold paths. */
const SENDER = /^exited due to SIGKILL \| sent by ([^[\]/\\\p{Cc}]+)\[\d+\]/u;
/** "gui/501/application.com.t3tools.t3code.929753965.929754023 [43443]" */
const JOB_PID = /\[(\d+)\]$/;
/**
 * SentinelOne, CrowdStrike Falcon, Microsoft Defender, Jamf Protect and Sophos. Only a name's start
 * is matched: each runs several processes. A kill by anything else, such as Force Quit, is no
 * security decision and stays a plain crash.
 */
const SECURITY_AGENT =
  /^(?:sentineld|SentinelAgent|falcond|com\.crowdstrike|wdavdaemon|JamfProtect|Sophos)/;

const decodeLogLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      subsystem: Schema.String,
      timestamp: Schema.String,
      eventMessage: Schema.String,
    }),
  ),
);

/** `log` prints "2026-12-26 19:26:19.275098+0200", which is not ISO 8601. */
const parseLogTime = (timestamp: string) =>
  DateTime.make(timestamp.replace(" ", "T").replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));

export interface PreviousRun {
  /** The server and what started it: launchd names only the job it runs itself, the desktop app. */
  readonly pids: ReadonlyArray<number>;
  readonly lastSampleAtMs: number;
}

/** The log gave no answer: its reader failed, took too long, or was stopped with the server. */
export class SecurityLogUnreadError extends Schema.TaggedError<SecurityLogUnreadError>()(
  "SecurityLogUnreadError",
  {
    exitCode: Schema.optional(Schema.NullOr(Schema.Number)),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const ended = this.exitCode === undefined ? "" : ` (exit code ${this.exitCode})`;
    return `The macOS system log could not be read${ended}.`;
  }
}

/**
 * Whether a security agent killed the previous run, from launchd's lines in the macOS system log.
 * They last about a day and name only the sender, so this runs at the next start and its caller
 * keeps the answer. Undefined only when the log was read and no line says so.
 */
export const readSecurityKill = Effect.fn("readSecurityKill")(function* (
  previous: PreviousRun,
): Effect.fn.Return<
  ServerSecurityKill | undefined,
  SecurityLogUnreadError,
  ProcessRunner.ProcessRunner
> {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const seconds = (ms: number) => `@${Math.floor(ms / 1000)}`;
  const output = yield* processRunner
    .run({
      command: LOG_COMMAND,
      args: [
        "show",
        "--style",
        "ndjson",
        "--start",
        seconds(previous.lastSampleAtMs - BEFORE_LAST_SAMPLE_MS),
        "--end",
        seconds(previous.lastSampleAtMs + AFTER_LAST_SAMPLE_MS),
        "--predicate",
        KILLED_JOBS,
      ],
      timeout: LOG_TIMEOUT,
      // It fails for an account that may not read the log, and a failed group is signalled late.
      detached: false,
    })
    .pipe(Effect.mapError((cause) => new SecurityLogUnreadError({ cause })));
  // An account that is not an administrator may not read the log.
  if (output.code !== 0) return yield* new SecurityLogUnreadError({ exitCode: output.code });
  for (const text of output.stdout.split("\n")) {
    const line = Option.getOrUndefined(decodeLogLine(text));
    if (line === undefined) continue;
    const agent = SENDER.exec(line.eventMessage)?.[1];
    const pid = Number(JOB_PID.exec(line.subsystem)?.[1]);
    if (agent === undefined || !SECURITY_AGENT.test(agent) || !previous.pids.includes(pid))
      continue;
    const at = Option.getOrUndefined(parseLogTime(line.timestamp));
    if (at !== undefined) return { agent, at: DateTime.formatIso(at) };
  }
  return undefined;
});
