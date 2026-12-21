import { msg, t } from "~/i18n";
import type {
  ServerProvider,
  ServerProviderVersionAdvisory,
  ServerProviderCompatibilityAdvisory,
} from "@t3tools/contracts";

export const PROVIDER_STATUS_STYLES = {
  disabled: {
    dot: "bg-muted-foreground/50",
  },
  error: {
    dot: "bg-destructive",
  },
  neutral: {
    dot: "bg-muted-foreground",
  },
  ready: {
    dot: "bg-success",
  },
  warning: {
    dot: "bg-warning",
  },
} as const;

export type ProviderStatusKey = keyof typeof PROVIDER_STATUS_STYLES;

// Antigravity's local health check verifies installation, not Google sign-in.
// API-key and Agent Platform warnings still need attention.
function isAntigravitySignInUnchecked(provider: ServerProvider): boolean {
  return (
    provider.driver === "antigravity" &&
    provider.installed &&
    provider.status === "warning" &&
    provider.auth.status === "unknown" &&
    (provider.auth.type === undefined ||
      provider.auth.type === "oauth-personal" ||
      provider.auth.type === "oauth-business")
  );
}

export interface ProviderStatus {
  readonly key: ProviderStatusKey;
  readonly headline: string;
  readonly detail: string | null;
}

function providerAuthLabel(
  auth: Pick<ServerProvider["auth"], "label" | "type">,
): string | undefined {
  if (auth.type === "customEndpoint") return t("Custom API endpoint");
  return auth.label ?? auth.type;
}

/** Sign-in is the problem to report once a provider is enabled, reachable and installed. */
export function isProviderSignedOut(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.status !== "disabled" &&
    provider.availability !== "unavailable" &&
    provider.installed &&
    provider.auth.status === "unauthenticated"
  );
}

/**
 * The one reading of a provider's state. Settings, the model picker and the thread notice render
 * it, so a provider never reads as ready in one place and as needing attention in another.
 */
export function deriveProviderStatus(provider: ServerProvider | undefined): ProviderStatus {
  if (!provider) {
    return {
      key: "warning",
      headline: t("Checking provider status"),
      detail: t("Waiting for the server to report installation and authentication details."),
    };
  }
  // Unavailable snapshots set `enabled: false` by contract, so check availability before disabled.
  if (provider.availability === "unavailable") {
    return {
      key: "error",
      headline: t("Unavailable"),
      detail: provider.unavailableReason ?? provider.message ?? null,
    };
  }
  if (!provider.enabled || provider.status === "disabled") {
    return {
      key: "disabled",
      headline: t("Disabled"),
      detail:
        provider.message ??
        t("This provider is installed but disabled for new sessions in T3.CodeShip."),
    };
  }
  const problem = provider.status === "error" ? "error" : "warning";
  if (!provider.installed) {
    return {
      key: problem,
      headline: t("Not found"),
      detail: provider.message ?? t("CLI not detected on PATH."),
    };
  }
  if (isProviderSignedOut(provider)) {
    const authLabel = providerAuthLabel(provider.auth);
    return {
      key: problem,
      headline: authLabel
        ? t("Not authenticated · {authLabel}", { authLabel })
        : t("Not authenticated"),
      detail: provider.message ?? null,
    };
  }
  if (isAntigravitySignInUnchecked(provider)) {
    return {
      key: "neutral",
      headline: t("Installed · Sign-in not checked"),
      detail: provider.message ?? null,
    };
  }
  if (provider.status === "warning") {
    return {
      key: "warning",
      headline: t("Needs attention"),
      detail:
        provider.message ??
        t("The provider is installed, but the server could not fully verify it."),
    };
  }
  if (provider.status === "error") {
    return {
      key: "error",
      headline: t("Unavailable"),
      detail: provider.message ?? t("The provider failed its startup checks."),
    };
  }
  if (provider.auth.status === "authenticated") {
    const authLabel = providerAuthLabel(provider.auth);
    return {
      key: "ready",
      headline: authLabel ? t("Authenticated · {authLabel}", { authLabel }) : t("Authenticated"),
      detail: provider.message ?? null,
    };
  }
  return { key: "ready", headline: t("Available"), detail: provider.message ?? null };
}

export function getProviderVersionLabel(version: string | null | undefined) {
  if (!version) return null;
  const antigravity = /^agy_acp_server_(\d{4})(\d{2})(\d{2})_\d+(?:_(\w+))?$/.exec(version);
  if (antigravity) {
    const [, year, month, day, candidate] = antigravity;
    return `${year}-${month}-${day}${candidate ? ` ${candidate}` : ""}`;
  }
  return /^\d/.test(version) ? `v${version}` : version;
}

const COMPATIBILITY_TITLES = {
  graceful: msg("Limited support"),
  unsupported: msg("Unsupported version"),
  broken: msg("Known broken version"),
} as const;

export function getProviderVersionAdvisoryPresentation(
  advisory: ServerProviderVersionAdvisory | undefined,
  compatibility?: ServerProviderCompatibilityAdvisory | undefined,
  showCompatibility = true,
): {
  readonly title: string;
  readonly detail: string;
  readonly updateCommand: string | null;
  readonly emphasis: "normal" | "strong";
  readonly targetVersion: string | null;
} | null {
  const latestIsIncompatible =
    compatibility?.latestVersionStatus === "broken" ||
    compatibility?.latestVersionStatus === "unsupported";
  if (
    showCompatibility &&
    compatibility &&
    (compatibility.status === "graceful" ||
      compatibility.status === "unsupported" ||
      compatibility.status === "broken")
  ) {
    const targetVersion = compatibility.recommendedVersion;
    const recommendation = getProviderVersionLabel(targetVersion) ?? compatibility.recommendedRange;
    // Latest package versions cannot be updated into recommendations requiring another package.
    const isAlreadyLatest = advisory?.status === "current";
    return {
      title: t(COMPATIBILITY_TITLES[compatibility.status]),
      detail:
        compatibility.message ??
        (recommendation
          ? t("Use {recommendation} for full support.", { recommendation })
          : t("Update for full support.")),
      updateCommand:
        targetVersion || latestIsIncompatible || isAlreadyLatest
          ? null
          : (advisory?.updateCommand ?? null),
      emphasis: compatibility.status === "graceful" ? "normal" : "strong",
      targetVersion,
    };
  }
  if (
    !advisory ||
    advisory.status === "current" ||
    advisory.status === "unknown" ||
    latestIsIncompatible
  ) {
    return null;
  }

  const version = advisory.latestVersion;
  const versionLabel = getProviderVersionLabel(version);

  return {
    title: t("Update available"),
    detail:
      advisory.message ??
      (versionLabel
        ? t("Update available: install {version}.", { version: versionLabel })
        : t("Update available: install the latest provider version.")),
    updateCommand: advisory.updateCommand,
    emphasis: "normal" as const,
    targetVersion: null,
  };
}

// npm can install a launcher without its platform package; the launcher then reports this.
const MISSING_PLATFORM_PACKAGE = "Missing optional dependency";

export function getProviderReinstallCommand(provider: ServerProvider | undefined) {
  const advisory = provider?.versionAdvisory;
  if (
    !provider?.installed ||
    provider.status !== "error" ||
    provider.version ||
    !provider.message?.includes(MISSING_PLATFORM_PACKAGE) ||
    provider.compatibilityAdvisory?.latestVersionStatus === "broken" ||
    provider.compatibilityAdvisory?.latestVersionStatus === "unsupported" ||
    advisory?.canUpdate !== true ||
    !advisory.updateCommand
  ) {
    return null;
  }
  return advisory.updateCommand;
}
