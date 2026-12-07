import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  cliReleaseIndexPageUrl,
  DESKTOP_ARTIFACT_PREFIX,
  newestCliReleaseVersion,
  type CliReleaseChannel,
} from "@t3tools/shared/cliRelease";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

export class ReleaseIndexError extends Schema.TaggedError<ReleaseIndexError>()(
  "ReleaseIndexError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

const ReleaseIndex = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.optional(Schema.Boolean),
    published_at: Schema.optional(Schema.NullOr(Schema.String)),
    assets: Schema.optional(
      Schema.Array(Schema.Struct({ name: Schema.String, created_at: Schema.String })),
    ),
  }),
);
const decodeReleaseIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseIndex));

const RELEASE_INDEX_TIMEOUT = Duration.seconds(30);
const RELEASE_INDEX_MAX_PAGES = 10;

const readReleasePage = Effect.fn("cloud.release_index.read_page")(function* (page: number) {
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* HostProcess.Environment;
  const githubToken = environment.GH_TOKEN?.trim() || environment.GITHUB_TOKEN?.trim() || undefined;
  const request = HttpClientRequest.get(cliReleaseIndexPageUrl(page)).pipe(
    HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
  );
  const authenticatedRequest =
    githubToken === undefined
      ? request
      : HttpClientRequest.setHeader(request, "Authorization", `Bearer ${githubToken}`);
  const body = yield* httpClient.execute(authenticatedRequest).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.mapError(() => new ReleaseIndexError({ reason: "Could not list t3 releases." })),
    Effect.timeoutOrElse({
      duration: RELEASE_INDEX_TIMEOUT,
      orElse: () =>
        Effect.fail(new ReleaseIndexError({ reason: "Timed out listing t3 releases." })),
    }),
  );
  return yield* decodeReleaseIndex(body).pipe(
    Effect.mapError(
      () => new ReleaseIndexError({ reason: "The t3 release index had an unexpected shape." }),
    ),
  );
});

export interface DatedRelease {
  readonly version: string;
  readonly publishedAtMillis: number | undefined;
}

export interface PublishedRelease extends DatedRelease {
  readonly assets: ReadonlyArray<{
    readonly name: string;
    readonly attachedAtMillis: number | undefined;
  }>;
}

const parseMillis = (time: string | null | undefined) => {
  const millis = Date.parse(time ?? "");
  return Number.isFinite(millis) ? millis : undefined;
};

export const publishedReleases = (channel: CliReleaseChannel) =>
  Stream.paginate(1, (page) =>
    readReleasePage(page).pipe(
      Effect.map(
        (releases) =>
          [
            releases.flatMap((release): ReadonlyArray<PublishedRelease> => {
              const version = newestCliReleaseVersion([release], channel);
              if (version === undefined) return [];
              return [
                {
                  version,
                  publishedAtMillis: parseMillis(release.published_at),
                  assets: (release.assets ?? []).map((asset) => ({
                    name: asset.name,
                    attachedAtMillis: parseMillis(asset.created_at),
                  })),
                },
              ];
            }),
            releases.length === 0 || page >= RELEASE_INDEX_MAX_PAGES
              ? Option.none()
              : Option.some(page + 1),
          ] as const,
      ),
    ),
  );

/** The file each platform's desktop update feed installs from. */
const DESKTOP_INSTALLER_EXTENSIONS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: ".zip",
  linux: ".AppImage",
  win32: ".exe",
};

/**
 * `release` as a desktop app on `platform` can install it: published once its installer is
 * attached too. A macOS build follows its release by hours, or never comes when no runner starts.
 */
export function desktopRelease(release: PublishedRelease, platform: NodeJS.Platform): DatedRelease {
  const extension = DESKTOP_INSTALLER_EXTENSIONS[platform];
  const attachedAtMillis = release.assets.find(
    ({ name }) =>
      extension !== undefined &&
      name.startsWith(DESKTOP_ARTIFACT_PREFIX) &&
      name.endsWith(extension),
  )?.attachedAtMillis;
  return {
    version: release.version,
    publishedAtMillis:
      release.publishedAtMillis === undefined || attachedAtMillis === undefined
        ? undefined
        : Math.max(release.publishedAtMillis, attachedAtMillis),
  };
}

/** The newest published release of this build's repository on `channel`, from GitHub's index. */
export const resolveNewestVersion = Effect.fn("cloud.release_index.resolve_newest")(function* (
  channel: CliReleaseChannel,
) {
  const newest = yield* Stream.runHead(publishedReleases(channel));
  if (Option.isSome(newest)) return newest.value.version;
  return yield* new ReleaseIndexError({ reason: `No published ${channel} release was found.` });
});
