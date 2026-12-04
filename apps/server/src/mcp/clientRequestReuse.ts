const EARLIER_PREVIEW_CHARS = 200;

/**
 * A reused clientRequestId replays the request it first named. When the new request asks for
 * something else, answering with the earlier one's result looks like a start that never happened.
 */
export function clientRequestIdReusedMessage(
  clientRequestId: string,
  earlier: { readonly what: string; readonly text: string },
): string {
  const preview =
    earlier.text.length > EARLIER_PREVIEW_CHARS
      ? `${earlier.text.slice(0, EARLIER_PREVIEW_CHARS)}…`
      : earlier.text;
  return `clientRequestId-reused: ${clientRequestId} already names a different ${earlier.what} (${preview}); use a new clientRequestId. Nothing was started.`;
}
