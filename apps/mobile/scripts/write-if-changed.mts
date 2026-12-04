import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

// Concurrent worktrees and watchers write the same generated modules, so a reader never sees a
// half-written file: write beside it, then rename over it.
export async function writeFileIfChanged(filePath: string, contents: string) {
  const previous = await NodeFSP.readFile(filePath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (previous === contents) return;
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await NodeFSP.writeFile(temporary, contents, "utf8");
  await NodeFSP.rename(temporary, filePath);
}
