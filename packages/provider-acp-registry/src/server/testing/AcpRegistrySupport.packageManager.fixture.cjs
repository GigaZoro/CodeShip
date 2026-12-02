const fs = require("node:fs");
const path = require("node:path");

const [manager, platform, ...args] = process.argv.slice(2);
const env = process.env;
const windows = platform === "win32";

function writeExecutable(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, windows ? "" : "#!/bin/sh\n", { mode: 0o755 });
}

function runNpm() {
  fs.appendFileSync(env.FAKE_NPM_LOG, args.join(" ") + "\n");
  let prefix = env.npm_config_prefix || env.FAKE_NPM_PREFIX;
  if (env.FAKE_NPM_IGNORE_PREFIX_ENV) {
    prefix = env.FAKE_NPM_PREFIX;
    for (const [index, arg] of args.entries()) {
      if (arg === "--prefix") prefix = args[index + 1];
      if (arg.startsWith("--prefix=")) prefix = arg.slice("--prefix=".length);
    }
  }
  if (env.FAKE_NPM_IGNORE_PREFIX) prefix = env.FAKE_NPM_PREFIX;
  const root = windows
    ? path.join(prefix, "node_modules")
    : path.join(prefix, "lib", "node_modules");
  if (args[1] !== "--global") return 64;
  switch (args[0]) {
    case "root":
      console.log(root);
      return 0;
    case "prefix":
      console.log(prefix);
      return 0;
    case "install": {
      if (env.FAKE_NPM_INSTALL_FAILURE_LINES) {
        process.stderr.write(
          "npm notice resolving example dependency\n".repeat(
            Number(env.FAKE_NPM_INSTALL_FAILURE_LINES),
          ),
        );
        process.stderr.write("npm error see the complete log for details\n");
        return 1;
      }
      const packageRoot = path.join(root, "@example", "acp");
      fs.mkdirSync(packageRoot, { recursive: true });
      fs.writeFileSync(path.join(packageRoot, "package.json"), env.FAKE_NPM_MANIFEST);
      if (env.npm_config_bin_links !== "false") {
        writeExecutable(
          windows
            ? path.join(prefix, "example-agent.CMD")
            : path.join(prefix, "bin", "example-agent"),
        );
      }
      return 0;
    }
    default:
      return 64;
  }
}

function runUv() {
  const bin = env.UV_TOOL_BIN_DIR || env.FAKE_UV_BIN;
  const executable = path.join(bin, windows ? "fast-agent.EXE" : "fast-agent");
  fs.appendFileSync(
    env.FAKE_UV_LOG,
    args.join(" ") +
      "\n" +
      `tool-dir=${env.UV_TOOL_DIR ?? ""} bin-dir=${env.UV_TOOL_BIN_DIR ?? ""}\n`,
  );
  if (args[0] !== "tool") return 64;
  if (args[1] === "dir" && args[2] === "--bin") {
    console.log(bin);
    return 0;
  }
  if (args[1] === "list") {
    if (fs.existsSync(executable))
      console.log(`${env.FAKE_UV_LIST_NAME || "fast-agent-acp"} v0.10.1\n- fast-agent`);
    return 0;
  }
  if (args[1] === "install" && args[2] === "--force") {
    writeExecutable(executable);
    return 0;
  }
  return 64;
}

process.exitCode = manager === "npm" ? runNpm() : runUv();
