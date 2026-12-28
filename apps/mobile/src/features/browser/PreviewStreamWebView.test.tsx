import type { ReactNode, Ref } from "react";
import { act, useImperativeHandle } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, injected, page } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  injected: [] as string[],
  page: { post: (_message: unknown) => {} },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Pressable: Children,
  TextInput: () => null,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-webview", () => ({
  WebView: (props: {
    ref: Ref<{ injectJavaScript: (script: string) => void }>;
    onMessage: (event: { nativeEvent: { data: string } }) => void;
  }) => {
    useImperativeHandle(props.ref, () => ({
      injectJavaScript: (script) => void injected.push(script),
    }));
    page.post = (message) => props.onMessage({ nativeEvent: { data: JSON.stringify(message) } });
    return null;
  },
}));
vi.mock("@legendapp/list/react-native", () => ({ LegendList: () => null }));
vi.mock("expo-clipboard", () => ({}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: () => null }));
vi.mock("../../components/ui/Sheet", () => ({ Sheet: () => null }));
vi.mock("../../components/PdfPreview", () => ({ PdfPreview: () => null }));
vi.mock("../../lib/attachmentDownload", () => ({ downloadAndShareAttachment: vi.fn() }));
vi.mock("../../lib/foreground-handoff", () => ({ beginForegroundHandoff: vi.fn() }));
vi.mock("../../state/preview", () => {
  const access = { httpBase: "https://preview.test", wsBase: "wss://preview.test" };
  return { usePreviewStreamAccess: () => ({ access, refresh: vi.fn(), retryAfter: vi.fn() }) };
});

import { EnvironmentId } from "@t3tools/contracts";
import { PreviewStreamWebView } from "./PreviewStreamWebView";

it("gives a press begun on one request to no other that takes its place", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const sendsFiles = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find(({ textContent }) => textContent === label)!;
  const post = (message: object) => act(() => page.post(message));
  const ask = (id: string | null) =>
    post({
      type: "control",
      canOperate: true,
      controller: "you",
      generation: 1,
      dialog: id === null ? null : { id, type: "confirm", message: "Delete?", defaultValue: "" },
    });
  const chooseFiles = (chooser: string) =>
    post({
      type: "fileChooser",
      chooser: { multiple: false, accept: "", uploadUrl: chooser, credentials: false },
    });

  try {
    act(() =>
      root.render(
        <PreviewStreamWebView
          environmentId={EnvironmentId.make("env-1")}
          threadId="thread-1"
          tabId="tab-1"
          interactive
          background="#000"
        />,
      ),
    );
    ask("first");
    const pressed = button("Accept");
    ask("second");
    injected.length = 0;
    // A native button that goes away ends its press, as a detached one here does.
    act(() => pressed.click());
    expect(injected).toEqual([]);
    act(() => button("Accept").click());
    expect(injected).toEqual([expect.stringContaining('"dialogId":"second"')]);

    ask(null);
    chooseFiles("https://preview.test/first");
    const cancelled = button("Cancel");
    chooseFiles("https://preview.test/second");
    act(() => cancelled.click());
    expect(sendsFiles).not.toHaveBeenCalled();
    act(() => button("Cancel").click());
    expect(sendsFiles.mock.calls.map(([url]) => url)).toEqual(["https://preview.test/second"]);
  } finally {
    act(() => root.unmount());
    container.remove();
    sendsFiles.mockRestore();
  }
});
