import { afterAll, afterEach } from "vite-plus/test";

import { SERVICE_LAUNCHER_CONTEXT_ENV } from "../cloud/serviceProtocol.ts";
import { refuseOutsideConnections, takeRefusedConnections } from "./localNetworkOnly.ts";
import { TEST_MACHINE_SEATS } from "./machineSeats.ts";

// Agents inside a managed T3 service inherit its home and launcher context; CI has neither.
for (const name of ["T3CODE_HOME", "T3_BOOT_SERVICE_UNIT", SERVICE_LAUNCHER_CONTEXT_ENV]) {
  delete process.env[name];
}

// A test that replaces the config provider passes TEST_MACHINE_SEATS itself.
process.env.T3CODE_MACHINE_IMPLEMENTATION_SLOTS = TEST_MACHINE_SEATS;

// A live run (packages/shared/src/testing/providerEnv.ts) keeps the network and its proxy.
if (process.env.T3CODE_TEST_KEEP_PROVIDER_ENV !== "1") {
  // Through a proxy on this machine a request for the internet would look local.
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"]) {
    delete process.env[name];
    delete process.env[name.toLowerCase()];
  }
  refuseOutsideConnections();
  // The code under test may take a refused connection for "offline" and go on, so the test fails here.
  const failOnRefused = () => {
    const addresses = takeRefusedConnections();
    if (addresses.length === 0) return;
    throw new Error(
      `A server test tried to reach ${[...new Set(addresses)].join(", ")}. Give the code under` +
        " test its own answer instead, for example a NetworkProbe or an HttpClient layer.",
    );
  };
  afterEach(failOnRefused);
  // What a hook or a fiber opened after the last test.
  afterAll(failOnRefused);
}
