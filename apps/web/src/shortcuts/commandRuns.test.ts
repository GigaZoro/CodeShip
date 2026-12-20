// @effect-diagnostics nodeBuiltinImport:off - scans the app's source files on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";

import { reportCommandRun, reportShortcutRun, subscribeCommandRuns } from "./commandRuns";

const SRC = NodePath.join(import.meta.dirname, "..");
const REPORTS_RUN = /\breport(?:Shortcut|Command)Run\(/;
const RESOLVES = /\b(?:resolve(?:Chat)?ShortcutCommand|matchesCommandShortcut)\(/;

/** `isSidebarToggleShortcut` and the other matchers keybindings.ts builds on a resolver. */
function commandMatchers(): string[] {
  const source = NodeFS.readFileSync(NodePath.join(SRC, "keybindings.ts"), "utf8");
  return [...source.matchAll(/^export function (is\w+Shortcut)\([\s\S]*?^}$/gm)].flatMap(
    ([body, name]) => (name !== undefined && RESOLVES.test(body) ? [name] : []),
  );
}

const RESOLVES_SHORTCUT = new RegExp(
  `\\b(?:resolve(?:Chat)?ShortcutCommand|${commandMatchers().join("|")})\\(`,
);

/** Files that resolve a shortcut without running a command the counters should see. */
const NOT_COUNTED: Readonly<Record<string, string>> = {
  "keybindings.ts": "defines the resolvers",
  "composer-logic.ts": "picks how Enter sends a typed message; sends are not commands",
  "components/usage/usageShortcuts.ts": "resolver only; UsagePage reports what it runs",
  "components/diffs/diffPanelShortcuts.ts": "resolver only; DiffPanel reports what it runs",
  "components/ProjectPinButton.tsx": "matches the pin key for a highlighted list row",
  "components/settings/AddEnvironmentDialog.tsx": "a jump key picks a listed SSH host",
  "components/ThreadTerminalDrawer.tsx": "lets app chords pass the terminal to their handlers",
  "components/ComposerPromptEditorTiptap.tsx": "lets thread navigation chords pass the editor",
  "lib/terminalCloseShortcut.ts": "stops the window closing; the dispatcher runs terminal.close",
};

function sourceFiles(dir: string): string[] {
  return NodeFS.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe("command runs", () => {
  it("counts a key press once however many handlers report it, and skips held-key repeats", () => {
    const runs = vi.fn();
    const unsubscribe = subscribeCommandRuns(runs);
    const keyDown = (repeat: boolean) => ({ key: "b", repeat }) as KeyboardEvent;
    const press = keyDown(false);

    reportShortcutRun(press, "sidebar.toggle");
    reportShortcutRun({ nativeEvent: press }, "sidebar.toggle");
    reportShortcutRun(keyDown(true), "sidebar.toggle");
    reportCommandRun("go:threads", "menu");
    unsubscribe();
    reportCommandRun("chat.new", "palette");

    expect(runs.mock.calls).toEqual([
      ["sidebar.toggle", "keybinding"],
      ["go:threads", "menu"],
    ]);
  });

  it("finds the command matchers keybindings.ts defines", () => {
    expect(commandMatchers()).toEqual(
      expect.arrayContaining(["isSidebarToggleShortcut", "isOpenFavoriteEditorShortcut"]),
    );
  });

  it("every keyboard handler that runs a command reports it", () => {
    const files = sourceFiles(SRC).map((path) => ({
      file: NodePath.relative(SRC, path).split(NodePath.sep).join("/"),
      source: NodeFS.readFileSync(path, "utf8"),
    }));
    const resolving = files.filter(({ source }) => RESOLVES_SHORTCUT.test(source));
    const unreported = resolving
      .filter(({ file, source }) => !REPORTS_RUN.test(source) && NOT_COUNTED[file] === undefined)
      .map(({ file }) => file);
    const stale = Object.keys(NOT_COUNTED).filter(
      (file) => !resolving.some((entry) => entry.file === file),
    );

    expect({ unreported, stale }).toEqual({ unreported: [], stale: [] });
  });
});
