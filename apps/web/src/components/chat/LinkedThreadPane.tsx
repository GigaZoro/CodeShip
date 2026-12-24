import { t } from "~/i18n";
import { isLinkedThreadWorking, linkedThreadFailure } from "@t3tools/client-runtime/linked-thread";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { EyeIcon, PlugIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { type LinkedThreadSurface, linkedThreadTitle } from "../../linkedThreadSurface";
import { useEnvironment } from "../../state/environments";
import {
  linkedThreadItemSource,
  useConnectLinkedEnvironment,
  useLinkedThreadView,
} from "../../state/linkedThreadView";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { ThreadNoticeSlot } from "./ThreadNoticeSlot";
import type { ThreadNotice } from "./threadNoticeSlot.logic";
import { ComposerSurface } from "./ComposerSurface";
import {
  ReadOnlyComposerBar,
  ReadOnlyComposerLead,
  ReadOnlyComposerStatus,
} from "./ReadOnlyComposerBar";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import type { MessagesTimelineHistoryControls } from "./MessagesTimeline";
import { ReadOnlyThreadTimeline } from "./ReadOnlyThreadTimeline";

/**
 * Stands where a composer would: the thread takes no messages from here. `action` is the one way
 * forward it offers, and `notice` what came of it.
 */
function LinkedThreadComposer(props: {
  /** The linked environment the thread is on. */
  readonly label: string;
  /** The environment that reads it. */
  readonly via: string;
  readonly working: boolean;
  readonly action?: ReactNode;
  readonly notice?: ThreadNotice | null;
}) {
  const { label, via } = props;

  return (
    <div className="chat-composer-lane flex shrink-0 flex-col gap-1 pt-1.5 pb-4 sm:pt-2 sm:pb-5">
      {props.notice ? (
        <ThreadNoticeSlot detached slot={{ top: props.notice, rest: [], restTier: null }} />
      ) : null}
      <ComposerSurface.Shell>
        <ComposerSurface.Host>
          <div className="relative z-10">
            <ReadOnlyComposerBar actions={props.action}>
              <ReadOnlyComposerLead>
                <EyeIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate font-medium text-foreground">
                  {t("Read-only")}
                </span>
              </ReadOnlyComposerLead>
              <ReadOnlyComposerStatus role="status">
                {props.working
                  ? t("On {label} via {via} · Working", { label, via })
                  : t("On {label} via {via}", { label, via })}
              </ReadOnlyComposerStatus>
            </ReadOnlyComposerBar>
          </div>
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>
  );
}

const NO_ATTACHMENT_URLS: ReadonlyMap<string, string> = new Map();
const noAttachmentUrls = () => NO_ATTACHMENT_URLS;
const ignore = () => {};

/**
 * A linked environment's thread, streamed through the environment this client is connected to
 * and drawn by the timeline every thread uses. The client never connects to the linked one, so
 * the view only reads: what would need that connection is absent. Key it by its surface id.
 */
export function LinkedThread(props: {
  /** The thread whose panel shows it as a tab, or null on the main screen. */
  readonly panelRef: ScopedThreadRef | null;
  readonly surface: LinkedThreadSurface;
  /** Whether it is showing; the stream runs only while it is. */
  readonly visible: boolean;
  /** What sits above the timeline on the main screen; a tab already names the thread. */
  readonly renderHeader?: (title: string) => ReactNode;
}) {
  const { surface, panelRef } = props;

  const via = useEnvironment(surface.viaEnvironmentId)?.label ?? t("this environment");
  const { view, error, retry } = useLinkedThreadView(panelRef, surface, props.visible);
  const [turnItemSource] = useState(() => linkedThreadItemSource(surface));
  const label = surface.label;
  const projection = view?.thread.projection ?? null;
  const connection = useConnectLinkedEnvironment(panelRef, surface);
  const connectState = connection.state;
  const connecting = connectState.phase === "connecting";
  const connect = async () => {
    const outcome = await connection.connect();
    if (outcome.type === "connected") {
      toastManager.add({
        type: "success",
        title: t("Connected to {label}", { label }),
        description: t("This device is paired with it and can use its threads."),
      });
    }
  };
  const connectNotice: ThreadNotice | null =
    connectState.phase === "connecting"
      ? {
          id: "connecting",
          producer: "linkedEnvironment",
          variant: "info",
          icon: <Spinner size="sm" />,
          title: t("Connecting to {label}…", { label }),
        }
      : connectState.phase === "unreachable"
        ? {
            id: "unreachable",
            producer: "linkedEnvironment",
            variant: "warning",
            icon: <PlugIcon />,
            title: t("{label} is not reachable from this device", { label: connectState.label }),
            description: t(
              "Join a network it is on, such as its Tailscale network, and try again. You can keep reading here.",
            ),
          }
        : connectState.phase === "manual"
          ? {
              id: "manual",
              producer: "linkedEnvironment",
              variant: "info",
              icon: <PlugIcon />,
              title: t("{label} needs a pairing code", { label: connectState.prefill.label }),
              description: t("Create one on it, then add it to this device as an environment."),
              actions: (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => connection.addWithCode(connectState.prefill)}
                >
                  {t("Enter code")}
                </Button>
              ),
            }
          : null;
  const connectAction = (
    <Button size="sm" variant="outline" disabled={connecting} onClick={() => void connect()}>
      <PlugIcon aria-hidden />
      <span className="@max-[320px]/composer-surface:sr-only">{t("Connect to interact")}</span>
    </Button>
  );
  const failure = error === null ? null : linkedThreadFailure(error, { via, label }, t);
  const retryAction = failure?.retryable ? (
    <AlertAction>
      <Button size="sm" variant="outline" onClick={retry}>
        {t("Try again")}
      </Button>
    </AlertAction>
  ) : null;
  // A file or visual lives on the linked environment, which this client has no way to ask.
  const renderHtmlRender = useStableCallback(() => (
    <p className="chat-content-lane text-xs text-muted-foreground">
      {t("Open this thread on {label} to see this visual.", { label })}
    </p>
  ));
  const working = projection !== null && isLinkedThreadWorking(projection);
  const historyControls: MessagesTimelineHistoryControls | undefined =
    view === null || view.thread.historyCursor === null
      ? undefined
      : {
          hasMoreHistory: true,
          loading: view.history.loading,
          error: view.history.failed ? t("Could not load earlier turns. Try again.") : null,
          onLoadEarlier: view.loadEarlier,
        };
  return (
    // `data-chat-canvas` gives the timeline the side gutters it has in a thread's own chat.
    <div
      data-chat-canvas
      className="flex h-full min-h-0 flex-col [--chat-lane-inset-end:0px] [--chat-lane-inset-start:0px] [--chat-timeline-gutter:0px]"
    >
      {props.renderHeader?.(
        linkedThreadTitle(
          projection?.thread.title
            ? {
                title: projection.thread.title,
                sideChat: projection.thread.lineage.sideChat === true,
              }
            : surface,
          t("Thread on {label}", { label }),
        ),
      )}
      {projection === null ? (
        <>
          <div className="chat-composer-lane min-h-0 flex-1 overflow-y-auto py-3">
            <div className="chat-content-lane">
              {failure === null ? (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Spinner size="sm" />
                  {t("Reading from {label}…", { label })}
                </div>
              ) : (
                <Alert variant="error">
                  <AlertTitle>{failure.title}</AlertTitle>
                  <AlertDescription>{failure.detail}</AlertDescription>
                  {retryAction}
                </Alert>
              )}
            </div>
          </div>
          <LinkedThreadComposer
            label={label}
            via={via}
            working={false}
            notice={connectNotice}
            action={connectAction}
          />
        </>
      ) : (
        <ReadOnlyThreadTimeline
          // No ":" so the timeline finds no environment thread behind the key.
          threadKey={`linked-${encodeURIComponent(surface.id)}`}
          projection={projection}
          historyControls={historyControls}
          turnItemSource={turnItemSource}
          attachmentUrls={noAttachmentUrls}
          onImageExpand={ignore}
          onFileOpen={ignore}
          renderHtmlRender={renderHtmlRender}
        >
          {() => (
            <>
              {failure === null ? null : (
                <div className="chat-composer-lane shrink-0 pb-2">
                  <div className="chat-content-lane">
                    <Alert variant="warning">
                      <AlertTitle>{failure.title}</AlertTitle>
                      <AlertDescription>
                        {failure.detail} {t("Showing what was read before.")}
                      </AlertDescription>
                      {retryAction}
                    </Alert>
                  </div>
                </div>
              )}
              <LinkedThreadComposer
                label={label}
                via={via}
                working={working}
                notice={connectNotice}
                action={connectAction}
              />
            </>
          )}
        </ReadOnlyThreadTimeline>
      )}
    </div>
  );
}

/** A linked environment's thread as a right panel tab. Key it by its surface id. */
export function LinkedThreadPane(props: {
  /** The thread whose panel shows the tab. */
  readonly panelRef: ScopedThreadRef;
  readonly surface: LinkedThreadSurface;
  /** Whether the tab is showing. */
  readonly visible: boolean;
}) {
  return <LinkedThread panelRef={props.panelRef} surface={props.surface} visible={props.visible} />;
}
