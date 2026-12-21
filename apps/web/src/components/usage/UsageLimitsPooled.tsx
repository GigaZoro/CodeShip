import { t, tn } from "~/i18n";
import type { EnvironmentId, ProviderDriverKind } from "@t3tools/contracts";
import {
  type AccountFailoverEntry,
  CHATGPT_USAGE_URL,
  collectLimitAccounts,
  collectHttpQuotaSources,
  collectExternalUsageLinks,
  collectLimitNoticeDetails,
  collectLimitPools,
  cursorUsageWindowDetails,
  type ExternalUsageLink,
  formatDuration,
  formatResetsIn,
  type LimitAccount,
  type LimitPool,
  type LimitPoolWindow,
  limitAccountLocations,
  limitsFreshness,
  paceRemainingPercent,
  poolResetSummary,
  remainingPercent,
  type ResetCreditChoice,
  resetCreditChoices,
  usageLimitTone,
} from "@t3tools/shared/usageLimits";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { Link } from "@tanstack/react-router";
import {
  findLimitMatrixCell,
  type LimitMatrix,
  type LimitMatrixCell,
  type LimitMatrixColumn,
  limitMatrix,
} from "@t3tools/client-runtime/state/usage-limit-matrix";
import { AlertTriangleIcon, CloudOffIcon, ExternalLinkIcon } from "lucide-react";
import {
  createContext,
  Fragment,
  type ReactNode,
  type RefObject,
  use,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { ensureLocalApi } from "../../localApi";
import { usePrimarySettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { observeResize } from "../../lib/observeResize";
import { formatDayAwareTimestamp, formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { isProviderSignedOut } from "../settings/providerStatus";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { SectionHeader } from "../SectionHeader";
import { Button, InlineButton } from "../ui/button";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { MeterCell } from "../ui/meter-cell";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { accountChipColors } from "./accountChipColors";
import {
  PaceIcon,
  ResetCreditDialog,
  type ResetCreditActivities,
  resetCreditTarget,
  useResetCredit,
  useResetCreditActivities,
} from "./UsageLimits";
import { AccountFailoverNotice, LimitsFreshness, formatCheckedAgo } from "./UsageLimitsStatus";
import { CodexLimitsSignIn } from "./CodexLimitsSignIn";
import { ProviderHolds } from "./UsageHolds";

type ReadingCell = Extract<LimitMatrixCell, { readonly kind: "reading" }>;

function accountInitials(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase() || "?";
}

function accountHue(email: string): number {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

function AccountChip({ email }: { readonly email: string }) {
  const hue = accountHue(email);
  return (
    <span
      role="img"
      aria-label={t("Account {initials}", { initials: accountInitials(email) })}
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-3xs leading-none font-semibold"
      style={accountChipColors(hue)}
    >
      {accountInitials(email)}
    </span>
  );
}

function AccountAvatar({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.redeem) {
    return (
      <ProviderInstanceIcon
        driverKind={account.driver}
        displayName={
          account.displayName ??
          providerClients.get(account.driver)?.label ??
          String(account.driver)
        }
        accentColor={account.accentColor}
        showBadge={Boolean(account.displayName)}
        indicatorBackground="var(--popover)"
        className={cn("size-5", className)}
        iconClassName="size-4 text-foreground/80"
      />
    );
  }
  return account.email ? <AccountChip email={account.email} /> : null;
}

function AccountName({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.displayName) return <span className={className}>{account.displayName}</span>;
  if (account.email) {
    return (
      <span className={cn("inline-flex min-w-0 items-center", className)}>
        <AccountChip email={account.email} />
      </span>
    );
  }
  return (
    <span className={className}>
      {providerClients.get(account.driver)?.label ?? String(account.driver)}
    </span>
  );
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 text-foreground tabular-nums">{children}</span>
    </div>
  );
}

/** The account's name where only text fits, such as an accessible name. */
function accountLabel(account: LimitAccount): string {
  return (
    account.displayName ?? (account.email ? accountInitials(account.email) : String(account.driver))
  );
}

function SegmentPopover({
  account,
  cell,
  now,
}: {
  readonly account: LimitAccount;
  readonly cell: ReadingCell;
  readonly now: number;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const { window } = cell.reading.member;
  const reset = cell.reading.window.resets.find(({ member }) => member.account.key === account.key);
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsIn = formatResetsIn(window, now, "after");
  const where = limitAccountLocations(account).join(", ");
  const checkedAt = window.observedAt ?? account.limits.checkedAt;
  const checkedAgo = formatCheckedAgo(checkedAt, now);
  return (
    <div className="flex w-72 max-w-[calc(100vw-3rem)] flex-col gap-2.5 text-xs">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          <AccountAvatar account={account} />
          <span className="truncate">
            {account.displayName ?? providerClients.get(account.driver)?.label ?? account.driver}
          </span>
        </span>
        {account.email ? (
          <RedactedSensitiveText
            value={account.email}
            ariaLabel={t("Toggle account email visibility")}
            revealTooltip={t("Click to reveal email")}
            hideTooltip={t("Click to hide email")}
            className="w-fit"
          />
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        {account.plan ? <Row label={t("Plan")}>{account.plan}</Row> : null}
        {where ? (
          <Row label={account.environments.length > 0 ? t("Signed in") : t("Via")}>{where}</Row>
        ) : null}
        {account.possibleMatch ? (
          <Row label={t("Possible match")}>{account.possibleMatch}</Row>
        ) : null}
        <Row label={t("Checked")}>
          {formatDayAwareTimestamp(checkedAt, timestampFormat, now)}
          {checkedAgo ? ` · ${checkedAgo}` : ""}
        </Row>
        {account.offline ? (
          <span className="flex items-start gap-1.5 text-warning-foreground">
            <CloudOffIcon aria-hidden className="mt-px size-3.5 shrink-0" />
            {t("Not connected, so this is its last reading.")}
          </span>
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        <span className="font-medium text-foreground">{cell.reading.window.label}</span>
        <Row label={t("Left")}>{remaining}%</Row>
        {window.resetsAt ? (
          <Row label={t("Resets")}>
            {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now)}
            {resetsIn ? ` · ${resetsIn}` : ""}
          </Row>
        ) : null}
        {timeLeft !== null ? (
          <Row label={t("Even pace")}>{t("{percent}% left by now", { percent: timeLeft })}</Row>
        ) : null}
        {reset && reset.restoresPercent > 0 ? (
          <Row label={t("Restores")}>
            {t("+{percent}% of pool", { percent: reset.restoresPercent })}
          </Row>
        ) : null}
      </div>
      {cell.others.length > 0 ? (
        <ul className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
          {cell.others.map(({ window: pooled, member }) => {
            const reset = formatResetsIn(member.window, now, "arrow");
            return (
              <li key={pooled.id} className="flex flex-wrap justify-between gap-x-3">
                <span className="text-muted-foreground">{pooled.label}</span>
                <span className="text-foreground tabular-nums">
                  {t("{remaining}% left", { remaining: remainingPercent(member.window) })}
                  {reset ? ` · ${reset}` : ""}
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * Every cell on the page shares one popover, so hovering or clicking another cell moves it
 * instead of opening a second one. The payload names the cell, whose reading is looked up live.
 */
interface SegmentPayload {
  readonly driver: ProviderDriverKind;
  readonly accountKey: string;
  readonly columnKey: string;
}
const SegmentPopoverContext = createContext<ReturnType<
  typeof PopoverCreateHandle<SegmentPayload>
> | null>(null);

function ActiveSegmentPopover({
  handle,
  actions,
  payload,
  matrices,
  now,
}: {
  readonly handle: ReturnType<typeof PopoverCreateHandle<SegmentPayload>>;
  readonly actions: RefObject<PopoverPrimitive.Root.Actions | null>;
  readonly payload: SegmentPayload;
  readonly matrices: readonly LimitMatrix[];
  readonly now: number;
}) {
  const current = findLimitMatrixCell(
    matrices,
    payload.driver,
    payload.accountKey,
    payload.columnKey,
  );
  const available = current !== null;
  // The trigger is gone, so the popup has nothing to anchor to: an exit transition would
  // slide it to the viewport origin. Unmount it outright, which also clears Base UI's
  // active-trigger bookkeeping so the cell can open again when it comes back.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the popover handle and unmounts the Base UI popup before paint when its trigger is gone
  useLayoutEffect(() => {
    if (available) return;
    handle.close();
    actions.current?.unmount();
  }, [available, handle, actions]);
  if (!current) return null;
  return (
    <PopoverPopup
      side="top"
      sideOffset={6}
      aria-label={`${accountLabel(current.account)}, ${current.cell.reading.window.label}`}
    >
      <SegmentPopover {...current} now={now} />
    </PopoverPopup>
  );
}

function LimitReadingCell({
  payload,
  account,
  label,
  cell,
  now,
  compact,
}: {
  readonly payload: SegmentPayload;
  readonly account: LimitAccount;
  readonly label: string;
  readonly cell: ReadingCell;
  readonly now: number;
  readonly compact: boolean;
}) {
  const popover = use(SegmentPopoverContext) ?? undefined;
  const { window } = cell.reading.member;
  const remaining = remainingPercent(window);
  const left = t("{remaining}% left", { remaining });
  const timeLeft = paceRemainingPercent(window, now);
  const resetsIn = formatResetsIn(window, now, "arrow");
  const tone = usageLimitTone(remaining);
  // A folded column's header cannot name the window, so the cell does.
  const folded =
    payload.columnKey === "models"
      ? [
          cell.reading.window.label,
          ...(cell.others.length > 0
            ? [tn(cell.others.length, "+{count} model", "+{count} models")]
            : []),
        ].join(" · ")
      : null;
  const value = compact ? `${remaining}%` : left;
  const shown = compact
    ? [`${label} ${value}`, accountLabel(account), resetsIn, folded]
    : [`${accountLabel(account)}: ${[left, resetsIn, folded].filter(Boolean).join(" ")}`];
  const severity =
    tone === "warning" ? t("warning") : tone === "error" ? t("critical level") : null;
  return (
    <PopoverTrigger
      handle={popover}
      payload={payload}
      openOnHover={!compact}
      render={
        <button
          type="button"
          aria-label={[
            ...shown,
            severity,
            compact || folded ? null : label,
            timeLeft === null ? null : t("{percent}% of the window left", { percent: timeLeft }),
            account.offline ? t("not connected") : null,
          ]
            .filter(Boolean)
            .join(", ")}
          className="flex min-h-9 w-full min-w-0 cursor-pointer flex-col justify-center gap-0.5 rounded-md px-1 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[popup-open]:bg-muted pointer-coarse:min-h-11"
        />
      }
    >
      <MeterCell
        layout={compact ? "stack" : "bar"}
        className="w-full"
        label={label}
        value={remaining}
        valueText={value}
        tone={tone ?? "default"}
        {...(timeLeft === null ? {} : { tick: timeLeft })}
      />
      {!compact && (resetsIn || folded) ? (
        <span className="flex flex-wrap justify-between gap-x-2 text-muted-foreground tabular-nums">
          <span>{resetsIn}</span>
          {folded ? <span>{folded}</span> : null}
        </span>
      ) : null}
    </PopoverTrigger>
  );
}

function NotReported() {
  return <span className="text-xs text-muted-foreground">{t("Not reported")}</span>;
}

const disclosureClassName =
  "min-h-6 cursor-pointer rounded-sm py-1 text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11";

function ResetCreditsDisclosure({
  focusOwnerId,
  initiallyOpen,
  children,
}: {
  readonly focusOwnerId: string;
  readonly initiallyOpen: boolean;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details
      data-credit-focus-owner={focusOwnerId}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className={disclosureClassName}>{t("Reset credits")}</summary>
      {children}
    </details>
  );
}

type CreditFocus = {
  readonly ownerId: string;
  readonly choiceKey: string | undefined;
};

const TakeCreditFocusContext = createContext<((ownerId: string) => CreditFocus | null) | null>(
  null,
);

function creditFocusTarget(slot: HTMLDivElement | undefined, choiceKey: string | undefined) {
  if (!slot?.isConnected) return null;
  const details = slot.querySelector("details");
  const button = Array.from(
    slot.querySelectorAll<HTMLButtonElement>("button[data-credit-choice]:enabled"),
  ).find((candidate) => choiceKey === undefined || candidate.dataset.creditChoice === choiceKey);
  if (!button) return details?.querySelector("summary") ?? null;
  if (details) details.open = true;
  return button;
}

/** The Limits view keeps each redemption, so a refresh that drops its account mid-request loses nothing. */
const ResetCreditActivitiesContext = createContext<ResetCreditActivities | null>(null);

type RegisterCreditsSlot = (accountKey: string, slot: HTMLDivElement | null) => void;

function CreditsSlot({
  accountKey,
  register,
}: {
  readonly accountKey: string;
  readonly register: RegisterCreditsSlot;
}) {
  const ref = useStableCallback((slot: HTMLDivElement | null) => register(accountKey, slot));
  return <div ref={ref} className="min-w-0 max-w-full" />;
}

/** The account owns the redemption and dialog. Only the controls move to the active layout. */
function LimitCreditsCell({
  account,
  now,
  compact,
  slot,
  labelledBy,
  registerActivity,
}: {
  readonly account: LimitAccount;
  readonly now: number;
  readonly compact: boolean;
  readonly slot: HTMLDivElement | undefined;
  readonly labelledBy: string;
  readonly registerActivity: (accountKey: string) => () => void;
}) {
  const focusOwnerId = useId();
  const takeCreditFocus = use(TakeCreditFocusContext);
  const redeemAt = account.redeem;
  const redeem = useResetCredit(redeemAt?.environmentId ?? null, redeemAt?.input ?? null, {
    label: accountLabel(account),
    activities: use(ResetCreditActivitiesContext),
  });
  const credits = account.limits.resetCredits;
  const hasActivity = redeem.confirming || redeem.busy || redeem.status !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the portal slot mounted while this owner's redemption is active
  useLayoutEffect(() => {
    if (hasActivity) return registerActivity(account.key);
  }, [account.key, hasActivity, registerActivity]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restore DOM focus after the replacement portal has mounted
  useLayoutEffect(() => {
    if (!slot?.isConnected) return;
    const focus = takeCreditFocus?.(focusOwnerId);
    if (!focus) return;
    const doc = slot.ownerDocument;
    if (doc.activeElement !== doc.body) return;
    (creditFocusTarget(slot, focus.choiceKey) ?? doc.getElementById(labelledBy))?.focus({
      preventScroll: true,
    });
  }, [focusOwnerId, labelledBy, slot, takeCreditFocus]);

  const choices =
    credits && redeemAt
      ? resetCreditChoices(credits, redeemAt.input, now).filter(
          (choice) => choice.availableCount > 0,
        )
      : [];
  // A named kind of credit states its own count, so a total would only repeat it.
  const itemized = choices[0]?.label !== undefined;
  const count = credits?.availableCount ?? 0;
  const expiresIn = credits?.nextExpiresAt
    ? formatDuration(Date.parse(credits.nextExpiresAt) - now)
    : null;
  const redeemButton = (choice: ResetCreditChoice) => (
    <Button
      size="xs"
      variant="outline"
      aria-label={t("{action}: {name}", {
        action: choice.actionLabel,
        name: [accountLabel(account), choice.label].filter(Boolean).join(", "),
      })}
      data-credit-choice={choice.key}
      disabled={redeem.busy || !redeem.canManageProviders || account.offline}
      onClick={() => redeem.confirm(choice)}
    >
      {redeem.busy ? t("Using…") : choice.actionLabel}
    </Button>
  );
  const controls = (
    <div
      data-credit-focus-owner={focusOwnerId}
      className="flex flex-col items-start gap-1 tabular-nums"
    >
      {itemized ? (
        choices.map((choice) => (
          <div
            key={choice.key}
            className="flex w-full items-center justify-between gap-2 wrap-anywhere"
          >
            <span>{choice.summary}</span>
            {redeemButton(choice)}
          </div>
        ))
      ) : credits ? (
        <div className="flex w-full items-center justify-between gap-2 wrap-anywhere">
          <div className="flex flex-col">
            <span className="font-medium text-foreground">
              {tn(count, "{count} reset credit", "{count} reset credits")}
            </span>
            {expiresIn ? (
              <span className="text-muted-foreground">
                {t("next expires in {duration}", { duration: expiresIn })}
              </span>
            ) : null}
          </div>
          {choices[0] ? redeemButton(choices[0]) : null}
        </div>
      ) : (
        <NotReported />
      )}
      {account.offline && choices.length > 0 ? (
        <span className="max-w-64 whitespace-normal text-warning-foreground">
          {t("Usable once {environment} reconnects", {
            environment: limitAccountLocations(account).join(", "),
          })}
        </span>
      ) : null}
      {redeem.busy || redeem.status ? (
        <span role="status" className="max-w-64 whitespace-normal text-foreground">
          {redeem.busy ? t("Using reset credit…") : redeem.status}
        </span>
      ) : null}
    </div>
  );
  return (
    <>
      {slot
        ? createPortal(
            compact ? (
              <ResetCreditsDisclosure focusOwnerId={focusOwnerId} initiallyOpen={hasActivity}>
                {controls}
              </ResetCreditsDisclosure>
            ) : (
              controls
            ),
            slot,
          )
        : null}
      <ResetCreditDialog
        open={redeem.confirming}
        onOpenChange={redeem.setConfirming}
        choice={redeem.choice}
        onConfirm={() => void redeem.redeem()}
        disabled={!redeem.canManageProviders}
        finalFocus={() =>
          ((credits || redeem.busy || redeem.status !== null) &&
            creditFocusTarget(slot, redeem.choice?.key)) ||
          document.getElementById(labelledBy)
        }
      />
    </>
  );
}

function poolAccountColor(account: LimitAccount) {
  return `oklch(0.58 0.09 ${accountHue(account.key)})`;
}

/** Every account of the pool taken together, for one window. */
function PooledCell({
  pool,
  label,
  now,
  compact,
}: {
  readonly pool: LimitPoolWindow;
  readonly label: string;
  readonly now: number;
  readonly compact: boolean;
}) {
  const refill = poolResetSummary(pool, now);
  const shares = pool.remainingShares.filter(({ percent }) => percent > 0);
  return (
    <div className="flex min-w-0 flex-col gap-0.5 px-1">
      <MeterCell
        layout={compact ? "stack" : "bar"}
        label={label}
        value={pool.remainingPercent}
        valueText={t("{remaining}% left", { remaining: pool.remainingPercent })}
        tone={usageLimitTone(pool.remainingPercent) ?? "default"}
        largeValue
        segments={shares.map(({ account, percent }) => ({
          key: account.key,
          color: poolAccountColor(account),
          percent,
        }))}
      />
      {pool.pace || refill ? (
        <span className="flex flex-wrap items-center gap-x-2 text-muted-foreground tabular-nums">
          {pool.pace ? <PaceIcon pace={pool.pace} withLabel /> : null}
          {refill ? <span>{refill.text}</span> : null}
        </span>
      ) : null}
    </div>
  );
}

function columnDetails(column: LimitMatrixColumn, pool: LimitPool) {
  if (column.kind === "models") return { label: t("Models"), description: undefined };
  const cursor =
    pool.driver === "cursor" ? cursorUsageWindowDetails(column.window.id, pool) : undefined;
  return { label: cursor?.label ?? column.window.label, description: cursor?.description };
}

function AccountShares({ matrix }: { readonly matrix: LimitMatrix }) {
  const { pool, columns } = matrix;
  const [open, setOpen] = useState(false);
  if (matrix.rows.length <= 1 || columns.length === 0) return null;

  const accounts = pool.accounts;
  const labels = accounts.map(
    (account) => account.displayName ?? account.email ?? accountLabel(account),
  );
  const distinctLabels = labels.map((label, index) => {
    if (labels.indexOf(label) === labels.lastIndexOf(label)) return label;
    const account = accounts[index]!;
    const detail = account.email ?? limitAccountLocations(account).join(", ");
    return detail && detail !== label ? `${label} (${detail})` : label;
  });
  const labelByKey = new Map(
    accounts.map((account, index) => {
      const label = distinctLabels[index]!;
      const duplicate = distinctLabels.indexOf(label) !== distinctLabels.lastIndexOf(label);
      return [
        account.key,
        duplicate ? `${label} (${t("Account {number}", { number: index + 1 })})` : label,
      ];
    }),
  );
  const windows = columns.flatMap((column) =>
    column.kind === "window"
      ? [{ label: columnDetails(column, pool).label, window: column.window }]
      : column.windows.map((window) => ({ label: window.label, window })),
  );
  return (
    <details
      className="min-w-0 max-w-full text-xs"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className={disclosureClassName}>{t("Account shares")}</summary>
      {open ? (
        <div className="grid gap-2 pb-1">
          {windows.map(({ label, window }) => (
            <div key={`${window.kind}:${window.id}`}>
              <div className="font-medium">{label}</div>
              <ol className="list-inside list-decimal wrap-anywhere tabular-nums">
                {window.remainingShares.map(({ account, percent }) => (
                  <li key={account.key}>
                    {t("{account}: {percent}% of pool", {
                      account: labelByKey.get(account.key) ?? accountLabel(account),
                      percent: Math.round(percent * 10) / 10,
                    })}
                  </li>
                ))}
              </ol>
            </div>
          ))}
        </div>
      ) : null}
    </details>
  );
}

function LimitAccountHeading({ account }: { readonly account: LimitAccount }) {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
      <span
        aria-hidden
        className="size-2 shrink-0 rounded-full"
        style={{ backgroundColor: poolAccountColor(account) }}
      />
      {account.displayName ? <AccountAvatar account={account} /> : null}
      <AccountName account={account} className="max-w-40 truncate" />
      {account.offline ? (
        <span className="inline-flex items-center gap-1 font-normal text-warning-foreground">
          <CloudOffIcon aria-hidden className="size-3.5 shrink-0" />
          {t("Not connected")}
        </span>
      ) : null}
    </span>
  );
}

function LimitWindowCell({
  account,
  cell,
  column,
  now,
  compact,
}: {
  readonly account: LimitAccount;
  readonly cell: LimitMatrixCell;
  readonly column: LimitMatrixColumn & { readonly label: string };
  readonly now: number;
  readonly compact: boolean;
}) {
  if (cell.kind === "reading") {
    return (
      <LimitReadingCell
        payload={{ driver: account.driver, accountKey: account.key, columnKey: column.key }}
        account={account}
        label={column.label}
        cell={cell}
        now={now}
        compact={compact}
      />
    );
  }
  return (
    <div className="px-1 text-muted-foreground">
      {compact ? <span className="block truncate">{column.label}</span> : null}
      {cell.kind === "zeroSpendCap" ? t("$0 cap") : <NotReported />}
    </div>
  );
}

function LimitMatrixView({
  matrix,
  labelledBy,
  now,
  compact,
}: {
  readonly matrix: LimitMatrix;
  readonly labelledBy: string;
  readonly now: number;
  readonly compact: boolean;
}) {
  const { pool, rows } = matrix;
  const columns = matrix.columns.map((column) => ({
    ...column,
    ...columnDetails(column, pool),
  }));
  const [creditsSlots, setCreditsSlots] = useState<ReadonlyMap<string, HTMLDivElement>>(
    () => new Map(),
  );
  const registerCreditsSlot = useStableCallback(
    (accountKey: string, slot: HTMLDivElement | null) => {
      setCreditsSlots((current) => {
        const next = new Map(current);
        if (slot) next.set(accountKey, slot);
        else next.delete(accountKey);
        return next;
      });
    },
  );
  const [activeCredits, setActiveCredits] = useState<ReadonlySet<string>>(() => new Set());
  const registerActivity = useStableCallback((accountKey: string) => {
    setActiveCredits((current) => new Set(current).add(accountKey));
    return () => {
      setActiveCredits((current) => {
        const next = new Set(current);
        next.delete(accountKey);
        return next;
      });
    };
  });
  const hasCredits = (account: LimitAccount) =>
    account.limits.resetCredits !== undefined || activeCredits.has(account.key);
  const showsCredits = matrix.showsCredits || activeCredits.size > 0;
  const showLayout = columns.length > 0 || showsCredits;

  const showPool = rows.length > 1 && columns.length > 0;
  const pooled = (column: (typeof columns)[number]) =>
    column.kind === "window" ? (
      <PooledCell pool={column.window} label={column.label} now={now} compact={compact} />
    ) : (
      column.windows.map((window) => (
        <div key={window.id}>
          {!compact ? (
            <span aria-hidden className="px-1 text-muted-foreground">
              {window.label}
            </span>
          ) : null}
          <PooledCell pool={window} label={window.label} now={now} compact={compact} />
        </div>
      ))
    );

  return (
    <>
      {showLayout && compact ? (
        <div className="grid gap-1.5 text-xs">
          {showPool ? (
            <div className="grid gap-2 rounded-lg border border-border/60 px-2 py-2">
              <div className="font-semibold">{t("All accounts")}</div>
              <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-2">
                {columns.map((column) => (
                  <div key={column.key} className="min-w-0">
                    {pooled(column)}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          {rows.map(({ account, cells }) => (
            <article
              key={account.key}
              aria-label={accountLabel(account)}
              className="grid min-w-0 gap-1 rounded-lg border border-border/60 px-2 py-1.5"
            >
              <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
                <h3 className="py-1 font-medium">
                  <LimitAccountHeading account={account} />
                </h3>
                {hasCredits(account) ? (
                  <CreditsSlot accountKey={account.key} register={registerCreditsSlot} />
                ) : null}
              </div>
              {columns.length > 0 ? (
                <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,5.5rem),1fr))] gap-x-1">
                  {columns.map((column, index) => (
                    <LimitWindowCell
                      key={column.key}
                      account={account}
                      cell={cells[index]!}
                      column={column}
                      now={now}
                      compact
                    />
                  ))}
                </div>
              ) : null}
            </article>
          ))}
        </div>
      ) : showLayout ? (
        <div className="min-w-0 rounded-lg border border-border/60">
          <Table aria-labelledby={labelledBy}>
            <TableHeader>
              <TableRow>
                <TableHead scope="col" className="h-6">
                  {t("Account")}
                </TableHead>
                {columns.map((column) => (
                  <TableHead key={column.key} scope="col" className="h-6 whitespace-normal">
                    <span className="px-1">{column.label}</span>
                  </TableHead>
                ))}
                {showsCredits ? (
                  <TableHead scope="col" className="h-6">
                    {t("Reset credits")}
                  </TableHead>
                ) : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {showPool ? (
                <TableRow>
                  <TableHead scope="row" className="h-auto">
                    <strong className="font-semibold">{t("All accounts")}</strong>
                  </TableHead>
                  {columns.map((column) => (
                    <TableCell key={column.key} density="compact" className="whitespace-normal">
                      <div className="py-1">{pooled(column)}</div>
                    </TableCell>
                  ))}
                  {showsCredits ? <TableCell /> : null}
                </TableRow>
              ) : null}
              {rows.map(({ account, cells }) => (
                <TableRow key={account.key}>
                  <TableHead scope="row" className="h-auto whitespace-normal">
                    <LimitAccountHeading account={account} />
                  </TableHead>
                  {columns.map((column, index) => (
                    <TableCell key={column.key} density="compact" className="whitespace-normal">
                      <LimitWindowCell
                        account={account}
                        cell={cells[index]!}
                        column={column}
                        now={now}
                        compact={false}
                      />
                    </TableCell>
                  ))}
                  {showsCredits ? (
                    <TableCell density="compact" className="whitespace-normal">
                      {hasCredits(account) ? (
                        <CreditsSlot accountKey={account.key} register={registerCreditsSlot} />
                      ) : (
                        <NotReported />
                      )}
                    </TableCell>
                  ) : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}
      {rows.map(({ account }) => (
        <LimitCreditsCell
          key={account.key}
          account={account}
          now={now}
          compact={compact}
          slot={creditsSlots.get(account.key)}
          labelledBy={labelledBy}
          registerActivity={registerActivity}
        />
      ))}
      {columns.map((column) =>
        column.description ? (
          <p key={column.key} className="text-xs text-muted-foreground">
            <span className="font-medium text-foreground">{column.label}</span> ·{" "}
            {column.description}
          </p>
        ) : null,
      )}
    </>
  );
}

/** Accounts whose limits another site keeps, so they have no bar here. */
function ExternalUsageAccounts({
  link,
  showEnvironment,
}: {
  readonly link: ExternalUsageLink;
  readonly showEnvironment: boolean;
}) {
  const chatGpt = link.url === CHATGPT_USAGE_URL;
  const canSignIn = link.accounts.some((account) => account.signIns.length > 0);
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border/60 p-4">
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <h3 className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
            {chatGpt ? <OpenAI className="size-4 shrink-0" aria-hidden="true" /> : null}
            {chatGpt ? t("Limits kept by ChatGPT") : link.label}
          </h3>
          <Button
            variant="outline"
            size="xs"
            onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
          >
            {chatGpt ? t("Open ChatGPT usage") : t("Manage usage")}
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
        {chatGpt || link.message ? (
          <p className="max-w-2xl text-xs text-muted-foreground">
            {chatGpt
              ? canSignIn
                ? t(
                    "ChatGPT shares an account's limits only with Codex's own login. Read limits once per account on each machine: T3.CodeShip then shows its limits, switches accounts before they run out, and resumes threads when they reset.",
                  )
                : t(
                    "ChatGPT shares an account's limits only with that account's Codex CLI login. Add the login as a Codex provider on a connected machine to see its limits here, or open ChatGPT signed in as the account.",
                  )
              : link.message}
          </p>
        ) : null}
      </div>
      <ul className="flex flex-col divide-y divide-border/60 border-t border-border/60">
        {link.accounts.map((account) => (
          <li
            key={account.key}
            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-0.5 py-2 text-xs"
          >
            <span className="flex min-w-0 items-center gap-2">
              {account.email ? <AccountChip email={account.email} /> : null}
              <span className="truncate font-medium text-foreground">
                {account.names.join(" / ")}
              </span>
            </span>
            <span className="text-muted-foreground">{account.environments.join(" · ")}</span>
            {account.signIns.length > 0 ? (
              <div className="flex w-full flex-col gap-2 pt-1">
                {account.signIns.map((target) => (
                  <CodexLimitsSignIn
                    key={`${target.environmentId}:${target.instanceId}`}
                    target={target}
                    showEnvironment={showEnvironment}
                  />
                ))}
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ProviderSection({
  compact,
  driver,
  matrix,
  external,
  now,
  failover,
  showEnvironment,
  environments,
}: {
  readonly environments: ReadonlyMap<EnvironmentId, string>;
  readonly compact: boolean | null;
  readonly driver: ProviderDriverKind;
  readonly matrix: LimitMatrix | null;
  readonly external: readonly ExternalUsageLink[];
  readonly now: number;
  readonly failover: readonly AccountFailoverEntry[];
  readonly showEnvironment: boolean;
}) {
  const headingId = useId();
  const label = providerClients.get(driver)?.label ?? String(driver);
  return (
    <section className="flex min-w-0 flex-col gap-1.5">
      <div className="flex flex-col gap-1">
        <SectionHeader
          id={headingId}
          tabIndex={-1}
          // Four providers share one screen, and a rule above each would not fit it.
          className="border-t-0 pt-0"
          title={
            <span className="flex items-center gap-2">
              <ProviderInstanceIcon
                driverKind={driver}
                displayName={label}
                indicatorBackground="var(--background)"
                className="size-5"
                iconClassName="size-4 text-foreground/80"
              />
              {label}
            </span>
          }
          aside={
            matrix ? (
              <div className="flex min-w-0 flex-wrap items-start gap-x-3">
                <AccountShares matrix={matrix} />
                <div className="py-1">
                  <LimitsFreshness now={now} freshness={limitsFreshness(matrix.pool.accounts)} />
                </div>
              </div>
            ) : undefined
          }
        />
        <AccountFailoverNotice
          entries={failover.filter((entry) => entry.driver === driver)}
          now={now}
          showEnvironment={showEnvironment}
        />
        <ProviderHolds driver={driver} environments={environments} now={now} />
      </div>
      {matrix && compact !== null ? (
        <LimitMatrixView matrix={matrix} labelledBy={headingId} now={now} compact={compact} />
      ) : null}
      {external.map((link) => (
        <ExternalUsageAccounts key={link.url} link={link} showEnvironment={showEnvironment} />
      ))}
    </section>
  );
}

export function UsageLimitsPooled({
  presentations,
  workspaces,
  now,
  getFailover,
  emptyMessage = t("No provider on the selected environments reports subscription limits."),
}: {
  readonly presentations: Parameters<typeof collectLimitAccounts>[0];
  readonly workspaces?: Parameters<typeof collectLimitAccounts>[1];
  readonly now: number;
  readonly getFailover?: (now: number) => readonly AccountFailoverEntry[];
  readonly emptyMessage?: string;
}) {
  const [compact, setCompact] = useState<boolean | null>(null);
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const pendingCreditFocus = useRef<CreditFocus | null>(null);
  const takeCreditFocus = useStableCallback((ownerId: string) => {
    const focus = pendingCreditFocus.current;
    if (focus?.ownerId !== ownerId) return null;
    pendingCreditFocus.current = null;
    return focus;
  });
  const observeLayout = useStableCallback((probe: HTMLSpanElement) => {
    let compactLayout = probe.offsetWidth > 0;
    setCompact(compactLayout);
    return observeResize(probe, () => {
      const narrow = probe.offsetWidth > 0;
      if (narrow === compactLayout) return;
      compactLayout = narrow;
      const active = probe.ownerDocument.activeElement;
      const ownerId = active?.closest<HTMLElement>("[data-credit-focus-owner]")?.dataset
        .creditFocusOwner;
      pendingCreditFocus.current =
        ownerId && active instanceof HTMLElement && probe.parentElement?.contains(active)
          ? { ownerId, choiceKey: active.dataset.creditChoice }
          : null;
      segmentPopover.close();
      segmentPopoverActions.current?.unmount();
      setCompact(narrow);
    });
  });
  const shownCreditTargetsRef = useRef<ReadonlySet<string>>(new Set());
  const creditActivities = useResetCreditActivities((target) =>
    shownCreditTargetsRef.current.has(target),
  );
  const accounts = collectLimitAccounts(presentations, workspaces);
  const [showSeparate, setShowSeparate] = useState(false);
  const matrices = collectLimitPools(accounts, now, showSeparate).map(limitMatrix);
  const shownCreditTargets = new Set(
    matrices.flatMap((matrix) =>
      matrix.rows.flatMap(({ account }) =>
        account.redeem
          ? [resetCreditTarget(account.redeem.environmentId, account.redeem.input)]
          : [],
      ),
    ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a redemption finishing after an await reads which rows the committed tree shows
  useLayoutEffect(() => {
    shownCreditTargetsRef.current = shownCreditTargets;
  });
  // An outcome its row already showed stays delivered, even if a later refresh drops that row.
  const unshownCredits = [...creditActivities.byTarget].filter(
    ([target, activity]) =>
      !shownCreditTargets.has(target) && (activity.busy || !activity.delivered),
  );
  const failover = getFailover?.(now) ?? [];
  const notices = collectLimitNoticeDetails(presentations);
  const externalLinks = collectExternalUsageLinks(presentations);
  const quotaSources = collectHttpQuotaSources(presentations);
  const environments = new Map(
    [...presentations].map(([id, presentation]) => [id, presentation.entry.target.label]),
  );
  const sections = [
    ...matrices.map((matrix) => ({ driver: matrix.pool.driver, matrix })),
    ...[...new Set(externalLinks.map((link) => link.driver))]
      .filter((driver) => !matrices.some((matrix) => matrix.pool.driver === driver))
      .map((driver) => ({ driver, matrix: null })),
  ];
  return (
    <div className="@container/limits relative flex min-w-0 flex-col gap-4">
      <span
        aria-hidden
        className="pointer-events-none absolute h-px w-px @2xl/limits:w-0"
        ref={observeLayout}
      />
      {matrices.length === 0 &&
      notices.length === 0 &&
      externalLinks.length === 0 &&
      quotaSources.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          {emptyMessage}
        </p>
      ) : null}
      {quotaSources.map((source) => (
        <section key={source.key} className="space-y-3 rounded-xl border p-4">
          {/* The card's own border already rules it off. */}
          <SectionHeader title={source.label} className="border-t-0 pt-0" />
          {source.quotaAccounts?.map((account) => (
            <div key={account.id} className="space-y-1">
              <h3 className="text-sm font-medium">{account.label}</h3>
              {account.windows.map((window) => {
                const reset = formatResetsIn(window, now);
                return (
                  <div
                    key={window.id}
                    className="flex justify-between gap-3 text-sm text-muted-foreground"
                  >
                    <span>{window.label}</span>
                    <span>
                      {t("{remaining}% left", { remaining: remainingPercent(window) })}
                      {reset ? ` · ${reset}` : ""}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </section>
      ))}
      <ResetCreditActivitiesContext value={creditActivities}>
        <TakeCreditFocusContext value={takeCreditFocus}>
          <SegmentPopoverContext value={segmentPopover}>
            {matrices.some(({ pool }) => pool.hasLikelyDuplicates) ? (
              <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                {showSeparate
                  ? t("Showing possible duplicates separately.")
                  : t("Totals are estimates. Likely duplicate weekly reports are grouped.")}
                <Button variant="outline" size="xs" onClick={() => setShowSeparate(!showSeparate)}>
                  {showSeparate ? t("Group likely duplicates") : t("Show all reports")}
                </Button>
              </div>
            ) : null}
            {sections.map((section) => (
              <Fragment key={section.driver}>
                <ProviderSection
                  compact={compact}
                  driver={section.driver}
                  matrix={section.matrix}
                  external={externalLinks.filter((link) => link.driver === section.driver)}
                  now={now}
                  failover={failover}
                  showEnvironment={presentations.size > 1}
                  environments={environments}
                />
              </Fragment>
            ))}
          </SegmentPopoverContext>
        </TakeCreditFocusContext>
      </ResetCreditActivitiesContext>
      <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
        {({ payload }) =>
          payload ? (
            <ActiveSegmentPopover
              handle={segmentPopover}
              actions={segmentPopoverActions}
              payload={payload}
              matrices={matrices}
              now={now}
            />
          ) : null
        }
      </Popover>
      <UnshownResetCredits
        activities={unshownCredits}
        onDismiss={(target) => creditActivities.update(target, () => null)}
      />
      <LimitNotices notices={notices} />
    </div>
  );
}

/** Redemptions whose account a refresh dropped, until it reports again. The live region stays in
 * the accessibility tree while empty so its first message is announced. */
function UnshownResetCredits({
  activities,
  onDismiss,
}: {
  readonly activities: ReadonlyArray<
    readonly [
      string,
      {
        readonly label: string | undefined;
        readonly busy: boolean;
        readonly status: string | null;
      },
    ]
  >;
  readonly onDismiss: (target: string) => void;
}) {
  return (
    <div role="status" className="flex flex-col gap-1 text-xs empty:sr-only">
      {activities.map(([target, activity]) => (
        <div key={target} className="flex flex-wrap items-center gap-2">
          <span className="text-foreground">
            {t("{account}: {message}", {
              account: activity.label ?? t("Reset credits"),
              message: activity.busy ? t("Using reset credit…") : (activity.status ?? ""),
            })}
          </span>
          {activity.busy ? null : (
            <Button size="xs" variant="ghost" onClick={() => onDismiss(target)}>
              {t("Dismiss")}
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}

function LimitNotices({
  notices,
}: {
  readonly notices: ReturnType<typeof collectLimitNoticeDetails>;
}) {
  if (notices.length === 0) return null;
  const rows = new Map(
    notices.map(({ text, subject, diagnostic, provider, environmentId }) => {
      const signIn = provider && isProviderSignedOut(provider) ? provider.instanceId : null;
      const key = signIn ? JSON.stringify([environmentId, signIn]) : text;
      return [key, { environmentId, signIn, subject, text, diagnostic }];
    }),
  );
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <AlertTriangleIcon />
      {[...rows].map(([key, { environmentId, signIn, subject, text, diagnostic }]) => (
        <AlertTitle key={key} className="wrap-anywhere">
          <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 [--inline-button-white-space:normal] [--inline-button-text-align:start]">
            <span>
              {signIn
                ? t("{subject}: Sign in to see limits.", { subject })
                : diagnostic
                  ? t("{subject}: Limits unavailable.", { subject })
                  : text}
            </span>
            {signIn ? (
              <InlineButton
                className="max-w-full"
                touchTarget="padded"
                render={
                  <Link to="/settings/providers" search={{ environmentId, instanceId: signIn }} />
                }
                aria-label={t("Open provider setup for {subject}", { subject })}
              >
                {t("Open provider setup")}
              </InlineButton>
            ) : null}
          </div>
          {diagnostic ? (
            <details className="text-xs font-normal">
              <summary className={disclosureClassName}>
                {signIn ? t("Sign-in details") : t("Details")}
              </summary>
              <p>{diagnostic}</p>
            </details>
          ) : null}
        </AlertTitle>
      ))}
    </Alert>
  );
}
