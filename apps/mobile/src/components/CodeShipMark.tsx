import { BRAND_MARK_CUTS, BRAND_MARK_GRID } from "@t3tools/shared/brandMark";
import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function CodeShipMark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg
      accessibilityLabel={"T3.CodeShip"}
      height={props.height}
      width={props.height}
      viewBox={`0 0 ${BRAND_MARK_GRID} ${BRAND_MARK_GRID}`}
    >
      <ThemedPath
        d={BRAND_MARK_CUTS.standard}
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
