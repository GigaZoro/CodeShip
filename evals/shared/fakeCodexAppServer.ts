// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface FakeLogin {
  readonly authMethod: string | null;
  readonly authToken: string | null;
  readonly account?: { readonly type: string } | null;
  /** False where the home's model provider takes no OpenAI sign-in. */
  readonly requiresOpenaiAuth?: boolean;
}

/** Codex's own name for the argument, so `node app-server` runs the script from `directory` on every OS. */
function writeAppServer(directory: string, source: string) {
  const script = NodePath.join(directory, "app-server");
  NodeFS.writeFileSync(script, source);
  return script;
}

const answering = (answer: string) => `
const results = { initialize: { codexHome: "/codex", platformFamily: "unix", platformOs: "macos", userAgent: "fake" } };
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) console.log(JSON.stringify({ id, ...(${answer}) }));
});
`;

/** Writes a codex app-server with the given login. */
export function writeFakeAppServer(directory: string, login: FakeLogin) {
  const { account = null, requiresOpenaiAuth = true, ...auth } = login;
  const answers = {
    getAuthStatus: { ...auth, requiresOpenaiAuth },
    "account/read": { account, requiresOpenaiAuth },
  };
  return writeAppServer(
    directory,
    answering(`{ result: results[method] ?? ${JSON.stringify(answers)}[method] }`),
  );
}

/** Writes a codex app-server that prints `text` on stderr and exits, as codex does on a home it refuses. */
export const writeExitingAppServer = (directory: string, text: string) =>
  writeAppServer(directory, `console.error(${JSON.stringify(text)}); process.exitCode = 1;`);

/** Writes a codex app-server that answers every login request with the error `text`. */
export const writeRefusingAppServer = (directory: string, text: string) =>
  writeAppServer(
    directory,
    answering(
      `results[method] ? { result: results[method] } : { error: { code: -32000, message: ${JSON.stringify(text)} } }`,
    ),
  );
