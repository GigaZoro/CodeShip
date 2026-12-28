// @effect-diagnostics nodeBuiltinImport:off -- guards Node's own sockets, outside any Effect runtime.
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

const refused: Array<string> = [];

const thisMachine = new NodeNet.BlockList();
thisMachine.addSubnet("127.0.0.0", 8, "ipv4");
thisMachine.addAddress("0.0.0.0", "ipv4");
thisMachine.addAddress("::1", "ipv6");
thisMachine.addAddress("::", "ipv6");
for (const { address, family } of Object.values(NodeOS.networkInterfaces()).flatMap(
  (addresses) => addresses ?? [],
)) {
  thisMachine.addAddress(address, family === "IPv6" ? "ipv6" : "ipv4");
}

const isThisMachine = (host: string): boolean => {
  const family = NodeNet.isIP(host);
  if (family !== 0) return thisMachine.check(host, family === 6 ? "ipv6" : "ipv4");
  const name = host.toLowerCase().replace(/\.$/, "");
  return name === "localhost" || name.endsWith(".localhost");
};

/** The host and port a `Socket.connect` call names, or null for a pipe or a socket file. */
const targetOf = (args: ReadonlyArray<unknown>): { host: string; port: string } | null => {
  // `net.connect` hands the socket one array: its options, then its callback.
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  if (typeof first === "object" && first !== null) {
    const { host, path, port } = first as { host?: string; path?: string; port?: unknown };
    return path ? null : { host: host || "localhost", port: String(port) };
  }
  if (Number.isNaN(Number(first))) return null;
  return { host: (typeof second === "string" && second) || "localhost", port: String(first) };
};

/** The addresses outside this machine that were asked for since the last call. */
export const takeRefusedConnections = (): ReadonlyArray<string> => refused.splice(0);

/**
 * Refuses every connection of this process that leaves the machine. A test that forgets to replace a
 * network probe or an HTTP client otherwise passes until the network is slow or gone.
 */
export const refuseOutsideConnections = (): void => {
  const connect = NodeNet.Socket.prototype.connect;
  NodeNet.Socket.prototype.connect = function (this: NodeNet.Socket, ...args: Array<unknown>) {
    const target = targetOf(args);
    if (target === null || isThisMachine(target.host)) {
      return Reflect.apply(connect, this, args) as NodeNet.Socket;
    }
    const address = `${target.host}:${target.port}`;
    refused.push(address);
    return this.destroy(new Error(`Server tests cannot reach ${address}.`));
  } as typeof connect;
};
