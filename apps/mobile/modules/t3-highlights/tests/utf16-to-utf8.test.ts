import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { it } from "vite-plus/test";

// The converter is C++, so its test compiles and runs on the host.
it("transcodes UTF-16 the way jsi::String::utf8 does", () => {
  const cpp = NodeURL.fileURLToPath(new URL("../cpp", import.meta.url));
  const sources = [
    NodePath.join(cpp, "Utf16ToUtf8.cpp"),
    NodeURL.fileURLToPath(new URL("./utf16-to-utf8.cpp", import.meta.url)),
  ];
  const output = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-utf16-test-"));
  try {
    const binary = isWindowsHost ? "utf16-to-utf8.exe" : "utf16-to-utf8";
    const args = ["-std=c++20", "-O2", "-Wall", "-Wextra", "-I", cpp, ...sources, "-o", binary];
    // Hosted Windows images ship a clang older than the MSVC STL accepts, so MinGW g++ goes first.
    const compilers = process.env.CXX
      ? [process.env.CXX]
      : isWindowsHost
        ? ["g++", "clang++"]
        : ["c++"];
    const failures: string[] = [];
    const compiled = compilers.some((compiler) => {
      try {
        NodeChildProcess.execFileSync(compiler, args, { cwd: output, stdio: "inherit" });
        return true;
      } catch (error) {
        failures.push(`${compiler}: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    });
    if (!compiled) throw new Error(`no C++ compiler built the test:\n${failures.join("\n")}`);
    NodeChildProcess.execFileSync(NodePath.join(output, binary), [], { stdio: "inherit" });
  } finally {
    NodeFS.rmSync(output, { force: true, recursive: true });
  }
});
