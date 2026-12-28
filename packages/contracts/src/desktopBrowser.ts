import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

const TabKey = {
  threadId: TrimmedNonEmptyString,
  tabId: TrimmedNonEmptyString,
};

/**
 * One page the desktop attached for a tab, which another can replace. Whatever is meant for a page
 * names it, so that nothing for an earlier one reaches the page there now.
 */
const PageKey = { ...TabKey, attachment: Schema.Int };

export const DesktopBrowserEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("attached"), ...PageKey }),
  /** Its `<webview>` went away: closed, crashed, swapped, or devtools took the debugger. */
  Schema.Struct({ type: Schema.Literal("detached"), ...TabKey }),
  Schema.Struct({ type: Schema.Literal("cdp"), ...TabKey, message: Schema.String }),
  /**
   * The tab's page failed to load. The desktop starts a tab's first load before
   * the server connects, so the server cannot always observe the failure itself.
   */
  Schema.Struct({
    type: Schema.Literal("loadFailed"),
    ...TabKey,
    url: Schema.String,
    code: Schema.Int,
    description: Schema.String,
  }),
  /** Its `<webview>` started or stopped being on screen in a desktop window. */
  Schema.Struct({ type: Schema.Literal("shown"), ...TabKey, shown: Schema.Boolean }),
  /**
   * Whether the window asks a person about a dialog of the page's, which the agent may then neither
   * answer nor close the tab of. It holds while the tab is detached too: devtools leave the box open.
   */
  Schema.Struct({
    type: Schema.Literal("personAnswers"),
    ...TabKey,
    active: Schema.Boolean,
  }),
  /** The page follows whom the `acted` with this id named. */
  Schema.Struct({ type: Schema.Literal("heard"), ...TabKey, id: Schema.Int }),
  /** No window can show the awaited tab, so the server runs it headless. */
  Schema.Struct({ type: Schema.Literal("declined"), ...TabKey }),
]);
export type DesktopBrowserEvent = typeof DesktopBrowserEvent.Type;

/** What the desktop adds to the `Page.javascriptDialogOpening` it relays. */
export interface DesktopDialogOpening {
  /** Names this one dialog, so that an answer meant for it can reach no later one. */
  readonly dialogId: string;
}

/** The server's `Page.handleJavaScriptDialog`, which the desktop alone lets through or refuses. */
export interface DesktopDialogAnswer extends DesktopDialogOpening {
  readonly accept: boolean;
  readonly promptText?: string;
  /** Whether a person at a viewer answers, rather than the agent. */
  readonly viewer: boolean;
}

/**
 * What a viewer's own CDP session sends the desktop first: whatever it sends is a person's, while
 * every other session is the agent's or the server's own.
 */
export const DESKTOP_VIEWER_METHOD = "T3.viewer";

/**
 * How long the server waits for a desktop tab to attach. The desktop keeps its window rendering
 * meanwhile, and a renderer still loading after a restart needs the margin. The desktop also ends
 * its hold after this long, so an `awaiting: false` lost with its pipe cannot keep the hold.
 */
export const DESKTOP_BROWSER_ATTACH_WAIT_MS = 60_000;

export const DesktopBrowserCommand = Schema.Union([
  Schema.Struct({ type: Schema.Literal("cdp"), ...PageKey, message: Schema.String }),
  Schema.Struct({ type: Schema.Literal("release"), ...PageKey }),
  Schema.Struct({
    type: Schema.Literal("pointer"),
    ...PageKey,
    phase: Schema.Literals(["move", "click"]),
    x: Schema.Finite,
    y: Schema.Finite,
  }),
  /** Whether an agent turn runs on the thread, so the tabs it uses stay focused between steps. */
  Schema.Struct({
    type: Schema.Literal("turn"),
    threadId: TrimmedNonEmptyString,
    active: Schema.Boolean,
  }),
  /** Whether the server waits for this tab to attach, so the desktop keeps its window rendering. */
  Schema.Struct({ type: Schema.Literal("awaiting"), ...TabKey, active: Schema.Boolean }),
  /**
   * Whether an agent's step that can change the page runs. The relayed commands do not say: the
   * server reads the page's title and size with the same ones, whoever uses the page. The page
   * follows the agent from the first command of the step it gets, even after the step ended: the
   * server can still refuse a step before it sends one.
   */
  Schema.Struct({ type: Schema.Literal("agentStep"), ...PageKey, active: Schema.Boolean }),
  /**
   * Whose the next thing on the page is. Comes before what the relayed commands do not show, such
   * as another size, or show without saying whose it is, such as a viewer's navigation. The desktop
   * answers `heard`, as the window can hear of the next thing over another connection.
   */
  Schema.Struct({
    type: Schema.Literal("acted"),
    ...PageKey,
    by: Schema.Literals(["agent", "viewer"]),
    id: Schema.Int,
  }),
]);
export type DesktopBrowserCommand = typeof DesktopBrowserCommand.Type;
