import { commandOutputParts } from "@t3tools/client-runtime/state/command-output";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { TERMINAL_PALETTES, terminalOutputSpans } from "@t3tools/shared/terminalOutput";
import type React from "react";
import { useMemo, useRef } from "react";
import { ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { t, tn } from "../../lib/i18n";

const FOLLOW_SLACK = 8;

export function useCommandOutputStreaming(environmentId: EnvironmentId): boolean {
  return (
    useServerConfigs().get(environmentId)?.environment.capabilities.commandOutputStreaming === true
  );
}

/** Mount only while useCommandOutputStreaming holds; unmount to stop subscriptions for collapsed rows or other threads. */
export function ThreadCommandOutput(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly themeAppearance: "light" | "dark";
}) {
  const { data, error } = useEnvironmentQuery(
    orchestrationEnvironment.v2.commandOutput({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, itemId: props.itemId },
    }),
  );
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const followRef = useRef(true);
  const text = data?.output.text ?? "";
  const parts = useMemo(
    () =>
      (data ? commandOutputParts(data) : []).map((part) =>
        part.kind === "omitted"
          ? part
          : {
              kind: "text" as const,
              spans: terminalOutputSpans(part.text, TERMINAL_PALETTES[props.themeAppearance]),
            },
      ),
    [data, props.themeAppearance],
  );
  if (text.length === 0) {
    const message = error
      ? t("Couldn't load output: {error}", { error: String(error) })
      : data === null
        ? t("Loading output…")
        : data.running
          ? null
          : data.removed
            ? t("Output is no longer available.")
            : t("No output.");
    return message === null ? null : (
      <Text className="pt-1.5 font-mono text-2xs leading-normal text-foreground-muted">
        {message}
      </Text>
    );
  }
  return (
    <View className="pt-1.5">
      <ScrollView
        ref={scrollRef}
        nestedScrollEnabled
        directionalLockEnabled
        showsVerticalScrollIndicator
        className="max-h-60"
        contentContainerStyle={{ paddingRight: 8 }}
        scrollEventThrottle={100}
        onScroll={(event) => {
          const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
          followRef.current =
            contentSize.height - contentOffset.y - layoutMeasurement.height <= FOLLOW_SLACK;
        }}
        onContentSizeChange={() => {
          if (followRef.current) scrollRef.current?.scrollToEnd({ animated: false });
        }}
      >
        {parts.map((part, partIndex) =>
          part.kind === "omitted" ? (
            // Parts are rebuilt from scratch on every update and never reorder.
            // oxlint-disable-next-line react/no-array-index-key
            <Text key={partIndex} className="py-0.5 text-3xs text-foreground-muted">
              {part.lines === null
                ? t("Earlier output not shown")
                : tn(part.lines, "{count} line not shown", "{count} lines not shown")}
            </Text>
          ) : (
            <Text
              // oxlint-disable-next-line react/no-array-index-key -- output parts are positional and rebuilt on each update
              key={partIndex}
              selectable
              className="font-mono text-2xs leading-normal text-foreground-muted"
            >
              {part.spans.map((span, index) =>
                span.style === null ? (
                  span.text
                ) : (
                  // oxlint-disable-next-line react/no-array-index-key -- output parts are positional and rebuilt on each update
                  <Text key={index} style={span.style}>
                    {span.text}
                  </Text>
                ),
              )}
            </Text>
          ),
        )}
      </ScrollView>
    </View>
  );
}
