// @effect-diagnostics-next-line nodeBuiltinImport:off -- Legacy IDs need a stable, bounded digest.
import * as NodeCrypto from "node:crypto";

/** Task IDs predate the work-key format. Reserve the digest prefix so no literal ID can collide. */
export function scheduledTaskWorkKey(taskId: string): string {
  if (/^\S{1,248}$/.test(taskId) && !taskId.startsWith("sha256:")) return `process:${taskId}`;
  return `process:sha256:${NodeCrypto.createHash("sha256").update(taskId).digest("hex")}`;
}
