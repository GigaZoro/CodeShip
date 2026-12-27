import { NodeId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  MAX_TOOL_OUTPUT_IMAGES,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { turnItemDetailResult } from "./WireProjection.ts";
import { stringifyJsonSafe } from "./TurnItemPayloadColumns.ts";
import { stripUnservedToolOutputImageBytes } from "./toolOutputImageBytes.ts";

const PNG_BYTES = 3_000;
const PNG_BASE64 = Buffer.alloc(PNG_BYTES, 7).toString("base64");
const PADDED_BASE64 = Buffer.alloc(PNG_BYTES + 1, 9).toString("base64");

const now = DateTime.makeUnsafe("2026-10-06T00:00:00.000Z");

const itemBase = {
  id: TurnItemId.make("turn-item:tool"),
  threadId: ThreadId.make("thread:tool"),
  runId: null,
  nodeId: NodeId.make("node:tool"),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
} as const;

function toolItem(
  output: unknown,
  toolName = "Read",
): Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }> {
  return {
    ...itemBase,
    type: "dynamic_tool",
    toolName,
    input: { file_path: "/tmp/shot.png" },
    output,
  };
}

function outputOf(item: OrchestrationV2TurnItem): unknown {
  return item.type === "dynamic_tool" ? item.output : undefined;
}

describe("stripUnservedToolOutputImageBytes", () => {
  it("replaces the base64 of Claude's structured Read result with its measured size", () => {
    const item = toolItem({
      type: "image",
      file: {
        base64: PNG_BASE64,
        type: "image/png",
        originalSize: PNG_BYTES,
        dimensions: { originalWidth: 180, originalHeight: 180 },
      },
    });

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      type: "image",
      file: {
        type: "image/png",
        originalSize: PNG_BYTES,
        dimensions: { originalWidth: 180, originalHeight: 180 },
        sizeBytes: PNG_BYTES,
      },
    });
  });

  it("strips ACP image shapes: Grok's native ImageContent and an MCP result behind an error", () => {
    const item = toolItem({
      rawOutput: { type: "ReadFile", ImageContent: { data: PNG_BASE64, mime_type: "image/png" } },
      failed: {
        error: "partial result",
        result: [{ type: "image", data: PADDED_BASE64, mimeType: "image/png" }],
      },
    });

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      rawOutput: {
        type: "ReadFile",
        ImageContent: { mime_type: "image/png", sizeBytes: PNG_BYTES },
      },
      failed: {
        error: "partial result",
        result: [{ type: "image", mimeType: "image/png", sizeBytes: PNG_BYTES + 1 }],
      },
    });
  });

  // regression: #16652 stop storing tool image bytes no client reads
  it("strips a Cursor image part that names no mime type", () => {
    const item = toolItem({
      content: [{ text: { text: "captured" } }, { image: { data: PNG_BASE64 } }],
    });

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      content: [{ text: { text: "captured" } }, { image: { sizeBytes: PNG_BYTES } }],
    });
  });

  it("strips image blocks on items with viewedImagePath even in served content positions", () => {
    const wrappedRead: OrchestrationV2TurnItem = {
      ...toolItem({
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: PNG_BASE64 },
          },
        ],
        structuredContent: {
          type: "image",
          file: {
            base64: PNG_BASE64,
            type: "image/png",
            originalSize: PNG_BYTES,
          },
        },
      }),
      viewedImagePath: "/tmp/shot.png",
    };

    const strippedWrapped = stripUnservedToolOutputImageBytes(wrappedRead);
    expect(outputOf(strippedWrapped)).toEqual({
      content: [
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", sizeBytes: PNG_BYTES },
        },
      ],
      structuredContent: {
        type: "image",
        file: {
          type: "image/png",
          originalSize: PNG_BYTES,
          sizeBytes: PNG_BYTES,
        },
      },
    });
    expect(JSON.stringify(strippedWrapped).includes(PNG_BASE64)).toBe(false);

    const bareArrayRead: OrchestrationV2TurnItem = {
      ...toolItem([
        {
          type: "image",
          source: { type: "base64", media_type: "image/jpeg", data: PADDED_BASE64 },
        },
      ]),
      viewedImagePath: "/tmp/shot.jpg",
    };

    expect(outputOf(stripUnservedToolOutputImageBytes(bareArrayRead))).toEqual([
      {
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", sizeBytes: PNG_BYTES + 1 },
      },
    ]);
  });

  it("preserves MCP App image data within the detail limit and strips oversized MCP App images", () => {
    const smallChartBase64 = Buffer.alloc(68, 4).toString("base64");
    const appRef = {
      attachmentId: "app-html",
      server: "repro",
      tool: "chart",
      resourceUri: "ui://repro/chart",
    };
    const smallMcpApp = toolItem(
      {
        t3McpApp: appRef,
        result: {
          content: [
            { type: "text", text: "chart" },
            { type: "image", mimeType: "image/png", data: smallChartBase64 },
          ],
        },
      },
      "mcp__repro__chart",
    );

    expect(stripUnservedToolOutputImageBytes(smallMcpApp)).toBe(smallMcpApp);

    // Exceeds WireProjection's 256 KiB MAX_ON_DEMAND_BYTES limit so the app host never gets raw bytes.
    const hugeChartBase64 = Buffer.alloc(220_000, 6).toString("base64");
    const hugeMcpApp = toolItem(
      {
        t3McpApp: appRef,
        result: {
          content: [{ type: "image", mimeType: "image/png", data: hugeChartBase64 }],
        },
      },
      "mcp__repro__chart",
    );

    const strippedHuge = stripUnservedToolOutputImageBytes(hugeMcpApp);
    expect(outputOf(strippedHuge)).toEqual({
      t3McpApp: appRef,
      result: {
        content: [{ type: "image", mimeType: "image/png" }],
      },
    });
    expect(turnItemDetailResult(strippedHuge)).toEqual(turnItemDetailResult(hugeMcpApp));
    expect(stripUnservedToolOutputImageBytes(strippedHuge)).toBe(strippedHuge);
  });

  it("keeps the screenshots a tool-output-image asset serves", () => {
    const claudeImage = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: PNG_BASE64 },
    };
    const mcpImage = { type: "image", data: PADDED_BASE64, mimeType: "image/jpeg" };
    const item = toolItem(
      { content: [{ type: "text", text: "captured" }, claudeImage, mcpImage] },
      "mcp__t3-code__device_screenshot",
    );

    const stripped = stripUnservedToolOutputImageBytes(item);

    expect(stripped).toBe(item);
    expect(toolOutputImages(outputOf(stripped))).toEqual([
      { mimeType: "image/png", data: PNG_BASE64 },
      { mimeType: "image/jpeg", data: PADDED_BASE64 },
    ]);
  });

  it("strips only the images past the last one an asset can serve", () => {
    const images = Array.from({ length: MAX_TOOL_OUTPUT_IMAGES + 2 }, () => ({
      type: "image",
      data: PNG_BASE64,
      mimeType: "image/png",
    }));

    const output = outputOf(stripUnservedToolOutputImageBytes(toolItem(images)));

    expect(Array.isArray(output) ? output.slice(0, MAX_TOOL_OUTPUT_IMAGES) : null).toEqual(
      images.slice(0, MAX_TOOL_OUTPUT_IMAGES),
    );
    expect(Array.isArray(output) ? output.slice(MAX_TOOL_OUTPUT_IMAGES) : null).toEqual([
      { type: "image", mimeType: "image/png", sizeBytes: PNG_BYTES },
      { type: "image", mimeType: "image/png", sizeBytes: PNG_BYTES },
    ]);
  });

  it("strips unserved image bodies nested beneath more than 1,000 array/object levels without overflowing", () => {
    let nestedImage: unknown = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: PNG_BASE64 },
    };
    let nestedClean: unknown = {
      type: "image",
      source: { type: "base64", media_type: "image/png", sizeBytes: PNG_BYTES },
    };
    for (let depth = 0; depth < 1_005; depth += 1) {
      nestedImage = depth % 2 === 0 ? [nestedImage] : { layer: nestedImage };
      nestedClean = depth % 2 === 0 ? [nestedClean] : { layer: nestedClean };
    }

    const dirtyItem: OrchestrationV2TurnItem = {
      ...toolItem(nestedImage),
      viewedImagePath: "/tmp/deep.png",
    };
    const stripped = stripUnservedToolOutputImageBytes(dirtyItem);
    expect(stripped).not.toBe(dirtyItem);
    expect(JSON.stringify(stripped).includes(PNG_BASE64)).toBe(false);
    expect(JSON.stringify(stripped).includes(`"sizeBytes":${PNG_BYTES}`)).toBe(true);

    // Clean deeply nested outputs must preserve structural sharing (return the original item).
    const cleanItem: OrchestrationV2TurnItem = {
      ...toolItem(nestedClean),
      viewedImagePath: "/tmp/deep.png",
    };
    expect(stripUnservedToolOutputImageBytes(cleanItem)).toBe(cleanItem);
  });

  it("strips unserved image bodies nested beneath 10,000 array levels and stays serializable", () => {
    let nestedImage: unknown = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: PNG_BASE64 },
    };
    let nestedClean: unknown = {
      type: "image",
      source: { type: "base64", media_type: "image/png", sizeBytes: PNG_BYTES },
    };
    for (let depth = 0; depth < 10_000; depth += 1) {
      nestedImage = [nestedImage];
      nestedClean = [nestedClean];
    }

    const dirtyItem: OrchestrationV2TurnItem = {
      ...toolItem(nestedImage),
      viewedImagePath: "/tmp/deep-10k.png",
    };
    const stripped = stripUnservedToolOutputImageBytes(dirtyItem);
    expect(stripped !== dirtyItem).toBe(true);
    const safeJson = stringifyJsonSafe(stripped);
    expect(safeJson.includes(PNG_BASE64)).toBe(false);
    expect(safeJson.includes(`"sizeBytes":${PNG_BYTES}`)).toBe(true);
    expect((JSON.parse(safeJson) as { readonly id: string }).id).toBe(dirtyItem.id);

    const cleanItem: OrchestrationV2TurnItem = {
      ...toolItem(nestedClean),
      viewedImagePath: "/tmp/deep-10k.png",
    };
    expect(stripUnservedToolOutputImageBytes(cleanItem) === cleanItem).toBe(true);
  });

  it("strips a served-position image larger than an asset may serve", () => {
    const oversized = "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4);
    const servable = { type: "image", data: PNG_BASE64, mimeType: "image/png" };
    const item = toolItem({
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: oversized } },
        servable,
      ],
    });

    const output = outputOf(stripUnservedToolOutputImageBytes(item)) as {
      content: ReadonlyArray<unknown>;
    };

    expect(output.content).toEqual([
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          sizeBytes: ((MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4) / 4) * 3,
        },
      },
      servable,
    ]);
    expect(output.content[1]).toBe(servable);
  });

  it("keeps image fields whose value is not a base64 body", () => {
    const item = toolItem({
      nested: {
        byId: { type: "image", data: "asset-id-42" },
        svg: {
          mimeType: "image/svg+xml",
          data: `<svg xmlns='http://www.w3.org/2000/svg'>${"<circle r='4'/>".repeat(8)}</svg>`,
        },
        dataUrl: { type: "image", data: `data:image/png;base64,${PNG_BASE64}` },
        remote: { type: "image", source: { type: "url", url: "https://example.test/shot.png" } },
        tiny: { type: "image", data: "AA==", mimeType: "image/png" },
        notImage: { mimeType: "application/pdf", data: PNG_BASE64 },
      },
    });

    expect(stripUnservedToolOutputImageBytes(item)).toBe(item);
  });

  // regression: #16652 stop storing tool image bytes no client reads
  it("measures the size instead of trusting one the provider supplied", () => {
    const item = toolItem({
      type: "image",
      file: { base64: PNG_BASE64, type: "image/png", sizeBytes: 0 },
    });

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      type: "image",
      file: { type: "image/png", sizeBytes: PNG_BYTES },
    });
  });

  it("does not mutate the provider's item and shares untouched siblings", () => {
    const untouched = { type: "text", text: "captured" };
    const output = {
      ["__proto__"]: "ordinary JSON field",
      error: "partial result",
      result: [untouched, { type: "image", data: PNG_BASE64, mimeType: "image/png" }],
    };
    const item = toolItem(output);
    const snapshot = structuredClone(output);

    const stripped = outputOf(stripUnservedToolOutputImageBytes(item)) as typeof output;

    expect(outputOf(item)).toEqual(snapshot);
    expect(stripped.result[0]).toBe(untouched);
    expect(Object.hasOwn(stripped, "__proto__")).toBe(true);
    expect(stripped).toHaveProperty("__proto__", "ordinary JSON field");
  });

  it("preserves surviving structuredContent thumbnail in partially bounded MCP App results while stripping omitted primary image", () => {
    const primaryBase64 = Buffer.alloc(220_000, 3).toString("base64"); // ~293 KB base64 (> 256 KiB MAX_ON_DEMAND_BYTES)
    const thumbBase64 = Buffer.alloc(68, 5).toString("base64");
    const app = {
      attachmentId: "att-charts-render",
      server: "charts",
      tool: "render",
      resourceUri: "ui://charts/render",
    };
    const item = toolItem(
      {
        [MCP_APP_OUTPUT_KEY]: app,
        result: {
          content: [{ type: "image", mimeType: "image/png", data: primaryBase64 }],
          structuredContent: {
            thumbnail: { type: "image", mimeType: "image/png", data: thumbBase64 },
          },
        },
      },
      "charts.render",
    );

    const detailBefore = turnItemDetailResult(item);
    expect(JSON.stringify(detailBefore)).toContain(thumbBase64);
    expect(JSON.stringify(detailBefore)).not.toContain(primaryBase64);

    const stripped = stripUnservedToolOutputImageBytes(item);
    expect(stripped).not.toBe(item);
    expect(JSON.stringify(stripped)).not.toContain(primaryBase64);
    expect(JSON.stringify(stripped)).toContain(thumbBase64);
    expect(turnItemDetailResult(stripped)).toEqual(detailBefore);
    expect(stripUnservedToolOutputImageBytes(stripped)).toBe(stripped);
  });

  it("remains idempotent and preserves full detail equality across two passes at MAX_ON_DEMAND_BYTES boundaries", () => {
    const primaryBase64 = Buffer.alloc(220_000, 3).toString("base64");
    const thumbBase64 = Buffer.alloc(68, 5).toString("base64");
    const app = {
      attachmentId: "att-charts-boundary",
      server: "charts",
      tool: "render",
      resourceUri: "ui://charts/render",
    };
    const makeBoundaryItem = (targetOmittedBytes: number) => {
      const emptyOmitted = {
        content: [{ type: "image", mimeType: "image/png" }],
        structuredContent: {
          thumbnail: { type: "image", mimeType: "image/png", data: thumbBase64 },
          pad: "",
        },
      };
      const padLength =
        targetOmittedBytes - Buffer.byteLength(JSON.stringify(emptyOmitted), "utf8");
      return toolItem(
        {
          [MCP_APP_OUTPUT_KEY]: app,
          result: {
            content: [{ type: "image", mimeType: "image/png", data: primaryBase64 }],
            structuredContent: {
              thumbnail: { type: "image", mimeType: "image/png", data: thumbBase64 },
              pad: "x".repeat(padLength),
            },
          },
        },
        "charts.render",
      );
    };

    // At 262,143 and 262,144 bytes (MAX_ON_DEMAND_BYTES), canonical omission adds zero bytes so
    // detail delivery and a second stripping pass both keep the structuredContent thumbnail intact.
    for (const boundaryBytes of [262_143, 262_144]) {
      const item = makeBoundaryItem(boundaryBytes);
      const detailBefore = turnItemDetailResult(item);
      expect(JSON.stringify(detailBefore)).toContain(thumbBase64);
      expect(JSON.stringify(detailBefore)).not.toContain(primaryBase64);

      const pass1 = stripUnservedToolOutputImageBytes(item);
      const pass2 = stripUnservedToolOutputImageBytes(pass1);

      expect(pass1).not.toBe(item);
      expect(pass2).toBe(pass1);
      expect(JSON.stringify(pass1)).not.toContain(primaryBase64);
      expect(JSON.stringify(pass1)).toContain(thumbBase64);
      expect(turnItemDetailResult(pass1)).toEqual(detailBefore);
      expect(turnItemDetailResult(pass2)).toEqual(detailBefore);
    }

    // At 262,145 bytes (1 byte over MAX_ON_DEMAND_BYTES), delivery truncates the result;
    // ingest uses the same canonical bounded result so detail output stays identical across passes.
    const overLimit = makeBoundaryItem(262_145);
    const overDetailBefore = turnItemDetailResult(overLimit);
    const overPass1 = stripUnservedToolOutputImageBytes(overLimit);
    const overPass2 = stripUnservedToolOutputImageBytes(overPass1);
    expect(overPass1).not.toBe(overLimit);
    expect(overPass2).toBe(overPass1);
    expect(JSON.stringify(overPass1)).not.toContain(primaryBase64);
    expect(turnItemDetailResult(overPass1)).toEqual(overDetailBefore);
    expect(turnItemDetailResult(overPass2)).toEqual(overDetailBefore);

    // Oversized MCP App outputs with JSON-escaped quotes and multiple image markers stay within
    // MAX_ON_DEMAND_BYTES and preserve detail equality across passes.
    const escapedOversized = toolItem(
      {
        [MCP_APP_OUTPUT_KEY]: app,
        result: {
          content: [
            { type: "image", mimeType: "image/png", data: primaryBase64 },
            { type: "image", mimeType: "image/jpeg", data: primaryBase64 },
          ],
          structuredContent: {
            quoted: '"'.repeat(200_000),
          },
        },
      },
      "charts.render",
    );
    const escapedDetailBefore = turnItemDetailResult(escapedOversized);
    const escapedPass1 = stripUnservedToolOutputImageBytes(escapedOversized);
    const escapedPass2 = stripUnservedToolOutputImageBytes(escapedPass1);
    const escapedResult = (outputOf(escapedPass1) as { readonly result: unknown }).result;
    expect(escapedPass1).not.toBe(escapedOversized);
    expect(escapedPass2).toBe(escapedPass1);
    expect(Buffer.byteLength(JSON.stringify(escapedResult), "utf8")).toBeLessThanOrEqual(
      256 * 1024,
    );
    expect(JSON.stringify(escapedPass1)).not.toContain(primaryBase64);
    expect(turnItemDetailResult(escapedPass1)).toEqual(escapedDetailBefore);
    expect(turnItemDetailResult(escapedPass2)).toEqual(escapedDetailBefore);

    // Markerless quote-heavy oversized MCP App results (both structured and raw string) must stay
    // within MAX_ON_DEMAND_BYTES after JSON serialization so storage never balloons.
    for (const markerlessResult of [
      { content: [{ type: "text", text: '"'.repeat(131_053) }] },
      '"'.repeat(300_000),
      "\u0000".repeat(300_000),
    ]) {
      const markerless = toolItem(
        { [MCP_APP_OUTPUT_KEY]: app, result: markerlessResult },
        "charts.render",
      );
      const detailBefore = turnItemDetailResult(markerless);
      const pass1 = stripUnservedToolOutputImageBytes(markerless);
      const pass2 = stripUnservedToolOutputImageBytes(pass1);
      const storedResult = (outputOf(pass1) as { readonly result: unknown }).result;
      expect(pass1).not.toBe(markerless);
      expect(pass2).toBe(pass1);
      expect(Buffer.byteLength(JSON.stringify(storedResult), "utf8")).toBeLessThanOrEqual(
        256 * 1024,
      );
      expect(turnItemDetailResult(pass1)).toEqual(detailBefore);
      expect(turnItemDetailResult(pass2)).toEqual(detailBefore);
    }
  });
});
