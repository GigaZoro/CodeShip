import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  defaultProviderContinuationIdentity,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

export interface ProviderTwinIdentity {
  readonly driverKind: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
}

/** A real snapshot filed under another driver kind and instance id; everything else is the original's. */
export function twinServerProvider(
  provider: ServerProvider,
  twin: ProviderTwinIdentity,
): ServerProvider {
  return {
    ...provider,
    instanceId: twin.instanceId,
    driver: twin.driverKind,
    continuation: {
      groupKey: defaultProviderContinuationIdentity(twin).continuationKey,
    },
  };
}

/**
 * A real provider instance filed under another driver kind. Its hooks and adapter are the
 * original's, so a test that finds the twin behaving differently has found code that compared the
 * driver kind instead of reading what the instance declares.
 */
export function twinProviderInstance(
  instance: ProviderInstance,
  twin: ProviderTwinIdentity,
): ProviderInstance {
  const retag = (provider: ServerProvider) => twinServerProvider(provider, twin);
  return {
    ...instance,
    instanceId: twin.instanceId,
    driverKind: twin.driverKind,
    continuationIdentity: defaultProviderContinuationIdentity(twin),
    snapshot: {
      ...instance.snapshot,
      getSnapshot: Effect.map(instance.snapshot.getSnapshot, retag),
      refresh: Effect.map(instance.snapshot.refresh, retag),
      streamChanges: Stream.map(instance.snapshot.streamChanges, retag),
    },
  };
}
