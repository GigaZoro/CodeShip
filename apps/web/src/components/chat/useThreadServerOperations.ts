import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthPreviewOperateScope,
  AuthTerminalOperateScope,
  type DiscoveredLocalServer,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";

import {
  resolveExternalServerUrl,
  tunnelsEnvironmentLoopback,
} from "~/browser/browserTargetResolver";
import { t } from "~/i18n";
import { readLocalApi } from "~/localApi";
import { useThreadDiscoveredPorts } from "~/portDiscoveryState";
import { useEnvironment } from "~/state/environments";
import {
  canForwardPorts,
  findPortForward,
  forwardedUrl,
  forwardPort,
  stopPortForward,
  useForwardLocality,
  usePortForwards,
} from "~/state/portForwards";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { openDiscoveredPort } from "../preview/openDiscoveredPort";
import { stackedThreadToast, toastManager } from "../ui/toast";

export function useThreadServerOperations(threadRef: ScopedThreadRef | null) {
  const environmentId = threadRef?.environmentId ?? null;
  const servers = useThreadDiscoveredPorts({
    environmentId,
    threadId: threadRef?.threadId ?? null,
  });
  const canOpen = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const canStopPermission = useAtomValue(
    previewEnvironment.stopLocalServer.permissionAtom(environmentId),
  );
  const environment = useEnvironment(environmentId);
  const supportsStop = environment?.serverConfig?.environment.capabilities.localServerStop === true;
  const canStop = canStopPermission && supportsStop;
  const forwards = usePortForwards();
  const forwardable =
    useEnvironmentScope(environmentId, AuthTerminalOperateScope) &&
    environment?.connection.phase === "connected" &&
    canForwardPorts(environment);
  const locality = useForwardLocality(forwardable && environmentId !== null ? environmentId : null);
  const canForward = locality === "remote";
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const stopLocalServer = useAtomCommand(previewEnvironment.stopLocalServer, {
    label: "thread server stop",
  });

  const reportFailure = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, t) ?? String(error),
        data: { source: "user-action", ...(threadRef ? { threadRef } : {}) },
      }),
    );
  };

  const openInPreview = async (server: DiscoveredLocalServer) => {
    if (threadRef === null) return;
    const result = await openDiscoveredPort({ threadRef, port: server, openPreview });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(t("Unable to open preview"), squashAtomCommandFailure(result));
    }
  };

  const openInBrowser = async (server: DiscoveredLocalServer) => {
    if (environmentId === null) return;
    // This machine's browser reaches another environment's loopback only through a forward.
    // Starting a forward runs the probe; only a confirmed local environment opens directly.
    const forwarding = forwardable && locality !== "local";
    const url = forwarding
      ? await forwardPort(environmentId, server.port).then(
          (forward) => forwardedUrl(forward, server.url),
          (error: unknown) => {
            reportFailure(t("Could not forward port {port}", { port: server.port }), error);
            return null;
          },
        )
      : resolveExternalServerUrl(environmentId, server.url);
    if (url === null) return;
    // Without a forward, a remote environment's localhost would open this machine's instead.
    if (
      !forwarding &&
      locality !== "local" &&
      tunnelsEnvironmentLoopback(environment?.entry.target) &&
      isLoopbackHost(new URL(url).hostname)
    ) {
      reportFailure(
        t("Unable to open in browser"),
        new Error(
          t(
            "localhost:{port} runs on another machine, and port forwarding isn't available for it right now.",
            { port: server.port },
          ),
        ),
      );
      return;
    }
    await readLocalApi()
      ?.shell.openExternal(url)
      .catch((error: unknown) => reportFailure(t("Unable to open in browser"), error));
  };

  const toggleForward = async (server: DiscoveredLocalServer, forwarded: boolean) => {
    if (environmentId === null) return;
    await (
      forwarded
        ? stopPortForward(environmentId, server.port)
        : forwardPort(environmentId, server.port)
    ).catch((error: unknown) =>
      reportFailure(t("Could not forward port {port}", { port: server.port }), error),
    );
  };

  const stopServer = async (server: DiscoveredLocalServer) => {
    if (environmentId === null || server.pid === null) return;
    const result = await stopLocalServer({
      environmentId,
      input: { pid: server.pid, port: server.port },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(t("Could not stop server"), squashAtomCommandFailure(result));
    }
  };

  const findForward = (port: number) =>
    environmentId === null ? undefined : findPortForward(forwards, environmentId, port);

  return {
    servers,
    canOpen,
    canStop,
    canForward,
    findForward,
    openInPreview,
    openInBrowser,
    toggleForward,
    stopServer,
  };
}
