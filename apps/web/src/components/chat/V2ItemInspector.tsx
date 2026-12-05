import { t } from "~/i18n";
import type { ToolCallDiffTarget } from "../../diffPanelStore";
import type {
  EnvironmentId,
  OrchestrationV2ProjectedTurnItem,
  ScopedThreadRef,
} from "@t3tools/contracts";
import {
  isJsonToolText,
  toolCallLines,
  turnItemDetailRevision,
  turnItemNeedsDetailFetch,
  turnItemOutputImages,
  turnItemOutputText,
} from "@t3tools/client-runtime/work-log/item-detail";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { type DiffPreviewRow, fileChangeDiffPreview } from "@t3tools/shared/diffPreview";
import { getFiletypeFromFileName } from "@pierre/diffs";
import { isJavaScriptReplTool } from "@t3tools/shared/toolActivity";
import { CopyIcon, ExternalLinkIcon, MessageSquarePlusIcon, PlayIcon } from "lucide-react";
import { memo, type ReactNode, Suspense, use, useState } from "react";

import { canOpenLinksInApp, resolveLinkTarget } from "../../browser/browserLinkTarget";
import { useOpenLink } from "../../browser/useOpenLink";
import { useClientSettings } from "../../hooks/useSettings";
import { useRenderedAppearance } from "../../hooks/useTheme";
import { cn } from "../../lib/utils";
import { resolveDiffThemeName } from "../../lib/diffRendering";
import { getSyntaxHighlighterPromise } from "../../lib/syntaxHighlighting";
import { useTurnItemDetail } from "../../state/queries";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import { Button } from "../ui/button";
import ChatMarkdown from "../ChatMarkdown";
import { ChatMarkdownAssetImage } from "./ChatMarkdownMedia";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { FileSearchResults } from "./FileSearchResults";
import {
  CommandOutputPanel,
  type OpenOutputFile,
  useCommandOutputStreaming,
} from "./CommandOutputPanel";
import { resolveExternalWebLinkHref } from "./externalLinkContextMenu";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { ShellCommandBlock } from "./ShellCommandBlock";
import { useInitialOutputReady, type TurnItemSource } from "./timelineRowContext";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { formatReviewCommentFence } from "../../reviewCommentContext";
import { toastManager } from "../ui/toast";

interface V2ItemInspectorProps {
  readonly onInitialOutputReady?: (() => void) | undefined;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly environmentId: EnvironmentId;
  readonly cwd?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly onOpenToolDiff?: ((target: ToolCallDiffTarget) => void) | undefined;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
  readonly source?: TurnItemSource | undefined;
  /** Absent where the thread has no terminal to run in. */
  readonly onRunShellCommand?: ((command: string) => void) | undefined;
  /** Absent where there is no composer to add to. */
  readonly onAddToComposer?: ((text: string) => void) | undefined;
  /** A command row's receipt, shown in its output cell's header. */
  readonly receipt?: string | undefined;
  /** Opens a file a command's output names; absent where there is no file panel. */
  readonly onOpenFile?: OpenOutputFile | undefined;
}

function SyntaxTokens({
  text,
  language,
}: {
  readonly text: string;
  readonly language: "json" | "typescript" | "html";
}) {
  const resolvedTheme = useRenderedAppearance();
  const highlighter = use(getSyntaxHighlighterPromise(language));
  const { tokens } = highlighter.codeToTokens(text, {
    lang: language,
    theme: resolveDiffThemeName(resolvedTheme),
  });
  return tokens.flatMap((line, lineIndex) => [
    lineIndex > 0 ? "\n" : "",
    ...line.map((token) => (
      <span key={token.offset} style={{ color: token.color }}>
        {token.content}
      </span>
    )),
  ]);
}

const monoClassName =
  "font-mono text-(length:--font-size-code,var(--text-2xs)) leading-relaxed whitespace-pre-wrap break-words select-text";

function StructuredValue({
  value,
  highlightJson = false,
  language,
}: {
  readonly value: unknown;
  readonly highlightJson?: boolean;
  readonly language?: "typescript" | "html" | "json";
}) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const isJson = highlightJson && isJsonToolText(text);
  if (!text) return null;
  return (
    <pre className={cn("max-h-80 overflow-auto text-muted-foreground", monoClassName)}>
      {language || isJson ? (
        <RenderErrorBoundary fallback={text}>
          <Suspense fallback={text}>
            <SyntaxTokens text={text} language={language ?? "json"} />
          </Suspense>
        </RenderErrorBoundary>
      ) : (
        text
      )}
    </pre>
  );
}

function fileChangeDiffWithheld(item: OrchestrationV2ProjectedTurnItem["item"]): boolean {
  return (
    item.type === "file_change" && item.diffPreviewRows !== undefined && item.diffStr === undefined
  );
}

const diffPreviewRowClassName: Record<DiffPreviewRow["kind"], string> = {
  hunk: "text-muted-foreground/80",
  context: "text-foreground/85",
  add: "bg-diff-addition/10",
  delete: "bg-diff-deletion/10",
  more: "text-muted-foreground/80",
};

const diffPreviewMarker: Record<DiffPreviewRow["kind"], string> = {
  hunk: "",
  context: " ",
  add: "+",
  delete: "-",
  more: "",
};

function DiffPreviewLine(props: { readonly row: DiffPreviewRow; readonly code: ReactNode }) {
  return (
    <div
      className={cn(
        "overflow-hidden text-ellipsis whitespace-pre px-2",
        diffPreviewRowClassName[props.row.kind],
      )}
    >
      {props.row.kind === "more" ? (
        "…"
      ) : (
        <>
          <span
            aria-hidden
            className={cn(
              props.row.kind === "add" && "text-diff-addition-foreground",
              props.row.kind === "delete" && "text-diff-deletion-foreground",
            )}
          >
            {diffPreviewMarker[props.row.kind]}
          </span>
          {props.row.kind === "add" || props.row.kind === "delete" ? (
            <span className="sr-only">
              {props.row.kind === "add" ? t("Added line:") : t("Removed line:")}{" "}
            </span>
          ) : null}
          {props.code}
        </>
      )}
    </div>
  );
}

// Rows are a fixed slice of one diff, so their position is their identity; code rows also carry
// their line in the highlighted code.
function diffPreviewEntries(rows: ReadonlyArray<DiffPreviewRow>) {
  const entries: Array<{ key: string; row: DiffPreviewRow; codeLine: number | null }> = [];
  let codeLine = 0;
  for (let position = 0; position < rows.length; position += 1) {
    const row = rows[position];
    if (!row) continue;
    const isCode = row.kind !== "hunk" && row.kind !== "more";
    entries.push({ key: `${position}`, row, codeLine: isCode ? codeLine++ : null });
  }
  return entries;
}

function diffPreviewLines(
  rows: ReadonlyArray<DiffPreviewRow>,
  tokens: ReadonlyArray<ReadonlyArray<{ offset: number; color?: string; content: string }>> | null,
) {
  return diffPreviewEntries(rows).map(({ key, row, codeLine }) => (
    <DiffPreviewLine
      key={key}
      row={row}
      code={
        row.kind === "more"
          ? null
          : tokens && codeLine !== null
            ? (tokens[codeLine] ?? []).map((token) => (
                <span key={token.offset} style={{ color: token.color }}>
                  {token.content}
                </span>
              ))
            : row.text
      }
    />
  ));
}

function HighlightedDiffPreviewLines(props: {
  readonly rows: ReadonlyArray<DiffPreviewRow>;
  readonly language: string;
}) {
  const resolvedTheme = useRenderedAppearance();
  const highlighter = use(getSyntaxHighlighterPromise(props.language));
  const codeRows = props.rows.filter((row) => row.kind !== "hunk" && row.kind !== "more");
  const { tokens } = highlighter.codeToTokens(codeRows.map((row) => row.text).join("\n"), {
    lang: props.language,
    theme: resolveDiffThemeName(resolvedTheme),
  });
  return diffPreviewLines(props.rows, tokens);
}

/**
 * Lines are clipped, never wrapped, so the preview is exactly as tall as the row count the wire
 * reserved before the diff arrived.
 */
function FileChangeDiffPreview(props: {
  readonly item: Extract<OrchestrationV2ProjectedTurnItem["item"], { type: "file_change" }>;
  readonly pending: boolean;
  readonly error: string | null;
}) {
  const rows = fileChangeDiffPreview(props.item);
  const rowCount =
    rows.length || (props.pending || props.error ? (props.item.diffPreviewRows ?? 0) : 0);
  if (rowCount === 0) return null;
  const language = getFiletypeFromFileName(props.item.fileName);
  return (
    <div className="overflow-hidden rounded-md border border-border/45 bg-muted/15">
      <div
        data-diff-preview
        className={cn("overflow-hidden", monoClassName, "whitespace-normal")}
        style={{ height: `${rowCount}lh` }}
      >
        {rows.length > 0 ? (
          <RenderErrorBoundary fallback={diffPreviewLines(rows, null)}>
            <Suspense fallback={diffPreviewLines(rows, null)}>
              <HighlightedDiffPreviewLines rows={rows} language={language} />
            </Suspense>
          </RenderErrorBoundary>
        ) : (
          <div
            className={cn(
              "truncate px-2",
              props.error ? "text-destructive-foreground" : "italic text-muted-foreground",
            )}
          >
            {props.error
              ? t("Couldn't load diff: {error}", { error: props.error })
              : props.pending
                ? t("Loading diff…")
                : null}
          </div>
        )}
      </div>
    </div>
  );
}

function useFetchedTurnItem(
  projectedItem: OrchestrationV2ProjectedTurnItem,
  environmentId: EnvironmentId,
  source: TurnItemSource | undefined,
  skip = false,
) {
  const wireItem = projectedItem.item;
  const fetches =
    !skip &&
    (turnItemNeedsDetailFetch(wireItem) ||
      (fileChangeDiffWithheld(wireItem) && source?.withholdsFileDiffs !== true));
  const detail = useTurnItemDetail(
    fetches
      ? {
          environmentId,
          threadId: projectedItem.sourceThreadId,
          itemId: projectedItem.sourceItemId,
          revision: turnItemDetailRevision(wireItem),
        }
      : null,
    source?.detail,
  );
  const removed = detail.data?.item === null || detail.data?.outputRemoved === true;
  const fetchedItem = removed ? undefined : detail.data?.item;
  const item = fetchedItem?.type === wireItem.type ? fetchedItem : wireItem;
  return {
    item,
    output: {
      output: turnItemOutputText(item),
      images: turnItemOutputImages(item),
      environmentId,
      pending: item === wireItem && detail.isPending,
      error:
        item !== wireItem ? null : removed ? t("Output is no longer available.") : detail.error,
      empty: fetches && item !== wireItem,
    },
  };
}

interface ToolOutputState {
  readonly output: string | null;
  readonly images: ReturnType<typeof turnItemOutputImages>;
  readonly environmentId: EnvironmentId;
  readonly pending: boolean;
  readonly error: string | null;
  readonly empty: boolean;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
}

function ToolOutputImages(props: ToolOutputState) {
  return props.images.map((resource) => (
    <ChatMarkdownAssetImage
      key={resource.index}
      environmentId={props.environmentId}
      resource={resource}
      alt={t("Tool output image")}
      maxHeightRem={16}
      onImageExpand={props.onImageExpand}
    />
  ));
}

function ToolOutput(props: ToolOutputState) {
  return props.output ? (
    <StructuredValue value={props.output} highlightJson />
  ) : props.pending ? (
    <div className="text-muted-foreground italic">{t("Loading output…")}</div>
  ) : props.error ? (
    <div className="text-destructive-foreground">
      {t("Couldn't load output: {error}", { error: props.error })}
    </div>
  ) : props.empty && props.images.length === 0 ? (
    <div className="text-muted-foreground italic">{t("No output.")}</div>
  ) : null;
}

export function FetchedToolOutput(props: {
  readonly onInitialOutputReady?: (() => void) | undefined;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly environmentId: EnvironmentId;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
  readonly source?: TurnItemSource | undefined;
}) {
  const { output } = useFetchedTurnItem(props.projectedItem, props.environmentId, props.source);
  useInitialOutputReady(output.pending, props.onInitialOutputReady);
  return (
    <div className={cn("mt-1.5 space-y-1.5", monoClassName)}>
      <ToolOutputImages {...output} onImageExpand={props.onImageExpand} />
      <ToolOutput {...output} onImageExpand={props.onImageExpand} />
    </div>
  );
}

// A control or invisible format character (bidi override, zero-width, newline) can make the
// shown command differ from what the terminal would run.
const SINGLE_VISIBLE_LINE = /^[^\p{Cc}\p{Cf}]+$/u;

type ToolCallCopyTarget = "command" | "output";

function ToolCallActions(props: {
  readonly command?: string | undefined;
  readonly output: string | null;
  readonly onRunShellCommand?: ((command: string) => void) | undefined;
  readonly onAddToComposer?: ((text: string) => void) | undefined;
  /** False where the output cell has its own copy button. */
  readonly copyOutput?: boolean | undefined;
}) {
  const [copiedTarget, setCopiedTarget] = useState<ToolCallCopyTarget | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<ToolCallCopyTarget>({
    timeout: 1200,
    onCopy: setCopiedTarget,
    onError: () => toastManager.add({ type: "error", title: t("Could not copy to the clipboard") }),
  });
  const command = props.command?.trim() ?? "";
  const output = props.output?.trimEnd() ?? "";
  const { onRunShellCommand, onAddToComposer } = props;
  if (!command && !output) return null;
  const copiedLabel = (target: ToolCallCopyTarget, label: string) =>
    isCopied && copiedTarget === target ? t("Copied") : label;
  return (
    <div
      role="toolbar"
      aria-label={t("Tool call actions")}
      className="-ms-1.5 flex flex-wrap items-center gap-0.5 font-sans"
    >
      {command ? (
        <Button size="xs" variant="ghost-muted" onClick={() => copyToClipboard(command, "command")}>
          <CopyIcon aria-hidden />
          {copiedLabel("command", t("Copy command"))}
        </Button>
      ) : null}
      {output && props.copyOutput !== false ? (
        <Button size="xs" variant="ghost-muted" onClick={() => copyToClipboard(output, "output")}>
          <CopyIcon aria-hidden />
          {copiedLabel("output", t("Copy output"))}
        </Button>
      ) : null}
      {command && onRunShellCommand && SINGLE_VISIBLE_LINE.test(command) ? (
        <Button size="xs" variant="ghost-muted" onClick={() => onRunShellCommand(command)}>
          <PlayIcon aria-hidden />
          {t("Run in terminal")}
        </Button>
      ) : null}
      {output && onAddToComposer ? (
        <Button
          size="xs"
          variant="ghost-muted"
          onClick={() =>
            onAddToComposer(
              command
                ? formatReviewCommentFence("console", `$ ${command}\n${output}`)
                : formatReviewCommentFence("", output),
            )
          }
        >
          <MessageSquarePlusIcon aria-hidden />
          {t("Add output to message")}
        </Button>
      ) : null}
    </div>
  );
}

function WebSearchResultLink(props: {
  readonly href: string;
  readonly threadRef: ScopedThreadRef;
  readonly children: ReactNode;
}) {
  const openLink = useOpenLink(props.threadRef);
  // Subscribe so the synchronous _blank decision sees hydrated settings, as ChatMarkdown does.
  const linkTargetPreference = useClientSettings((settings) => settings.browserLinkTarget);
  return (
    <a
      href={props.href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
      onClick={(event) => {
        if (
          resolveLinkTarget({
            url: props.href,
            event,
            preference: linkTargetPreference,
            canOpenInApp: canOpenLinksInApp(props.threadRef),
          }) !== "app"
        ) {
          return;
        }
        event.preventDefault();
        void openLink(props.href, { event }).catch(console.error);
      }}
    >
      {props.children}
      <ExternalLinkIcon className="size-3" />
    </a>
  );
}

function ToolCallBody(
  props: ToolOutputState & {
    readonly command?: string | undefined;
    readonly args?: unknown;
    readonly toolName?: string | null;
    readonly exitCode?: number | undefined;
    /** Replaces fetched output. */
    readonly outputSlot?: ReactNode;
    /** Shown under fetched output; a streamed `outputSlot` shows its own. */
    readonly actions?: ReactNode;
  },
) {
  const call = toolCallLines({ command: props.command, args: props.args });
  return (
    <div className={cn("space-y-1.5", monoClassName)}>
      <ToolOutputImages {...props} />
      {call.command ? <ShellCommandBlock command={call.command} /> : null}
      {call.args ? (
        <div className="text-foreground/85">
          {call.args.map(([key, value]) => (
            <div key={key}>
              <span className="text-muted-foreground">{key} </span>
              {key === "html" ? (
                <StructuredValue value={value} language="html" />
              ) : key === "code" && isJavaScriptReplTool(props.toolName) ? (
                <StructuredValue value={value} language="typescript" />
              ) : isJsonToolText(value) ? (
                <StructuredValue value={value} language="json" />
              ) : (
                value
              )}
            </div>
          ))}
        </div>
      ) : null}
      {call.argsText ? <StructuredValue value={call.argsText} highlightJson /> : null}
      {props.outputSlot ?? <ToolOutput {...props} />}
      {props.exitCode !== undefined && props.exitCode !== 0 ? (
        <div className="text-destructive-foreground">
          {t("exit {code}", { code: props.exitCode })}
        </div>
      ) : null}
      {props.outputSlot === undefined ? props.actions : null}
    </div>
  );
}

export const V2ItemInspector = memo(function V2ItemInspector(props: V2ItemInspectorProps) {
  // Command rows stream their output, including the final output, from the server.
  const environmentStreamsOutput = useCommandOutputStreaming(props.environmentId);
  const streamsOutput =
    (props.source === undefined
      ? environmentStreamsOutput
      : props.source.commandOutput !== undefined) &&
    props.projectedItem.item.type === "command_execution";
  const fetched = useFetchedTurnItem(
    props.projectedItem,
    props.environmentId,
    props.source,
    streamsOutput,
  );
  const item = fetched.item;
  const outputState = fetched.output;
  const actionCallbacks = {
    onRunShellCommand: props.onRunShellCommand,
    onAddToComposer: props.onAddToComposer,
  };
  useInitialOutputReady(streamsOutput || outputState.pending, props.onInitialOutputReady);
  return (
    <div className="space-y-2 text-xs" data-v2-item-inspector={item.type}>
      {item.type === "reasoning" && item.text ? (
        <div className="rounded-md border border-border/45 bg-muted/15 p-2 italic text-muted-foreground">
          <ChatMarkdown
            text={item.text}
            cwd={props.cwd}
            threadRef={{
              environmentId: props.environmentId,
              threadId: props.projectedItem.sourceThreadId,
            }}
            lineBreaks
          />
        </div>
      ) : null}

      {item.type === "command_execution" ? (
        <ToolCallBody
          // The output cell's header names a one-line command; a longer one keeps its block.
          command={streamsOutput && !item.input.trim().includes("\n") ? undefined : item.input}
          exitCode={item.exitCode}
          {...outputState}
          onImageExpand={props.onImageExpand}
          actions={
            <ToolCallActions
              command={item.input}
              output={outputState.output}
              {...actionCallbacks}
            />
          }
          outputSlot={
            streamsOutput ? (
              <CommandOutputPanel
                onInitialOutputReady={props.onInitialOutputReady}
                environmentId={props.environmentId}
                threadId={props.projectedItem.sourceThreadId}
                itemId={props.projectedItem.sourceItemId}
                source={props.source?.commandOutput}
                command={item.input}
                receipt={props.receipt}
                onOpenFile={props.onOpenFile}
                renderActions={(output) => (
                  <ToolCallActions
                    command={item.input}
                    output={output}
                    copyOutput={false}
                    {...actionCallbacks}
                  />
                )}
              />
            ) : undefined
          }
        />
      ) : null}

      {item.type === "file_change" ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-muted-foreground">
              {formatWorkspaceRelativePath(item.fileName, props.workspaceRoot)}
            </span>
            {item.additions !== undefined || item.deletions !== undefined ? (
              <span>
                <span className="text-diff-addition">+{formatDiffCount(item.additions ?? 0)}</span>{" "}
                <span className="text-diff-deletion">-{formatDiffCount(item.deletions ?? 0)}</span>
              </span>
            ) : null}
            {props.onOpenToolDiff ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  props.onOpenToolDiff?.({
                    threadId: props.projectedItem.sourceThreadId,
                    itemId: props.projectedItem.sourceItemId,
                    revision: turnItemDetailRevision(item),
                  })
                }
              >
                {t("Open diff")}
              </Button>
            ) : null}
          </div>
          {item.status === "failed" ? (
            item.diffStr?.trim() ? (
              <StructuredValue value={item.diffStr} />
            ) : null
          ) : props.source?.withholdsFileDiffs ? null : (
            <FileChangeDiffPreview
              item={item}
              pending={outputState.pending}
              error={outputState.error}
            />
          )}
          {item.changes !== undefined && item.changes.length > 0 ? (
            <ul className="space-y-1 font-mono text-muted-foreground">
              {item.changes.map((change) => (
                <li key={JSON.stringify([change.operation, change.oldPath, change.path])}>
                  {change.operation} {change.oldPath ? `${change.oldPath} → ` : ""}
                  {formatWorkspaceRelativePath(change.path, props.workspaceRoot)}
                  {change.fileType || change.mimeType
                    ? ` (${[change.fileType, change.mimeType].filter(Boolean).join(", ")})`
                    : ""}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {/* The row label already shows the pattern unless the provider titled the search itself. */}
      {item.type === "file_search" &&
      item.pattern?.trim() &&
      item.title &&
      !item.title.includes(item.pattern.trim()) ? (
        <div className={cn("text-foreground/85", monoClassName)}>{item.pattern}</div>
      ) : null}

      {item.type === "web_search" && item.patterns?.length ? (
        <div className={cn("text-foreground/85", monoClassName)}>{item.patterns.join("\n")}</div>
      ) : null}

      {item.type === "file_search" && item.results?.length ? (
        <FileSearchResults
          pattern={item.pattern}
          results={item.results}
          workspaceRoot={props.workspaceRoot}
        />
      ) : null}

      {item.type === "web_search" && item.results?.length ? (
        <ul className="space-y-1.5">
          {item.results.map((result) => {
            const safeHref = resolveExternalWebLinkHref(result.url);
            return (
              <li key={JSON.stringify(result)}>
                {safeHref ? (
                  <WebSearchResultLink
                    href={safeHref}
                    threadRef={{
                      environmentId: props.environmentId,
                      threadId: props.projectedItem.sourceThreadId,
                    }}
                  >
                    {result.title ?? result.url}
                  </WebSearchResultLink>
                ) : (
                  <p className="font-medium text-foreground">
                    {result.title ?? result.url ?? t("Search result")}
                  </p>
                )}
                {result.snippet ? <p className="text-muted-foreground">{result.snippet}</p> : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {item.type === "dynamic_tool" ? (
        <ToolCallBody
          toolName={item.toolName}
          args={item.input}
          {...outputState}
          onImageExpand={props.onImageExpand}
          actions={<ToolCallActions output={outputState.output} {...actionCallbacks} />}
        />
      ) : null}

      {item.type === "approval_request" ? <StructuredValue value={item.prompt} /> : null}
      {item.type === "user_input_request" ? (
        <StructuredValue
          value={item.questions
            .map((question) =>
              [question.question, ...question.options.map((option) => `• ${option.label}`)].join(
                "\n",
              ),
            )
            .join("\n\n")}
        />
      ) : null}
      {item.type === "notification" ? <StructuredValue value={item.detail} /> : null}
      {item.type === "system_notice" ? <StructuredValue value={item.message} /> : null}
      {item.type === "error" ? <StructuredValue value={item.failure.message} /> : null}
      {item.type === "todo_list" ? (
        <StructuredValue
          value={item.steps
            .map(
              (step) =>
                `${step.status === "completed" ? "✓" : step.status === "running" ? "◉" : "○"} ${step.text}`,
            )
            .join("\n")}
        />
      ) : null}
    </div>
  );
});
