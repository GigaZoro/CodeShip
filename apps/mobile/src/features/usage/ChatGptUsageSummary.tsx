import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { CHATGPT_USAGE_URL, collectExternalUsageLinks } from "@t3tools/shared/usageLimits";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { environmentPresentations } from "../../state/presentation";
import { t } from "../../lib/i18n";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";

export function ChatGptUsageSummary({
  selectedEnvironmentIds,
  disabled = false,
}: {
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  disabled?: boolean;
}) {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const selected =
    selectedEnvironmentIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedEnvironmentIds.has(id)));
  const usage = collectExternalUsageLinks(selected).find((link) => link.url === CHATGPT_USAGE_URL);
  if (!usage) return null;
  return (
    <View className="gap-1">
      <View className="flex-row items-center justify-between gap-3">
        <View className="flex-row items-center gap-2">
          <ProviderIcon provider="codex" size={16} />
          <Text className="text-sm text-foreground">{t("ChatGPT shared usage")}</Text>
        </View>
        <Pressable
          accessibilityRole="link"
          accessibilityState={{ disabled }}
          disabled={disabled}
          className="min-h-touch justify-center"
          onPress={() => void tryOpenExternalUrl(usage.url)}
        >
          <Text className="text-sm font-t3-medium text-primary">{t("Manage usage")}</Text>
        </Pressable>
      </View>
      <Text className="text-xs text-foreground-muted">
        {t("{accounts}. Open ChatGPT with the account you connected.", {
          accounts: usage.accounts.map((account) => account.names.join(" / ")).join(", "),
        })}
      </Text>
    </View>
  );
}
