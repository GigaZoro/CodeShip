import { AssetAttachmentId, EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface ArtifactsSearch {
  readonly environmentId?: EnvironmentId | undefined;
  readonly page?: AssetAttachmentId | undefined;
}

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeAttachmentId = Schema.decodeUnknownOption(AssetAttachmentId);

/**
 * Decodes with the asset schemas: the gallery hands `page` to a synchronous decoder, so a
 * blank or oversized link must be dropped here rather than throw in render. Both keys are
 * always present because the router merges the raw search under the validated one, so an
 * omitted key would let the raw value through.
 */
export function validateArtifactsSearch(raw: Record<string, unknown>): ArtifactsSearch {
  return {
    environmentId: Option.getOrUndefined(decodeEnvironmentId(raw.environmentId)),
    page: Option.getOrUndefined(decodeAttachmentId(raw.page)),
  };
}
