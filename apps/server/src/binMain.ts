import { enableCliCompileCache } from "./cliCompileCache.ts";

// Packaged builds load this graph with require(esm): top-level await anywhere in it breaks them.
// ACP agents spawn `acp-mcp-bridge` per session and `acp-mcp-call` per tool call, so those fast
// paths dispatch before the full CLI module graph (seconds of evaluation) loads.
export async function runCliCommand() {
  const command = process.argv[2];
  if (command === "__session-host") {
    const { runSessionHostBroker } = await import("./sessionHost/broker.ts");
    await runSessionHostBroker(process.argv.slice(3));
    return;
  }
  // The fleet relay runs these on every poll with a deadline of seconds, while the server is busy or stopped.
  if (command === "failure-receipts" || command === "report-failure") {
    const { runLedgerFastPath } = await import("./failures/ledgerFastPath.ts");
    if (runLedgerFastPath(command, process.argv.slice(3))) return;
  }
  // Install the socket guards before importing code that can open outbound connections.
  // Fast paths such as the Cursor SDK worker never reach runCli, so they need these here too.
  const { extendConnectionAttemptTimeout, ignoreMacosTypeOfServiceEinval } =
    await import("./outboundHttp.ts");
  ignoreMacosTypeOfServiceEinval();
  extendConnectionAttemptTimeout();
  if (
    process.env.T3CODE_VERIFY_INSTALL === "1" &&
    (command === "--version" || command === "__service-preflight")
  ) {
    const { dirname } = await import("node:path");
    const { embeddedCodexMetadataDigest, verifyCodexMetadataInstallation } =
      await import("@t3tools/shared/codexMetadataInventory");
    try {
      await verifyCodexMetadataInstallation(dirname(process.execPath), embeddedCodexMetadataDigest);
    } catch (error) {
      process.stderr.write(
        `Reinstall this t3 release to restore its Codex metadata package: ${String(error)}\n`,
      );
      process.exitCode = 78;
      return;
    }
  }
  if (command === "__document-text") {
    const { extractDocumentText } = await import("./provider/documentTextWorker.ts");
    try {
      process.stdout.write(await extractDocumentText(process.argv[3]!, process.argv[4]!));
    } catch (error) {
      if (error instanceof Error && "code" in error && /^E[A-Z0-9]+$/.test(String(error.code))) {
        throw error;
      }
      // Exit 2 identifies document rejections; OS and process failures remain retryable.
      process.exitCode = 2;
    }
  } else if (command === "__managed-chatgpt-token") {
    const { runManagedChatGptTokenCli } = await import("./cli/managedChatGptToken.ts");
    await runManagedChatGptTokenCli(process.argv.slice(3));
  } else if (command === "acp-mcp-bridge" || command === "acp-mcp-call") {
    const { runAcpMcpCliFastPath } = await import("./mcp/AcpMcpStdioBridge.ts");
    await runAcpMcpCliFastPath(command, process.argv.slice(3));
  } else if (command === "__speech-worker") {
    const mode = process.argv[3];
    if (mode !== "discover" && mode !== "model") throw new Error("Unknown speech worker mode.");
    const { runNativeSpeechWorker } = await import("./speech/native.ts");
    await runNativeSpeechWorker(mode, process.argv[4]);
  } else if (command === "__cursor-sdk-worker") {
    const [NodeServices, { runCursorSdkWorker }] = await Promise.all([
      import("@effect/platform-node/NodeServices"),
      import("@t3tools/provider-cursor/server/worker"),
    ]);
    await runCursorSdkWorker(NodeServices.layer);
  } else {
    enableCliCompileCache();
    // Windows desktop launches without stdin; attach before reading, except on fast paths using pipes.
    const { attachConsoleStdin } = await import("./cli/consoleStdin.ts");
    attachConsoleStdin();
    const importStart = performance.now();
    const { runCli } = await import("./binCli.ts");
    if (process.env.T3CODE_STARTUP_PROFILE_DIR) {
      performance.measure("server.import.binCli", { start: importStart });
    }
    runCli();
  }
}
