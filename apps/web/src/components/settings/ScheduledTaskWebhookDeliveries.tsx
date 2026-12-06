import { useState, type ReactNode } from "react";
import type {
  EnvironmentId,
  ScheduledTask,
  ScheduledTaskWebhookDeliverySummary,
} from "@t3tools/contracts";

import { t, tn } from "~/i18n";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import {
  SheetClose,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetPanel,
  SheetTitle,
} from "../ui/sheet";
import { ScheduledRelativeLabel } from "./ScheduledTaskParts";
import { webhookDeliveryLabel } from "./scheduledTasksSettings.logic";

function deliveryOutcomeVariant(outcome: string) {
  if (outcome === "accepted") return "success";
  if (
    outcome === "duplicate" ||
    outcome === "coalesced" ||
    outcome === "disabled" ||
    outcome === "rate_limited" ||
    outcome === "expired"
  ) {
    return "warning";
  }
  if (outcome === "dispatch_failed" || outcome === "rejected_signature") return "error";
  return "outline";
}

/** The sheet body listing a webhook task's recent requests; the sheet owns its popup and close. */
export function WebhookDeliveries({
  environmentId,
  task,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
}) {
  const deliveriesQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTaskWebhookDeliveries({
      environmentId,
      input: { id: task.id, acceptAnyOutcome: true },
    }),
  );
  const [selectedId, setSelectedId] = useState<ScheduledTaskWebhookDeliverySummary["id"] | null>(
    null,
  );
  const selectedQuery = useEnvironmentQuery(
    selectedId === null
      ? null
      : serverEnvironment.scheduledTaskWebhookDelivery({
          environmentId,
          input: { id: task.id, deliveryId: selectedId, acceptAnyOutcome: true },
        }),
  );
  const deliveries = deliveriesQuery.data?.deliveries ?? null;
  const selected = selectedQuery.data?.delivery ?? null;
  const error = selectedId === null ? deliveriesQuery.error : selectedQuery.error;

  return (
    <>
      <SheetHeader>
        <SheetTitle>{t("Deliveries · {name}", { name: task.title })}</SheetTitle>
        <SheetDescription>{t("Recent requests to this task's webhook URL.")}</SheetDescription>
      </SheetHeader>
      <SheetPanel>
        {error ? <p className="text-sm text-destructive-foreground">{error}</p> : null}
        {selectedId !== null && selected === null && selectedQuery.error === null ? (
          <p className="text-sm text-muted-foreground" role="status">
            {t("Loading delivery…")}
          </p>
        ) : selected ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Badge
                variant={deliveryOutcomeVariant(
                  selected.pendingWindow ? "coalesced" : selected.outcome,
                )}
              >
                {webhookDeliveryLabel(selected)}
              </Badge>
              <span>
                {selected.method} · <ScheduledRelativeLabel value={selected.receivedAt} />
              </span>
              {selected.signatureVerified ? (
                <span className="text-muted-foreground">{t("Signature verified")}</span>
              ) : null}
            </div>
            {selected.error ? (
              <p
                className={
                  selected.outcome === "filtered"
                    ? "text-sm text-muted-foreground"
                    : "text-sm text-destructive-foreground"
                }
              >
                {selected.error}
              </p>
            ) : null}
            <DeliveryBlock
              title={selected.pendingWindow ? t("Scheduled run") : t("Prompt sent to the agent")}
            >
              {selected.renderedPrompt ??
                (selected.pendingWindow
                  ? t("Run scheduled when the window closes; no run started yet.")
                  : t("No run was started for this request."))}
            </DeliveryBlock>
            {selected.missingFields.length > 0 ? (
              <p className="text-sm text-muted-foreground">
                {t("Empty placeholders: {names}", { names: selected.missingFields.join(", ") })}
              </p>
            ) : null}
            <DeliveryBlock title={t("Headers")}>
              {Object.entries(selected.headers)
                .map(([name, value]) => `${name}: ${value}`)
                .join("\n")}
            </DeliveryBlock>
            {selected.query ? (
              <DeliveryBlock title={t("Query")}>{selected.query}</DeliveryBlock>
            ) : null}
            <DeliveryBlock title={selected.bodyTruncated ? t("Body (truncated)") : t("Body")}>
              {selected.body || t("(empty)")}
            </DeliveryBlock>
          </div>
        ) : selectedId !== null ? null : deliveries === null ? (
          <p className="text-sm text-muted-foreground" role="status">
            {t("Loading deliveries…")}
          </p>
        ) : deliveries.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("No requests yet.")}</p>
        ) : (
          <ul className="divide-y divide-border">
            {deliveries.map((delivery) => (
              <li key={delivery.id}>
                <button
                  type="button"
                  className="flex w-full flex-wrap items-center gap-2 py-2 text-left text-sm hover:bg-accent/40"
                  onClick={() => setSelectedId(delivery.id)}
                >
                  <Badge
                    variant={deliveryOutcomeVariant(
                      delivery.pendingWindow ? "coalesced" : delivery.outcome,
                    )}
                  >
                    {webhookDeliveryLabel(delivery)}
                  </Badge>
                  <span>{delivery.method}</span>
                  <span className="text-muted-foreground">
                    <ScheduledRelativeLabel value={delivery.receivedAt} />
                  </span>
                  {delivery.outcome === "filtered" && delivery.error ? (
                    <span className="text-muted-foreground">{delivery.error}</span>
                  ) : null}
                  {delivery.missingFields.length > 0 ? (
                    <span className="text-muted-foreground">
                      {tn(
                        delivery.missingFields.length,
                        "{count} empty placeholder",
                        "{count} empty placeholders",
                      )}
                    </span>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        )}
      </SheetPanel>
      <SheetFooter>
        {selectedId !== null ? (
          <Button variant="outline" size="sm" onClick={() => setSelectedId(null)}>
            {t("Back")}
          </Button>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={deliveriesQuery.isPending}
            onClick={deliveriesQuery.refresh}
          >
            {t("Refresh")}
          </Button>
        )}
        <SheetClose render={<Button size="sm" />}>{t("Done")}</SheetClose>
      </SheetFooter>
    </>
  );
}

function DeliveryBlock({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <Label>{title}</Label>
      <pre className="max-h-64 overflow-auto rounded-md bg-muted p-2 text-xs whitespace-pre-wrap break-all">
        {children}
      </pre>
    </div>
  );
}
