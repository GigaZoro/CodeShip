import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import type { AddLinkedMachineRoute } from "@t3tools/client-runtime/link-request";
import {
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { pairsThroughLink } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId, PeerLinkSummary } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { useId, useState } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { connectPairing as connectPairingAtom } from "~/connection/onboarding";
import { t } from "~/i18n";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { usePairThroughLink } from "~/state/proofKeyRecovery";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { stackedThreadToast, toastManager } from "../ui/toast";

const failureToast = (description: string) =>
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: t("Could not add the machine to this app"),
      description,
    }),
  );

const addedToast = (name: string) =>
  toastManager.add({
    type: "success",
    title: t("Added {name} to this app", { name }),
    description: t("It now shows in the machine list and reconnects on app startup."),
  });

// A probe can finish after the popover that started it has closed.
const manualPairing = Atom.make<readonly AddEnvironmentPrefill[]>([]).pipe(
  Atom.withLabel("linked-machine:manual-pairing"),
);

export function AddLinkedMachineAction({
  viaEnvironmentId,
  link,
  route,
  onLeave,
}: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly link: PeerLinkSummary;
  readonly route: Exclude<AddLinkedMachineRoute, { readonly kind: "in-app" }>;
  readonly onLeave?: (() => void) | undefined;
}) {
  const register = useAtomCommand(environmentCatalog.register, { reportFailure: false });
  const mayPair = useAtomValue(peerLinkEnvironment.pairClient.permissionAtom(viaEnvironmentId));
  const pairThroughLink = usePairThroughLink();
  const openManual = useAtomSet(manualPairing);
  const [busy, setBusy] = useState(false);

  const add = async () => {
    if (busy) return;
    if (route.kind === "pairing") {
      let address = route.host;
      if (mayPair && pairsThroughLink(link, DateTime.nowUnsafe())) {
        setBusy(true);
        const outcome = await pairThroughLink({
          viaEnvironmentId,
          environmentId: link.environmentId,
          label: link.label,
          urls: link.urls,
        });
        setBusy(false);
        if (outcome.type === "connected") {
          addedToast(link.label);
          return;
        }
        if (outcome.type === "manual") address = outcome.host ?? address;
      }
      onLeave?.();
      const request = { environmentId: link.environmentId, label: link.label, host: address };
      openManual((queue) =>
        queue.some((item) => item.environmentId === request.environmentId)
          ? queue
          : [...queue, request],
      );
      return;
    }
    setBusy(true);
    const result = await register(
      new RelayConnectionRegistration({
        target: new RelayConnectionTarget({
          environmentId: link.environmentId,
          label: link.label,
        }),
      }),
    );
    setBusy(false);
    if (result._tag === "Success") addedToast(link.label);
    else if (!isAtomCommandInterrupted(result)) {
      failureToast(String(squashAtomCommandFailure(result)));
    }
  };

  return (
    <Button
      size="xs"
      variant="outline"
      aria-description={link.label}
      aria-disabled={busy}
      aria-busy={busy}
      onClick={() => void add()}
    >
      <span className="grid">
        <span className={busy ? "invisible col-start-1 row-start-1" : "col-start-1 row-start-1"}>
          {t("Add to this app")}
        </span>
        {busy ? <span className="col-start-1 row-start-1">{t("Adding…")}</span> : null}
      </span>
    </Button>
  );
}

export function AddLinkedMachineDialogHost() {
  const [queue, setQueue] = useAtom(manualPairing);
  const request = queue[0];
  return request === undefined ? null : (
    <ManualPairingDialog
      key={request.environmentId}
      link={request}
      onClose={() => setQueue((current) => current.filter((item) => item !== request))}
    />
  );
}

function ManualPairingDialog({
  link,
  onClose,
}: {
  link: AddEnvironmentPrefill;
  onClose: () => void;
}) {
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });
  const [open, setOpen] = useState(true);
  const [host, setHost] = useState(link.host ?? "");
  const [pairingCode, setPairingCode] = useState("");
  const [busy, setBusy] = useState(false);
  const formId = useId();
  const codeId = useId();
  const hintId = useId();

  const addWithCode = async () => {
    if (busy || host.trim() === "" || pairingCode.trim() === "") return;
    setBusy(true);
    const result = await connectPairing({
      host: host.trim(),
      pairingCode: pairingCode.trim(),
      expectedEnvironmentId: link.environmentId,
    });
    setBusy(false);
    if (result._tag === "Success") {
      addedToast(link.label);
      setOpen(false);
      setPairingCode("");
    } else if (!isAtomCommandInterrupted(result)) {
      failureToast(String(squashAtomCommandFailure(result)));
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChangeComplete={(next) => {
        if (!next) onClose();
      }}
      onOpenChange={(next) => {
        if (!next && busy) return;
        if (!next) setPairingCode("");
        setOpen(next);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("Add {name} to this app", { name: link.label })}</DialogTitle>
          <DialogDescription>
            {t(
              "The link lets agents work there. Adding it here also shows the machine in the machine list and lets you open its threads.",
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="space-y-4"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              void addWithCode();
            }}
          >
            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-foreground">{t("Address")}</span>
              <Input
                value={host}
                onChange={(event) => setHost(event.target.value)}
                placeholder={"https://box.example.ts.net"}
                disabled={busy}
                nativeInput
                spellCheck={false}
              />
            </label>
            <div className="space-y-1.5">
              <label htmlFor={codeId} className="block text-xs font-medium text-foreground">
                {t("Pairing code")}
              </label>
              <Input
                id={codeId}
                aria-describedby={hintId}
                value={pairingCode}
                onChange={(event) => setPairingCode(event.target.value)}
                placeholder={t("Paste the code")}
                disabled={busy}
                autoComplete="one-time-code"
                autoFocus
                nativeInput
                spellCheck={false}
              />
              <span id={hintId} className="block text-xs text-muted-foreground">
                {t(
                  "Create a link on {name}: Settings → Machines & access → Authorized clients → Create link, then paste its code here.",
                  { name: link.label },
                )}
              </span>
            </div>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <DialogClose disabled={busy} render={<Button variant="outline" type="button" />}>
            {t("Cancel")}
          </DialogClose>
          <Button
            form={formId}
            type="submit"
            disabled={busy || host.trim() === "" || pairingCode.trim() === ""}
          >
            {busy ? t("Adding…") : t("Add to this app")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
