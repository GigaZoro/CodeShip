import { useAtomValue } from "@effect/atom-react";
import { machineAccent } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import { View } from "react-native";

import { environmentPresentations } from "../state/presentation";
import { AppText as Text } from "./ui/AppText";

/** A machine's initial on its own colour, apart from every other machine this client knows. */
export function MachineBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly size: number;
}) {
  const accent =
    useAtomValue(environmentPresentations.machineAccentsAtom).get(props.environmentId) ??
    machineAccent(props.environmentId, props.label);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        alignItems: "center",
        backgroundColor: accent.color,
        borderRadius: Math.round(props.size / 4),
        height: props.size,
        justifyContent: "center",
        // Two letters widen the badge into a pill instead of squeezing them.
        minWidth: props.size,
        paddingHorizontal: accent.initial.length > 1 ? Math.round(props.size / 8) : 0,
      }}
    >
      <Text
        allowFontScaling={false}
        className="font-t3-bold"
        style={{
          color: "#ffffff",
          fontSize: Math.round(props.size * 0.62),
          lineHeight: props.size,
        }}
      >
        {accent.initial}
      </Text>
    </View>
  );
}
