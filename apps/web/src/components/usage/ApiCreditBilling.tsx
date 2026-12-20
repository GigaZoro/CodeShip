import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  type ApiCreditAccountView,
  type SaveApiCreditBilling,
  type PrepareApiCreditBilling,
  apiCreditBillingReview,
  apiCreditBillingAction,
  apiCreditBillingCopy,
} from "@t3tools/shared/apiCredits";
import { useRef, useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
  DialogTrigger,
  DialogPopup,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { t } from "~/i18n";

type AccountProps = { readonly account: ApiCreditAccountView; readonly now: number };

export function ApiCreditBilling({
  environmentId,
  account,
  now,
}: AccountProps & { readonly environmentId: EnvironmentId }) {
  const prepare = useAtomCommand(serverEnvironment.prepareApiCreditBilling, {
    reportFailure: false,
  });
  const confirm = useAtomCommand(serverEnvironment.confirmApiCreditBilling, {
    reportFailure: false,
  });
  const lift = useAtomCommand(serverEnvironment.liftApiCreditChargeStop, { reportFailure: false });
  const permission =
    account.state === "charge_stopped"
      ? serverEnvironment.liftApiCreditChargeStop.permissionAtom(environmentId)
      : serverEnvironment.confirmApiCreditBilling.permissionAtom(environmentId);
  const allowed = useAtomValue(permission);
  if (!allowed) return null;
  const onPrepare: PrepareApiCreditBilling = async (input) => {
    const result = await prepare({ environmentId, input });
    if (result._tag === "Success") return { reviewId: result.value };
    const cause = squashAtomCommandFailure(result);
    return {
      error:
        cause instanceof Error
          ? cause.message
          : t("Could not confirm billing. Refresh credits and try again."),
    };
  };
  const onSave: SaveApiCreditBilling = async (action) => {
    const result =
      action.kind === "lift"
        ? await lift({ environmentId, input: action.input })
        : await confirm({ environmentId, input: action.input });
    if (result._tag === "Success") return null;
    const cause = squashAtomCommandFailure(result);
    return cause instanceof Error
      ? cause.message
      : t("Could not confirm billing. Refresh credits and try again.");
  };
  return (
    <BillingReview
      key={JSON.stringify([
        environmentId,
        account.instanceId,
        account.grantUsd,
        account.cycleEnd,
        account.expiresAt,
        account.chargeStoppedAt,
      ])}
      account={account}
      now={now}
      onPrepare={onPrepare}
      onSave={onSave}
    />
  );
}

export function BillingReview({
  account,
  now,
  onSave,
  onPrepare,
}: AccountProps & {
  readonly onSave: SaveApiCreditBilling;
  readonly onPrepare: PrepareApiCreditBilling;
}) {
  const request = useRef(0);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [expiresUtc, setExpiresUtc] = useState("");
  const [accountName, setAccountName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copy = apiCreditBillingCopy(account);
  const action = apiCreditBillingAction(
    account,
    { reviewId, confirmed, expiresUtc, accountName },
    now,
  );
  const waiting = reviewId === null && error === null;
  async function begin() {
    const id = ++request.current;
    setOpen(true);
    const result = await onPrepare(apiCreditBillingReview(account));
    if (request.current !== id) return;
    if ("error" in result) setError(result.error);
    else setReviewId(result.reviewId);
  }
  const close = () => {
    request.current++;
    setReviewId(null);
    setOpen(false);
    setConfirmed(false);
    setExpiresUtc("");
    setAccountName("");
    setError(null);
  };
  async function submit() {
    if (!action || pending) return;
    setPending(true);
    const failure = await onSave(action);
    setPending(false);
    if (failure !== null) {
      setReviewId(null);
      setError(failure);
    } else close();
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) {
          if (next) void begin();
          else close();
        }
      }}
    >
      <DialogTrigger render={<Button size="sm" variant="outline" aria-label={copy.review} />}>
        {t("Review billing")}
      </DialogTrigger>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.review}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <p className="text-sm text-muted-foreground">{copy.instructions}</p>
          {waiting ? <p role="status">{t("Loading…")}</p> : null}
          <label className="grid gap-1.5 text-sm">
            <span>{copy.expiry}</span>
            <Input
              disabled={!reviewId || pending}
              value={expiresUtc}
              onChange={(event) => setExpiresUtc(event.target.value)}
              aria-label={copy.expiry}
              autoComplete="off"
            />
            <span className="text-xs text-muted-foreground">{copy.pattern}</span>
          </label>
          <label className="flex min-h-8 items-start gap-2 text-sm">
            <Checkbox
              checked={confirmed}
              onCheckedChange={setConfirmed}
              disabled={!reviewId || pending}
              aria-label={copy.statement}
            />
            <span>{copy.statement}</span>
          </label>
          {copy.lifting ? (
            <label className="grid gap-1.5 text-sm">
              <span className="break-words">{copy.typeAccount}</span>
              <Input
                autoComplete="off"
                spellCheck={false}
                value={accountName}
                disabled={!reviewId || pending}
                aria-label={copy.typeAccount}
                onChange={(event) => setAccountName(event.target.value)}
              />
            </label>
          ) : null}
          {error ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              {error}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={close}>
            {t("Cancel")}
          </Button>
          <Button
            disabled={!action || pending}
            variant={copy.lifting ? "destructive" : "default"}
            onClick={() => void submit()}
          >
            {pending ? t("Saving...") : copy.title}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
