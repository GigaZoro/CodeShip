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
  `printf '\\033]8;;file://%s\\033\\\\%s\\033]8;;\\033\\\\\\n' "${link.host ?? ""}$PWD/${link.uriPath}" '${link.label}'`;
