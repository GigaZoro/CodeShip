// @effect-diagnostics nodeBuiltinImport:off -- resets the proxy of Node's own HTTP clients.
import * as NodeHttp from "node:http";

import { GitTraceProbeTimeoutFloor } from "@t3tools/provider-core/server/threadGitTrace";
import { WindowsJobStartTimeout } from "@t3tools/shared/windowsJobSpawner";
import { ProcessLimitsApply } from "@t3tools/shared/processDeadline";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { afterAll, beforeEach } from "vite-plus/test";

import { SERVICE_LAUNCHER_CONTEXT_ENV } from "../cloud/serviceProtocol.ts";
import { silenceFileWatches, takeSilentWatches } from "./fileWatches.ts";
import { refuseOutsideConnections, takeRefusedConnections } from "./localNetworkOnly.ts";
import { TEST_MACHINE_SEATS } from "./machineSeats.ts";

// Agents inside a managed T3 service inherit its home and launcher context; CI has neither.
for (const name of ["T3CODE_HOME", "T3_BOOT_SERVICE_UNIT", SERVICE_LAUNCHER_CONTEXT_ENV]) {
  delete process.env[name];
}

// A test that replaces the config provider passes TEST_MACHINE_SEATS itself.
process.env.T3CODE_MACHINE_IMPLEMENTATION_SLOTS = TEST_MACHINE_SEATS;
// Opening a database records the commit of ~/.agents, which differs per developer and hour.
process.env.AGENT_CONFIG_SHA = "0".repeat(40);

silenceFileWatches();
beforeEach(({ signal }) => {
  takeSilentWatches();
  // Vitest aborts it when the test's time is up, and also when it stops the whole run.
  signal.addEventListener(
    "abort",
    () => {
      if (!/TimeoutError$/.test(signal.reason?.name)) return;
      const paths = takeSilentWatches();
      if (paths.length === 0) return;
      // @effect-diagnostics-next-line globalConsole:off -- runs outside any Effect runtime.
      console.error(
        `This test had ${[...new Set(paths)].join(", ")} watched. In server tests a file watch` +
          " reports nothing, so a wait for its report never ends. Report each change from the" +
          " test, for example with makeReportedChanges in src/testUtils/fileWatches.ts.",
      );
    },
    { once: true },
  );
});

const setDefault = <A>(reference: { defaultValue: () => A }, value: () => A) => {
  reference.defaultValue = value;
};
// On the real clock a busy machine, not the code, would decide which process runs past its limit.
// Only a `TestClock` has `adjust`.
setDefault(ProcessLimitsApply, () => Clock.clockWith((clock) => Effect.succeed("adjust" in clock)));
// No `TestClock` holds back the real worker that starts a job host, nor the probes of a Git trace, so
// their limits are lifted on that clock too. A test about such a limit provides its own.
setDefault(WindowsJobStartTimeout, () => Duration.infinity);
setDefault(GitTraceProbeTimeoutFloor, () => Duration.infinity);

// A live run (packages/shared/src/testing/providerEnv.ts) keeps the network and its proxy.
if (process.env.T3CODE_TEST_KEEP_PROVIDER_ENV !== "1") {
  // Through a proxy on this machine a request for the internet would look local.
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"]) {
    delete process.env[name];
    delete process.env[name.toLowerCase()];
  }
  // With NODE_USE_ENV_PROXY=1 Node's own clients took the proxy when the process started. Node has no
  // way to drop it, but an exception for every host does the same. @types/node lacks both members.
  const http = NodeHttp as typeof NodeHttp & {
    readonly globalAgent: { readonly options: { readonly proxyEnv?: unknown } };
    readonly setGlobalProxyFromEnv: (env: Readonly<Record<string, string>>) => void;
  };
  if (http.globalAgent.options.proxyEnv !== undefined) {
    const unused = "http://127.0.0.1";
    http.setGlobalProxyFromEnv({ HTTP_PROXY: unused, HTTPS_PROXY: unused, NO_PROXY: "*" });
  }
  refuseOutsideConnections();
  // The code under test may take a refused connection for "offline" and go on, so the test fails here.
  const failOnRefused = (opener: string) => {
    const addresses = takeRefusedConnections();
    if (addresses.length === 0) return;
    throw new Error(
      `${opener} tried to reach ${[...new Set(addresses)].join(", ")}. Give the code under` +
        " test its own answer instead, for example a NetworkProbe or an HttpClient layer.",
    );
  };
  beforeEach(({ onTestFinished }) => {
    // The first one registered runs last, after the test's own hooks and cleanup. The check below may
    // throw, and those still run.
    onTestFinished(() => failOnRefused("A server test"));
    failOnRefused("Something before this server test");
  });
  afterAll(() => failOnRefused("Something outside a server test"));
}
