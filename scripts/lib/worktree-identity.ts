// Device numbers can change when the same volume is remounted. Callers check the live
// filesystem boundary before comparing the remaining fields with a persisted stamp.
export const filesystemIdentity = (...fields: bigint[]) => `v2/${fields.join("/")}`;

export const matchesFilesystemIdentity = (
  observed: string | undefined,
  saved: string | undefined,
) =>
  observed !== undefined &&
  saved !== undefined &&
  (observed === saved || observed === saved.replace(/^(linked\/)?(?:0|[1-9]\d*)\//, "$1v2/"));
