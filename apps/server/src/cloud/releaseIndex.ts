import * as HostProcess from "@t3tools/shared/HostProcess";
import type { DesktopUpdateTarget, PinnedRelease } from "@t3tools/contracts/resourceTelemetry";
import {
  cliReleaseIndexPageUrl,
  matchesDesktopUpdateAsset,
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
    id: Schema.optionalKey(Schema.Int),
    tag_name: Schema.String,
    draft: Schema.optional(Schema.Boolean),
    published_at: Schema.optional(Schema.NullOr(Schema.String)),
    assets: Schema.optional(
      Schema.Array(
        Schema.Struct({
          id: Schema.optionalKey(Schema.Int),
          name: Schema.String,
          created_at: Schema.String,
          digest: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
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
  readonly pinnedRelease?: PinnedRelease;
  readonly desktopBlock?: "missing-asset" | "ambiguous-asset" | "missing-identity";
}

export interface PublishedRelease extends DatedRelease {
  readonly releaseSeq: number | undefined;
  readonly assets: ReadonlyArray<{
    readonly id: number | undefined;
    readonly name: string;
    readonly attachedAtMillis: number | undefined;
    readonly digest?: string | null | undefined;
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
                  releaseSeq: release.id,
                  publishedAtMillis: parseMillis(release.published_at),
                  assets: (release.assets ?? []).map((asset) => ({
                    id: asset.id,
                    name: asset.name,
                    attachedAtMillis: parseMillis(asset.created_at),
                    digest: asset.digest,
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

/**
 * `release` as the requesting desktop app can install it: published once its installer is
 * attached too. A macOS build follows its release by hours, or never comes when no runner starts.
 */
export function desktopRelease(
  release: PublishedRelease,
  target: DesktopUpdateTarget,
): DatedRelease {
  const assets = release.assets.filter(({ name }) => matchesDesktopUpdateAsset(name, target));
  const unavailable = { version: release.version, publishedAtMillis: undefined };
  const [asset] = assets;
  if (asset === undefined) return { ...unavailable, desktopBlock: "missing-asset" };
  if (assets.length > 1) return { ...unavailable, desktopBlock: "ambiguous-asset" };
  const sha256 = /^sha256:([0-9a-f]{64})$/.exec(asset?.digest ?? "")?.[1];
  if (
    asset.attachedAtMillis === undefined ||
    release.publishedAtMillis === undefined ||
    sha256 === undefined ||
    asset.id === undefined ||
    asset.id <= 0 ||
    release.releaseSeq === undefined ||
    release.releaseSeq <= 0
  ) {
    return { ...unavailable, desktopBlock: "missing-identity" };
  }
  return {
    version: release.version,
    publishedAtMillis: Math.max(release.publishedAtMillis, asset.attachedAtMillis),
    pinnedRelease: {
      version: release.version,
      releaseSeq: release.releaseSeq,
      assetId: asset.id,
      assetName: asset.name,
      sha256,
    },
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
