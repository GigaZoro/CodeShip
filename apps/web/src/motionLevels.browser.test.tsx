import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { emulateMotionPreference } from "../test/emulatedMedia";
import { render } from "../test/render";
import { WorkingSpark } from "./components/chat/WorkingSpark";
import { Skeleton } from "./components/ui/skeleton";
import { Spinner } from "./components/ui/spinner";

const CHAT_COUNT = 8;

function StreamingIndicators() {
  return (
    <div className="flex gap-2">
      <WorkingSpark />
      <Spinner size="sm" />
      <Skeleton className="h-2 w-8" />
      <span className="size-2 rounded-full bg-primary motion-safe:animate-status-pulse" />
    </div>
  );
}

/** Eight streaming chats: the route's chat in focus, side chats in the background, a sidebar outside both. */
function StreamingChats() {
  return (
    <div>
      <nav aria-label="Sidebar">
        {Array.from({ length: CHAT_COUNT }, (_, index) => (
          <StreamingIndicators key={index} />
        ))}
      </nav>
      {Array.from({ length: CHAT_COUNT }, (_, index) => (
        <section key={index} data-motion-scope={index === 0 ? "focus" : "background"}>
          <StreamingIndicators />
        </section>
      ))}
    </div>
  );
}

function setRootMotion(motion: string, indicators?: "paused" | "running") {
  const root = document.documentElement;
  root.dataset.motion = motion;
  if (indicators) root.dataset.indicators = indicators;
  else delete root.dataset.indicators;
  return {
    [Symbol.dispose]: () => {
      delete root.dataset.motion;
      delete root.dataset.indicators;
    },
  };
}

const runningLoops = () =>
  document
    .getAnimations()
    .filter(
      (animation) =>
        animation.playState === "running" && animation.effect?.getTiming().iterations === Infinity,
    );

const scopeOf = (animation: Animation) =>
  ((animation.effect as KeyframeEffect | null)?.target as HTMLElement | null)?.closest<HTMLElement>(
    "[data-motion-scope]",
  )?.dataset.motionScope ?? "outside";

describe("motion levels", () => {
  it.each([
    ["off", "no-preference"],
    ["expressive", "reduce"],
  ] as const)(
    "keeps preview and stash indicators still at %s with %s",
    async (motion, preference) => {
      await using _preference = await emulateMotionPreference(preference);
      using _motion = setRootMotion(motion);
      await using screen = await render(
        <div>
          <div className="preview-loading-progress" data-loading="true" />
          <div className="animate-stash-pulse-row" />
          <div className="animate-stash-pulse-row-alt" />
          <div className="animate-stash-pulse-count" />
        </div>,
      );
      const indicators = screen.container.firstElementChild!.children;
      expect(Array.from(indicators, (node) => getComputedStyle(node).animationName)).toEqual(
        Array(4).fill("none"),
      );
      expect(getComputedStyle(indicators[0]!).opacity).toBe("1");
    },
  );

  it("runs loops everywhere at Expressive", async () => {
    await using _preference = await emulateMotionPreference("no-preference");
    using _motion = setRootMotion("expressive");
    await using _screen = await render(<StreamingChats />);
    await expect
      .poll(() => new Set(runningLoops().map(scopeOf)))
      .toEqual(new Set(["focus", "background", "outside"]));
  });

  it("runs every focused-chat loop, and only those, at Calm", async () => {
    await using _preference = await emulateMotionPreference("no-preference");
    using _motion = setRootMotion("expressive");
    await using _screen = await render(<StreamingChats />);
    await expect.poll(() => runningLoops().map(scopeOf)).toContain("outside");
    const focusLoops = () =>
      runningLoops()
        .filter((animation) => scopeOf(animation) === "focus")
        .map((animation) => (animation as CSSAnimation).animationName)
        .toSorted();
    const expressiveFocus = focusLoops();

    document.documentElement.dataset.motion = "calm";

    await expect.poll(() => runningLoops().map(scopeOf)).not.toContain("outside");
    expect(new Set(runningLoops().map(scopeOf))).toEqual(new Set(["focus"]));
    expect(focusLoops()).toEqual(expressiveFocus);
  });

  it("stops expressive loops when the system requests reduced motion", async () => {
    await using _preference = await emulateMotionPreference("no-preference");
    using _motion = setRootMotion("expressive");
    await using _screen = await render(<StreamingChats />);
    await expect.poll(() => runningLoops().length).toBeGreaterThan(0);

    await using _reduced = await emulateMotionPreference("reduce");
    await expect.poll(runningLoops).toEqual([]);
  });

  it.each([
    ["off", undefined],
    ["expressive", "paused"],
    ["calm", "paused"],
  ] as const)("runs no loop at %s with indicators %s", async (motion, indicators) => {
    await using _preference = await emulateMotionPreference("no-preference");
    using _motion = setRootMotion(motion, indicators);
    await using screen = await render(<StreamingChats />);
    await expect.element(screen.getByRole("navigation", { name: "Sidebar" })).toBeVisible();
    // Visibility observers start loops a frame after mount; let them settle before asserting none run.
    await expect
      .poll(() => document.querySelectorAll('[style*="--visible-animation-state: running"]').length)
      .toBeGreaterThan(0);
    expect(runningLoops()).toEqual([]);
  });
});
