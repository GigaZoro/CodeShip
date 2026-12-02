const owners = new Map([
  ["cursor-attribution-", 9778],
  ["cursor-new-model-", 9779],
]);

export function cursorCleanupOwner(prefix: string, home: string, cause: unknown) {
  if (
    typeof cause !== "object" ||
    cause === null ||
    !("code" in cause) ||
    cause.code !== "EBUSY" ||
    !("syscall" in cause) ||
    cause.syscall !== "unlink" ||
    !("path" in cause) ||
    typeof cause.path !== "string"
  )
    return;
  const projects = home + "\\.cursor\\projects\\";
  if (
    !cause.path.startsWith(projects) ||
    !/^[^\\]+\\sdk-agent-store\\[a-f0-9]{64}\\index\.db$/.test(cause.path.slice(projects.length))
  )
    return;
  return owners.get(prefix);
}
