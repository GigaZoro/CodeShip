// @effect-diagnostics nodeBuiltinImport:off -- This entry also runs as a standalone Node program.
/** Self-contained for Node and Electron's -e. The single executable calls it directly. */
export async function runRemoveTreeChild(args: readonly string[]) {
  const fs = process.getBuiltinModule("fs")!.promises;
  const path = process.getBuiltinModule("path")!;
  const [root, identity, mode] = args;
  try {
    if (!root || !path.isAbsolute(root) || path.dirname(root) === root)
      throw new Error("Expected an absolute non-root directory");
    const stat = await fs.lstat(root, { bigint: true });
    if (!stat.isDirectory() || identity !== [stat.dev, stat.ino, stat.birthtimeNs].join("/"))
      throw new Error("Directory changed");
    if (mode === "contents") {
      for (const name of await fs.readdir(root)) {
        if (name !== ".git") await fs.rm(path.join(root, name), { recursive: true });
      }
    } else if (mode === "tree") {
      await fs.rm(root, { recursive: true });
    } else throw new Error("Unknown removal mode");
    process.stdout.write("removed");
  } catch (error) {
    const { code, path: file, syscall } = error as NodeJS.ErrnoException;
    process.stdout.write(JSON.stringify({ code, path: file, syscall }));
    // rm can reject before the last sibling unlink. Let Node drain those requests on exit.
    process.exitCode = 1;
  }
}
