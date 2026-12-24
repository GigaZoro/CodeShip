// The current folder as a URI path: a space, `#`, `?` or `%` in the checkout's path would cut the link.
const FOLDER = `$(pwd | sed 's/%/%25/g; s/ /%20/g; s/#/%23/g; s/?/%3F/g')`;

/**
 * A shell command that prints `label` linked to a file of the current folder, in the bytes GNU
 * `ls --hyperlink` writes. A Mac's own `ls` cannot print links. `uriPath` is already URI-encoded.
 */
export const printFileLink = (link: {
  readonly uriPath: string;
  readonly label: string;
  /** Shell text for the URI's host. Default: a hostless URI. */
  readonly host?: string;
}) =>
  `printf '\\033]8;;file://%s\\033\\\\%s\\033]8;;\\033\\\\\\n' "${link.host ?? ""}${FOLDER}/${link.uriPath}" '${link.label}'`;
