import type { ProviderDriverKind } from "@t3tools/contracts";

import { t } from "~/i18n";

/** What turning on usage access lets T3.CodeShip read for this agent. Keep in step with its usage reader. */
export function UsageAccessReads({ driver }: { readonly driver: ProviderDriverKind }) {
  switch (driver) {
    case "claudeAgent":
      return t(
        "Reads its session history, and its sign-in to match limits to your account and ask Anthropic for your reset credits.",
      );
    case "grok":
      return t("Reads its session history, and its sign-in to ask xAI for your credits.");
    case "opencode":
      return t("Reads its usage database, and its Go key to ask OpenCode for your Go limits.");
    case "antigravity":
      return t("Reads its conversation history.");
    case "cursor":
      return t("Asks Cursor for your account's usage, using the API key you gave T3.CodeShip.");
    default:
      return t("Reads its session history.");
  }
}
