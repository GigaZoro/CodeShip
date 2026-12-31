import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { canOpenTcp } from "../cloud/ConnectReachability.ts";

// Any of these answering means the internet is back. The providers' own hosts, so a captive
// portal or a LAN-only link does not count.
const PROBE_HOSTS = ["api.anthropic.com", "chatgpt.com"];

/** Where a probe connects: the HTTPS proxy when one is set, since providers go through it. */
export function probeTargets(
  env: Readonly<Record<string, string | undefined>>,
  hosts: ReadonlyArray<string> = PROBE_HOSTS,
): ReadonlyArray<{ readonly host: string; readonly port: number }> {
  const proxy = env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy;
  if (proxy !== undefined && URL.canParse(proxy)) {
    const url = new URL(proxy);
    if (url.hostname !== "") {
      return [
        { host: url.hostname, port: Number(url.port) || (url.protocol === "https:" ? 443 : 80) },
      ];
    }
  }
  return (hosts.length > 0 ? hosts : PROBE_HOSTS).map((host) => ({ host, port: 443 }));
}

const canReachTargets = (
  hosts?: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv = process.env,
) =>
  Effect.forEach(probeTargets(environment, hosts), ({ host, port }) => canOpenTcp(host, port), {
    concurrency: "unbounded",
  }).pipe(Effect.map((reached) => reached.some(Boolean)));

/** Whether the internet answers now. Tests replace it. */
export class NetworkProbe extends Context.Reference<Effect.Effect<boolean>>(
  "t3/orchestration-v2/NetworkProbe",
  { defaultValue: () => canReachTargets() },
) {}

/**
 * Whether a driver's declared control-plane hosts answer now. `environment` is that of the process
 * that connects, whose proxy can differ from this server's. Tests replace it.
 */
export class DriverNetworkProbe extends Context.Reference<
  (hosts: ReadonlyArray<string>, environment: NodeJS.ProcessEnv) => Effect.Effect<boolean>
>("t3/orchestration-v2/DriverNetworkProbe", { defaultValue: () => canReachTargets }) {}
