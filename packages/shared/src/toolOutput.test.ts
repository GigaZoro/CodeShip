import { describe, expect, it } from "vite-plus/test";

import {
  commandIndicatesFailure,
  compactDynamicToolOutput,
  compactT3McpToolOutput,
  countOutputLines,
  errorMessageSummary,
  failureSummaryLine,
  FAILURE_SUMMARY_MAX_LENGTH,
  MAX_TOOL_OUTPUT_IMAGES,
  mcpToolResultOutput,
  SEND_TO_USER_MAX_LENGTH,
  sentMessageFromToolItem,
  toolOutputImages,
  toolOutputIndicatesFailure,
  toolResultErrorText,
} from "./toolOutput.ts";

describe("compactDynamicToolOutput", () => {
  it("extracts IDs through the MCP result envelopes used by T3 summaries", () => {
    const metadata = { threadId: "thread-1", messageId: "message-1" };
    const json = JSON.stringify({ ...metadata, response: "Private response body" });
    for (const value of [
      { ...metadata, response: "Private response body" },
      { structuredContent: JSON.parse(json), content: "Ignored alternative body" },
      [{ type: "text", text: json }],
      { content: [{ text: { text: json } }], isError: false },
      json,
    ]) {
      expect(compactDynamicToolOutput(value)).toEqual(metadata);
    }
  });

  it("keeps a send_to_user message up to its limit, even in 3-byte characters", () => {
    const longest = "界".repeat(SEND_TO_USER_MAX_LENGTH);
    for (const sentMessage of ["Draft:\n\n> Hi Sam,", longest]) {
      const json = JSON.stringify({ sentMessage, message: "Shown to the user." });
      expect(compactDynamicToolOutput([{ type: "text", text: json }])).toEqual({ sentMessage });
    }
    expect(compactDynamicToolOutput({ sentMessage: `${longest}界` })).toBeUndefined();
    // OpenCode 2 Code Mode reports a script's nested send_to_user call as one `execute` item.
    const output = JSON.stringify({ sentMessage: "Draft", message: "Shown to the user." });
    expect(sentMessageFromToolItem({ toolName: "execute", output })).toBe("Draft");
    expect(compactT3McpToolOutput("t3-code.send_to_user", output)).toEqual({
      sentMessage: "Draft",
    });
    expect(
      compactT3McpToolOutput("t3-code.preview_recording_stop", {
        structuredContent: { id: "thread-rec-1", path: "/tmp/rec.webm" },
      }),
    ).toEqual({ id: "thread-rec-1" });
    expect(
      compactT3McpToolOutput("t3-code.preview_recording_stop", { isError: true, id: "ignored" }),
    ).toEqual({ isError: true });
    expect(compactT3McpToolOutput("other.send_to_user", output)).toBeUndefined();
  });

  it("keeps nested thread identity and scalar task IDs without result bodies", () => {
    const output = {
      thread: { threadId: "thread-1", messages: ["Private message"] },
      taskId: "task-1",
      scheduledTaskId: "scheduled-1",
      status: "failed",
      summary: "A child failed; the tool itself succeeded.",
      unlinked: [{ repository: "acme/app", state: "merged", numbers: [1] }],
      unlinkedCount: 1,
      linkedCount: 2,
    };
    expect(compactDynamicToolOutput(output)).toEqual({
      thread: { threadId: "thread-1" },
      taskId: "task-1",
      scheduledTaskId: "scheduled-1",
      linkedCount: 2,
      unlinkedCount: 1,
    });
    expect(output.thread.messages).toEqual(["Private message"]);
  });

  it("keeps explicit envelope failure while dropping error text and arbitrary output", () => {
    for (const failure of [
      { isError: true },
      { is_error: true },
      { _tag: "OrchestratorMcpFailure" },
      { error: { message: "Private error" } },
    ]) {
      expect(
        compactDynamicToolOutput({
          ...failure,
          structuredContent: { threadId: "thread-1", error: "Private details" },
        }),
      ).toEqual({ isError: true, threadId: "thread-1" });
    }
    expect(compactDynamicToolOutput("Private plain text")).toBeUndefined();
    expect(compactDynamicToolOutput({ result: { body: "Private result" } })).toBeUndefined();
  });

  it("uses the first result data but combines explicit failure flags across content blocks", () => {
    expect(
      compactDynamicToolOutput([
        { text: JSON.stringify({ threadId: "first" }) },
        { text: JSON.stringify({ threadId: "second", isError: true, error: "Private error" }) },
      ]),
    ).toEqual({ threadId: "first", isError: true });
    expect(
      compactDynamicToolOutput([{ text: "{}" }, { text: JSON.stringify({ threadId: "second" }) }]),
    ).toBeUndefined();
  });

  it("keeps complete thread creation batches and rollback markers without row bodies", () => {
    expect(
      compactDynamicToolOutput({
        threads: [
          { threadId: "created", status: "running", messages: ["Private message"] },
          { threadId: "reverted", status: "rolled_back", error: "Private error" },
          { status: "rolled_back" },
        ],
      }),
    ).toEqual({
      threads: [
        { threadId: "created" },
        { threadId: "reverted", status: "rolled_back" },
        { status: "rolled_back" },
      ],
    });
    expect(compactDynamicToolOutput({ threadId: "reverted", status: "rolled_back" })).toEqual({
      threadId: "reverted",
      status: "rolled_back",
    });
    expect(compactDynamicToolOutput({ threads: [] })).toEqual({ threads: [] });
  });

  it("omits incomplete or oversized creation evidence instead of returning a partial count", () => {
    for (const threads of [
      [{ threadId: "known" }, { title: "No confirmed ID" }],
      Array.from({ length: 101 }, (_, index) => ({ threadId: `thread-${index}` })),
      Array.from({ length: 100 }, (_, index) => ({ threadId: `${index}`.padEnd(256, "x") })),
      [{ threadId: "x".repeat(257) }],
    ]) {
      expect(
        compactDynamicToolOutput({
          threadId: "must-not-be-counted-as-one",
          status: "rolled_back",
          taskId: "task-1",
          threads,
        }),
      ).toEqual({ taskId: "task-1" });
    }
    const normalBatch = {
      threads: Array.from({ length: 100 }, (_, index) => ({
        threadId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      })),
    };
    expect(compactDynamicToolOutput(normalBatch)).toEqual(normalBatch);
    expect(
      new TextEncoder().encode(JSON.stringify(compactDynamicToolOutput(normalBatch))).byteLength,
    ).toBeLessThanOrEqual(8_192);
  });

  it("bounds parsing and envelope scanning while preserving an outer failure marker", () => {
    const oversizedJson = JSON.stringify({ threadId: "hidden", body: "😄".repeat(5_000) });
    for (const content of [
      "x".repeat(1_000_000),
      oversizedJson,
      Array.from({ length: 33 }, () => ({ text: JSON.stringify({ threadId: "hidden" }) })),
      { content: { content: { content: { content: { threadId: "too-deep" } } } } },
    ]) {
      expect(compactDynamicToolOutput({ isError: true, content })).toEqual({ isError: true });
    }
    expect(compactDynamicToolOutput({ threadId: "known", body: "x".repeat(1_000_000) })).toEqual({
      threadId: "known",
    });
  });

  it("keeps pull request summary outcomes without private details", () => {
    expect(
      compactDynamicToolOutput({
        number: 42,
        url: "https://github.com/acme/app/pull/42",
        created: false,
        state: "merged",
      }),
    ).toEqual({ created: false, state: "merged" });
    expect(
      compactDynamicToolOutput({
        guides: [
          { number: 1, outcome: "started", detail: null },
          { number: 2, outcome: "failed", detail: "Private error" },
        ],
        checks: [{ name: "external", rerun: false, detail: "Private refusal" }],
      }),
    ).toEqual({
      guides: [{ outcome: "started" }, { outcome: "failed" }],
      checks: [{ rerun: false }],
    });
    expect(
      compactDynamicToolOutput({
        state: "draft",
        guides: [{ outcome: "started" }, { outcome: "unknown" }],
        checks: [{ rerun: true }, { name: "missing-rerun" }],
      }),
    ).toBeUndefined();
  });
});

describe("toolOutputIndicatesFailure", () => {
  it("preserves the command failure phrases across shells without copying the output", () => {
    for (const text of [
      "FILE NOT FOUND",
      "No files found",
      "ENOENT",
      "No such file or directory",
      "CommandNotFoundException",
      "command not found",
      "Cannot find path 'a' because it does not exist",
      "The term 'example' is not recognized",
      "is not recognized as the name of a cmdlet",
      "A parameter cannot be found that matches parameter name",
      "<exited with exit code 2>",
      "Exited with exit code 1",
      "exit code: 127",
      "clean exit first, then ExIt CoDe: 3",
    ])
      expect(toolOutputIndicatesFailure(text)).toBe(true);
  });

  it("does not mark successful exit codes or incomplete failure phrases", () => {
    for (const text of [
      "Done",
      "exit code: 0",
      "Exited with exit code 0",
      "cannot find path",
      "is not recognized",
      "exit",
      "not found",
      "the path cannot be found",
    ]) {
      expect(toolOutputIndicatesFailure(text)).toBe(false);
    }
  });
});

describe("commandIndicatesFailure", () => {
  it.each([
    ["rg no matches (empty)", { input: 'rg -n "needle" src/', exitCode: 1, output: "" }],
    [
      "rg no matches (harness wrapper)",
      {
        input: 'rg -n "RepoConcurrencyAdmission" apps/',
        exitCode: 1,
        output: "Command exited with code 1.\n\nNo output from the command.",
      },
    ],
    ["grep no matches", { input: 'grep -rn "needle" src/', exitCode: 1, output: "" }],
    ["egrep no matches", { input: 'egrep "a|b" file.txt', exitCode: 1, output: "" }],
    ["fgrep no matches", { input: 'fgrep "literal" file.txt', exitCode: 1, output: "" }],
    ["git grep no matches", { input: 'git -C /repo grep -n "needle"', exitCode: 1, output: "" }],
    [
      "pipeline ending in grep",
      {
        input: "git ls-tree -r --name-only origin/main | grep -E 'foo|bar'",
        exitCode: 1,
        output: "",
      },
    ],
    ["cd followed by rg", { input: 'cd /repo && rg -n "needle" src/', exitCode: 1, output: "" }],
    ["shell-wrapped rg", { input: `/bin/bash -lc 'rg -n "needle" src/'`, exitCode: 1, output: "" }],
    [
      "Nix-path shell-wrapped rg",
      {
        input: `/run/current-system/sw/bin/zsh -lc 'rg -n "needle" src/'`,
        exitCode: 1,
        output: "",
      },
    ],
    [
      "wire-projected rg with no outputIndicatesFailure",
      { input: 'rg -n "needle" src/', exitCode: 1 },
    ],
  ])("treats clean search no-match exit 1 as non-failure: %s", (_name, command) => {
    expect(commandIndicatesFailure(command)).toBe(false);
  });

  it.each([
    ["non-search command exit 1", { input: "vp test run", exitCode: 1, output: "FAIL" }],
    [
      "rg exit 2 error",
      {
        input: 'rg "needle" /missing',
        exitCode: 2,
        output: "rg: /missing: No such file or directory",
      },
    ],
    [
      "rg exit 1 with stderr error",
      { input: 'rg "[bad" src/', exitCode: 1, output: "rg: regex parse error" },
    ],
    [
      "rg exit 1 with wire outputIndicatesFailure",
      { input: 'rg "needle" src/', exitCode: 1, outputIndicatesFailure: true },
    ],
    [
      "cd failure before rg",
      {
        input: 'cd /missing && rg "needle" src/',
        exitCode: 1,
        output: "zsh: cd: no such file or directory: /missing",
      },
    ],
    [
      "search followed by non-search command",
      { input: 'rg "needle" src/ && vp test run', exitCode: 1, output: "" },
    ],
    [
      "arbitrary command && search",
      { input: 'test -f missing && rg "needle" src/', exitCode: 1, output: "" },
    ],
    [
      "multi-statement script ending in rg",
      { input: 'false; rg "needle" src/', exitCode: 1, output: "" },
    ],
  ])("still treats real failures as failed: %s", (_name, command) => {
    expect(commandIndicatesFailure(command)).toBe(true);
  });

  it("trusts exit code 0 over failure text", () => {
    expect(
      commandIndicatesFailure({
        input: 'rg "ENOENT" logs/',
        exitCode: 0,
        output: "logs/app.log:1: ENOENT: no such file",
        outputIndicatesFailure: true,
      }),
    ).toBe(false);
  });
});

describe("failureSummaryLine", () => {
  it("picks the first line that reads as an error", () => {
    const output =
      "> vp test\nrunning 12 tests\nsrc/a.ts(3,1): error TS2322: Type 'string' is not assignable\nFound 1 error\n";
    expect(failureSummaryLine(output)).toBe(
      "src/a.ts(3,1): error TS2322: Type 'string' is not assignable",
    );
  });

  it("falls back to the last non-blank line when no line reads as an error", () => {
    expect(failureSummaryLine("building\nstep 2 of 3\n\n  exit status 2  \n\n")).toBe(
      "exit status 2",
    );
  });

  it("skips a tally of zero failures", () => {
    expect(
      failureSummaryLine("Found 0 errors\n2 passed, 0 failed\nnpm ERR! missing script: lint\n"),
    ).toBe("npm ERR! missing script: lint");
  });

  it("removes terminal escapes and collapses whitespace", () => {
    expect(failureSummaryLine("\u001b[31mError:\u001b[0m   cannot\tread  config\r\n")).toBe(
      "Error: cannot read config",
    );
  });

  it("bounds a long line with an ellipsis", () => {
    const summary = failureSummaryLine(`Error: ${"x".repeat(500)}`)!;
    expect(summary).toHaveLength(FAILURE_SUMMARY_MAX_LENGTH);
    expect(summary.endsWith("…")).toBe(true);
  });

  it("does not split a surrogate pair at the bound", () => {
    const summary = failureSummaryLine(`Error: ${"a".repeat(151)}😀😀😀`)!;
    expect(summary.length).toBeLessThanOrEqual(FAILURE_SUMMARY_MAX_LENGTH);
    expect(summary).not.toMatch(/[\uD800-\uDBFF]…$/u);
  });

  it("finds an error line past the start of long output", () => {
    const output = `${"compiling module\n".repeat(5_000)}error[E0308]: mismatched types\n${"note: see above\n".repeat(10)}`;
    expect(failureSummaryLine(output)).toBe("error[E0308]: mismatched types");
  });

  it("falls back to the last line of long output", () => {
    expect(failureSummaryLine(`${"step\n".repeat(20_000)}exit status 2\n`)).toBe("exit status 2");
  });

  it.each([undefined, "", "  \n\t\n"])("returns undefined for blank output %j", (output) => {
    expect(failureSummaryLine(output)).toBeUndefined();
  });
});

describe("errorMessageSummary", () => {
  it("keeps an error message's first line, not the trace under it", () => {
    expect(
      errorMessageSummary("\n  Provider exited: code 3\n    at run (a.ts:1)\nerror cause"),
    ).toBe("Provider exited: code 3");
  });

  it("reads the text a failed MCP result carries", () => {
    const output = {
      isError: true,
      content: [{ type: "image" }, { type: "text", text: "Denied" }],
    };
    expect(errorMessageSummary(toolResultErrorText(output))).toBe("Denied");
  });

  it("reads a nested error message", () => {
    expect(toolResultErrorText({ error: { message: "rate limited" } })).toBe("rate limited");
  });

  it("reads the error inside a serialized JSON result", () => {
    const output = {
      isError: true,
      content: [
        { type: "text", text: JSON.stringify({ data: { id: 7 }, error: "quota exceeded" }) },
      ],
    };
    expect(errorMessageSummary(toolResultErrorText(output))).toBe("quota exceeded");
  });

  it("keeps a text result that only looks like JSON", () => {
    expect(toolResultErrorText("[warn] disk almost full")).toBe("[warn] disk almost full");
  });

  it("never returns a serialized result body that carries no error", () => {
    const output = {
      isError: true,
      content: [
        { type: "text", text: JSON.stringify({ records: [{ name: "Private customer" }] }) },
        { type: "text", text: "Permission denied" },
      ],
    };
    expect(toolResultErrorText(output)).toBe("Permission denied");
  });

  it("reads the diagnostic after a terminal tool's status preamble", () => {
    const output = { output: "Process exited with code 1\nCommand output:\nPermission denied\n" };
    expect(errorMessageSummary(toolResultErrorText(output))).toBe("Permission denied");
  });
});

describe("countOutputLines", () => {
  it.each([
    ["", 0],
    ["  \n\n", 0],
    ["one", 1],
    ["one\n", 1],
    ["one\r\ntwo\r\n", 2],
    ["one\n\nthree\n\n", 3],
  ])("counts %j as %i lines", (text, lines) => {
    expect(countOutputLines(text)).toBe(lines);
  });
});

describe("toolOutputImages", () => {
  const mcpImage = { type: "image", data: "AAAA", mimeType: "image/png" };
  const claudeImage = {
    type: "image",
    source: { type: "base64", media_type: "image/JPEG", data: "BBBB" },
  };
  const text = { type: "text", text: "{}" };

  it("finds images in each place providers store them, in order", () => {
    expect(toolOutputImages({ content: [text, claudeImage, mcpImage] })).toEqual([
      { mimeType: "image/jpeg", data: "BBBB" },
      { mimeType: "image/png", data: "AAAA" },
    ]);
    expect(toolOutputImages([mcpImage])).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    expect(toolOutputImages(mcpImage)).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    const structuredContent = { screenshot: { mimeType: "image/png", width: 728, height: 354 } };
    const content = [text, mcpImage];
    const output = mcpToolResultOutput({ content, structuredContent });
    expect(toolOutputImages(output)).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    expect(output).toEqual({ content, structuredContent });
    expect(mcpToolResultOutput({ content: [text], structuredContent })).toBe(structuredContent);
    expect(mcpToolResultOutput({ content })).toBe(content);
    expect(mcpToolResultOutput({ content: [text], structuredContent: {} })).toEqual([text]);
    expect(mcpToolResultOutput({ content: [text], structuredContent: [] })).toEqual([text]);
  });

  it("skips types the server must not serve inline", () => {
    expect(
      toolOutputImages([
        { ...mcpImage, mimeType: "image/svg+xml" },
        { ...mcpImage, mimeType: "text/html" },
        { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
      ]),
    ).toEqual([]);
  });

  it("stops after the first few images", () => {
    const images = toolOutputImages(Array.from({ length: 10_000 }, () => mcpImage));
    expect(images).toHaveLength(MAX_TOOL_OUTPUT_IMAGES);
  });
});
