import { isZipError } from "@t3tools/client-runtime/zip/error";
import type { PreviewFailureCode } from "./previewFailureMessages";

/** A preview failure that crosses a worker boundary: a code the window translates, or text from a library. */
export type PreviewFailure = { readonly message: string; readonly code?: PreviewFailureCode };

/** Thrown where catalogs are not loaded (workers); the window shows `previewFailureText`. */
// @effect-diagnostics-next-line extendsNativeError:off - every preview worker loads this; Schema would add the Effect runtime to each one.
export class PreviewError extends Error {
  readonly _tag = "PreviewError";
  override readonly name = "PreviewError";
  readonly code: PreviewFailureCode;

  constructor(props: { readonly code: PreviewFailureCode }) {
    super(props.code);
    this.code = props.code;
  }
}

export const isPreviewError = (cause: unknown): cause is PreviewError =>
  cause instanceof PreviewError;

export function previewFailure(cause: unknown, fallback: PreviewFailureCode): PreviewFailure {
  if (isPreviewError(cause)) return { code: cause.code, message: cause.code };
  if (isZipError(cause)) return { code: cause.code, message: cause.message };
  if (cause instanceof Error) return { message: cause.message };
  return { code: fallback, message: fallback };
}
