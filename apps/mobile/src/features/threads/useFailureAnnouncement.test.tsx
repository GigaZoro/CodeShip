import { act } from "react";
import { createRoot } from "react-dom/client";
import { AccessibilityInfo } from "react-native";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { useFailureAnnouncement } from "./useFailureAnnouncement";

vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibilityWithOptions: vi.fn() },
}));

function Row(props: { message: string | undefined }) {
  useFailureAnnouncement(props.message);
  return null;
}

const announce = vi.mocked(AccessibilityInfo.announceForAccessibilityWithOptions);
afterEach(() => announce.mockClear());

function mount(message: string | undefined) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Row message={message} />));
  return {
    rerender: (next: string | undefined) => act(() => root.render(<Row message={next} />)),
    [Symbol.dispose]: () => act(() => root.unmount()),
  };
}

it("announces a call that fails while its row is on screen", () => {
  using row = mount(undefined);
  row.rerender("vp test, FAIL src/a.test.ts > adds");
  expect(announce).toHaveBeenCalledExactlyOnceWith("vp test, FAIL src/a.test.ts > adds", {
    queue: true,
  });
});

it("stays silent when an already failed call scrolls into view", () => {
  using row = mount("vp test, FAIL src/a.test.ts > adds");
  row.rerender("vp test, FAIL src/a.test.ts > adds");
  expect(announce).not.toHaveBeenCalled();
});
