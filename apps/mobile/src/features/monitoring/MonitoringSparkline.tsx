import {
  sparklineGeometry,
  type MonitoringFindingSparkline,
} from "@t3tools/client-runtime/monitoring";
import { View } from "react-native";
import Svg, { Circle, Line, Path } from "react-native-svg";

import { AppText as Text } from "../../components/ui/AppText";
import { t } from "../../lib/i18n";

const WIDTH = 92;
const HEIGHT = 22;

/**
 * Static react-native-svg sparkline of the rolling 7-day share of chats hit, by settle day.
 * Shows "Rare" under the minimum hit count and draws unmarked ticks on fix-chat dates.
 */
export function MonitoringSparkline({
  sparkline,
}: {
  readonly sparkline: MonitoringFindingSparkline;
}) {
  if (sparkline.rare) {
    return (
      <Text textRole="caption" className="text-foreground-muted">
        {t("Rare")}
      </Text>
    );
  }

  const geometry = sparklineGeometry(sparkline, WIDTH, HEIGHT);

  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={t("Share of chats hit, 7-day rolling, by day settled")}
      className="flex-row items-center gap-2 pt-0.5"
    >
      <Svg width={WIDTH} height={HEIGHT} viewBox={`0 0 ${WIDTH} ${HEIGHT}`}>
        <Line
          x1={2}
          y1={HEIGHT - 2}
          x2={WIDTH - 2}
          y2={HEIGHT - 2}
          stroke="#71717a"
          strokeOpacity={0.25}
          strokeWidth={1}
        />
        {geometry.ticks.map((tick) => (
          <Line
            key={tick.day}
            x1={tick.x}
            y1={1}
            x2={tick.x}
            y2={HEIGHT - 1}
            stroke="#71717a"
            strokeOpacity={0.55}
            strokeWidth={1}
            strokeDasharray="2 2"
          />
        ))}
        {geometry.paths.map((d) => (
          <Path
            key={d}
            d={d}
            fill="none"
            stroke="#3b82f6"
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}
        {geometry.singleDots.map((dot) => (
          <Circle key={`${dot.x}:${dot.y}`} cx={dot.x} cy={dot.y} r={1.5} fill="#3b82f6" />
        ))}
      </Svg>
      <Text textRole="caption" className="text-foreground-muted">
        {t("by day settled")}
      </Text>
    </View>
  );
}
