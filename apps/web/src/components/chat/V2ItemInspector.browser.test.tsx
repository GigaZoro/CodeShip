import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  type OrchestrationV2GetTurnItemResult,
  type OrchestrationV2ProjectedTurnItem,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";
import type { TurnItemSource } from "./timelineRowContext";
import { V2ItemInspector } from "./V2ItemInspector";

type DetailResult = AsyncResult.AsyncResult<OrchestrationV2GetTurnItemResult, unknown>;

const now = DateTime.makeUnsafe("2026-11-30T00:00:00Z");
const threadId = ThreadId.make("thread-1");
const itemId = TurnItemId.make("edit-1");
const diffStr = "@@ -1,2 +1,2 @@\n keep\n-const before = 1;\n+const after = 2;\n";

const editItem = {
  id: itemId,
  threadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed" as const,
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  type: "file_change" as const,
  fileName: "src/value.ts",
  additions: 1,
  deletions: 1,
};

const wireRow: OrchestrationV2ProjectedTurnItem = {
  position: 0,
  visibility: "local",
  sourceThreadId: threadId,
  sourceItemId: itemId,
  item: { ...editItem, diffPreviewRows: 4 },
};

function editSource(withholdsFileDiffs: boolean) {
  const detailAtom = Atom.make<DetailResult>(AsyncResult.initial(true));
  const detail = vi.fn(() => detailAtom);
  const source: TurnItemSource = {
    detail,
    withholdsFileDiffs,
    commandOutput: () => {
      throw new Error("An edit has no command output");
    },
  };
  return { detailAtom, detail, source };
}

function renderInspector(source: TurnItemSource) {
  return render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <V2ItemInspector
        projectedItem={wireRow}
        environmentId={EnvironmentId.make("environment-1")}
        source={source}
      />
      <div data-testid="next-row">next</div>
    </RegistryContext.Provider>,
  );
}

describe("V2ItemInspector edit preview", () => {
  it("shows a successful edit's first hunk in the height it reserved before the diff arrived", async () => {
    const { detailAtom, detail, source } = editSource(false);
    await using screen = await renderInspector(source);
    const nextRow = screen.getByTestId("next-row").element();
    await expect.element(screen.getByText("Loading diff…")).toBeVisible();
    const reservedTop = nextRow.getBoundingClientRect().top;

    await act(() =>
      appAtomRegistry.set(detailAtom, AsyncResult.success({ item: { ...editItem, diffStr } })),
    );

    const preview = screen.container.querySelector("[data-diff-preview]")!;
    await vi.waitFor(() => expect(preview.textContent).toContain("const after = 2;"));
    expect(preview.childElementCount).toBe(4);
    expect(nextRow.getBoundingClientRect().top).toBeCloseTo(reservedTop, 0);
    for (const line of preview.children) {
      (line as HTMLElement).style.lineHeight = "2";
    }
    expect(preview.scrollHeight).toBeLessThanOrEqual(preview.clientHeight);
    expect(detail).toHaveBeenCalledWith({
      threadId,
      itemId,
      revision: DateTime.formatIso(now),
    });
  });

  it("neither fetches nor reserves a preview where the detail withholds diffs", async () => {
    const { detail, source } = editSource(true);
    await using screen = await renderInspector(source);

    await expect.element(screen.getByText("src/value.ts")).toBeVisible();
    expect(screen.container.querySelector("[data-diff-preview]")).toBeNull();
    expect(detail).not.toHaveBeenCalled();
  });
});

it("renders a marked preview of oversized nested tool arguments", async () => {
  const { source } = editSource(false);
  const input = { nested: { value: "x".repeat(5 * 1024 * 1024) } };
  await using screen = await render(
    <V2ItemInspector
      environmentId={EnvironmentId.make("environment-1")}
      source={source}
      projectedItem={{
        ...wireRow,
        item: { ...editItem, type: "dynamic_tool", toolName: "report", input },
      }}
    />,
  );
  const text = screen.container.textContent ?? "";
  expect(text.length).toBeLessThan(32 * 1024);
  expect(text).toContain("nested");
  expect(text).toContain("…");
});
