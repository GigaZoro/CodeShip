/**
 * A failed check whose reason a refusal may repeat: a fixed sentence, never a path, a file's
 * content or a tool's output. `clearing` names what to clear when a retry alone fails again.
 * Both are plain properties because an error loses its class on the way out of a worker thread.
 */
export const checkError = (safeReason: string, clearing?: string) =>
  Object.assign(new Error(safeReason), {
    safeReason,
    ...(clearing === undefined ? {} : { clearing }),
  });
