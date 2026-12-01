import {
  offersLinkedEnvironments,
  reviewsSettlementRequests,
  settlementRequestDetails,
} from "@t3tools/client-runtime/link-request";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import { useFocusEffect } from "@react-navigation/native";
import { AuthAccessReadScope, type EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useCallback, useContext, useState } from "react";
import { AccessibilityInfo, AppState, View } from "react-native";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useAtomCommand } from "../../state/use-atom-command";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useEnvironmentServerConfig } from "../../state/entities";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "../settings/components/SettingsSection";
import { t, tn } from "../../lib/i18n";

export function SettlementRequestsSection({
  environmentId,
  label,
}: {
  environmentId: EnvironmentId;
  label: string;
}) {
  const config = useEnvironmentServerConfig(environmentId);
  const allowed = useAtomValue(peerLinkEnvironment.decideSettlement.permissionAtom(environmentId));
  const supported = allowed && reviewsSettlementRequests(config);
  const requests = useEnvironmentQuery(
    supported ? peerLinkEnvironment.settlements({ environmentId, input: {} }) : null,
  );
  const decide = useAtomCommand(peerLinkEnvironment.decideSettlement);
  const [answering, setAnswering] = useState<string | null>(null);
  if (!supported) return null;
  const answer = async (
    request: { readonly requestId: string; readonly title: string },
    decision: "approve" | "deny",
  ) => {
    setAnswering(request.requestId);
    const result = await decide({
      environmentId,
      input: { requestId: request.requestId, decision },
    }).finally(() => {
      setAnswering(null);
    });
    if (result._tag === "Success") {
      AccessibilityInfo.announceForAccessibility(
        decision === "approve"
          ? t("Settled {title}", { title: request.title })
          : t("Denied settling {title}", { title: request.title }),
      );
    } else if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        t("Could not answer settlement request"),
        String(squashAtomCommandFailure(result)),
      );
      requests.refresh();
    }
  };
  return (
    <SettingsSection title={t("Settlement requests · {name}", { name: label })}>
      <View className="p-4">
        <Button label={t("Refresh")} onPress={requests.refresh} />
      </View>
      {requests.error ? (
        <Text>{t("Could not load settlement requests")}</Text>
      ) : !requests.data ? (
        <Text>{t("Loading…")}</Text>
      ) : requests.data.length === 0 ? (
        <Text>{t("No pending settlement requests")}</Text>
      ) : (
        requests.data.map((request) => (
          <View key={request.requestId} className="gap-2 p-4">
            <Text>{t("Settle {title}", { title: request.title })}</Text>
            <Text>
              {t("Requested by {caller}", { caller: settlementRequestDetails(request).caller })}
            </Text>
            <Text selectable>{settlementRequestDetails(request).action}</Text>
            <View className="flex-row gap-4">
              <Button
                label={t("Approve once")}
                accessibilityLabel={t("Approve settling {title} once", { title: request.title })}
                tone="primary"
                loading={answering === request.requestId}
                disabled={answering !== null}
                onPress={() => void answer(request, "approve")}
              />
              <Button
                label={t("Deny")}
                accessibilityLabel={t("Deny settling {title}", { title: request.title })}
                disabled={answering !== null}
                onPress={() => void answer(request, "deny")}
              />
            </View>
          </View>
        ))
      )}
    </SettingsSection>
  );
}

export function LinkedEnvironmentsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const config = useEnvironmentServerConfig(props.environmentId);
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const supported = canRead && offersLinkedEnvironments(config);
  const listAtom = supported
    ? peerLinkEnvironment.list({ environmentId: props.environmentId, input: {} })
    : null;
  const links = useEnvironmentQuery(listAtom);
  const registry = useContext(RegistryContext);
  // Links change outside this client, and the shared list only revalidates when built, so
  // showing the screen and bringing the app back ask again.
  useFocusEffect(
    useCallback(() => {
      if (listAtom === null) return;
      const askAgain = () => {
        if (!registry.get(listAtom).waiting) registry.refresh(listAtom);
      };
      askAgain();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") askAgain();
      });
      return () => subscription.remove();
    }, [listAtom, registry]),
  );
  const [nowMs, setNowMs] = useState(Date.now);
  const hasLinks = supported && (links.data?.links.length ?? 0) > 0;
  useFocusEffect(
    useCallback(() => {
      if (!hasLinks) return;
      const updateNow = () => setNowMs(Date.now());
      updateNow();
      const timer = setInterval(updateNow, 60_000);
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") updateNow();
      });
      return () => {
        clearInterval(timer);
        subscription.remove();
      };
    }, [hasLinks]),
  );
  if (!supported || links.error || !links.data || links.data.links.length === 0) return null;
  const now = DateTime.makeUnsafe(nowMs);
  return (
    <View className="mt-5 gap-3">
      <SettingsSection title={t("Linked from {name}", { name: props.environmentLabel })}>
        {links.data.links.map((link) => {
          const health = peerLinkHealth(link, now);
          const status =
            health.kind === "expired"
              ? t("Expired. Link it again with a new pairing code.")
              : health.kind === "unreachable"
                ? (health.detail ?? t("Not answering right now."))
                : health.kind === "failing"
                  ? health.detail
                  : health.expiresInDays !== null
                    ? tn(health.expiresInDays, "Expires in {count} day", "Expires in {count} days")
                    : t("Reachable");
          return (
            <View key={link.environmentId} className="gap-0.5 p-4">
              <Text className="text-base font-t3-bold text-foreground">{link.label}</Text>
              <Text
                className={
                  health.kind === "reachable" && health.expiresInDays === null
                    ? "text-xs text-foreground-muted"
                    : "text-xs text-danger-foreground"
                }
                numberOfLines={2}
              >
                {status}
              </Text>
              {link.versionWarning === undefined ? null : (
                <Text className="text-xs text-warning-foreground">{link.versionWarning}</Text>
              )}
            </View>
          );
        })}
      </SettingsSection>
    </View>
  );
}
