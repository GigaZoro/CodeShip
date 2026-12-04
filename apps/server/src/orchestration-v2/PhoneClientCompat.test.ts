// Replays what the released phone build puts on the wire against today's contracts. A contract
// change that the installed phone cannot decode fails here before it reaches the owner's phone.
import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  AuthBrowserSessionRequest,
  AuthBrowserSessionResult,
  AuthSessionState,
} from "@t3tools/contracts/auth";
import { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import {
  RelayAgentActivitySnapshotResponse,
  RelayDeviceRegistrationRequest,
} from "@t3tools/contracts/relay";
import {
  loadPhoneJourneys,
  phoneClientVersions as versions,
} from "./testkit/phoneClientFixtures.ts";

const SCHEMAS = {
  AuthBrowserSessionRequest,
  AuthBrowserSessionResult,
  AuthSessionState,
  RelayDeviceRegistrationRequest,
  RelayAgentActivitySnapshotResponse,
  OrchestrationV2Command,
} as const;

// The phone speaks JSON, so each schema decodes through the JSON codec the wire uses.
const DECODERS: Record<string, (value: unknown) => unknown> = Object.fromEntries(
  Object.entries(SCHEMAS).map(([name, schema]) => [
    name,
    Schema.decodeUnknownSync(Schema.toCodecJson(schema as never) as never) as (
      v: unknown,
    ) => unknown,
  ]),
);
const decodeLiteralApproval = (literals: ReadonlyArray<string>) =>
  Schema.decodeUnknownSync(Schema.Literals(literals));

const decodes = (decode: (value: unknown) => unknown, payload: unknown): boolean => {
  try {
    decode(payload);
    return true;
  } catch {
    return false;
  }
};

const load = loadPhoneJourneys;
const journeysOf = (version: string) => load(version).map((entry) => [version, entry] as const);
describe("released phone client wire compatibility", () => {
  it("has fixtures for every journey the owner relies on", () => {
    expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) {
      expect(new Set(load(version).map((entry) => entry.journey))).toEqual(
        new Set(["pair", "reconnect", "alert", "approve", "deny", "project-action"]),
      );
    }
  });

  it.each(versions.flatMap(journeysOf))("decodes %s %o", (_version, entry) => {
    expect(decodes(DECODERS[entry.schema]!, entry.payload)).toBe(true);
  });

  describe("seeded breaks are caught", () => {
    const approve = load(versions.at(-1)!).find((entry) => entry.journey === "approve")!;

    it("a renamed field", () => {
      const { requestId, ...rest } = approve.payload;
      expect(decodes(DECODERS.OrchestrationV2Command!, { ...rest, request: requestId })).toBe(
        false,
      );
    });

    it("a tightened enum", () => {
      const tightened = decodeLiteralApproval(
        ProviderApprovalDecision.literals.filter(
          (decision) => decision !== approve.payload.decision,
        ),
      );
      expect(decodes(tightened, approve.payload.decision)).toBe(false);
    });
  });
});
