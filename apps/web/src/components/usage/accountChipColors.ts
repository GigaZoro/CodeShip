export function accountChipColors(hue: number) {
  // Keep both colors in sRGB across the entire hue wheel so their contrast survives gamut mapping.
  return {
    backgroundColor: `oklch(0.86 0.055 ${hue})`,
    color: `oklch(0.36 0.055 ${hue})`,
  };
}
