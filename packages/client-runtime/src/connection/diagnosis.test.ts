import { EnvironmentAuthInvalidError } from "@t3tools/contracts";
import {
  RelayEnvironmentEndpointUnavailableError,
  type RelayProtectedError,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";

import { isLocalTailscaleBlockerState, presentConnectionDiagnosis } from "./diagnosis.ts";
import { mapManagedRelayError, mapRemoteEnvironmentError, proofKeyLostError } from "./errors.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
  type SupervisorConnectionState,
} from "./model.ts";
import { ManagedRelayRequestFailedError } from "../relay/managedRelay.ts";
import { RemoteEnvironmentAuthFetchError } from "../rpc/http.ts";

const backoff = (lastFailure: ConnectionAttemptError): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "backoff",
  attempt: 3,
  lastFailure,
  retryAt: Date.UTC(2026, 9, 19, 12, 0, 30),
});

const fromRelay = (relayError: RelayProtectedError) =>
  mapManagedRelayError(
    new ManagedRelayRequestFailedError({
      action: "connect relay environment",
      cause: relayError,
      relayError,
    }),
  );

const unavailable = (endpointFailure: "tunnel_down" | "origin_unreachable") =>
  fromRelay(
    new RelayEnvironmentEndpointUnavailableError({
      code: "environment_endpoint_unavailable",
      reason: "endpoint_request_failed",
      endpointFailure,
      endpointStatus: endpointFailure === "tunnel_down" ? 530 : 502,
      traceId: "trace-1",
    }),
  );

const diagnose = (state: SupervisorConnectionState, via: "relay" | "direct" = "relay") =>
  presentConnectionDiagnosis({ hostLabel: "Mac mini", state, via });

const results = (state: SupervisorConnectionState, via?: "relay" | "direct") =>
  diagnose(state, via)?.hops.map((hop) => `${hop.hop}:${hop.result}`);

describe("presentConnectionDiagnosis", () => {
  it("tells a working tunnel apart from T3.CodeShip not answering", () => {
    expect(diagnose(backoff(unavailable("origin_unreachable")))?.headline).toBe(
      "Tunnel works, but T3.CodeShip on Mac mini did not answer",
    );
    expect(results(backoff(unavailable("origin_unreachable")), "direct")).toEqual([
      "device:ok",
      "relay:ok",
      "tunnel:ok",
      "server:failed",
    ]);
  });

  it("blames this device when it cannot reach a tunnel the relay already reached", () => {
    const failure = mapRemoteEnvironmentError(
      new RemoteEnvironmentAuthFetchError({ message: "Failed to fetch", cause: new TypeError() }),
      "relay",
    );
    // A learned LAN route makes the environment's usual route direct; the failure still names the relay.
    const diagnosis = diagnose(backoff(failure), "direct");
    expect(diagnosis?.headline).toBe("This device can't reach Mac mini's tunnel");
    expect(diagnosis?.hops).toHaveLength(4);
    expect(diagnosis?.steps.join(" ")).not.toContain("On Mac mini");
  });

  it("stops at T3 Connect when this device cannot reach the relay", () => {
    const failure = mapManagedRelayError(
      new ManagedRelayRequestFailedError({
        action: "connect relay environment",
        transportFailed: true,
        cause: new TypeError("Failed to fetch"),
      }),
    );
    expect(diagnose(backoff(failure))?.headline).toBe("This device can't reach T3 Connect");
    expect(results(backoff(failure))).toEqual([
      "device:ok",
      "relay:failed",
      "tunnel:unchecked",
      "server:unchecked",
    ]);
  });

  it("does not blame this device's network when T3 Connect answered with an error", () => {
    const failure = mapManagedRelayError(
      new ManagedRelayRequestFailedError({
        action: "connect relay environment",
        cause: new Error("Bad Gateway"),
        status: 502,
      }),
    );
    const diagnosis = diagnose(backoff(failure));
    expect(diagnosis?.headline).toBe("T3 Connect returned an error");
    expect(diagnosis?.steps.join(" ")).not.toContain("this device");
  });

  it("reports this device as offline before any other hop", () => {
    const state = { ...backoff(unavailable("tunnel_down")), network: "offline" as const };
    expect(diagnose(state)?.headline).toBe("This device is offline");
    expect(results(state)?.[0]).toBe("device:failed");
  });

  it("uses the relay health check before any connect attempt fails", () => {
    const diagnosis = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      state: AVAILABLE_CONNECTION_STATE,
      via: "relay",
      relayStatus: { status: "offline", endpointFailure: "tunnel_down", endpointStatus: 530 },
    });
    expect(diagnosis?.headline).toBe("Mac mini's tunnel is offline");
    const origin = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      state: AVAILABLE_CONNECTION_STATE,
      via: "direct",
      relayStatus: { status: "offline", endpointFailure: "origin_unreachable" },
    });
    expect(origin?.hops.map((hop) => hop.hop)).toEqual(["device", "relay", "tunnel", "server"]);
  });

  it("blames this device, not the host, while its own T3 Connect sign-in loads", () => {
    const failure = new ConnectionTransientError({
      reason: "session-pending",
      detail: "Waiting for the T3 Connect sign-in to load.",
    });
    const diagnosis = diagnose(backoff(failure));
    expect(diagnosis?.headline).not.toContain("did not answer");
    expect(diagnosis?.hops.find((hop) => hop.result === "failed")?.hop).toBe("device");
    expect(diagnosis?.steps.join(" ")).not.toContain("Mac mini");
    expect(diagnosis?.moreInfoUrl).toContain("sign-in-account-or-link-problems");
    // A host with a LAN route as well uses the direct route, still authorized through T3 Connect.
    expect(diagnose(backoff(failure), "direct")?.moreInfoUrl).toContain(
      "sign-in-account-or-link-problems",
    );
  });

  it("asks for approval on the host instead of reporting it unreachable", () => {
    const diagnosis = diagnose(
      backoff(
        new ConnectionTransientError({
          reason: "approval-pending",
          detail: "Approve this device on Mac mini. It shows code K7QM-2XFD.",
          verificationCode: "K7QM-2XFD",
          hop: "server",
          via: "relay",
          failureCause: "approval_pending",
        }),
      ),
    );
    expect(diagnosis?.headline).toBe("Mac mini is waiting for someone to approve this device");
    expect(diagnosis?.steps.join(" ")).toContain("t3 auth connect-device approve K7QM-2XFD");
  });

  it("tells a host that refused this device's login to sign in again, not to start T3 Code", () => {
    const failure = mapRemoteEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        traceId: "trace-1",
      }),
    );
    const steps = diagnose(backoff(failure), "direct")?.steps.join(" ");
    expect(steps).not.toContain("Make sure T3 Code is running");
    expect(steps).toMatch(/pair|sign in/i);
  });

  it("asks to pair again, instead of restarting this device, once its key is lost", () => {
    const diagnosis = diagnose({ ...backoff(proofKeyLostError()), phase: "blocked" }, "direct");

    expect(diagnosis?.headline).toBe("This device needs to pair with Mac mini again");
    expect(diagnosis?.steps.join(" ")).toContain("Pair again");
    expect(diagnosis?.steps.join(" ")).not.toContain("Restart T3.CodeShip");
  });

  it("does not report hops as working when the failure names none", () => {
    const failure = new ConnectionBlockedError({
      reason: "authentication",
      detail: "Your cloud sign-in changed. Sign in again to authorize the environment.",
    });
    expect(results(backoff(failure))).not.toContainEqual(expect.stringMatching(/:ok$/));
  });

  it("keeps the relay health status out of a failure that has its own cause", () => {
    const failure = mapRemoteEnvironmentError(
      new RemoteEnvironmentAuthFetchError({ message: "Failed to fetch", cause: new TypeError() }),
    );
    const diagnosis = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      state: backoff(failure),
      via: "direct",
      relayStatus: { status: "offline", endpointFailure: "tunnel_down", endpointStatus: 530 },
    });
    expect(diagnosis?.facts.map(([label]) => label)).not.toContain("HTTP status");
  });

  it("blames local Tailscale instead of the host when a Tailscale-only machine fails while Tailscale is stopped", () => {
    const failure = mapRemoteEnvironmentError(
      new RemoteEnvironmentAuthFetchError({ message: "Failed to fetch", cause: new TypeError() }),
    );
    const diagnosis = presentConnectionDiagnosis({
      hostLabel: "zoro-vps",
      state: backoff(failure),
      via: "direct",
      tailnetOnly: true,
      localTailscaleUnavailableReason: "not-running",
    });
    expect(diagnosis?.headline).toBe("Tailscale is not running on this device");
    expect(diagnosis?.hops.map((hop) => `${hop.hop}:${hop.result}`)).toEqual([
      "device:failed",
      "server:unchecked",
    ]);
    expect(diagnosis?.steps[0]).toBe("Start Tailscale on this device, then retry.");
    expect(diagnosis?.steps.join(" ")).not.toContain("Make sure T3.CodeShip is running");
    expect(diagnosis?.facts).toContainEqual(["Route", "Tailscale"]);
    expect(diagnosis?.facts).toContainEqual(["Cause", "tailscale_not_running"]);
    expect(diagnosis?.moreInfoUrl).toBeNull();
  });

  it("distinguishes signed-out and missing local Tailscale for Tailscale-only machines", () => {
    const failure = mapRemoteEnvironmentError(
      new RemoteEnvironmentAuthFetchError({ message: "Failed to fetch", cause: new TypeError() }),
    );
    const loggedOut = presentConnectionDiagnosis({
      hostLabel: "zoro-vps",
      state: backoff(failure),
      via: "direct",
      tailnetOnly: true,
      localTailscaleUnavailableReason: "not-logged-in",
    });
    expect(loggedOut?.headline).toBe("Tailscale is not signed in on this device");
    expect(loggedOut?.steps[0]).toBe("Sign in to Tailscale on this device, then retry.");

    const missing = presentConnectionDiagnosis({
      hostLabel: "zoro-vps",
      state: backoff(failure),
      via: "direct",
      tailnetOnly: true,
      localTailscaleUnavailableReason: "cli-not-found",
    });
    expect(missing?.headline).toBe("Tailscale is not installed on this device");
    expect(missing?.steps[0]).toBe("Install and sign in to Tailscale on this device, then retry.");
  });

  it("does not blame local Tailscale when the host answered with an auth failure or has non-Tailscale routes", () => {
    const authFailure = mapRemoteEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        traceId: "trace-1",
      }),
    );
    const authDiagnosis = presentConnectionDiagnosis({
      hostLabel: "zoro-vps",
      state: backoff(authFailure),
      via: "direct",
      tailnetOnly: true,
      localTailscaleUnavailableReason: "not-running",
    });
    expect(authDiagnosis?.headline).toBe("T3.CodeShip on zoro-vps did not accept this device");

    const networkFailure = mapRemoteEnvironmentError(
      new RemoteEnvironmentAuthFetchError({ message: "Failed to fetch", cause: new TypeError() }),
    );
    const multiRouteDiagnosis = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      state: backoff(networkFailure),
      via: "direct",
      tailnetOnly: false,
      localTailscaleUnavailableReason: "not-running",
    });
    expect(multiRouteDiagnosis?.headline).toBe("T3.CodeShip on Mac mini did not answer");
  });

  it("advises checking Tailscale on web and mobile when a Tailscale-only direct route fails", () => {
    const failure = mapRemoteEnvironmentError(
      new RemoteEnvironmentAuthFetchError({ message: "Failed to fetch", cause: new TypeError() }),
    );
    const diagnosis = presentConnectionDiagnosis({
      hostLabel: "zoro-vps",
      state: backoff(failure),
      via: "direct",
      tailnetOnly: true,
      localTailscaleUnavailableReason: null,
    });
    expect(diagnosis?.steps[0]).toBe("Check that Tailscale is running on this device.");
    expect(diagnosis?.facts).toContainEqual(["Route", "Tailscale"]);
  });

  it("never blames local Tailscale when connected, available, initial connecting, offline, or rejected by the server", () => {
    const nonFailedStates: ReadonlyArray<SupervisorConnectionState> = [
      { ...AVAILABLE_CONNECTION_STATE, phase: "connected", network: "online" },
      { ...AVAILABLE_CONNECTION_STATE, phase: "available", network: "online" },
      { ...AVAILABLE_CONNECTION_STATE, phase: "connecting", network: "online", attempt: 1 },
    ];
    for (const state of nonFailedStates) {
      expect(isLocalTailscaleBlockerState(state, true)).toBe(false);
      expect(
        presentConnectionDiagnosis({
          hostLabel: "zoro-vps",
          state,
          via: "direct",
          tailnetOnly: true,
          localTailscaleUnavailableReason: "cli-not-found",
        }),
      ).toBeNull();
    }

    const networkFailure = mapRemoteEnvironmentError(
      new RemoteEnvironmentAuthFetchError({ message: "Failed to fetch", cause: new TypeError() }),
    );
    const offlineState: SupervisorConnectionState = {
      ...backoff(networkFailure),
      network: "offline",
      phase: "offline",
    };
    expect(isLocalTailscaleBlockerState(offlineState, true)).toBe(false);
    expect(
      presentConnectionDiagnosis({
        hostLabel: "zoro-vps",
        state: offlineState,
        via: "direct",
        tailnetOnly: true,
        localTailscaleUnavailableReason: "not-running",
      })?.headline,
    ).toBe("This device is offline");

    const nonUnreachableFailures: ReadonlyArray<ConnectionAttemptError> = [
      new ConnectionBlockedError({ reason: "permission", detail: "Forbidden", httpStatus: 403 }),
      new ConnectionBlockedError({
        reason: "unsupported",
        detail: "Update host",
        serverUpdateRequired: true,
      }),
      new ConnectionTransientError({
        reason: "approval-pending",
        detail: "Approve this device",
        hop: "server",
        failureCause: "approval_pending",
      }),
      new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "Internal error",
        httpStatus: 500,
      }),
      new ConnectionBlockedError({ reason: "configuration", detail: "Bad URL" }),
    ];
    for (const failure of nonUnreachableFailures) {
      const state = backoff(failure);
      expect(isLocalTailscaleBlockerState(state, true)).toBe(false);
      const withProbe = presentConnectionDiagnosis({
        hostLabel: "zoro-vps",
        state,
        via: "direct",
        tailnetOnly: true,
        localTailscaleUnavailableReason: "not-running",
      });
      expect(withProbe?.headline).not.toContain("Tailscale");
      const withoutProbe = presentConnectionDiagnosis({
        hostLabel: "zoro-vps",
        state,
        via: "direct",
        tailnetOnly: true,
        localTailscaleUnavailableReason: null,
      });
      expect(withoutProbe?.steps).not.toContain("Check that Tailscale is running on this device.");
    }
  });
});
