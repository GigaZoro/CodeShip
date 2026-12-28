import { DESKTOP_VIEWER_METHOD, DesktopBrowserCommand } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as DesktopBrowserHost from "./DesktopBrowserHost.ts";

type Host = DesktopBrowserHost.DesktopBrowserHost["Service"];
type PageKey = DesktopBrowserHost.DesktopBrowserTabKey & { readonly attachment: number };

/** Builds one of the server's words as the contract has it, so that no test sends an outdated one. */
export const encodeCommand = Schema.encodeSync(Schema.fromJsonString(DesktopBrowserCommand));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** The page a host attached first, the only one in most tests. Each further one counts up. */
export const firstPage = (key: DesktopBrowserHost.DesktopBrowserTabKey): PageKey => ({
  ...key,
  attachment: 1,
});

/** Commands wait behind a focus emulation change; it settles within a macrotask. */
export const settle = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

/** Relays a CDP message to a page, as the server's client sends it. */
export const relay = (host: Host, page: PageKey, message: Readonly<Record<string, unknown>>) =>
  host.handleCommandLine(encodeCommand({ type: "cdp", ...page, message: encodeJson(message) }));

/** The session of the viewer that joins a page first. */
export const VIEWER_SESSION = "t3-preview-page-1";

/** A person's viewer joins a page, whose picture has yet to start; returns how it sends messages. */
export const joinViewer = Effect.fn("joinViewer")(function* (host: Host, page: PageKey) {
  const attach = { method: "Target.attachToTarget", params: { targetId: "GUEST" } };
  yield* relay(host, page, { id: 1, ...attach });
  // A client knows the session, and the relay too, only once that is answered.
  yield* settle;
  const send = (message: Readonly<Record<string, unknown>>) =>
    relay(host, page, { ...message, sessionId: VIEWER_SESSION });
  yield* send({ id: 2, method: DESKTOP_VIEWER_METHOD });
  return send;
});

/** Runs a script in a page, as the server does for itself and for an agent. */
export const runScript = (
  host: Host,
  page: PageKey,
  expression: string,
  sessionId = "t3-preview-page",
) =>
  relay(host, page, {
    id: 1,
    method: "Runtime.evaluate",
    params: { expression },
    sessionId,
  }).pipe(Effect.andThen(settle));

/** The server's word that an agent's step starts or ends. */
export const sayAgentStep = (host: Host, page: PageKey, active: boolean) =>
  host.handleCommandLine(encodeCommand({ type: "agentStep", ...page, active }));

/** An agent's step starts and sends the page its first script, or ends. */
export const agentStep = (host: Host, page: PageKey, active: boolean, expression = "0") =>
  sayAgentStep(host, page, active).pipe(
    Effect.andThen(active ? runScript(host, page, expression) : settle),
  );
