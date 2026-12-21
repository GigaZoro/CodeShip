import { useAtomValue } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionDiagnosis,
  connectionDiagnosisText,
  connectionRoutes,
  hasRelayRoute,
  isTailnetOnlyEntry,
  presentConnectionDiagnosis,
} from "@t3tools/client-runtime/connection";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { ChevronRightIcon } from "lucide-react";

import { APP_VERSION } from "~/branding";
import { environmentCatalog } from "~/connection/catalog";
import { useLocalTailscaleUnavailableReason } from "~/state/desktopNetworkAccess";
import { type EnvironmentPresentation, useRelayEnvironmentDiscovery } from "~/state/environments";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useNowSecond } from "../../hooks/useNowSecond";
import { cn } from "../../lib/utils";
import { msg, t } from "~/i18n";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";

/**
 * What failed on the way to an environment, or null while it is connected, off,
 * or has not failed. Reads the supervisor state itself so callers that only need
 * the headline do not re-render on every attempt.
 */
export function useConnectionDiagnosis(environment: EnvironmentPresentation) {
  const environmentId = environment.environmentId;
  const phase = environment.connection.phase;
  const needsDiagnosis =
    environment.entry.enabled && phase !== "connected" && phase !== "unsupported";
  const routes = connectionRoutes(environment.entry);
  const relayOnly = routes.length === 1 && hasRelayRoute(environment.entry);
  const tailnetOnly = isTailnetOnlyEntry(environment.entry);
  const tailscaleBlocked = needsDiagnosis && environment.isTailscaleBlocked === true;
  const hostLabel = environment.label;
  const serverVersion = environment.serverConfig?.environment.serverVersion;

  const state = AsyncResult.getOrElse(
    useAtomValue(environmentCatalog.stateAtom(environmentId)),
    () => AVAILABLE_CONNECTION_STATE,
  );
  const relayStatus = useRelayEnvironmentDiscovery().environments.get(environmentId)?.status;
  const localTailscaleUnavailableReason = useLocalTailscaleUnavailableReason(tailscaleBlocked);
  const diagnosis = needsDiagnosis
    ? presentConnectionDiagnosis({
        hostLabel,
        state,
        via: relayOnly ? "relay" : "direct",
        tailnetOnly,
        localTailscaleUnavailableReason,
        // With a direct route as well, the relay's health says nothing about the route in use.
        relayStatus: relayOnly ? Option.getOrNull(relayStatus ?? Option.none()) : null,
        clientVersion: APP_VERSION,
        serverVersion,
      })
    : null;
  return { diagnosis, state, relayOnly };
}

/** The failure headline alone, for banners outside Settings. */
export function ConnectionDiagnosisHeadline({
  environment,
}: {
  readonly environment: EnvironmentPresentation;
}) {
  return useConnectionDiagnosis(environment).diagnosis?.headline ?? null;
}

const HOP_MARK = { ok: "✓", failed: "✕", unchecked: "–" } as const;
const HOP_NOTE = { ok: "", failed: msg("Failed"), unchecked: msg("Not checked") } as const;

/** Ticks once per second, and only while a retry is scheduled, so the list around it does not re-render. */
function RetryCountdown({ retryAt }: { readonly retryAt: number }) {
  return useDeadlinePassed(retryAt) ? t("retrying") : <RetryCountdownTicker retryAt={retryAt} />;
}

function RetryCountdownTicker({ retryAt }: { readonly retryAt: number }) {
  const seconds = Math.ceil((retryAt - useNowSecond()) / 1_000);
  return <>{seconds > 0 ? t("retrying in {seconds}s", { seconds }) : t("retrying")}</>;
}

/** What pairing again with an environment does from here, and whether it is under way. */
export interface PairAgainAction {
  readonly pairing: boolean;
  readonly onPairAgain: () => void;
}

/**
 * The collapsed failure: the full headline, then the retry state and a Details toggle. `pairAgain`
 * is set only when this device lost the key its sign-in depends on, where retrying cannot help.
 */
export function ConnectionDiagnosisSummary({
  diagnosis,
  retryAt,
  attempt,
  expanded,
  onToggle,
  pairAgain = null,
}: {
  readonly diagnosis: ConnectionDiagnosis;
  readonly retryAt: number | null;
  readonly attempt: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly pairAgain?: PairAgainAction | null;
}) {
  return (
    <div className="text-xs">
      <p className="text-destructive-foreground">{diagnosis.headline}</p>
      <p className="flex flex-wrap items-center gap-1 text-muted-foreground">
        {retryAt !== null ? <RetryCountdown retryAt={retryAt} /> : null}
        {retryAt !== null && attempt > 0 ? <span aria-hidden>·</span> : null}
        {attempt > 0 ? <span>{t("attempt {attempt}", { attempt })}</span> : null}
        {retryAt !== null || attempt > 0 ? <span aria-hidden>·</span> : null}
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onToggle}
          className="inline-flex items-center gap-0.5 rounded-sm outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {t("Details")}
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3 transition-transform duration-150 motion-reduce:transition-none",
              expanded && "rotate-90",
            )}
          />
        </button>
      </p>
      {pairAgain ? (
        <div className="mt-1.5">
          <Button
            type="button"
            size="xs"
            disabled={pairAgain.pairing}
            onClick={pairAgain.onPairAgain}
          >
            {pairAgain.pairing ? t("Pairing…") : t("Pair again")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** Hops in order, what to try, the facts, and the actions. */
export function ConnectionDiagnosisPanel({
  hostLabel,
  diagnosis,
  onRetry,
  onAddRoute,
}: {
  readonly hostLabel: string;
  readonly diagnosis: ConnectionDiagnosis;
  readonly onRetry: () => void;
  readonly onAddRoute: (() => void) | null;
}) {
  const { copyToClipboard } = useCopyToClipboard({
    target: {
      target: "connection diagnostics",
      unavailableMessage: msg("Clipboard API is unavailable while copying connection diagnostics."),
      failureMessage: msg("Failed to copy connection diagnostics to the clipboard."),
    },
    onError: (error) =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t("Could not copy diagnostics"),
          description: error.message,
        }),
      ),
  });
  return (
    <div className="mt-2 grid gap-3 border-t border-border/50 pt-2 text-xs">
      <ol className="grid gap-0.5">
        {diagnosis.hops.map((hop) => (
          <li
            key={hop.hop}
            className={cn(
              "flex gap-2",
              hop.result === "failed" ? "text-destructive-foreground" : "text-muted-foreground",
            )}
          >
            <span aria-hidden className="w-3 text-center">
              {HOP_MARK[hop.result]}
            </span>
            <span className={cn(hop.result === "ok" && "text-foreground")}>{hop.label}</span>
            <span>{t(HOP_NOTE[hop.result])}</span>
          </li>
        ))}
      </ol>
      <div>
        <p className="font-medium text-foreground">{t("What to try")}</p>
        <ol className="list-decimal pl-4 text-muted-foreground">
          {diagnosis.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        {diagnosis.moreInfoUrl ? (
          <a
            href={diagnosis.moreInfoUrl}
            target="_blank"
            rel="noreferrer"
            className="text-muted-foreground underline underline-offset-2 hover:text-foreground"
          >
            {t("More info")}
          </a>
        ) : null}
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 font-mono text-muted-foreground">
        {diagnosis.facts.map(([label, value]) => (
          <div key={label} className="contents">
            <dt>{label}</dt>
            <dd className="break-all text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="xs" variant="outline" onClick={onRetry}>
          {t("Retry now")}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => {
            const text = connectionDiagnosisText(hostLabel, diagnosis);
            copyToClipboard(text, undefined);
          }}
        >
          {t("Copy diagnostics")}
        </Button>
        {onAddRoute ? (
          <Button type="button" size="xs" variant="outline" onClick={onAddRoute}>
            {t("Add direct route")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
