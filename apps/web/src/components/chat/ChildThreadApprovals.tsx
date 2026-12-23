import { threadDisplayTitle } from "@t3tools/client-runtime/state/side-chat-title";
import { t } from "~/i18n";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { useState } from "react";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { ComposerBanner } from "./ComposerBanner";
import { Button, InlineButton } from "../ui/button";
import { ApprovalText } from "./ApprovalText";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";

/** A provider can ask again under the same id, so the time tells the two requests apart. */
function approvalKey({ thread, approval }: ChildThreadApproval) {
  return [scopedThreadKey(thread), approval.requestId, approval.createdAt].join("\0");
}

function ChildApproval({
  entry,
  responding,
  error,
  onAnswer,
}: {
  entry: ChildThreadApproval;
  responding: boolean;
  error: string | undefined;
  onAnswer: (state: "sending" | "sent" | "failed", error?: string) => void;
}) {
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn);
  const { approval } = entry;
  return (
    <section
      aria-label={t("Approval from {title}", { title: threadDisplayTitle(entry) })}
      className="min-w-0 text-xs wrap-anywhere"
    >
      {approval.pushHooks ? (
        <>
          <p className="mb-1">{t(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : (
        <ApprovalText text={approval.detail || approval.requestKind} />
      )}
      {approval.appName ? <p className="mt-2 text-muted-foreground">{approval.appName}</p> : null}
      {approval.responseCapability !== "live" ? (
        <p className="mt-2 flex flex-wrap items-center gap-x-2 text-calm-attention">
          {t("This thread's agent process has ended, so the request can't be answered.")}
          <InlineButton
            disabled={!canRespond}
            onClick={() =>
              void interrupt({
                environmentId: entry.thread.environmentId,
                input: { threadId: entry.thread.threadId },
              })
            }
          >
            {t("Stop agent")}
          </InlineButton>
        </p>
      ) : null}
      {approval.reason ? <p className="mt-2 text-muted-foreground">{approval.reason}</p> : null}
      {approval.fullAccessOverride ? (
        <p className="mt-2 text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, t)}
        </p>
      ) : null}
      <div className="mt-2">
        <ComposerPendingApprovalActions
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={async (requestId, decision) => {
            if (!canRespond || responding) return;
            onAnswer("sending");
            const result = await respond({
              environmentId: entry.thread.environmentId,
              input: { threadId: entry.thread.threadId, requestId, decision },
            });
            if (result._tag === "Success") {
              onAnswer("sent");
              return result;
            }
            if (isAtomCommandInterrupted(result)) {
              onAnswer("failed");
              return result;
            }
            const failure = squashAtomCommandFailure(result);
            onAnswer(
              "failed",
              failure instanceof Error ? failure.message : t("Failed to submit approval decision."),
            );
            return result;
          }}
        />
      </div>
      {error !== undefined ? (
        <p role="alert" className="mt-2 text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function ChildThreadApprovals({ approvals }: { approvals: readonly ChildThreadApproval[] }) {
  const [selected, setSelected] = useState<{ key: string; index: number } | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  // An answered card stays locked, and is shown until the thread drops the request.
  const [answeredKeys, setAnsweredKeys] = useState<readonly string[]>([]);
  // Paging remounts the card, so a failed answer is remembered here until it is sent again.
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const found = approvals.findIndex((entry) => approvalKey(entry) === selected?.key);
  const index = found >= 0 ? found : Math.min(selected?.index ?? 0, approvals.length - 1);
  const entry = approvals[index];
  const key = entry ? approvalKey(entry) : null;
  if (key && (selected?.key !== key || selected.index !== index)) setSelected({ key, index });
  if (!key && selected) setSelected(null);
  if (!entry || !key) return null;
  const pending = pendingKey === key;
  const count =
    approvals.length > 1
      ? t("{current} of {total}", { current: index + 1, total: approvals.length })
      : null;
  const onPage = (next: number) => {
    const target = approvals[next];
    if (!pending && target) setSelected({ key: approvalKey(target), index: next });
  };
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root density="spacious">
        <div className="min-w-0 text-xs wrap-anywhere">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            {/* The card mounts with its text, which only an alert reads out. The count is part of
                it, so a request that joins the shown one is read out too. */}
            <p
              role="alert"
              aria-atomic="true"
              className="relative min-w-0 flex-1 max-h-20 overflow-y-auto font-medium"
            >
              {t("Approval needed from {title}", { title: threadDisplayTitle(entry) })}
              {count === null ? null : <span className="sr-only"> · {count}</span>}
            </p>
            {count !== null ? (
              <div className="flex items-center gap-2 tabular-nums pointer-coarse:gap-4">
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={t("Previous approval")}
                  aria-disabled={pending || index === 0}
                  onClick={() => onPage(index - 1)}
                >
                  <ChevronLeftIcon className="rtl:rotate-180" />
                </Button>
                <span aria-hidden="true">{count}</span>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={t("Next approval")}
                  aria-disabled={pending || index === approvals.length - 1}
                  onClick={() => onPage(index + 1)}
                >
                  <ChevronRightIcon className="rtl:rotate-180" />
                </Button>
              </div>
            ) : null}
          </div>

          <ComposerBanner.Scroll key={key}>
            <ChildApproval
              entry={entry}
              responding={pending || answeredKeys.includes(key)}
              error={errors.get(key)}
              onAnswer={(state, error) => {
                setPendingKey((current) =>
                  state === "sending" ? key : current === key ? null : current,
                );
                if (state === "sent") setAnsweredKeys((keys) => [...keys, key]);
                setErrors((current) => {
                  const next = new Map(current);
                  if (error === undefined) next.delete(key);
                  else next.set(key, error);
                  return next;
                });
              }}
            />
          </ComposerBanner.Scroll>
        </div>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
