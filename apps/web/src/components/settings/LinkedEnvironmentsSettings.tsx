import type { ReactNode } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  addLinkedMachineRoute,
  defaultReverseLinkAccess,
  linkRequestFailureMessage,
  linkReverseRequest,
  settlementRequestDetails,
} from "@t3tools/client-runtime/link-request";
import {
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { PlusIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { mintPairingCodeOn } from "~/state/peerPairingCode";
import { peerLinkEnvironment, useLinkableMachines, useOwnLinkUrls } from "~/state/peerLinks";
import { useEnvironments, useRelayEnvironmentDiscovery } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope, usePreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { AddLinkedMachineAction } from "./AddLinkedMachineAction";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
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
  DialogTrigger,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { LinkAccessPicker } from "./LinkAccessPicker";
import { LinkBackOption, toastLinkBackMissing } from "./LinkBackOption";
import { ANOTHER_ADDRESS, LinkMachineSelect } from "./LinkMachineSelect";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useNowMinute } from "../../hooks/useNowMinute";
import { searchableSetting } from "./settingsSearch";
import { t, tn } from "~/i18n";

const failureToast = (title: string, description: string) =>
  toastManager.add(stackedThreadToast({ type: "error", title, description }));

export function SettlementRequestsSection({
  environmentId,
  label,
}: {
  environmentId: EnvironmentId;
  label: string;
}) {
  const decide = useAtomCommand(peerLinkEnvironment.decideSettlement);
  const allowed = useAtomValue(peerLinkEnvironment.decideSettlement.permissionAtom(environmentId));
  const requests = useEnvironmentQuery(
    allowed ? peerLinkEnvironment.settlements({ environmentId, input: {} }) : null,
  );
  const [answering, setAnswering] = useState<string | null>(null);
  if (!allowed) return null;
  const answer = async (
    request: { readonly requestId: string; readonly title: string },
    decision: "approve" | "deny",
  ) => {
    setAnswering(request.requestId);
    const result = await decide({
      environmentId,
      input: { requestId: request.requestId, decision },
    }).finally(() => {
      setAnswering(null);
    });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        data: { source: "user-action" },
        title:
          decision === "approve"
            ? t("Settled {title}", { title: request.title })
            : t("Denied settling {title}", { title: request.title }),
      });
    } else if (!isAtomCommandInterrupted(result)) {
      failureToast(
        t("Could not answer settlement request"),
        String(squashAtomCommandFailure(result)),
      );
      requests.refresh();
    }
  };
  return (
    <SettingsSection
      title={t("Settlement requests · {name}", { name: label })}
      headerAction={
        <Button size="sm" variant="outline" onClick={requests.refresh}>
          {t("Refresh")}
        </Button>
      }
    >
      {requests.error ? (
        <SettingsRow title={t("Could not load settlement requests")} description={requests.error} />
      ) : !requests.data ? (
        <SettingsRow title={t("Loading…")} />
      ) : requests.data.length === 0 ? (
        <SettingsRow title={t("No pending settlement requests")} />
      ) : (
        requests.data.map((request) => (
          <div key={request.requestId} className={ITEM_ROW_CLASSNAME}>
            <p>{t("Settle {title}", { title: request.title })}</p>
            <p>
              {t("Requested by {caller}", { caller: settlementRequestDetails(request).caller })}
            </p>
            <code className="break-all">{settlementRequestDetails(request).action}</code>
            <div className="flex gap-2">
              <Button
                size="sm"
                disabled={answering !== null}
                aria-busy={answering === request.requestId}
                aria-label={t("Approve settling {title} once", { title: request.title })}
                onClick={() => void answer(request, "approve")}
              >
                {answering === request.requestId ? t("Approving…") : t("Approve once")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={answering !== null}
                aria-label={t("Deny settling {title}", { title: request.title })}
                onClick={() => void answer(request, "deny")}
              >
                {t("Deny")}
              </Button>
            </div>
          </div>
        ))
      )}
    </SettingsSection>
  );
}

export function LinkedEnvironmentsSettings({
  environmentId,
  environmentLabel,
  isSearchTarget,
  leading,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly isSearchTarget: boolean;
  /** Rows shown above the link list, such as the switch that allows links at all. */
  readonly leading?: ReactNode;
}) {
  const links = useEnvironmentQuery(peerLinkEnvironment.list({ environmentId, input: {} }));
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const search = searchableSetting("linked-environments");
  return (
    <SettingsSection
      {...(isSearchTarget ? { id: search.id } : {})}
      title={environmentLabel === null ? search.title : `${search.title} · ${environmentLabel}`}
      headerAction={
        canLink ? (
          <LinkEnvironmentAction
            environmentId={environmentId}
            environmentLabel={environmentLabel}
          />
        ) : null
      }
    >
      {leading}
      {links.error ? (
        <SettingsRow title={t("Could not load linked environments")} description={links.error} />
      ) : !links.data ? (
        <SettingsRow title={t("Loading linked environments…")} role="status" />
      ) : links.data.links.length === 0 ? (
        <SettingsRow
          title={t("No linked environments")}
          description={t(
            "Link another machine running T3.CodeShip, such as a VPS, so agents here can launch and drive threads there.",
          )}
        />
      ) : (
        links.data.links.map((link) => (
          <LinkedEnvironmentRow
            key={link.environmentId}
            environmentId={environmentId}
            link={link}
          />
        ))
      )}
    </SettingsSection>
  );
}

function LinkedEnvironmentRow({
  environmentId,
  link,
}: {
  readonly environmentId: EnvironmentId;
  readonly link: PeerLinkSummary;
}) {
  const nowMinute = useNowMinute();
  const health = peerLinkHealth(link, DateTime.makeUnsafe(nowMinute));
  const unlink = useAtomCommand(peerLinkEnvironment.unlink, { label: t("unlink environment") });
  const canUnlink = useAtomValue(peerLinkEnvironment.unlink.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const { environments } = useEnvironments();
  const discovery = useRelayEnvironmentDiscovery();
  const addRoute = addLinkedMachineRoute({
    savedEnvironmentIds: new Set(environments.map((environment) => environment.environmentId)),
    connect: discovery.environments,
    link,
  });
  const forget = async () => {
    const confirmed = await (requestConfirmDialog(
      t(
        'Forget {name}? Agents here stop working there. Revoke "T3.CodeShip · …" in {name}\'s Connections to end the session there too.',
        { name: link.label },
      ),
      { variant: "destructive" },
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setBusy(true);
    const result = await unlink({ environmentId, input: { environmentId: link.environmentId } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      failureToast(t("Could not forget the link"), String(squashAtomCommandFailure(result)));
    }
  };
  const status =
    health.kind === "expired"
      ? t("Expired. Link it again with a new pairing code.")
      : health.kind === "unreachable"
        ? (health.detail ?? t("Not answering right now."))
        : health.kind === "failing"
          ? health.detail
          : health.expiresInDays !== null
            ? tn(health.expiresInDays, "Expires in {count} day", "Expires in {count} days")
            : t("Reachable");
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <ConnectionStatusDot
              tooltipText={status}
              dotClassName={
                health.kind === "reachable"
                  ? health.expiresInDays === null && link.versionWarning === undefined
                    ? "bg-success"
                    : "bg-warning"
                  : health.kind === "expired" || health.kind === "failing"
                    ? "bg-destructive"
                    : "bg-muted-foreground/30"
              }
              pingClassName={null}
            />
            <h3 className="text-sm font-medium text-foreground">{link.label}</h3>
          </div>
          <p className="text-xs text-muted-foreground">
            {t(accessConfig[link.access].label)} · {status}
          </p>
          {link.versionWarning === undefined ? null : (
            <p className="text-xs text-warning-foreground">{link.versionWarning}</p>
          )}
          <p className="truncate text-xs text-muted-foreground/80">{link.urls.join(", ")}</p>
          {addRoute.kind === "in-app" ? null : (
            <p className="text-xs text-muted-foreground">
              {t(
                "Linked for agents only: not in this app's machine list, so it is missing from the sidebar.",
              )}
            </p>
          )}
        </div>
        {canUnlink || addRoute.kind !== "in-app" ? (
          <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
            {addRoute.kind === "in-app" ? null : (
              <AddLinkedMachineAction link={link} route={addRoute} />
            )}
            {canUnlink ? (
              <Button
                size="xs"
                variant="destructive-outline"
                disabled={busy}
                onClick={() => void forget()}
              >
                {busy ? t("Forgetting…") : t("Forget")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function LinkEnvironmentAction({
  environmentId,
  environmentLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
}) {
  const [open, setOpen] = useState(false);
  const machines = useLinkableMachines(environmentId, open);
  const ownUrls = useOwnLinkUrls(environmentId);
  // Null until the user picks; with no other machines known, only an address is left.
  const [choice, setChoice] = useState<string | null>(null);
  const [address, setAddress] = useState("");
  const [pairingCode, setPairingCode] = useState("");
  const [access, setAccess] = useState<AuthMcpClientAccess>("approval-required");
  // Also let the other machine reach this one. The access follows the one chosen above until
  // it is picked on its own.
  const [bothWays, setBothWays] = useState(false);
  const [reverseChoice, setReverseChoice] = useState<AuthMcpClientAccess | null>(null);
  const reverseAccess = reverseChoice ?? defaultReverseLinkAccess(access);
  const [busy, setBusy] = useState(false);
  // Machines whose minting already failed, so the dialog asks for a code instead.
  const [mintFailed, setMintFailed] = useState<ReadonlySet<EnvironmentId>>(new Set());
  // Enter then a click can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const formId = useId();
  const link = useAtomCommand(peerLinkEnvironment.link, { label: t("link environment") });
  const selected = choice ?? (machines.length === 0 ? ANOTHER_ADDRESS : null);
  const machine = machines.find((candidate) => candidate.environmentId === selected) ?? null;
  // This client can mint a code there when it is connected to that
  // environment with a session that may create pairing links.
  const targetId = machine?.environmentId ?? null;
  const connected = usePreparedConnection(targetId);
  const mayMint = useEnvironmentScope(targetId, AuthAccessWriteScope);
  const canMint =
    targetId !== null && Option.isSome(connected) && mayMint && !mintFailed.has(targetId);
  const needsAddress = selected === ANOTHER_ADDRESS || machine?.urls.length === 0;
  const ready =
    selected !== null &&
    (!needsAddress || address.trim().length > 0) &&
    (canMint || pairingCode.trim().length > 0);
  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setChoice(null);
      setAddress("");
      setPairingCode("");
      setAccess("approval-required");
      setBothWays(false);
      setReverseChoice(null);
      setMintFailed(new Set());
    }
  };
  // Settles to the code to link with, or null after reporting why there is none.
  const resolvePairingCode = async () => {
    if (!canMint || targetId === null) return pairingCode.trim();
    const minted = await mintPairingCodeOn(targetId, access);
    if (Result.isSuccess(minted)) return minted.success;
    setMintFailed((failed) => new Set(failed).add(targetId));
    failureToast(t("Could not link the environment"), linkRequestFailureMessage(minted.failure));
    return null;
  };
  const otherName = machine?.label ?? t("that machine");
  const reverse = linkReverseRequest({
    wanted: bothWays,
    forward: access,
    access: reverseAccess,
    urls: ownUrls,
  });
  const reversing = reverse !== undefined;
  const submit = async () => {
    const [url, ...alternateUrls] =
      machine === null || needsAddress ? [address.trim()] : machine.urls;
    if (inFlight.current || !ready || url === undefined) return;
    inFlight.current = true;
    setBusy(true);
    const code = await resolvePairingCode();
    const result =
      code === null
        ? null
        : await link({
            environmentId,
            input: {
              url,
              ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
              ...(machine === null
                ? {}
                : { expectedEnvironmentId: machine.environmentId, expectedLabel: machine.label }),
              pairingCode: code,
              access,
              ...(reverse === undefined ? {} : { reverse }),
            },
          });
    inFlight.current = false;
    setBusy(false);
    if (result === null) return;
    if (result._tag === "Success") {
      const name = result.value.label;
      const back = result.value.back;
      if (reversing && back?.status !== "linked") {
        // The link made here stands; only the way back is missing.
        toastLinkBackMissing(name, environmentLabel);
      } else {
        toastManager.add({
          type: "success",
          title: reversing ? t("Linked {name} both ways", { name }) : t("Linked {name}", { name }),
        });
      }
      handleOpenChange(false);
    } else if (!isAtomCommandInterrupted(result)) {
      failureToast(t("Could not link the environment"), String(squashAtomCommandFailure(result)));
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        handleOpenChange(next);
      }}
    >
      <DialogTrigger
        render={
          <Button size="xs" variant="default">
            <PlusIcon className="size-3" />
            {t("Link")}
          </Button>
        }
      />
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("Link an environment")}</DialogTitle>
          <DialogDescription>
            {t(
              "Agents here can then launch, message and wait on threads there. It appears in that environment's Connections, where it can be revoked.",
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
              void submit();
            }}
          >
            {machines.length > 0 ? (
              <LinkMachineSelect
                machines={machines}
                value={selected}
                disabled={busy}
                onChange={setChoice}
              />
            ) : null}
            {machine?.linked ? (
              <p className="text-xs text-muted-foreground">
                {t("Already linked. Linking again renews it with the access you pick.")}
              </p>
            ) : null}
            {needsAddress ? (
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-foreground">{t("Address")}</span>
                <Input
                  value={address}
                  onChange={(event) => {
                    setAddress(event.target.value);
                    // Machines found after typing began must not hide the address being typed.
                    if (choice === null) setChoice(ANOTHER_ADDRESS);
                  }}
                  placeholder={"https://box.example.ts.net"}
                  disabled={busy}
                  autoFocus={machines.length === 0}
                  nativeInput
                  spellCheck={false}
                />
                {machine !== null ? (
                  <span className="block text-xs text-muted-foreground">
                    {t(
                      "This app has no address for {name} that another machine can reach. Enter its https or Tailscale address.",
                      { name: machine.label },
                    )}
                  </span>
                ) : null}
              </label>
            ) : null}
            {selected === null || canMint ? null : (
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-foreground">
                  {t("Pairing code")}
                </span>
                <Input
                  value={pairingCode}
                  onChange={(event) => setPairingCode(event.target.value)}
                  placeholder={
                    machine === null
                      ? t("From that environment's Connections, or t3 pair there")
                      : t("Paste the code")
                  }
                  disabled={busy}
                  autoComplete="one-time-code"
                  nativeInput
                  spellCheck={false}
                />
                {machine !== null ? (
                  <span className="block text-xs text-muted-foreground">
                    {t(
                      "Create a link on {name}: Settings → Connections → Create link, then paste its code here.",
                      { name: machine.label },
                    )}
                  </span>
                ) : null}
              </label>
            )}
            <LinkAccessPicker value={access} onChange={setAccess} disabled={busy} />
            <LinkBackOption
              name={otherName}
              here={environmentLabel}
              forwardAccess={access}
              checked={bothWays}
              onCheckedChange={setBothWays}
              reverseAccess={reverseAccess}
              onReverseAccessChange={setReverseChoice}
              disabled={busy}
            />
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <DialogClose disabled={busy} render={<Button variant="outline" type="button" />}>
            {t("Cancel")}
          </DialogClose>
          <Button form={formId} type="submit" disabled={busy || !ready}>
            {busy ? t("Linking…") : t("Link")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
