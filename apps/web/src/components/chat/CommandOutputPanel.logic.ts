import type { CommandOutputPart } from "@t3tools/client-runtime/state/command-output";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import {
  terminalOutputPlainText,
  terminalOutputSpans,
  type TerminalSpan,
  type TerminalSpanStyle,
} from "@t3tools/shared/terminalOutput";

import { extractTerminalLinks, isTerminalUrl } from "../../terminal-links";

/** A URL, or a file path with the line a `path:line` names. */
export type CommandOutputLink =
  | { readonly kind: "url"; readonly href: string }
  | { readonly kind: "path"; readonly path: string; readonly line: number | undefined };

export interface CommandOutputPiece {
  readonly text: string;
  readonly style: TerminalSpanStyle | null;
  /** Pieces of one link share the object, so a renderer can join them. */
  readonly link: CommandOutputLink | null;
  /** The find match this piece is part of, counted from the top of the output. */
  readonly match: number | null;
}

export type CommandOutputBlock =
  | { readonly kind: "text"; readonly pieces: ReadonlyArray<CommandOutputPiece> }
  | { readonly kind: "omitted"; readonly lines: number | null };

export interface CommandOutputLayout {
  readonly blocks: ReadonlyArray<CommandOutputBlock>;
  readonly matchCount: number;
  /** Lines the errors-only filter kept, or null when it is off. */
  readonly errorLines: number | null;
}

export interface CommandOutputLayoutOptions {
  readonly palette: ReadonlyArray<string>;
  readonly query: string;
  readonly errorsOnly: boolean;
  /** Links cost a scan per line, so live output skips them. */
  readonly links: boolean;
}

/** Lines compilers, test runners and package managers print for failures. */
const ERROR_LINE =
  /\b(?:error|errors|err!|fail|failed|failing|failure|fatal|panic(?:ked)?|exception|traceback|segmentation fault|assert(?:ion)?error)\b|[✗✖×]|\bE\d{3,4}\b/iu;

/** Bounds a huge output's DOM: matches and links past these render as plain text. */
const MAX_MATCHES = 1_000;
const MAX_LINKS = 500;
/** Link matching rescans earlier matches per candidate, so a line this long stays plain. */
const MAX_LINK_LINE_CHARS = 1_000;
/** terminalOutputSpans' own cap, shared by every line of one output. */
const MAX_STYLED_SPANS = 2_000;

function isCommandOutputErrorLine(plainLine: string): boolean {
  return ERROR_LINE.test(plainLine);
}

interface Range {
  readonly start: number;
  readonly end: number;
}

/** Case-insensitive on the line itself: lowercasing a copy can change its length and shift ranges. */
function findPattern(query: string): RegExp | null {
  if (query.length === 0) return null;
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "giu");
}

function findRanges(line: string, pattern: RegExp | null, limit: number): Range[] {
  const ranges: Range[] = [];
  if (pattern === null) return ranges;
  for (const match of line.matchAll(pattern)) {
    if (ranges.length >= limit) break;
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }
  return ranges;
}

const FILE_EXTENSION = /\.[^./\\]+$/u;

function linkOf(text: string, kind: "url" | "path"): CommandOutputLink | null {
  // Output is untrusted: a `javascript://` or `file://` link must not become an anchor.
  if (kind === "url") return isTerminalUrl(text) ? { kind: "url", href: text } : null;
  // A home-relative path names the host's home, which this client cannot resolve.
  if (text.startsWith("~")) return null;
  const position = splitFilePathPosition(text);
  // The file panel opens files only; without a line or an extension the path is likely a folder.
  if (position.line === undefined && !FILE_EXTENSION.test(position.path)) return null;
  return { kind: "path", path: position.path, line: position.line };
}

function lineLinks(
  line: string,
  limit: number,
): Array<Range & { readonly link: CommandOutputLink }> {
  if (limit <= 0 || line.length > MAX_LINK_LINE_CHARS) return [];
  const links: Array<Range & { readonly link: CommandOutputLink }> = [];
  for (const match of extractTerminalLinks(line)) {
    if (links.length >= limit) break;
    // `fallback` cuts grep's `file:12:text` after its position.
    const text = match.fallback?.text ?? match.text;
    const link = linkOf(text, match.kind);
    if (link) links.push({ start: match.start, end: match.start + text.length, link });
  }
  return links;
}

/** Splits a line's styled spans at every link and match edge. */
function splitLine(
  spans: ReadonlyArray<TerminalSpan>,
  links: ReadonlyArray<Range & { readonly link: CommandOutputLink }>,
  matches: ReadonlyArray<Range>,
  firstMatch: number,
): CommandOutputPiece[] {
  const edges = new Set<number>();
  for (const range of [...links, ...matches]) {
    edges.add(range.start);
    edges.add(range.end);
  }
  const pieces: CommandOutputPiece[] = [];
  let offset = 0;
  for (const span of spans) {
    const spanEnd = offset + span.text.length;
    const cuts = [offset, ...[...edges].filter((edge) => edge > offset && edge < spanEnd), spanEnd];
    cuts.sort((a, b) => a - b);
    for (let index = 0; index + 1 < cuts.length; index += 1) {
      const start = cuts[index]!;
      const end = cuts[index + 1]!;
      if (end <= start) continue;
      const matchIndex = matches.findIndex((range) => start >= range.start && end <= range.end);
      pieces.push({
        text: span.text.slice(start - offset, end - offset),
        style: span.style,
        link: links.find((range) => start >= range.start && end <= range.end)?.link ?? null,
        match: matchIndex === -1 ? null : firstMatch + matchIndex,
      });
    }
    offset = spanEnd;
  }
  return pieces;
}

function pushPiece(pieces: CommandOutputPiece[], piece: CommandOutputPiece): void {
  const last = pieces.at(-1);
  // Plain neighbours merge so unstyled output stays one text node.
  if (
    last &&
    last.style === null &&
    piece.style === null &&
    last.link === null &&
    piece.link === null &&
    last.match === null &&
    piece.match === null
  ) {
    pieces[pieces.length - 1] = { ...last, text: last.text + piece.text };
  } else {
    pieces.push(piece);
  }
}

/**
 * What a command cell draws: its text styled, with find matches, links and the errors-only filter
 * applied per line, and a marker where the server dropped output.
 */
export function commandOutputLayout(
  parts: ReadonlyArray<CommandOutputPart>,
  options: CommandOutputLayoutOptions,
): CommandOutputLayout {
  const pattern = findPattern(options.query);
  const plain = !options.errorsOnly && pattern === null && !options.links;
  const blocks: CommandOutputBlock[] = [];
  let matchCount = 0;
  let linkCount = 0;
  let errorLines = 0;
  let spanBudget = MAX_STYLED_SPANS;
  for (const part of parts) {
    if (part.kind === "omitted") {
      blocks.push(part);
      continue;
    }
    if (plain) {
      const spans = terminalOutputSpans(part.text, options.palette);
      blocks.push({
        kind: "text",
        pieces: spans.map((span) => ({ ...span, link: null, match: null })),
      });
      continue;
    }
    const pieces: CommandOutputPiece[] = [];
    let first = true;
    for (const line of part.text.split("\n")) {
      // Each normalized line closes its own styles, so lines parse alone.
      const spans =
        spanBudget > 0
          ? terminalOutputSpans(line, options.palette, spanBudget)
          : [{ text: terminalOutputPlainText(line), style: null }];
      for (const span of spans) if (span.style !== null) spanBudget -= 1;
      const plainLine = spans.map((span) => span.text).join("");
      if (options.errorsOnly && !isCommandOutputErrorLine(plainLine)) continue;
      if (options.errorsOnly) errorLines += 1;
      if (!first) pushPiece(pieces, { text: "\n", style: null, link: null, match: null });
      first = false;
      const matches = findRanges(plainLine, pattern, MAX_MATCHES - matchCount);
      const links = options.links ? lineLinks(plainLine, MAX_LINKS - linkCount) : [];
      for (const piece of splitLine(spans, links, matches, matchCount)) pushPiece(pieces, piece);
      matchCount += matches.length;
      linkCount += links.length;
    }
    if (pieces.length > 0) blocks.push({ kind: "text", pieces });
  }
  return { blocks, matchCount, errorLines: options.errorsOnly ? errorLines : null };
}

/** The last `count` lines of the output, for a peek that shows where a live command is. */
export function commandOutputTailLines(text: string, count: number): string {
  const end = text.endsWith("\n") ? text.length - 1 : text.length;
  let start = end;
  for (let line = 0; line < count; line += 1) {
    const previous = text.lastIndexOf("\n", start - 1);
    if (previous === -1) return text.slice(0, end);
    start = previous;
  }
  return text.slice(start + 1, end);
}
