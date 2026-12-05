import type { OrchestrationV2CommandOutputFrame } from "@t3tools/contracts";
import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  type TerminalOutputState,
} from "@t3tools/shared/terminalOutput";

/** One command row's output as a client holds it. */
export interface CommandOutputView {
  readonly output: TerminalOutputState;
  /** False once the command settled and `output` is final. */
  readonly running: boolean;
  /** The server's retention removed this settled command's output. */
  readonly removed: boolean;
  /** Where a settled command's head-and-tail cut dropped lines, or null when it kept the tail. */
  readonly omitted: OrchestrationV2CommandOutputFrame["omitted"] | null;
}

export const EMPTY_COMMAND_OUTPUT: CommandOutputView = {
  output: EMPTY_TERMINAL_OUTPUT,
  running: true,
  removed: false,
  omitted: null,
};

/**
 * Applies one server frame. A `replace` carries the whole bounded output (the
 * first frame, a viewer that fell behind, or the final output); an `append`
 * is raw terminal text normalized with the same rules the server uses.
 */
export function applyCommandOutputFrame(
  view: CommandOutputView,
  frame: OrchestrationV2CommandOutputFrame,
): CommandOutputView {
  const base = frame.kind === "replace" ? EMPTY_TERMINAL_OUTPUT : view.output;
  return {
    output: appendTerminalOutput(
      { ...base, truncated: base.truncated || frame.truncated },
      frame.text,
    ),
    running: frame.running,
    removed: frame.removed === true,
    omitted: frame.kind === "replace" ? (frame.omitted ?? null) : view.omitted,
  };
}

/** Output text, or the dropped lines a marker stands for: null counts earlier output that was cut. */
export type CommandOutputPart =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "omitted"; readonly lines: number | null };

/** The output in display order, with a marker where the server dropped lines. */
export function commandOutputParts(view: CommandOutputView): ReadonlyArray<CommandOutputPart> {
  const { text, truncated } = view.output;
  if (view.omitted) {
    let headEnd = -1;
    for (let line = 0; line < view.omitted.afterLine; line += 1) {
      headEnd = text.indexOf("\n", headEnd + 1);
      if (headEnd === -1) return [{ kind: "text", text }];
    }
    return [
      { kind: "text", text: text.slice(0, headEnd) },
      { kind: "omitted", lines: view.omitted.lines },
      { kind: "text", text: text.slice(headEnd + 1) },
    ];
  }
  return truncated
    ? [
        { kind: "omitted", lines: null },
        { kind: "text", text },
      ]
    : [{ kind: "text", text }];
}
