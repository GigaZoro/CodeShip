import {
  describeUptime,
  resourceTone,
  type HostResourcesView,
} from "@t3tools/client-runtime/host-resources";
import { machineKey } from "@t3tools/client-runtime/state/manualSteps";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { formatPercent } from "@t3tools/shared/usageFormat";
import { Link } from "@tanstack/react-router";
import { ArrowDownIcon, ArrowUpIcon, ChevronRightIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { useManualSteps } from "../../state/manualSteps";
import { MachineBadge, MachineLastSeen } from "../MachineBadge";
import { Button } from "../ui/button";
import { MeterCell } from "../ui/meter-cell";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import {
  LimitCountdown,
  limitPoolLabel,
  limitTone,
  limitWindowLabel,
} from "../usage/UsageLimitsGlance";
import {
  healthSummary,
  MachineConnectButton,
  machineStateLabel,
  useMachineRowData,
  type MachineHealth,
  type MachineRowData,
} from "./MachineRows";
import { ResourceMeters } from "./MachineResources";
import {
  firstSortDirection,
  manualStepCountsByMachine,
  sortMachineRows,
  type MachineSort,
  type MachineSortKey,
  type SortableMachineRow,
} from "./machineTable";
import {
  sidebarMachineLocalTailscaleReason,
  type SidebarMachine,
} from "../sidebar/SidebarFolderHeader";
import { t } from "~/i18n";

const COLUMNS: ReadonlyArray<{ readonly key: MachineSortKey; readonly label: () => string }> = [
  { key: "machine", label: () => t("Machine") },
  { key: "state", label: () => t("State") },
  { key: "working", label: () => t("Working") },
  { key: "needsYou", label: () => t("Needs you") },
  { key: "manual", label: () => t("Manual") },
  { key: "cpu", label: () => t("CPU") },
  { key: "memory", label: () => t("Mem") },
  { key: "diskFree", label: () => t("Disk free") },
  { key: "tightest", label: () => t("Tightest limit") },
];

/** Attention first, so the default sort of the State column puts what is wrong on top. */
const HEALTH_RANK: Record<MachineHealth, number> = { attention: 0, checking: 1, normal: 2, off: 3 };

function healthLabel(health: MachineHealth): string {
  switch (health) {
    case "attention":
      return t("Needs attention");
    case "checking":
      return t("Checking…");
    case "normal":
      return t("Normal");
    case "off":
      return t("Switched off");
  }
}

interface TableRowData extends SortableMachineRow {
  readonly data: MachineRowData;
}

function diskFreeBytes(view: HostResourcesView | null): number | null {
  return view?.disk ? view.disk.totalBytes - view.disk.usedBytes : null;
}

/** The meter shows what is left, so the bar and its accessible value agree with the "Disk free" heading. */
function diskFreeFraction(view: HostResourcesView | null): number | null {
  return view?.disk ? (view.disk.totalBytes - view.disk.usedBytes) / view.disk.totalBytes : null;
}

function toTableRow(
  data: MachineRowData,
  manual: ReadonlyMap<string, number> | null,
): TableRowData {
  const view = data.load?.view ?? null;
  return {
    data,
    label: data.machine.label,
    state: HEALTH_RANK[data.health],
    working: data.counts?.working ?? null,
    needsYou: data.counts?.needsYou ?? null,
    manual: manual === null ? null : (manual.get(machineKey(data.machine.name)) ?? 0),
    cpu: view?.cpuFraction ?? null,
    memory: view?.memory?.fraction ?? null,
    diskFree: diskFreeBytes(view),
    // The tightest limit first when sorted ascending: the least room left.
    tightest: data.tightest?.window.remainingPercent ?? null,
  };
}

function Unreported(props: { readonly loading: boolean }) {
  return (
    <span className="text-muted-foreground">
      <span aria-hidden>{props.loading ? "…" : "-"}</span>
      <span className="sr-only">{props.loading ? t("Loading…") : t("Not reported")}</span>
    </span>
  );
}

function Reading(props: {
  readonly label: string;
  readonly fraction: number | null;
  /** The fraction that sets the warning tone, when it differs from the one the bar shows. */
  readonly severity?: number | null;
  readonly text: string;
  readonly loading: boolean;
}) {
  if (props.fraction === null) return <Unreported loading={props.loading} />;
  return (
    <MeterCell
      layout="bar"
      className="min-w-24"
      label={props.label}
      value={props.fraction * 100}
      valueText={props.text}
      tone={resourceTone(props.severity ?? props.fraction)}
    />
  );
}

function Count(props: { readonly value: number | null; readonly stale: boolean }) {
  if (props.value === null) return <Unreported loading={false} />;
  return (
    <span
      className={cn("tabular-nums", (props.value === 0 || props.stale) && "text-muted-foreground")}
    >
      {props.value}
      {/* An offline machine's counts are the last ones this client saw; say so in text, not only by colour. */}
      {props.stale ? <span className="text-xs"> {t("(last known)")}</span> : null}
    </span>
  );
}

function SortHeader(props: {
  readonly column: (typeof COLUMNS)[number];
  readonly sort: MachineSort;
  readonly onSort: (key: MachineSortKey) => void;
}) {
  const active = props.sort.key === props.column.key;
  const label = props.column.label();
  return (
    <TableHead
      scope="col"
      aria-sort={active ? (props.sort.direction === "asc" ? "ascending" : "descending") : "none"}
    >
      <Button variant="ghost" size="xs" onClick={() => props.onSort(props.column.key)}>
        {label}
        {active ? (
          props.sort.direction === "asc" ? (
            <ArrowUpIcon aria-hidden />
          ) : (
            <ArrowDownIcon aria-hidden />
          )
        ) : null}
      </Button>
    </TableHead>
  );
}

function StateCell(props: { readonly data: MachineRowData }) {
  const { machine, load, health, databaseWarning } = props.data;
  const live = machine.availability === "live";
  const localTailscaleBlocked = !live && sidebarMachineLocalTailscaleReason(machine) !== null;
  return (
    <div className="flex flex-col">
      <span className={cn(health === "attention" && "font-medium text-foreground")}>
        {live ? healthLabel(health) : machineStateLabel(machine)}
      </span>
      {localTailscaleBlocked ? (
        <span className="text-xs text-muted-foreground">{t("On this device")}</span>
      ) : null}
      {!live && machine.lastSeenAt !== null ? (
        <span className="text-xs text-muted-foreground">
          <MachineLastSeen lastSeenAt={machine.lastSeenAt} />
        </span>
      ) : null}
      {load?.failed ? (
        <span className="text-xs text-warning-foreground">{t("Couldn't read resources")}</span>
      ) : null}
      {databaseWarning === null ? null : (
        <span className="max-w-56 text-xs text-wrap text-warning-foreground">
          {databaseWarning}
        </span>
      )}
    </div>
  );
}

function MachineTableRow(props: { readonly row: TableRowData; readonly columns: number }) {
  const { data } = props.row;
  const { machine, load, tightest } = data;
  const nameId = useId();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const view = load?.view ?? null;
  const loading = machine.availability === "live" && !load?.failed && view === null;
  const stale = machine.disconnected;
  return (
    <>
      <TableRow>
        <TableCell className="max-w-56">
          <span className="flex min-w-0 items-center gap-2">
            <MachineBadge environmentId={machine.environmentId} label={machine.label} />
            <span
              id={nameId}
              data-machine-name
              className="truncate text-sm font-medium text-foreground"
            >
              {machine.label}
            </span>
          </span>
        </TableCell>
        <TableCell>
          <StateCell data={data} />
        </TableCell>
        <TableCell>
          <Count value={data.counts?.working ?? null} stale={stale} />
        </TableCell>
        <TableCell>
          <Count value={data.counts?.needsYou ?? null} stale={stale} />
        </TableCell>
        <TableCell>
          <Count value={props.row.manual} stale={false} />
        </TableCell>
        <TableCell>
          <Reading
            label={t("CPU")}
            fraction={view?.cpuFraction ?? null}
            text={formatPercent(view?.cpuFraction ?? 0, 0)}
            loading={loading}
          />
        </TableCell>
        <TableCell>
          <Reading
            label={t("Mem")}
            fraction={view?.memory?.fraction ?? null}
            text={formatPercent(view?.memory?.fraction ?? 0, 0)}
            loading={loading}
          />
        </TableCell>
        <TableCell>
          <Reading
            label={t("Disk free")}
            fraction={diskFreeFraction(view)}
            severity={view?.disk?.fraction ?? null}
            text={t("{free} free", { free: formatBytes(diskFreeBytes(view) ?? 0) })}
            loading={loading}
          />
        </TableCell>
        <TableCell>
          {tightest ? (
            <span className="flex min-w-28 flex-col gap-0.5">
              <MeterCell
                layout="bar"
                label={`${limitPoolLabel(tightest.pool)} ${limitWindowLabel(tightest.pool, tightest.window)}`}
                value={tightest.window.remainingPercent}
                valueText={t("{percent}% left", { percent: tightest.window.remainingPercent })}
                tone={limitTone(tightest.window.remainingPercent)}
              />
              <span className="flex items-baseline justify-between gap-2 text-xs text-muted-foreground tabular-nums">
                <span>
                  {limitPoolLabel(tightest.pool)} {limitWindowLabel(tightest.pool, tightest.window)}
                </span>
                {data.nextResetAt !== null ? <LimitCountdown at={data.nextResetAt} /> : null}
              </span>
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">{t("Not reported")}</span>
          )}
        </TableCell>
        <TableCell>
          <span className="flex items-center gap-1">
            <Button
              size="xs"
              variant="ghost"
              aria-expanded={open}
              aria-controls={panelId}
              aria-label={t("Details for {machine}", { machine: machine.label })}
              onClick={() => setOpen((current) => !current)}
            >
              <ChevronRightIcon aria-hidden className={cn(open && "rotate-90")} />
              {t("Details")}
            </Button>
            {machine.disconnected ? (
              <MachineConnectButton machine={machine} describedBy={nameId} />
            ) : null}
          </span>
        </TableCell>
      </TableRow>
      {open ? (
        <TableRow id={panelId} data-expanded-row>
          <TableCell colSpan={props.columns} className="whitespace-normal">
            <ExpandedMachine view={view} />
          </TableCell>
        </TableRow>
      ) : null}
    </>
  );
}

function ExpandedMachine(props: { readonly view: HostResourcesView | null }) {
  const { view } = props;
  let readings: ReactNode = (
    <p className="text-muted-foreground">{t("No readings from this machine yet.")}</p>
  );
  if (view) {
    readings = (
      <div className="flex flex-col gap-2.5 text-xs">
        <ResourceMeters view={view} />
        {view.uptimeSeconds === null ? null : (
          <p className="text-muted-foreground">{describeUptime(view.uptimeSeconds)}</p>
        )}
      </div>
    );
  }
  return (
    <div className="flex max-w-xl flex-col gap-3 py-1 text-sm">
      {readings}
      <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        <Link
          to="/settings/connections"
          className="underline underline-offset-2 hover:text-foreground"
        >
          {t("Machines & access")}
        </Link>
        <Link to="/usage" className="underline underline-offset-2 hover:text-foreground">
          {t("Usage limits")}
        </Link>
      </p>
    </div>
  );
}

/**
 * One row per machine, sortable by every column. It polls the machines while mounted, like the
 * sidebar lists that share its row data.
 */
export function MachinesTable(props: { readonly machines: readonly SidebarMachine[] }) {
  const data = useMachineRowData(props.machines);
  const manualView = useManualSteps().state?.view ?? null;
  const manual = manualView?.status === "listed" ? manualStepCountsByMachine(manualView) : null;
  const [sort, setSort] = useState<MachineSort>({ key: "machine", direction: "asc" });
  const rows = sortMachineRows(
    data.map((entry) => toTableRow(entry, manual)),
    sort,
  );
  const columns = COLUMNS.length + 1;
  const onSort = (key: MachineSortKey) =>
    setSort((current) => ({
      key,
      direction:
        current.key === key
          ? current.direction === "asc"
            ? "desc"
            : "asc"
          : firstSortDirection(key),
    }));
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p
        role="status"
        className={cn(
          "text-xs",
          data.some((row) => row.health === "attention")
            ? "font-medium text-foreground"
            : "text-muted-foreground",
        )}
      >
        {healthSummary(data.map((row) => row.health))}
      </p>
      <div className="rounded-xl border bg-card text-card-foreground">
        <Table className="min-w-[60rem]">
          <caption className="sr-only">{t("Machines")}</caption>
          <TableHeader>
            <TableRow>
              {COLUMNS.map((column) => (
                <SortHeader key={column.key} column={column} sort={sort} onSort={onSort} />
              ))}
              <TableHead scope="col">{t("Actions")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <MachineTableRow key={row.data.machine.environmentId} row={row} columns={columns} />
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
