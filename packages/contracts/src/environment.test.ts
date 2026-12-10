import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ExecutionEnvironmentDescriptor } from "./environment.ts";

const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);

const descriptor = {
  environmentId: "environment-1",
  label: "Local",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.32",
  capabilities: { repositoryIdentity: true },
} as const;

describe("ExecutionEnvironmentDescriptor", () => {
  it("advertises Auto only through quotaAwareAuto, ignoring an older server's retired autoMode", () => {
    const capabilities = { ...descriptor.capabilities, autoMode: true };
    expect(decodeDescriptor({ ...descriptor, capabilities }).capabilities).toEqual(
      descriptor.capabilities,
    );
    expect(
      decodeDescriptor({ ...descriptor, capabilities: { ...capabilities, quotaAwareAuto: true } })
        .capabilities,
    ).toEqual({ ...descriptor.capabilities, quotaAwareAuto: true });
  });

  it("advertises background Auto independently of chat Auto", () => {
    const capabilities = { ...descriptor.capabilities, quotaAwareAuto: true };
    expect(
      decodeDescriptor({ ...descriptor, capabilities }).capabilities.backgroundTextAuto,
    ).toBeUndefined();
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...capabilities, backgroundTextAuto: true },
      }).capabilities.backgroundTextAuto,
    ).toBe(true);
  });

  it("decodes old, recognized and future manual installation descriptors", () => {
    expect(decodeDescriptor(descriptor).capabilities.serverInstallation).toBeUndefined();
    for (const installation of [
      { kind: "npx" },
      { kind: "npm-global", prefix: "/opt/node" },
      { kind: "t3-launcher", launcher: "/opt/bin/t3", baseDir: "/data/t3" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toEqual(installation);
    }
    const spaced = { kind: "t3-launcher", launcher: "/opt/bin/t3 ", baseDir: " /data/t3 " };
    expect(
      decodeDescriptor({
        ...descriptor,
        capabilities: { ...descriptor.capabilities, serverInstallation: spaced },
      }).capabilities.serverInstallation,
    ).toEqual(spaced);
    for (const installation of [
      { kind: "future-manager" },
      { kind: "npm-global" },
      { kind: "t3-launcher", launcher: "t3" },
    ]) {
      expect(
        decodeDescriptor({
          ...descriptor,
          capabilities: { ...descriptor.capabilities, serverInstallation: installation },
        }).capabilities.serverInstallation,
      ).toBeUndefined();
    }
  });
});
