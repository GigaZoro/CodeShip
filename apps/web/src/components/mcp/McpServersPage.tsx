import {
  EnvironmentId,
  type ProviderMcpServer,
  type ProviderMcpServerSettings,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleMinusIcon,
  CircleOffIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ServerIcon,
  Trash2Icon,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { clearSearchOnEscape } from "~/lib/clearSearchOnEscape";
import { readLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { failureMessage, reportFailure } from "../extensions/commandFailure";
import {
  CompareMachinesToggle,
  PeerProgress,
  DifferencesOnlyToggle,
  IdenticalItemsLine,
  useCompareMachines,
  useShowIdentical,
} from "../extensions/DifferencesControls";
import {
  differenceCounts,
  differencesOnlyActive,
  peerCopiesByKey,
} from "../extensions/compareItems";
import type { McpFocus } from "../extensions/extensionsSearch";
import { peerTargets, type PeerTarget } from "../extensions/peerTargets";
import { usePeerReads } from "../extensions/usePeerReads";
import { useRowChanges } from "../extensions/useRowChanges";
import {
  MachinePicker,
  ProviderListSkeleton,
  ProviderTargetAccounts,
  ProviderTargetIcon,
  useProviderTargets,
  type ProviderTarget,
  type ProviderTargetMachine,
} from "../extensions/ProviderTargets";
import { Alert, AlertDescription } from "../ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Label } from "../ui/label";
import { ScrollArea } from "../ui/scroll-area";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import {
  mcpServerFormFromSettings,
  readMcpServerEditForm,
  readMcpServerForm,
  type McpServerForm,
  type McpServerFormField,
  type McpServerKind,
} from "./mcpServerForm";
import {
  compareMcpServers,
  type McpPeerServers,
  type McpServerComparison,
  type McpServerDifference,
} from "./mcpServersCompare";
import { FAILURE_FALLBACK, McpSignInFlow } from "./McpSignInFlow";
import { msg, t, tn, type Message } from "~/i18n";

const EXAMPLE_TOKEN_KEY = "THREADPAGE_TOKEN";
const EXAMPLE_AUTHORIZATION_HEADER = "Authorization: Bearer …";
const EXAMPLE_STDIO_COMMAND = "npx -y @upstash/context7-mcp";
const EXAMPLE_ENVIRONMENT_VARIABLE = "API_KEY=…";

const serverLabel = (server: ProviderMcpServer) => server.displayName ?? server.name;

const CLAUDE_CONNECTORS_URL = "https://claude.ai/settings/connectors";

const URL_PLACEHOLDER = "https://example.com/mcp";

const STATUS_LOOKS: Record<
  ProviderMcpServer["status"],
  { readonly label: Message; readonly icon: LucideIcon; readonly className: string }
> = {
  connected: {
    label: msg("Connected"),
    icon: CircleCheckIcon,
    className: "text-success-foreground",
  },
  needsAuth: {
    label: msg("Needs sign-in"),
    icon: KeyRoundIcon,
    className: "text-warning-foreground",
  },
  failed: {
    label: msg("Failed to connect"),
    icon: CircleAlertIcon,
    className: "text-destructive-foreground",
  },
  starting: {
    label: msg("Still starting"),
    icon: CircleDashedIcon,
    className: "text-muted-foreground",
  },
  disabled: { label: msg("Turned off"), icon: CircleOffIcon, className: "text-muted-foreground" },
  notConfigured: {
    label: msg("Not set up"),
    icon: CircleMinusIcon,
    className: "text-muted-foreground",
  },
};

function ServerStatus(props: { readonly server: ProviderMcpServer }) {
  const { server } = props;
  const look = STATUS_LOOKS[server.status];
  const Icon = look.icon;
  return (
    <span className={`inline-flex items-center gap-1 text-xs ${look.className}`}>
      <Icon className="size-3.5" aria-hidden />
      {t(look.label)}
      {server.status === "connected" && server.toolCount !== undefined ? (
        <span className="text-muted-foreground tabular-nums">
          · {tn(server.toolCount, "{count} tool", "{count} tools")}
        </span>
      ) : null}
    </span>
  );
}

function originBadge(server: ProviderMcpServer, providerName: string) {
  switch (server.origin) {
    case "config":
      return null;
    case "plugin":
      return {
        label: server.plugin ? t("Plugin: {plugin}", { plugin: server.plugin }) : t("Plugin"),
        hint: t("A plugin adds this server. Manage it on the Plugins page."),
      };
    case "connector":
      return { label: "claude.ai", hint: t("Connect or remove this connector on claude.ai.") };
    case "managed":
      return { label: t("Managed"), hint: t("Your organization's policy adds this server.") };
    case "builtIn":
      return {
        label: t("Built in"),
        hint: t("{provider} includes this server.", { provider: providerName }),
      };
  }
}

/** Where another machine's copy of the server differs, one machine per line. */
function differenceText(difference: McpServerDifference) {
  const { label, item: server } = difference;
  if (server.status === "disabled") return t("{machine}: turned off", { machine: label });
  return t("{machine}: {target}", { machine: label, target: server.target ?? t("no address") });
}

function ComparisonBadges(props: { readonly comparison: McpServerComparison | undefined }) {
  const { comparison } = props;
  if (comparison === undefined) return null;
  return (
    <>
      {comparison.missingOn.length > 0 ? (
        <Badge size="sm" variant="warning">
          {t("Not on {machines}", { machines: comparison.missingOn.join(", ") })}
        </Badge>
      ) : null}
      {comparison.differentOn.length > 0 ? (
        <Tooltip>
          <TooltipTrigger render={<Badge size="sm" variant="outline" />}>
            {t("Differs on {machines}", {
              machines: comparison.differentOn.map((difference) => difference.label).join(", "),
            })}
          </TooltipTrigger>
          <TooltipPopup>
            <ul className="flex flex-col gap-0.5">
              {comparison.differentOn.map((difference) => (
                <li key={difference.label}>{differenceText(difference)}</li>
              ))}
            </ul>
          </TooltipPopup>
        </Tooltip>
      ) : null}
    </>
  );
}

function ServerRow(props: {
  readonly server: ProviderMcpServer;
  readonly providerName: string;
  readonly comparison: McpServerComparison | undefined;
  readonly actions: ReactNode;
}) {
  const { server } = props;
  const badge = originBadge(server, props.providerName);
  return (
    <li className="flex min-w-0 items-start gap-3 px-4 py-3">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 truncate font-medium text-sm">{serverLabel(server)}</span>
          {badge ? (
            <Tooltip>
              <TooltipTrigger render={<Badge size="sm" variant="outline" />}>
                {badge.label}
              </TooltipTrigger>
              <TooltipPopup>{badge.hint}</TooltipPopup>
            </Tooltip>
          ) : null}
          <ServerStatus server={server} />
          <ComparisonBadges comparison={props.comparison} />
        </div>
        {server.target ? (
          <p className="truncate font-mono text-muted-foreground text-xs">{server.target}</p>
        ) : null}
        {server.message ? (
          <p
            className={`line-clamp-2 text-xs ${
              server.status === "failed" ? "text-destructive-foreground" : "text-muted-foreground"
            }`}
          >
            {server.message}
          </p>
        ) : null}
      </div>
      <div className="flex min-h-7 shrink-0 items-center gap-2">{props.actions}</div>
    </li>
  );
}

const EMPTY_FORM: McpServerForm = {
  name: "",
  kind: "remote",
  url: "",
  headers: "",
  bearerTokenEnvVar: "",
  command: "",
  env: "",
};

function FieldError(props: { readonly id: string; readonly message: string | undefined }) {
  return props.message ? (
    <p id={props.id} role="alert" className="text-destructive-foreground text-xs">
      {props.message}
    </p>
  ) : null;
}

/** What the server dialog is open for; an edit waits for the stored settings it starts from. */
type ServerDialogRequest =
  | { readonly mode: "add" }
  | {
      readonly mode: "edit";
      readonly server: ProviderMcpServer;
      readonly settings: ProviderMcpServerSettings | null;
      readonly error: string | null;
    };

function ServerDialog(props: {
  readonly target: ProviderTarget;
  readonly request: ServerDialogRequest | null;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const { request } = props;
  const [busy, setBusy] = useState(false);
  const editing = request?.mode === "edit" ? request : null;
  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open && !busy) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        {editing === null ? (
          <ServerForm
            key="add"
            target={props.target}
            stored={null}
            initial={EMPTY_FORM}
            onBusyChange={setBusy}
            onClose={props.onClose}
            onSaved={props.onSaved}
          />
        ) : editing.settings !== null ? (
          <ServerForm
            key={`edit:${editing.server.name}`}
            target={props.target}
            stored={{ server: editing.server, settings: editing.settings }}
            initial={mcpServerFormFromSettings(editing.server.name, editing.settings)}
            onBusyChange={setBusy}
            onClose={props.onClose}
            onSaved={props.onSaved}
          />
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>
                {t("Edit {server}", { server: serverLabel(editing.server) })}
              </DialogTitle>
            </DialogHeader>
            <DialogPanel>
              {editing.error === null ? (
                <p
                  className="inline-flex items-center gap-2 text-muted-foreground text-sm"
                  role="status"
                >
                  <Spinner size="sm" tone="muted" />
                  {t("Reading its settings…")}
                </p>
              ) : (
                <Alert variant="error">
                  <AlertDescription>{editing.error}</AlertDescription>
                </Alert>
              )}
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" onClick={props.onClose}>
                {t("Cancel")}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}

function ServerForm(props: {
  readonly target: ProviderTarget;
  /** The server being edited and its settings, or null when adding one. */
  readonly stored: {
    readonly server: ProviderMcpServer;
    readonly settings: ProviderMcpServerSettings;
  } | null;
  readonly initial: McpServerForm;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const { stored } = props;
  const id = useId();
  const [form, setForm] = useState<McpServerForm>(props.initial);
  const [errors, setErrors] = useState<Partial<Record<McpServerFormField, string>>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const addServer = useAtomCommand(serverEnvironment.addProviderMcpServer, {
    reportFailure: false,
  });
  const editServer = useAtomCommand(serverEnvironment.editProviderMcpServer, {
    reportFailure: false,
  });
  const providerName = props.target.naming.title;
  const environmentId = props.target.environmentId;
  const instanceId = props.target.provider.instanceId;
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const showBearerToken = serverConfig?.mcpBearerTokenVariables === true;
  const keepsUrl =
    stored?.settings.transport === "http" && stored.settings.urlHasSecret && form.kind === "remote";

  const update = (field: McpServerFormField, value: string) => {
    setForm((current) => ({ ...current, [field]: value }));
    setErrors((current) => ({ ...current, [field]: undefined }));
    setFailure(null);
  };
  const setBusy = (busy: boolean) => {
    setSaving(busy);
    props.onBusyChange(busy);
  };
  const showErrors = (formElement: HTMLFormElement, next: typeof errors) => {
    setErrors(next);
    const invalid = new Set(Object.keys(next).map((name) => `${id}-${name}`));
    const first = [...formElement.elements].find((element) => invalid.has(element.id));
    if (first instanceof HTMLElement) first.focus();
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    if (stored === null) {
      const read = readMcpServerForm(form);
      if (!read.ok) {
        showErrors(event.currentTarget, read.errors);
        return;
      }
      setBusy(true);
      setFailure(null);
      const result = await addServer({
        environmentId,
        input: { instanceId, name: read.name, server: read.server },
      });
      setBusy(false);
      if (result._tag !== "Success") {
        setFailure(failureMessage(result, t(FAILURE_FALLBACK)));
        return;
      }
      toastManager.add({
        type: "success",
        title: t("Added {name}", { name: read.name }),
        description:
          read.server.transport === "http"
            ? t("If it asks you to sign in, choose Sign in on its row.")
            : t("New {provider} sessions start it.", { provider: providerName }),
      });
    } else {
      const read = readMcpServerEditForm(form, stored.settings);
      if (!read.ok) {
        showErrors(event.currentTarget, read.errors);
        return;
      }
      setBusy(true);
      setFailure(null);
      const result = await editServer({
        environmentId,
        input: { instanceId, name: stored.server.name, server: read.server },
      });
      setBusy(false);
      if (result._tag !== "Success") {
        setFailure(failureMessage(result, t(FAILURE_FALLBACK)));
        return;
      }
      toastManager.add({
        type: "success",
        title: t("Saved {name}", { name: serverLabel(stored.server) }),
        description: t("New {provider} sessions use the change.", { provider: providerName }),
      });
    }
    props.onClose();
    props.onSaved();
  };

  const field = (name: McpServerFormField) => ({
    id: `${id}-${name}`,
    readOnly: saving,
    "aria-invalid": errors[name] !== undefined,
    "aria-describedby": `${id}-${name}-hint ${id}-${name}-error`,
  });
  const keepHint =
    stored === null
      ? null
      : t("A name with an empty value keeps its stored value. Remove a line to delete it.");

  return (
    <form className="flex min-h-0 flex-col" onSubmit={(event) => void submit(event)}>
      <DialogHeader>
        <DialogTitle>
          {stored === null
            ? t("Add MCP server")
            : t("Edit {server}", { server: serverLabel(stored.server) })}
        </DialogTitle>
        <DialogDescription>
          {stored === null
            ? t("{target} gets the server's tools in new sessions.", {
                target: props.target.label,
              })
            : t("New {provider} sessions use the change; running ones keep the old one.", {
                provider: providerName,
              })}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="flex flex-col gap-4">
          {stored === null ? (
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${id}-name`}>{t("Name")}</Label>
              <Input
                {...field("name")}
                autoFocus
                placeholder={"context7"}
                value={form.name}
                onChange={(event) => update("name", event.currentTarget.value)}
              />
              <p id={`${id}-name-hint`} className="text-muted-foreground text-xs">
                {t(
                  "Letters, numbers, hyphens, and underscores. {provider} names the server's tools after it.",
                  { provider: providerName },
                )}
              </p>
              <FieldError id={`${id}-name-error`} message={errors.name} />
            </div>
          ) : null}
          <div className="flex flex-col gap-2">
            <span id={`${id}-kind`} className="font-medium text-sm">
              {t("Type")}
            </span>
            <ToggleGroup
              aria-labelledby={`${id}-kind`}
              value={[form.kind]}
              onValueChange={(next) => {
                const kind = next[0] as McpServerKind | undefined;
                // Pressing the chosen type again reports no value; the choice stays.
                if (kind !== undefined) setForm((current) => ({ ...current, kind }));
              }}
            >
              <ToggleGroupItem value="remote" disabled={saving}>
                {t("Remote URL")}
              </ToggleGroupItem>
              <ToggleGroupItem value="local" disabled={saving}>
                {t("Local command")}
              </ToggleGroupItem>
            </ToggleGroup>
          </div>
          {form.kind === "remote" ? (
            <>
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${id}-url`}>{"URL"}</Label>
                <Input
                  {...field("url")}
                  type="url"
                  inputMode="url"
                  placeholder={
                    keepsUrl && stored?.settings.transport === "http"
                      ? stored.settings.url
                      : URL_PLACEHOLDER
                  }
                  value={form.url}
                  onChange={(event) => update("url", event.currentTarget.value)}
                />
                <p id={`${id}-url-hint`} className="text-muted-foreground text-xs">
                  {keepsUrl
                    ? t(
                        "The stored address includes a key, so it is not shown. Leave this empty to keep it.",
                      )
                    : t(
                        "The server's MCP endpoint. Servers that sign in with a browser need nothing else.",
                      )}
                </p>
                <FieldError id={`${id}-url-error`} message={errors.url} />
              </div>
              {showBearerToken ? (
                <div className="flex flex-col gap-2">
                  <Label htmlFor={`${id}-bearerTokenEnvVar`}>
                    {t("Bearer token variable (optional)")}
                  </Label>
                  <Input
                    {...field("bearerTokenEnvVar")}
                    spellCheck={false}
                    placeholder={EXAMPLE_TOKEN_KEY}
                    value={form.bearerTokenEnvVar}
                    onChange={(event) => update("bearerTokenEnvVar", event.currentTarget.value)}
                  />
                  <p id={`${id}-bearerTokenEnvVar-hint`} className="text-muted-foreground text-xs">
                    {t(
                      "Enter a provider environment variable name. Its value can come from Secrets.",
                    )}
                  </p>
                  <FieldError
                    id={`${id}-bearerTokenEnvVar-error`}
                    message={errors.bearerTokenEnvVar}
                  />
                </div>
              ) : null}
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${id}-headers`}>{t("Headers (optional)")}</Label>
                <Textarea
                  {...field("headers")}
                  size="sm"
                  spellCheck={false}
                  placeholder={EXAMPLE_AUTHORIZATION_HEADER}
                  value={form.headers}
                  onChange={(event) => update("headers", event.currentTarget.value)}
                />
                <p id={`${id}-headers-hint`} className="text-muted-foreground text-xs">
                  {keepHint ??
                    t(
                      "One per line, as Name: value, for servers that take an API key. {provider} keeps them in its config file.",
                      { provider: providerName },
                    )}
                </p>
                <FieldError id={`${id}-headers-error`} message={errors.headers} />
              </div>
            </>
          ) : (
            <>
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${id}-command`}>{t("Command")}</Label>
                <Input
                  {...field("command")}
                  spellCheck={false}
                  placeholder={EXAMPLE_STDIO_COMMAND}
                  value={form.command}
                  onChange={(event) => update("command", event.currentTarget.value)}
                />
                <p id={`${id}-command-hint`} className="text-muted-foreground text-xs">
                  {t("The command and its arguments. It runs on the machine {provider} runs on.", {
                    provider: providerName,
                  })}
                </p>
                <FieldError id={`${id}-command-error`} message={errors.command} />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${id}-env`}>{t("Environment variables (optional)")}</Label>
                <Textarea
                  {...field("env")}
                  size="sm"
                  spellCheck={false}
                  placeholder={EXAMPLE_ENVIRONMENT_VARIABLE}
                  value={form.env}
                  onChange={(event) => update("env", event.currentTarget.value)}
                />
                <p id={`${id}-env-hint`} className="text-muted-foreground text-xs">
                  {keepHint ??
                    t("One per line, as NAME=value. {provider} keeps them in its config file.", {
                      provider: providerName,
                    })}
                </p>
                <FieldError id={`${id}-env-error`} message={errors.env} />
              </div>
            </>
          )}
          {failure ? (
            <Alert variant="error">
              <AlertDescription>{failure}</AlertDescription>
            </Alert>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          aria-disabled={saving}
          onClick={() => {
            if (!saving) props.onClose();
          }}
        >
          {t("Cancel")}
        </Button>
        <Button type="submit" aria-disabled={saving}>
          {saving ? <Spinner /> : null}
          {stored === null ? t("Add server") : t("Save")}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Removing deletes what the server needs, so the confirmation offers to turn it off instead. */
function RemoveServerDialog(props: {
  readonly target: ProviderTarget;
  readonly server: ProviderMcpServer | null;
  readonly onClose: () => void;
  readonly onRemove: (server: ProviderMcpServer) => void;
  readonly onTurnOff: (server: ProviderMcpServer) => void;
}) {
  const { server } = props;
  const canTurnOff = server?.canToggle === true && server.status !== "disabled";
  return (
    <AlertDialog
      open={server !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t("Remove {server} from {provider}?", {
              server: server ? serverLabel(server) : t("MCP server"),
              provider: props.target.naming.title,
            })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {canTurnOff
              ? t(
                  "Removing deletes its URL or command and any keys stored with it. To stop using it but keep them, turn it off instead.",
                )
              : t("Removing deletes its URL or command and any keys stored with it.")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>{t("Cancel")}</AlertDialogClose>
          {server && canTurnOff ? (
            <Button
              variant="outline"
              onClick={() => {
                props.onClose();
                props.onTurnOff(server);
              }}
            >
              {t("Turn off instead")}
            </Button>
          ) : null}
          <Button
            variant="destructive"
            onClick={() => {
              props.onClose();
              if (server) props.onRemove(server);
            }}
          >
            {t("Remove")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

function SignInDialog(props: {
  readonly target: ProviderTarget;
  readonly server: ProviderMcpServer | null;
  readonly onClose: () => void;
}) {
  return (
    <Dialog open={props.server !== null} onOpenChange={(open) => (open ? null : props.onClose())}>
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t("Sign in to {server}", {
              server: props.server ? serverLabel(props.server) : t("MCP server"),
            })}
          </DialogTitle>
          <DialogDescription>
            {t("{provider} keeps the sign-in and uses it in new sessions.", {
              provider: props.target.naming.title,
            })}
          </DialogDescription>
        </DialogHeader>
        {props.server ? (
          <McpSignInFlow
            environmentId={props.target.environmentId}
            instanceId={props.target.provider.instanceId}
            serverName={props.server.name}
            providerName={props.target.naming.title}
            onClose={props.onClose}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

const matchesFilter = (server: ProviderMcpServer, needle: string) =>
  needle === "" ||
  [server.name, server.displayName, server.target].some((field) =>
    field?.toLowerCase().includes(needle),
  );

interface PeerServers extends McpPeerServers {
  readonly failed: boolean;
}

const readPeerServers = (peer: PeerTarget) =>
  serverEnvironment.providerMcpServers({
    environmentId: peer.environmentId,
    input: { instanceId: peer.instanceId },
  });

/** A switch shows what was asked for until a list fetched after the change arrives. */
interface WantedSwitch {
  readonly enabled: boolean;
  /** The list it was asked over; null while the change is still being made. */
  readonly listAt: number | null;
}

/** One provider's servers. Every provider on the machine loads at once, so none waits on a switch. */
function ProviderMcpSection(props: {
  readonly target: ProviderTarget;
  readonly needle: string;
  readonly canManage: boolean;
  readonly peers: ReadonlyArray<PeerTarget>;
  readonly showIdentical: boolean;
  readonly onShowIdenticalChange: (showIdentical: boolean) => void;
}) {
  const { target, needle, canManage, showIdentical, onShowIdenticalChange } = props;
  const { environmentId } = target;
  const instanceId = target.provider.instanceId;
  const providerName = target.naming.title;
  const headingId = useId();
  const servers = useEnvironmentQuery(
    serverEnvironment.providerMcpServers({ environmentId, input: { instanceId } }),
  );
  const peerReads = usePeerReads(props.peers, readPeerServers);
  const peerServers = props.peers.map((peer, index): PeerServers => {
    const read = peerReads.reads[index] ?? null;
    return {
      label: peer.label,
      servers: read === null ? null : (AsyncResult.getOrElse(read, () => null)?.servers ?? null),
      failed: read?._tag === "Failure",
    };
  });
  const rows = useRowChanges(servers);
  const [wanted, setWanted] = useState<ReadonlyMap<string, WantedSwitch>>(new Map());
  const [refreshing, setRefreshing] = useState(false);
  const [dialog, setDialog] = useState<ServerDialogRequest | null>(null);
  const [removing, setRemoving] = useState<ProviderMcpServer | null>(null);
  const [signingIn, setSigningIn] = useState<ProviderMcpServer | null>(null);
  const navigate = useNavigate();

  const remove = useAtomCommand(serverEnvironment.removeProviderMcpServer, {
    reportFailure: false,
  });
  const signOut = useAtomCommand(serverEnvironment.signOutProviderMcpServer, {
    reportFailure: false,
  });
  const reload = useAtomCommand(serverEnvironment.refreshProviderMcpServers, {
    reportFailure: false,
  });
  const readServer = useAtomCommand(serverEnvironment.readProviderMcpServer, {
    reportFailure: false,
  });
  const setServerEnabled = useAtomCommand(serverEnvironment.setProviderMcpServerEnabled, {
    reportFailure: false,
  });

  const setWantedSwitch = (name: string, next: WantedSwitch | null) =>
    setWanted((current) => {
      const updated = new Map(current);
      if (next === null) updated.delete(name);
      else updated.set(name, next);
      return updated;
    });

  const isOn = (server: ProviderMcpServer) => {
    const asked = wanted.get(server.name);
    return asked !== undefined && (asked.listAt === null || asked.listAt === servers.dataUpdatedAt)
      ? asked.enabled
      : server.status !== "disabled";
  };

  const handleSetEnabled = async (server: ProviderMcpServer, enabled: boolean) => {
    const listAt = servers.dataUpdatedAt;
    setWantedSwitch(server.name, { enabled, listAt: null });
    const outcome = await setServerEnabled({
      environmentId,
      input: { instanceId, name: server.name, enabled },
    });
    if (outcome._tag !== "Success") {
      setWantedSwitch(server.name, null);
      reportFailure(
        enabled
          ? t("Could not turn on {server}", { server: serverLabel(server) })
          : t("Could not turn off {server}", { server: serverLabel(server) }),
        outcome,
        t(FAILURE_FALLBACK),
      );
      return;
    }
    setWantedSwitch(server.name, { enabled, listAt });
    servers.refresh();
  };
  const handleRemove = async (server: ProviderMcpServer) => {
    const outcome = await rows.change(
      server.name,
      () => remove({ environmentId, input: { instanceId, name: server.name } }),
      servers.refresh,
    );
    if (outcome._tag !== "Success") {
      reportFailure(
        t("Could not remove {server}", { server: serverLabel(server) }),
        outcome,
        t(FAILURE_FALLBACK),
      );
      return;
    }
    toastManager.add({
      type: "success",
      title: t("Removed {server}", { server: serverLabel(server) }),
    });
  };
  const handleEdit = async (server: ProviderMcpServer) => {
    setDialog({ mode: "edit", server, settings: null, error: null });
    const outcome = await readServer({ environmentId, input: { instanceId, name: server.name } });
    setDialog((current) =>
      current?.mode !== "edit" || current.server.name !== server.name
        ? current
        : outcome._tag === "Success"
          ? { ...current, settings: outcome.value.server }
          : { ...current, error: failureMessage(outcome, t(FAILURE_FALLBACK)) },
    );
  };
  const handleSignOut = async (server: ProviderMcpServer) => {
    const outcome = await rows.change(
      server.name,
      () => signOut({ environmentId, input: { instanceId, name: server.name } }),
      servers.refresh,
    );
    if (outcome._tag !== "Success") {
      reportFailure(
        t("Could not sign out of {server}", { server: serverLabel(server) }),
        outcome,
        t(FAILURE_FALLBACK),
      );
      return;
    }
    toastManager.add({
      type: "success",
      title: t("Signed out of {server}", { server: serverLabel(server) }),
    });
  };
  const handleRefresh = async () => {
    setRefreshing(true);
    const outcome = await reload({ environmentId, input: { instanceId, refresh: true } });
    setRefreshing(false);
    if (outcome._tag === "Success") servers.refresh();
    else
      reportFailure(
        t("Could not check {provider}'s MCP servers", { provider: providerName }),
        outcome,
        t(FAILURE_FALLBACK),
      );
  };

  const actions = (server: ProviderMcpServer) => {
    const busy = rows.isBusy(server.name) || wanted.get(server.name)?.listAt === null;
    const on = isOn(server);
    return (
      <>
        {busy ? <Spinner size="sm" tone="muted" /> : null}
        {server.status === "notConfigured" ? (
          <Button
            size="compact"
            variant="outline"
            aria-label={t("Connect {server} on claude.ai", { server: serverLabel(server) })}
            onClick={() => {
              void readLocalApi()
                ?.shell.openExternal(CLAUDE_CONNECTORS_URL)
                .catch(() => undefined);
            }}
          >
            {t("Connect on claude.ai")}
            <ExternalLinkIcon aria-hidden />
          </Button>
        ) : null}
        {server.missingVariable ? (
          <Button
            size="compact"
            variant="outline"
            disabled={!canManage}
            aria-label={t("Add {variable} to {provider}", {
              variable: server.missingVariable,
              provider: providerName,
            })}
            onClick={() =>
              void navigate({ to: "/settings/providers", search: { environmentId, instanceId } })
            }
          >
            {t("Add variable")}
          </Button>
        ) : null}
        {server.canSignIn && on ? (
          <Button
            size="compact"
            variant="outline"
            disabled={!canManage}
            aria-disabled={busy}
            aria-label={t("Sign in to {server}", { server: serverLabel(server) })}
            onClick={() => {
              if (!busy) setSigningIn(server);
            }}
          >
            {t("Sign in")}
          </Button>
        ) : null}
        {server.canSignOut ? (
          <Button
            size="compact"
            variant="ghost"
            disabled={!canManage}
            aria-disabled={busy}
            aria-label={t("Sign out of {server}", { server: serverLabel(server) })}
            onClick={() => {
              if (!busy) void handleSignOut(server);
            }}
          >
            {t("Sign out")}
          </Button>
        ) : null}
        {server.canEdit === true ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={t("Edit {server}", { server: serverLabel(server) })}
                  disabled={!canManage}
                  aria-disabled={busy}
                  onClick={() => {
                    if (!busy) void handleEdit(server);
                  }}
                >
                  <PencilIcon />
                </Button>
              }
            />
            <TooltipPopup>{t("Edit")}</TooltipPopup>
          </Tooltip>
        ) : null}
        {server.removable ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-destructive"
                  aria-label={t("Remove {server}", { server: serverLabel(server) })}
                  disabled={!canManage}
                  aria-disabled={busy}
                  onClick={() => {
                    if (!busy) setRemoving(server);
                  }}
                >
                  <Trash2Icon />
                </Button>
              }
            />
            <TooltipPopup>{t("Remove")}</TooltipPopup>
          </Tooltip>
        ) : null}
        {server.canToggle === true ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="flex items-center">
                  <Switch
                    size="sm"
                    checked={on}
                    disabled={!canManage || busy}
                    aria-label={t("Enable {name}", { name: serverLabel(server) })}
                    onCheckedChange={(enabled) => void handleSetEnabled(server, enabled)}
                  />
                </span>
              }
            />
            <TooltipPopup>
              {canManage
                ? on
                  ? t("Turn off; its settings are kept")
                  : t("Turn on")
                : t("Changing servers needs permission to manage providers.")}
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </>
    );
  };

  const result = servers.data;
  const matching = result?.servers.filter((server) => matchesFilter(server, needle)) ?? [];
  const comparison = result === null ? null : compareMcpServers(result.servers, peerServers);
  // Counted over what the search leaves, so the count is what narrowing to differences shows. A
  // peer-only server is listed when any machine's copy passes the filter its own servers pass.
  const peerCopies = peerCopiesByKey(
    peerServers.map((peer) => ({ label: peer.label, items: peer.servers })),
    (server) => server.name,
  );
  const elsewhere = (comparison?.onlyElsewhere ?? []).filter((entry) =>
    peerCopies.get(entry.name)?.some((copy) => matchesFilter(copy, needle)),
  );
  const { differing, identical } = differenceCounts({
    byKey: comparison?.byName ?? new Map(),
    localKeys: matching.map((server) => server.name),
    elsewhereKeys: elsewhere.map((entry) => entry.name),
  });
  const differencesOnly = differencesOnlyActive({ differing, showIdentical });
  const visibleServers = differencesOnly
    ? matching.filter((server) => comparison?.byName.has(server.name))
    : matching;
  const comparedMachines = peerServers.filter((peer) => peer.servers !== null).length + 1;
  const notCompared = peerServers.filter((peer) => peer.failed).map((peer) => peer.label);
  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-2">
      <div className="flex min-h-8 min-w-0 items-center gap-2">
        <h2 id={headingId} className="flex min-w-0 items-center gap-2 font-medium text-sm">
          <ProviderTargetIcon target={target} />
          <span className="truncate">{providerName}</span>
        </h2>
        <ProviderTargetAccounts target={target} />
        {result ? (
          <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
            {visibleServers.length === result.servers.length
              ? result.servers.length
              : t("{shown} of {total}", {
                  shown: visibleServers.length,
                  total: result.servers.length,
                })}
          </span>
        ) : null}
        {servers.isPending && result !== null ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground text-xs">
            <Spinner size="sm" tone="muted" />
            {t("Checking…")}
          </span>
        ) : null}
        <PeerProgress settled={peerReads.settled} total={peerReads.total} />
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {comparedMachines > 1 ? (
            <DifferencesOnlyToggle
              pressed={differencesOnly}
              differing={differing}
              onPressedChange={(pressed) => onShowIdenticalChange(!pressed)}
            />
          ) : null}
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("Check {provider}'s MCP servers again", { provider: providerName })}
                  aria-disabled={refreshing}
                  onClick={() => {
                    if (!refreshing) void handleRefresh();
                  }}
                >
                  {refreshing ? <Spinner /> : <RefreshCwIcon />}
                </Button>
              }
            />
            <TooltipPopup>{t("Connect to every server again")}</TooltipPopup>
          </Tooltip>
          <Button
            size="sm"
            variant="outline"
            aria-label={t("Add server to {provider}", { provider: providerName })}
            disabled={!canManage}
            onClick={() => setDialog({ mode: "add" })}
          >
            <PlusIcon />
            <span className="max-sm:sr-only">{t("Add server")}</span>
          </Button>
        </div>
      </div>
      {result === null && servers.error !== null ? (
        <Alert variant="error">
          <AlertDescription>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{servers.error}</span>
              <Button size="compact" variant="outline" onClick={() => servers.refresh()}>
                {t("Try again")}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : result === null ? (
        <ProviderListSkeleton
          label={t("Loading {provider}'s MCP servers", { provider: providerName })}
        />
      ) : result.servers.length === 0 ? (
        <p className="rounded-lg border border-dashed px-4 py-6 text-center text-muted-foreground text-sm">
          {t("No MCP servers yet. Add one to give {provider} new tools.", {
            provider: providerName,
          })}
        </p>
      ) : matching.length === 0 ? (
        <p className="text-muted-foreground text-sm">
          {t("No {provider} servers match.", { provider: providerName })}
        </p>
      ) : (
        <>
          {comparedMachines > 1 && differing > 0 ? (
            <IdenticalItemsLine
              hidden={identical}
              machines={comparedMachines}
              differing={differing}
              narrowed={differencesOnly}
              complete={peerReads.settled === peerReads.total}
              onChange={(narrowed) => onShowIdenticalChange(!narrowed)}
            />
          ) : null}
          {visibleServers.length > 0 ? (
            <ul className="divide-y rounded-lg border">
              {visibleServers.map((server) => (
                <ServerRow
                  key={server.name}
                  server={server}
                  providerName={providerName}
                  comparison={comparison?.byName.get(server.name)}
                  actions={actions(server)}
                />
              ))}
            </ul>
          ) : null}
        </>
      )}
      {elsewhere.length > 0 ? (
        <p className="text-muted-foreground text-xs">
          {t("Missing here: {servers}", {
            servers: elsewhere
              .map((entry) =>
                t("{server} (on {machines})", {
                  server: entry.name,
                  machines: entry.labels.join(", "),
                }),
              )
              .join(", "),
          })}
        </p>
      ) : null}
      {notCompared.length > 0 ? (
        <p className="text-muted-foreground text-xs">
          {t("Could not read {machines} to compare.", { machines: notCompared.join(", ") })}
        </p>
      ) : null}
      <ServerDialog
        target={target}
        request={dialog}
        onClose={() => setDialog(null)}
        onSaved={() => servers.refresh()}
      />
      <RemoveServerDialog
        target={target}
        server={removing}
        onClose={() => setRemoving(null)}
        onRemove={(server) => void handleRemove(server)}
        onTurnOff={(server) => void handleSetEnabled(server, false)}
      />
      <SignInDialog
        target={target}
        server={signingIn}
        onClose={() => {
          setSigningIn(null);
          servers.refresh();
        }}
      />
    </section>
  );
}

function McpMachineServers(props: {
  readonly machine: ProviderTargetMachine;
  readonly needle: string;
  /** Connected machines to compare with; empty while comparing is off. */
  readonly compareWith: ReadonlyArray<ProviderTargetMachine>;
  readonly showIdentical: boolean;
  readonly onShowIdenticalChange: (showIdentical: boolean) => void;
}) {
  const { machine } = props.machine;
  const canManage = useAtomValue(
    serverEnvironment.addProviderMcpServer.permissionAtom(machine.environmentId),
  );
  if (machine.disconnected) {
    return (
      <p className="rounded-lg border border-dashed px-4 py-6 text-center text-muted-foreground text-sm">
        {t("{machine} is offline. Its MCP servers show up once it reconnects.", {
          machine: machine.label,
        })}
      </p>
    );
  }
  return (
    <>
      <p className="text-muted-foreground text-xs">
        {t(
          "MCP servers give agents tools from other apps and services. New sessions load changes; running ones keep the servers they started with.",
        )}
        {canManage ? null : ` ${t("Changing servers needs permission to manage providers.")}`}
      </p>
      {props.machine.targets.map((target) => (
        <ProviderMcpSection
          key={target.key}
          target={target}
          needle={props.needle}
          canManage={canManage}
          peers={peerTargets(target, props.compareWith)}
          showIdentical={props.showIdentical}
          onShowIdenticalChange={props.onShowIdenticalChange}
        />
      ))}
    </>
  );
}

/** The MCP servers tab; its machine picker and search render in `controlsSlot`, the header's right. */
export function McpServersPanel(props: {
  readonly controlsSlot: HTMLElement | null;
  /** A manual step opens the tab on its machine, filtered to its server. */
  readonly focus: McpFocus;
}) {
  const { machines, machine, selectMachine, connecting } = useProviderTargets("supportsMcpServers");
  const [filter, setFilter] = useState(props.focus.server ?? "");
  const focusedMachine = props.focus.environmentId;
  const appliedMachine = useRef<EnvironmentId | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies the step's machine once it connects; the picker owns the choice afterwards
  useEffect(() => {
    if (!focusedMachine || appliedMachine.current === focusedMachine) return;
    if (!machines.some((candidate) => candidate.machine.environmentId === focusedMachine)) return;
    appliedMachine.current = focusedMachine;
    selectMachine(focusedMachine);
  }, [focusedMachine, machines, selectMachine]);
  const [compare, setCompare] = useCompareMachines();
  const [showIdentical, setShowIdentical] = useShowIdentical();
  const needle = filter.trim().toLowerCase();
  const others = machines.filter(
    (candidate) => candidate !== machine && !candidate.machine.disconnected,
  );
  const controls: ReactNode = machine ? (
    <>
      <MachinePicker machines={machines} machine={machine} onSelect={selectMachine} />
      {others.length > 0 ? (
        <CompareMachinesToggle
          pressed={compare}
          onPressedChange={setCompare}
          hint={t("Mark servers another connected machine lacks or sets up differently")}
        />
      ) : null}
      <InputGroup className="w-40 sm:w-56">
        <InputGroupAddon>
          <SearchIcon aria-hidden className="size-3" />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          aria-label={t("Search MCP servers")}
          placeholder={t("Search servers")}
          size="sm"
          value={filter}
          onChange={(event) => setFilter(event.currentTarget.value)}
          onKeyDown={(event) =>
            clearSearchOnEscape(event, filter, () => {
              setFilter("");
            })
          }
        />
      </InputGroup>
    </>
  ) : null;

  return (
    <>
      {controls && props.controlsSlot ? createPortal(controls, props.controlsSlot) : null}
      {machine ? (
        <ScrollArea className="min-h-0 flex-1">
          <WorkspacePageContainer width="wide">
            <McpMachineServers
              key={machine.machine.environmentId}
              machine={machine}
              needle={needle}
              compareWith={compare ? others : []}
              showIdentical={showIdentical}
              onShowIdenticalChange={setShowIdentical}
            />
          </WorkspacePageContainer>
        </ScrollArea>
      ) : connecting ? (
        <ScrollArea className="min-h-0 flex-1">
          <WorkspacePageContainer width="wide">
            <ProviderListSkeleton label={t("Loading MCP servers")} />
          </WorkspacePageContainer>
        </ScrollArea>
      ) : (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ServerIcon />
            </EmptyMedia>
            <EmptyTitle>{t("No provider manages MCP servers here")}</EmptyTitle>
            <EmptyDescription>
              {t(
                "Claude and Codex keep their own MCP servers. Turn one on in Settings to add servers and sign in to them here.",
              )}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </>
  );
}
