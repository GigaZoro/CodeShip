import { parse, stringify, type TomlTable, type TomlValue } from "smol-toml";

export const isTomlTable = (value: TomlValue | undefined): value is TomlTable =>
  value !== undefined &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  !(value instanceof Date);

export const basicTomlString = (text: string) => JSON.stringify(text).replaceAll("\x7f", "\\u007f");

export function inlineToml(value: TomlValue): string {
  if (Array.isArray(value)) return `[${value.map(inlineToml).join(",")}]`;
  if (isTomlTable(value)) {
    return `{${Object.entries(value)
      .map(([key, entry]) => `${basicTomlString(key)}=${inlineToml(entry)}`)
      .join(",")}}`;
  }
  return stringify({ v: value }, { numbersAsFloat: true }).slice("v = ".length).trimEnd();
}

/** The value of a `-c key=value` override, or nothing for one Codex reads as plain text. */
export const parseOverrideValue = (raw: string): TomlValue | undefined => {
  try {
    return parse(`v = ${raw}`, { integersAsBigInt: true }).v;
  } catch {
    return undefined;
  }
};
