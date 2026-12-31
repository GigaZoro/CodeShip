import { useAtomValue } from "@effect/atom-react";
import {
  linkBackBlockLabel,
  linkBatchFailureLabel,
  linkWithMintedCode,
} from "@t3tools/client-runtime/link-batch";
import {
  addLinkedMachineRoute,
  ANOTHER_ADDRESS,
  defaultReverseLinkAccess,
  linkBackShortfall,
  linkRequestFailureMessage,
  linkReverseRequest,
  settlementRequestDetails,
} from "@t3tools/client-runtime/link-request";
import {
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
  type PeerLinkSummary,
  peerLinkAccessAllowsLinkBack,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { peerLinkHealth, type PeerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { PlusIcon } from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useEnvironment } from "~/state/environments";
import { mintPairingCodeOn } from "~/state/peerPairingCode";
import {
  peerLinkEnvironment,
  useLinkableMachines,
  useOwnLinkUrls,
  useLinkBackOffers,
  useLinkThroughRoutes,
} from "~/state/peerLinks";
import { useEnvironments, useRelayEnvironmentDiscovery } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope, usePreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { AddLinkedMachineAction } from "./AddLinkedMachineAction";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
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
import { LinkBackOption, toastLinkBackShortfall } from "./LinkBackOption";
import { LinkAddressWarning, LinkMachineSelect } from "./LinkMachineSelect";
import { LinkSeveralEnvironmentsAction } from "./LinkSeveralEnvironments";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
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
  // Links made outside this client bump nothing the shared list reads, so showing the panel
  // asks again. Listing probes every linked environment, too costly for a timer nobody asked for.
  // A list still loading counts as read now, so the next return to the window asks again.
  useLiveRefresh(
    () => {
      if (!links.isPending) links.refresh();
    },
    {
      key: `linked-environments:${environmentId}`,
      intervalMs: null,
      refreshOnShow: true,
    },
  );
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const search = searchableSetting("linked-environments");
  // A batch needs at least two other machines this app has saved.
  const otherMachines = useEnvironments().environments.length - 1;
  return (
    <SettingsSection
      {...(isSearchTarget ? { id: search.id } : {})}
      title={environmentLabel === null ? search.title : `${search.title} · ${environmentLabel}`}
      headerAction={
        canLink ? (
          <div className="flex items-center gap-2">
            {otherMachines > 1 ? (
              <LinkSeveralEnvironmentsAction environmentId={environmentId} />
            ) : null}
            <LinkEnvironmentAction environmentId={environmentId} />
          </div>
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
  const canUnlink = useAtomValue(peerLinkEnvironment.unlink.permissionAtom(environmentId));
  const { environments } = useEnvironments();
  const discovery = useRelayEnvironmentDiscovery();
  const addRoute = addLinkedMachineRoute({
    savedEnvironmentIds: new Set(environments.map((environment) => environment.environmentId)),
    connect: discovery.environments,
    link,
  });
  const { busy, forget } = useForgetPeerLink(environmentId, link);
  const status = peerLinkStatusText(health);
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
              {t("Linked for agents only. Add it to this app to open its threads.")}
            </p>
          )}
        </div>
        {canUnlink || addRoute.kind !== "in-app" ? (
          <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
            {addRoute.kind === "in-app" ? null : (
              <AddLinkedMachineAction
                viaEnvironmentId={environmentId}
                link={link}
                route={addRoute}
              />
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

function LinkEnvironmentAction({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const [open, setOpen] = useState(false);
  return (
    <LinkEnvironmentDialog
      environmentId={environmentId}
      open={open}
      onOpenChange={setOpen}
      trigger={
        <DialogTrigger
          render={
            <Button size="xs" variant="default">
              <PlusIcon className="size-3" />
              {t("Link")}
            </Button>
          }
        />
      }
    />
  );
}

/** What the link dialog opens with when something other than its own button opened it. */
export interface LinkEnvironmentPrefill {
  /** The machine to link to, by environment id, or `ANOTHER_ADDRESS` with `address`. */
  readonly choice: string | null;
  readonly address?: string;
  /**
   * With `address`: the machine there, and one of this app's that links to it at full access and
   * so can get the pairing code from it.
   */
  readonly through?: {
    readonly viaEnvironmentId: EnvironmentId;
    readonly environmentId: EnvironmentId;
    readonly label: string;
  };
}

/**
 * The one link flow. When this client is connected to the picked machine and may create pairing
 * links there, it mints the code itself; otherwise it asks for one.
 */
export function LinkEnvironmentDialog({
  environmentId,
  open,
  onOpenChange,
  trigger = null,
  prefill,
}: {
  readonly environmentId: EnvironmentId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly trigger?: ReactNode;
  readonly prefill?: LinkEnvironmentPrefill;
}) {
  const setOpen = onOpenChange;
  // Named in the title: from the map, nothing else on screen says which machine is linking.
  const source = useEnvironment(environmentId);
  const saved = useLinkableMachines(environmentId, open);
  const routes = useLinkThroughRoutes(environmentId, open);
  // Machines this app has no entry for are still pickable when one of its environments links
  // to them at full access.
  const machines = [
    ...saved,
    ...[...routes.values()]
      .filter((route) => saved.every((machine) => machine.environmentId !== route.environmentId))
      .map((route) => ({
        environmentId: route.environmentId,
        label: route.label,
        machine: "server" as const,
        connected: false,
        connectOnly: false,
        linked: false,
        urls: route.urls,
      })),
  ];
  const ownUrls = useOwnLinkUrls(environmentId);
  // Null until the user picks; with no other machines known, only an address is left.
  const [choice, setChoice] = useState<string | null>(prefill?.choice ?? null);
  const [address, setAddress] = useState(prefill?.address ?? "");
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
  const linkOnTarget = useAtomCommand(peerLinkEnvironment.link, {
    label: "link environment back",
    // The failure cause holds the request, and with it the code; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const pairThrough = useAtomCommand(peerLinkEnvironment.pairLink, {
    label: "pair link through a linked environment",
    // The answer is a credential; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  // Machines that would not give a code through a link, so the dialog asks for one instead.
  const [throughFailed, setThroughFailed] = useState<ReadonlySet<EnvironmentId>>(new Set());
  const [alsoLinkBack, setAlsoLinkBack] = useState(false);
  const selected = choice ?? (machines.length === 0 ? ANOTHER_ADDRESS : null);
  // Only for the machine the dialog opened for: another choice or address is another machine.
  const prefilledThrough =
    prefill?.through !== undefined &&
    selected === ANOTHER_ADDRESS &&
    address === (prefill.address ?? "")
      ? prefill.through
      : null;
  const machine = machines.find((candidate) => candidate.environmentId === selected) ?? null;
  const targetId = machine?.environmentId ?? null;
  const connected = usePreparedConnection(targetId);
  const mayMint = useEnvironmentScope(targetId, AuthAccessWriteScope);
  // A picked machine that left the list has no address here either.
  const needsAddress = selected !== null && (machine === null || machine.urls.length === 0);
  // This client mints a code there when it is connected with a session that may
  // create pairing links, and only for its own addresses: anything can answer
  // as that machine at one typed in, so that one gets a code the user fetched.
  const canMint =
    targetId !== null &&
    !needsAddress &&
    Option.isSome(connected) &&
    mayMint &&
    !mintFailed.has(targetId);
  // Minting with this client's own session there comes first: it needs no third machine.
  const throughCandidate =
    prefilledThrough ?? (targetId === null || canMint ? null : (routes.get(targetId) ?? null));
  const via = useEnvironment(throughCandidate?.viaEnvironmentId ?? null);
  // The environment holding the link refuses a level this client's session there does not hold.
  const mayPairThrough = useAtomValue(
    peerLinkEnvironment.pairLink.permissionAtom(
      throughCandidate?.viaEnvironmentId ?? null,
      throughCandidate === null
        ? undefined
        : { environmentId: throughCandidate.environmentId, access },
    ),
  );
  const through =
    throughCandidate !== null &&
    via !== null &&
    mayPairThrough &&
    !throughFailed.has(throughCandidate.environmentId)
      ? throughCandidate
      : null;
  const linkBack = useLinkBackOffers(environmentId, targetId === null ? [] : [targetId], open);
  const backOffer = linkBack.offerFor(targetId);
  const ready =
    through !== null ||
    (selected !== null &&
      (!needsAddress || address.trim().length > 0) &&
      (canMint || pairingCode.trim().length > 0));
  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setChoice(prefill?.choice ?? null);
      setAddress(prefill?.address ?? "");
      setPairingCode("");
      setAccess("approval-required");
      setBothWays(false);
      setReverseChoice(null);
      setMintFailed(new Set());
      setThroughFailed(new Set());
      setAlsoLinkBack(false);
    }
  };
  // Settles to what to link with, or null after reporting why the linked machine gave no code.
  const resolveThrough = async (target: NonNullable<typeof through>) => {
    const asked = await pairThrough({
      environmentId: target.viaEnvironmentId,
      input: { environmentId: target.environmentId, access },
    });
    if (asked._tag === "Success" && asked.value.type === "credential") {
      const [url, ...alternateUrls] = asked.value.urls;
      if (url !== undefined) {
        return {
          url,
          ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
          expectedEnvironmentId: asked.value.environmentId,
          expectedLabel: asked.value.label,
          pairingCode: asked.value.credential,
        };
      }
    }
    if (asked._tag === "Failure" && isAtomCommandInterrupted(asked)) return null;
    setThroughFailed((failed) => new Set(failed).add(target.environmentId));
    failureToast(
      t("{via} could not get a pairing code from {target}", {
        via: via?.label ?? "",
        target: target.label,
      }),
      t("Enter its address and a pairing code from it instead."),
    );
    return null;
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
    const throughInput = through === null ? null : await resolveThrough(through);
    const code = through === null ? await resolvePairingCode() : null;
    const result =
      through !== null
        ? throughInput === null
          ? null
          : await link({
              environmentId,
              input: { ...throughInput, access, ...(reverse === undefined ? {} : { reverse }) },
            })
        : code === null
          ? null
          : await link({
              environmentId,
              input: {
                url,
                ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
                // A typed address links alone: only this app's own addresses name a machine.
                ...(machine === null || needsAddress
                  ? {}
                  : { expectedEnvironmentId: machine.environmentId, expectedLabel: machine.label }),
                pairingCode: code,
                access,
                ...(reverse === undefined ? {} : { reverse }),
              },
            });
    // The link back is its own link, made on the other machine: it never undoes this one.
    const back =
      result?._tag === "Success" &&
      !peerLinkAccessAllowsLinkBack(access) &&
      alsoLinkBack &&
      backOffer.kind === "offered" &&
      linkBack.source !== null &&
      targetId !== null &&
      // A typed address can answer as another machine: the picked one links back only if it did.
      result.value.environmentId === targetId
        ? await linkWithMintedCode({
            machine: linkBack.source,
            access,
            mint: mintPairingCodeOn,
            link: async (input) => {
              const reverse = await linkOnTarget({ environmentId: targetId, input });
              return reverse._tag === "Success"
                ? Result.succeed(reverse.value)
                : Result.fail(squashAtomCommandFailure(reverse));
            },
          })
        : null;
    inFlight.current = false;
    setBusy(false);
    if (result === null) return;
    if (result._tag === "Success") {
      const shortfall = linkBackShortfall(reversing, result.value);
      if (shortfall !== undefined) {
        toastLinkBackShortfall(shortfall, result.value.label, source?.label ?? null);
      } else {
        const names = { source: source?.label ?? "", target: result.value.label };
        toastManager.add({
          type: "success",
          title:
            result.value.back?.status === "linked" || back?.kind === "linked"
              ? t("Linked {source} and {target} both ways", names)
              : t("Linked {label}", { label: result.value.label }),
        });
        if (back?.kind === "failed") {
          failureToast(
            t("Could not link {target} back to {source}", names),
            back.detail ?? linkBatchFailureLabel(back.failure, t),
          );
        }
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
      {trigger}
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {source === null
              ? t("Link an environment")
              : through !== null
                ? t("Link {source} to {target}", { source: source.label, target: through.label })
                : machine === null
                  ? t("Link {label} to another machine", { label: source.label })
                  : t("Link {source} to {target}", { source: source.label, target: machine.label })}
          </DialogTitle>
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
            {machines.length > 0 && (through === null || through !== prefilledThrough) ? (
              <LinkMachineSelect
                machines={machines}
                value={selected}
                disabled={busy}
                onChange={(next) => {
                  // The opt-in names one machine: it does not carry over to another.
                  if (next !== selected) {
                    setAlsoLinkBack(false);
                    setBothWays(false);
                    setReverseChoice(null);
                  }
                  setChoice(next);
                }}
              />
            ) : null}
            {machine?.linked ? (
              <p className="text-xs text-muted-foreground">
                {t("Already linked. Linking again renews it with the access you pick.")}
              </p>
            ) : null}
            {through !== null ? (
              <p className="text-xs text-muted-foreground">
                {t(
                  "{via} links to {target} at full access, so it gets the pairing code. No code to paste.",
                  { via: via?.label ?? "", target: through.label },
                )}
              </p>
            ) : null}
            {needsAddress && through === null ? (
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
            {needsAddress && through === null && address.trim() ? (
              <LinkAddressWarning address={address} />
            ) : null}
            {selected === null || canMint || through !== null ? null : (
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
                      "Create a link on {name}: Settings → Machines & access → Authorized clients → Create link, then paste its code here.",
                      { name: machine.label },
                    )}
                  </span>
                ) : null}
              </label>
            )}
            <LinkAccessPicker value={access} onChange={setAccess} disabled={busy} />
            {peerLinkAccessAllowsLinkBack(access) ? (
              <LinkBackOption
                name={otherName}
                here={source?.label ?? null}
                forwardAccess={access}
                checked={bothWays}
                onCheckedChange={setBothWays}
                reverseAccess={reverseAccess}
                onReverseAccessChange={setReverseChoice}
                disabled={busy}
              />
            ) : machine === null || source === null ? null : backOffer.kind === "offered" ? (
              <label className="flex cursor-pointer items-start gap-2.5 text-sm has-data-disabled:cursor-default">
                <Checkbox
                  checked={alsoLinkBack}
                  disabled={busy}
                  onCheckedChange={setAlsoLinkBack}
                />
                <span className="min-w-0 space-y-0.5">
                  <span className="block font-medium text-foreground">
                    {t("Also link {target} back to {source}", {
                      source: source.label,
                      target: machine.label,
                    })}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {t("Agents on {target} can then work on {source} too.", {
                      source: source.label,
                      target: machine.label,
                    })}
                  </span>
                </span>
              </label>
            ) : backOffer.kind === "blocked" ? (
              <p className="text-xs text-muted-foreground">
                {linkBackBlockLabel(
                  backOffer.reason,
                  { source: source.label, target: machine.label },
                  t,
                )}
              </p>
            ) : null}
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

/** What a link's health means for the user, in a sentence. */
export function peerLinkStatusText(health: PeerLinkHealth): string {
  return health.kind === "expired"
    ? t("Expired. Link it again with a new pairing code.")
    : health.kind === "unreachable"
      ? (health.detail ?? t("Not answering right now."))
      : health.kind === "failing"
        ? health.detail
        : health.expiresInDays !== null
          ? tn(health.expiresInDays, "Expires in {count} day", "Expires in {count} days")
          : t("Reachable");
}

/** Forgets `link` from `environmentId` after the user confirms. */
export function useForgetPeerLink(environmentId: EnvironmentId, link: PeerLinkSummary) {
  const unlink = useAtomCommand(peerLinkEnvironment.unlink, { label: "unlink environment" });
  const [busy, setBusy] = useState(false);
  const forget = async () => {
    const confirmed = await (requestConfirmDialog(
      t(
        "Forget {label}? Agents here stop working there, and their session on {label} ends too if it answers.",
        { label: link.label },
      ),
      { variant: "destructive" },
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setBusy(true);
    const result = await unlink({ environmentId, input: { environmentId: link.environmentId } });
    setBusy(false);
    if (result._tag === "Success") {
      if (result.value.removed && result.value.endedThere !== true) {
        toastManager.add({
          type: "warning",
          title: t("{label} did not answer", { label: link.label }),
          description: t(
            'Revoke "T3.CodeShip · …" in {label}\'s Machines & access to end the session there too.',
            { label: link.label },
          ),
        });
      }
    } else if (!isAtomCommandInterrupted(result)) {
      failureToast(t("Could not forget the link"), String(squashAtomCommandFailure(result)));
    }
  };
  return { busy, forget };
}
