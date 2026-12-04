// Replays what the released phone build puts on the wire against today's contracts. A contract
// change that the installed phone cannot decode fails here before it reaches the owner's phone.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  AuthBrowserSessionRequest,
  AuthBrowserSessionResult,
  AuthSessionState,
} from "./auth.ts";
import { OrchestrationV2Command } from "./orchestrationV2.ts";
import { ProviderApprovalDecision } from "./providerPolicy.ts";
import { RelayAgentActivitySnapshotResponse, RelayDeviceRegistrationRequest } from "./relay.ts";

const SCHEMAS = {
  AuthBrowserSessionRequest,
  AuthBrowserSessionResult,
  AuthSessionState,
  RelayDeviceRegistrationRequest,
  RelayAgentActivitySnapshotResponse,
  OrchestrationV2Command,
} as const;

interface Journey {
  readonly name: string;
  readonly journey: string;
  readonly schema: keyof typeof SCHEMAS;
  readonly payload: Record<string, unknown>;
}

const fixturesRoot = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../fixtures/phone-client",
);

const versions = NodeFS.readdirSync(fixturesRoot).toSorted();

const load = (version: string): ReadonlyArray<Journey> =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(fixturesRoot, version, "journeys.json"), "utf8"))
    .journeys;

const decodes = (schema: Schema.Top, payload: unknown): boolean => {
  try {
    Schema.decodeUnknownSync(schema as Schema.Decoder<unknown>)(payload);
    return true;
  } catch {
    return false;
  }
};

describe("released phone client wire compatibility", () => {
  it("has fixtures for every journey the owner relies on", () => {
    expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) {
      expect(new Set(load(version).map((entry) => entry.journey))).toEqual(
        new Set(["pair", "reconnect", "alert", "approve", "deny", "project-action"]),
      );
    }
  });

  for (const version of versions) {
    for (const entry of load(version)) {
      it(`decodes ${version} ${entry.name}`, () => {
        expect(decodes(SCHEMAS[entry.schema], entry.payload)).toBe(true);
      });
    }
  }

  describe("seeded breaks are caught", () => {
    const approve = load(versions.at(-1)!).find((entry) => entry.journey === "approve")!;

    it("a renamed field", () => {
      const { requestId, ...rest } = approve.payload;
      expect(decodes(OrchestrationV2Command, { ...rest, request: requestId })).toBe(false);
    });

    it("a tightened enum", () => {
      const tightened = Schema.Literals(
        ProviderApprovalDecision.literals.filter((decision) => decision !== approve.payload.decision),
      );
      expect(decodes(tightened, approve.payload.decision)).toBe(false);
    });
  });
});
