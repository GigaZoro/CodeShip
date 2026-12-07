import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { NEEDS_YOU_LINK_PATH } from "./lib/appLinking";

// `Stack.tsx` needs the native runtime, so its links are read from the source.
const source = NodeFS.readFileSync(NodePath.join(__dirname, "Stack.tsx"), "utf8");
const { getStateFromPath } = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
)("@react-navigation/core") as {
  readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
};

const threadPrefix = /const THREAD_LINKING_PREFIX = "([^"]+)"/.exec(source)![1]!;

function screenLinks() {
  const screens: Record<string, { path: string; alias: string[] }> = {};
  let screen = "";
  for (const [, name, linking] of source.matchAll(
    /(\w+): createNativeStackScreen\(|\blinking: (\{(?:[^{}]|\{[^{}]*\})*\}|`[^`]*`|"[^"]*")/g,
  )) {
    if (name) {
      screen = name;
      continue;
    }
    const [path, ...alias] = Array.from(
      linking!
        .replaceAll("${THREAD_LINKING_PREFIX}", threadPrefix)
        .replaceAll("NEEDS_YOU_LINK_PATH", `"${NEEDS_YOU_LINK_PATH}"`)
        .matchAll(/["`]([^"`]*)["`]/g),
      (match) => match[1]!,
    );
    screens[screen] = { path: path!, alias };
  }
  return screens;
}

it("gives every link one screen, since React Navigation opens no link at all when two share one", () => {
  const screens = screenLinks();
  expect(Object.keys(screens)).toHaveLength(source.match(/\blinking: /g)!.length);

  const opens = (path: string) =>
    getStateFromPath(path, { initialRouteName: "Home", screens })?.routes.at(-1)?.name;
  expect(opens("connections/new")).toBe("ConnectionsNew");
  expect(opens("archive")).toBe("Archive");
  expect(opens("settings/archive")).toBe("SettingsArchive");
});
