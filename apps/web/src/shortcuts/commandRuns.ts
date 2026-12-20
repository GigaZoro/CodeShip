/**
 * Command runs, by what started them, for the usage counters. Kept apart from the dispatcher so
 * keyboard handlers outside it can report without loading it.
 */

/** How a command was started; the usage counters count each command per source. */
export const COMMAND_SOURCES = ["keybinding", "palette", "menu"] as const;
export type CommandSource = (typeof COMMAND_SOURCES)[number];

type CommandRunListener = (command: string, source: CommandSource) => void;
const commandRunListeners = new Set<CommandRunListener>();
const reportedKeyDowns = new WeakSet<Event>();

/** Hear every command run that a keybinding, the command palette or the desktop menu started. */
export function subscribeCommandRuns(listener: CommandRunListener): () => void {
  commandRunListeners.add(listener);
  return () => commandRunListeners.delete(listener);
}

export function reportCommandRun(command: string, source: CommandSource): void {
  for (const listener of commandRunListeners) listener(command, source);
}

/**
 * Reports a command a keydown ran. A held key repeats and several handlers can see one press,
 * so each press counts once.
 */
export function reportShortcutRun(
  event: KeyboardEvent | { readonly nativeEvent: KeyboardEvent },
  command: string,
): void {
  const keyDown = "nativeEvent" in event ? event.nativeEvent : event;
  if (keyDown.repeat || reportedKeyDowns.has(keyDown)) return;
  reportedKeyDowns.add(keyDown);
  reportCommandRun(command, "keybinding");
}
