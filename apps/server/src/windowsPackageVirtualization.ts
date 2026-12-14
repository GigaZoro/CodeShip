import * as HostProcess from "@t3tools/shared/HostProcess";
import { detectWindowsPackageVirtualization } from "@t3tools/shared/windowsPackageVirtualization";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";

export class WindowsPackageVirtualizationError extends Schema.TaggedError<WindowsPackageVirtualizationError>()(
  "WindowsPackageVirtualizationError",
  { packageFamilyName: Schema.String, folder: Schema.String },
) {
  override get message(): string {
    return `T3.CodeShip cannot run from this terminal: Windows redirects ${this.folder} into the private storage of the app ${this.packageFamilyName}, which started it, so T3.CodeShip and its agents would read and write that app's copy of your settings. Open a terminal from the Start menu and run the command there.`;
  }

  // The user fixes it by starting the command elsewhere, so the CLI prints this, not a stack trace.
  override get [CliError.userMessage]() {
    return this.message;
  }
}

/** A packaged Windows app such as Claude Desktop passes its AppData redirection to what it starts. */
export const refuseWindowsPackageVirtualization = Effect.fnUntraced(function* (
  platform: NodeJS.Platform,
) {
  if (platform !== "win32") return;
  const redirected = detectWindowsPackageVirtualization({
    environment: yield* HostProcess.Environment,
    homeDirectory: yield* HostProcess.HomeDirectory,
  });
  if (redirected !== undefined) {
    return yield* new WindowsPackageVirtualizationError(redirected);
  }
});
