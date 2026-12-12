import { t, tn } from "~/i18n";
import {
  commandOutputParts,
  type CommandOutputView,
} from "@t3tools/client-runtime/state/command-output";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import {
  TERMINAL_PALETTES,
  terminalOutputPlainText,
  terminalOutputSpans,
} from "@t3tools/shared/terminalOutput";
import {
  ArrowDownIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  ChevronUpIcon,
  CopyIcon,
  SearchIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import {
  type CommandOutputHeight,
  nextCommandOutputHeight,
  useCommandOutputHeight,
  useCommandOutputHeightStore,
} from "../../commandOutputHeightStore";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useTheme } from "../../hooks/useTheme";
import { cn } from "../../lib/utils";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  type CommandOutputLink,
  type CommandOutputPiece,
  commandOutputLayout,
  commandOutputTailLines,
} from "./CommandOutputPanel.logic";
import { useInitialOutputReady, type TurnItemSource } from "./timelineRowContext";

const FOLLOW_SLACK_PX = 8;
const PEEK_LINES = 5;

const HEIGHT_CLASS: Record<CommandOutputHeight, string> = {
  lines: "max-h-[5lh] overflow-auto",
  panel: "max-h-80 overflow-auto",
  // Bounded even at its tallest: timeline cells sit in the work group's own scroller, which a
  // sticky header cannot escape, so an unbounded output would carry its controls out of view.
  tall: "max-h-[70dvh] overflow-auto",
};

export function useCommandOutputStreaming(environmentId: EnvironmentId): boolean {
  return (
    useServerConfigs().get(environmentId)?.environment.capabilities.commandOutputStreaming === true
  );
}

export type OpenOutputFile = (path: string, line: number | undefined) => void;

function useCommandOutput(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly source?: TurnItemSource["commandOutput"] | undefined;
}) {
  const input = { threadId: props.threadId, itemId: props.itemId };
  return useEnvironmentQuery<CommandOutputView, unknown>(
    props.source
      ? props.source(input)
      : orchestrationEnvironment.v2.commandOutput({ environmentId: props.environmentId, input }),
  );
}

function heightToggleLabel(height: CommandOutputHeight): string {
  switch (height) {
    case "lines":
    case "panel":
      return t("Show more output");
    case "tall":
      return t("Show 5 lines of output");
  }
}

function OutputPiece(props: { readonly piece: CommandOutputPiece; readonly activeMatch: number }) {
  const { piece } = props;
  if (piece.match !== null) {
    return (
      <mark
        data-match={piece.match}
        style={piece.style ?? undefined}
        className={cn(
          "rounded-xs text-foreground",
          piece.match === props.activeMatch ? "bg-warning/60" : "bg-warning/25",
        )}
      >
        {piece.text}
      </mark>
    );
  }
  return piece.style === null ? piece.text : <span style={piece.style}>{piece.text}</span>;
}

function OutputLinkView(props: {
  readonly link: CommandOutputLink;
  readonly onOpenFile: OpenOutputFile | undefined;
  readonly children: ReactNode;
}) {
  const { link, onOpenFile } = props;
  const className = "underline decoration-dotted underline-offset-2 hover:text-foreground";
  if (link.kind === "url") {
    return (
      <a href={link.href} target="_blank" rel="noreferrer" className={className}>
        {props.children}
      </a>
    );
  }
  if (!onOpenFile) return props.children;
  return (
    <button
      type="button"
      className={cn(className, "cursor-pointer text-start")}
      onClick={() => onOpenFile(link.path, link.line)}
    >
      {props.children}
    </button>
  );
}

/** Draws pieces, wrapping each run of pieces that share a link in one anchor. */
function renderPieces(
  pieces: ReadonlyArray<CommandOutputPiece>,
  activeMatch: number,
  onOpenFile: OpenOutputFile | undefined,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  for (let index = 0; index < pieces.length;) {
    const piece = pieces[index]!;
    let end = index + 1;
    if (piece.link !== null) {
      while (end < pieces.length && pieces[end]!.link === piece.link) end += 1;
      nodes.push(
        <OutputLinkView key={index} link={piece.link} onOpenFile={onOpenFile}>
          {pieces.slice(index, end).map((linked, offset) => (
            // oxlint-disable-next-line react/no-array-index-key -- pieces never reorder and are rebuilt on each update
            <OutputPiece key={offset} piece={linked} activeMatch={activeMatch} />
          ))}
        </OutputLinkView>,
      );
    } else {
      nodes.push(<OutputPiece key={index} piece={piece} activeMatch={activeMatch} />);
    }
    index = end;
  }
  return nodes;
}

/** The command, its receipt and, once there is output, the controls that act on it. */
function CommandCellHeader(props: {
  readonly command: string;
  readonly receipt: string | undefined;
  readonly children?: ReactNode;
}) {
  const commandLine = props.command.split("\n", 1)[0];
  return (
    <div className="sticky top-(--work-group-header-inset,0px) z-10 flex min-w-0 items-center gap-1.5 bg-background py-0.5">
      <Tooltip>
        <TooltipTrigger
          delay={500}
          render={<span className="min-w-0 flex-1 truncate text-foreground/85" />}
        >
          {commandLine ? (
            <>
              <span className="text-muted-foreground select-none">$ </span>
              {commandLine}
              {props.command.includes("\n") ? (
                <span className="text-muted-foreground"> …</span>
              ) : null}
            </>
          ) : null}
        </TooltipTrigger>
        {/* The header shows the first line, cut to fit; this shows the whole command. */}
        {props.command ? (
          <TooltipPopup variant="code" className="max-w-120 whitespace-pre-wrap break-all">
            {props.command}
          </TooltipPopup>
        ) : null}
      </Tooltip>
      {props.receipt ? (
        <span className="min-w-0 max-w-1/3 truncate font-sans tabular-nums text-muted-foreground">
          {props.receipt}
        </span>
      ) : null}
      {props.children}
    </div>
  );
}

/**
 * Output of one expanded command row: streams while the command runs, then
 * shows its final output. Mount it only when `useCommandOutputStreaming` holds
 * or a `source` serves the output.
 * It subscribes only while mounted; a collapsed row subscribes only through its live peek.
 */
export function CommandOutputPanel(props: {
  readonly onInitialOutputReady?: (() => void) | undefined;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly source?: TurnItemSource["commandOutput"] | undefined;
  /** Named in the cell's header; its first line when it spans several. */
  readonly command?: string | undefined;
  /** The row's receipt, such as how long the command ran and how much it printed. */
  readonly receipt?: string | undefined;
  /** Opens a `path:line` the output names; paths stay plain text without it. */
  readonly onOpenFile?: OpenOutputFile | undefined;
  /** Rendered under the output with its plain text, or null while there is none. */
  readonly renderActions?: ((output: string | null) => ReactNode) | undefined;
}) {
  const { data, error } = useCommandOutput(props);
  useInitialOutputReady(data === null && !error, props.onInitialOutputReady);
  const heightRef = { environmentId: props.environmentId, threadId: props.threadId };
  const height = useCommandOutputHeight(heightRef);
  const scrollRef = useRef<HTMLDivElement>(null);
  const findButtonRef = useRef<HTMLButtonElement>(null);
  const followRef = useRef(true);
  // The output the reader scrolled away from; newer output than this offers a jump back.
  const [leftView, setLeftView] = useState<CommandOutputView | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeMatch, setActiveMatch] = useState(0);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1200,
    onError: () =>
      toastManager.add({
        type: "error",
        title: t("Could not copy to the clipboard"),
        data: { source: "user-action" },
      }),
  });
  const text = data?.output.text ?? "";
  const running = data?.running ?? true;
  const { resolvedTheme } = useTheme();
  const searching = findOpen ? query : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pins the output scroller's scrollTop to the bottom after each commit while the user follows
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element && followRef.current) element.scrollTop = element.scrollHeight;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the DOM node of the active find match into view once it renders
  useEffect(() => {
    if (searching === "") return;
    scrollRef.current
      ?.querySelector(`[data-match="${activeMatch}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [searching, activeMatch]);

  const plainOutput = text.length > 0 ? terminalOutputPlainText(text) : null;
  const actions = props.renderActions?.(plainOutput);
  const command = props.command?.trim() ?? "";

  if (text.length === 0) {
    const status = error ? (
      <div className="text-destructive-foreground">
        {t("Couldn't load output: {error}", { error })}
      </div>
    ) : data === null ? (
      <div className="text-muted-foreground italic">{t("Loading output…")}</div>
    ) : data.running ? null : (
      <div className="text-muted-foreground italic">
        {data.removed ? t("Output is no longer available.") : t("No output.")}
      </div>
    );
    return (
      <>
        {command || props.receipt ? (
          <CommandCellHeader command={command} receipt={props.receipt} />
        ) : null}
        {status}
        {actions}
      </>
    );
  }

  // Lay out after all hooks to preserve the text/theme compiler cache.
  const layout = commandOutputLayout(data ? commandOutputParts(data) : [], {
    palette: TERMINAL_PALETTES[resolvedTheme],
    query: searching,
    errorsOnly,
    links: !running,
  });
  const matchCount = layout.matchCount;
  const shownMatch = matchCount === 0 ? 0 : Math.min(activeMatch, matchCount - 1);
  const showJump = running && leftView !== null && data !== leftView;

  const stepMatch = (step: 1 | -1) => {
    if (matchCount === 0) return;
    setActiveMatch((shownMatch + step + matchCount) % matchCount);
  };
  const closeFind = () => {
    // Closing unmounts the focused find field.
    findButtonRef.current?.focus();
    setFindOpen(false);
    setQuery("");
    setActiveMatch(0);
  };
  const jumpToLatest = () => {
    const element = scrollRef.current;
    followRef.current = true;
    setLeftView(null);
    if (element) element.scrollTop = element.scrollHeight;
  };
  const onFindKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      stepMatch(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeFind();
    }
  };

  return (
    <div>
      <CommandCellHeader command={command} receipt={props.receipt}>
        <div
          role="toolbar"
          aria-label={t("Output controls")}
          className="flex shrink-0 items-center gap-0.5 font-sans"
        >
          <Button
            size="icon-xs"
            variant="ghost-muted"
            ref={findButtonRef}
            aria-label={t("Find in output")}
            aria-expanded={findOpen}
            data-pressed={findOpen ? "" : undefined}
            onClick={() => {
              if (findOpen) closeFind();
              else setFindOpen(true);
            }}
          >
            <SearchIcon aria-hidden />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={t("Show only error lines")}
            aria-pressed={errorsOnly}
            data-pressed={errorsOnly ? "" : undefined}
            onClick={() => setErrorsOnly((current) => !current)}
          >
            <TriangleAlertIcon aria-hidden />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={heightToggleLabel(height)}
            onClick={() =>
              useCommandOutputHeightStore
                .getState()
                .setHeight(heightRef, nextCommandOutputHeight(height))
            }
          >
            {height === "tall" ? (
              <ChevronsDownUpIcon aria-hidden />
            ) : (
              <ChevronsUpDownIcon aria-hidden />
            )}
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={isCopied ? t("Copied") : t("Copy output")}
            onClick={() => {
              if (plainOutput) copyToClipboard(plainOutput.trimEnd());
            }}
          >
            {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
          </Button>
        </div>
      </CommandCellHeader>
      {findOpen ? (
        <div className="flex items-center gap-1 py-1 font-sans">
          <Input
            nativeInput
            autoFocus
            size="compact"
            type="search"
            aria-label={t("Find in output")}
            placeholder={t("Find in output")}
            value={query}
            onChange={(event) => {
              setQuery(event.currentTarget.value);
              setActiveMatch(0);
            }}
            onKeyDown={onFindKeyDown}
            className="max-w-60"
          />
          <span aria-live="polite" className="min-w-14 tabular-nums text-muted-foreground">
            {query === ""
              ? ""
              : matchCount === 0
                ? t("No matches")
                : t("{current} of {total}", { current: shownMatch + 1, total: matchCount })}
          </span>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={t("Previous match")}
            disabled={matchCount === 0}
            onClick={() => stepMatch(-1)}
          >
            <ChevronUpIcon aria-hidden />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={t("Next match")}
            disabled={matchCount === 0}
            onClick={() => stepMatch(1)}
          >
            <ChevronDownIcon aria-hidden />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={t("Close find")}
            onClick={closeFind}
          >
            <XIcon aria-hidden />
          </Button>
        </div>
      ) : null}
      <div className="relative">
        <div
          ref={scrollRef}
          data-command-output-height={height}
          onScroll={(event) => {
            const element = event.currentTarget;
            const atBottom =
              element.scrollHeight - element.scrollTop - element.clientHeight <= FOLLOW_SLACK_PX;
            followRef.current = atBottom;
            if (atBottom) {
              if (leftView !== null) setLeftView(null);
            } else if (leftView === null) {
              setLeftView(data);
            }
          }}
          className={cn("text-muted-foreground", HEIGHT_CLASS[height])}
        >
          {layout.errorLines === 0 ? (
            <div className="italic">{t("No error lines.")}</div>
          ) : (
            layout.blocks.map((block, index) =>
              block.kind === "omitted" ? (
                // oxlint-disable-next-line react/no-array-index-key -- blocks never reorder and are rebuilt on each update
                <div key={index} className="my-0.5 font-sans italic select-none">
                  {block.lines === null
                    ? t("Earlier output not shown")
                    : tn(block.lines, "{count} line not shown", "{count} lines not shown")}
                </div>
              ) : (
                // oxlint-disable-next-line react/no-array-index-key -- blocks never reorder and are rebuilt on each update
                <div key={index}>{renderPieces(block.pieces, shownMatch, props.onOpenFile)}</div>
              ),
            )
          )}
        </div>
        {showJump ? (
          <Button
            size="xs"
            variant="outline"
            className="absolute bottom-2 start-1/2 -translate-x-1/2 rtl:translate-x-1/2"
            onClick={jumpToLatest}
          >
            <ArrowDownIcon aria-hidden />
            {t("Jump to latest")}
          </Button>
        ) : null}
      </div>
      {actions}
    </div>
  );
}

/**
 * The last lines of a running command under its collapsed row, where its environment or `source`
 * streams command output. Its height is fixed so output arriving never moves the rows below it.
 */
export function CommandOutputPeek(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly source?: TurnItemSource | undefined;
}) {
  const environmentStreams = useCommandOutputStreaming(props.environmentId);
  const commandOutput = props.source?.commandOutput;
  if (props.source === undefined ? !environmentStreams : commandOutput === undefined) return null;
  return (
    <CommandOutputPeekLines
      environmentId={props.environmentId}
      threadId={props.threadId}
      itemId={props.itemId}
      source={commandOutput}
    />
  );
}

function CommandOutputPeekLines(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly source?: TurnItemSource["commandOutput"] | undefined;
}) {
  const { data } = useCommandOutput(props);
  const { resolvedTheme } = useTheme();
  const tail = commandOutputTailLines(data?.output.text ?? "", PEEK_LINES);
  return (
    <div
      aria-hidden
      data-command-output-peek
      className="ms-(--chat-rail-indent) mt-0.5 h-[5lh] overflow-hidden font-mono text-xs leading-normal whitespace-pre text-muted-foreground/80"
    >
      {tail.split("\n").map((line, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- lines are positional and rebuilt on each update
        <div key={index} className="truncate">
          {terminalOutputSpans(line, TERMINAL_PALETTES[resolvedTheme]).map((span, spanIndex) =>
            span.style === null ? (
              span.text
            ) : (
              // oxlint-disable-next-line react/no-array-index-key -- spans are positional and rebuilt on each update
              <span key={spanIndex} style={span.style}>
                {span.text}
              </span>
            ),
          )}
        </div>
      ))}
    </div>
  );
}
