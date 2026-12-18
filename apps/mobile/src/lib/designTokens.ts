import { Platform } from "react-native";

export const MOBILE_SHAPE = {
  group: { ios: 24, android: 28 },
  toast: 26,
  glass: 32,
} as const;

export const MOBILE_MOTION = {
  adjust: 120,
  enter: 200,
  exit: 150,
} as const;

/** Apple's 44pt and Material's 48dp; global.css gives --spacing-touch (size-touch, min-h-touch) the same values. */
export const MIN_TOUCH_TARGET = { ios: 44, android: 48 } as const;

export const MOBILE_MIN_TOUCH_TARGET =
  Platform.OS === "android" ? MIN_TOUCH_TARGET.android : MIN_TOUCH_TARGET.ios;

/** Grows a smaller control's touch area to the minimum target on every side. */
export function minimumTouchSlop(size: number): number {
  return Math.max(0, (MOBILE_MIN_TOUCH_TARGET - size) / 2);
}
