// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const answer = (auth: unknown, account: unknown) => `
const results = {
  initialize: { codexHome: "/codex", platformFamily: "unix", platformOs: "macos", userAgent: "fake" },
  getAuthStatus: ${JSON.stringify(auth)},
  "account/read": { account: ${JSON.stringify(account)}, requiresOpenaiAuth: true },
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) console.log(JSON.stringify({ id, result: results[method] }));
});
`;

/** Writes a codex app-server with the given login. Its name is codex's own argument, so `node app-server` runs it from `directory` on every OS. */
export function writeFakeAppServer(
  directory: string,
  login: {
    readonly authMethod: string | null;
    readonly authToken: string | null;
    readonly account?: { readonly type: string } | null;
  },
) {
  const { account = null, ...auth } = login;
  const script = NodePath.join(directory, "app-server");
  NodeFS.writeFileSync(script, answer({ ...auth, requiresOpenaiAuth: true }, account));
  return script;
}
