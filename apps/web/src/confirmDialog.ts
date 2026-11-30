import type { ConfirmDialogOptions, ConfirmDialogVariant } from "@t3tools/contracts";

/** A button beside Cancel; a plain confirmation has one, labelled "Confirm". */
export interface ConfirmDialogChoice<Id extends string = string> {
  readonly id: Id;
  readonly label: string;
  readonly variant: "default" | "outline" | "destructive" | "destructive-outline";
}

type PresentedConfirmation = {
  readonly message: string;
  readonly variant: ConfirmDialogVariant;
  readonly initialFocus?: ConfirmDialogOptions["initialFocus"];
  /** Absent for a plain confirmation. */
  readonly choices?: ReadonlyArray<ConfirmDialogChoice>;
};

export type ConfirmDialogState =
  | { readonly status: "idle" }
  | ({ readonly status: "confirming" } & PresentedConfirmation)
  | ({ readonly status: "closing" } & PresentedConfirmation);

type PendingConfirmation = PresentedConfirmation & {
  /** The chosen id, or null when cancelled. */
  readonly resolve: (choice: string | null) => void;
};

const CONFIRM_CHOICE = "confirm";

function presented(confirmation: PendingConfirmation): PresentedConfirmation {
  return {
    message: confirmation.message,
    variant: confirmation.variant,
    ...(confirmation.initialFocus === undefined ? {} : { initialFocus: confirmation.initialFocus }),
    ...(confirmation.choices === undefined ? {} : { choices: confirmation.choices }),
  };
}

const idleState: ConfirmDialogState = { status: "idle" };
let state: ConfirmDialogState = idleState;
let activeConfirmation: PendingConfirmation | null = null;
let queuedConfirmations: PendingConfirmation[] = [];
const listeners = new Set<() => void>();

function publish(next: ConfirmDialogState): void {
  state = next;
  for (const listener of listeners) {
    listener();
  }
}

function cancelPendingConfirmations(): void {
  activeConfirmation?.resolve(null);
  for (const confirmation of queuedConfirmations) {
    confirmation.resolve(null);
  }
  activeConfirmation = null;
  queuedConfirmations = [];
}

export function readConfirmDialogState(): ConfirmDialogState {
  return state;
}

/**
 * Only themed hosts subscribe, so a subscriber is a mounted host. When the last
 * one leaves, pending confirmations resolve as cancelled.
 */
export function subscribeConfirmDialogHost(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;
    cancelPendingConfirmations();
    publish(idleState);
  };
}

function requestDialog(confirmation: PresentedConfirmation): Promise<string | null> | undefined {
  if (listeners.size === 0) return undefined;

  return new Promise<string | null>((resolve) => {
    const pending = { ...confirmation, resolve } satisfies PendingConfirmation;
    if (activeConfirmation || state.status === "closing") {
      queuedConfirmations.push(pending);
      return;
    }

    activeConfirmation = pending;
    publish({ status: "confirming", ...presented(pending) });
  });
}

/** Undefined means no themed host is available. */
export function requestConfirmDialog(
  message: string,
  options?: ConfirmDialogOptions,
): Promise<boolean> | undefined {
  return requestDialog({
    message,
    variant: options?.variant ?? "default",
    ...(options?.initialFocus === undefined ? {} : { initialFocus: options.initialFocus }),
  })?.then((choice) => choice === CONFIRM_CHOICE);
}

/** Resolves to the chosen id, or null when cancelled. Undefined means no themed host. */
export function requestChoiceDialog<Id extends string>(
  message: string,
  choices: ReadonlyArray<ConfirmDialogChoice<Id>>,
): Promise<Id | null> | undefined {
  return requestDialog({ message, variant: "default", choices }) as Promise<Id | null> | undefined;
}

export function isConfirmDialogActive(): boolean {
  return state.status !== "idle" || activeConfirmation !== null || queuedConfirmations.length > 0;
}

export function respondToConfirmDialog(confirmed: boolean): void {
  respondToChoiceDialog(confirmed ? CONFIRM_CHOICE : null);
}

export function respondToChoiceDialog(choice: string | null): void {
  if (state.status !== "confirming" || !activeConfirmation) return;

  const confirmation = activeConfirmation;
  activeConfirmation = null;
  confirmation.resolve(choice);
  publish({ status: "closing", ...presented(confirmation) });
}

export function completeConfirmDialogClose(): void {
  if (state.status !== "closing") return;

  const next = queuedConfirmations.shift();
  if (!next) {
    publish(idleState);
    return;
  }

  activeConfirmation = next;
  publish({ status: "confirming", ...presented(next) });
}

export function resetConfirmDialogForTests(): void {
  listeners.clear();
  cancelPendingConfirmations();
  publish(idleState);
}
