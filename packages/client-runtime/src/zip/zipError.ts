// No GT import: preview workers load this, and their errors cross `postMessage` as a code.
// `zipErrorMessages.ts` holds the translatable text for each code.
const ENGLISH = {
  "file-too-large": "Preview limited to files under 50 MB.",
  "archive-too-many-entries": "This archive contains more than 2,048 entries.",
  "archive-path-too-long": "An archive path is too long to preview.",
  "archive-expanded-too-large":
    "The expanded archive exceeds the preview size or compression ratio limit.",
  "password-required": "This file requires a password.",
  "password-incorrect": "Incorrect password. Try again.",
  "encryption-unsupported": "This file uses encryption that the preview cannot open.",
  "zip-unreadable": "This is not a readable ZIP archive.",
  "zip64-unsupported": "Unsupported ZIP64 directory.",
  "zip64-damaged": "This ZIP64 directory is too large or damaged.",
  "zip-directory-damaged": "This ZIP directory is damaged.",
} as const;

export type ZipErrorCode = keyof typeof ENGLISH;

/** A ZIP the preview limits reject; `message` stays English for logs. */
// @effect-diagnostics-next-line extendsNativeError:off - every preview worker loads this; Schema would add the Effect runtime to each one.
export class ZipError extends Error {
  readonly _tag = "ZipError";
  override readonly name = "ZipError";
  readonly code: ZipErrorCode;

  constructor(props: { readonly code: ZipErrorCode }) {
    super(ENGLISH[props.code]);
    this.code = props.code;
  }
}

export const isZipError = (cause: unknown): cause is ZipError => cause instanceof ZipError;
