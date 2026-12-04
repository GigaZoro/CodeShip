// @effect-diagnostics nodeBuiltinImport:off - reads the recorded JSON fixtures straight from the repository.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export interface PhoneJourney {
  readonly name: string;
  readonly journey: string;
  readonly schema: string;
  readonly payload: Record<string, unknown>;
}

const fixturesRoot = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../../../../packages/contracts/fixtures/phone-client",
);

export const phoneClientVersions = NodeFS.readdirSync(fixturesRoot).toSorted();

export const loadPhoneJourneys = (version: string): ReadonlyArray<PhoneJourney> =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(fixturesRoot, version, "journeys.json"), "utf8"))
    .journeys;
