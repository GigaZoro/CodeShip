import * as Schema from "effect/Schema";

export interface OpenAiConnection {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly publicApi: boolean;
  /** The Codex home whose login signs the requests, for a Codex login. */
  readonly login?: string;
}

const decodeClaims = Schema.decodeUnknownSync(
  Schema.Struct({
    "https://api.openai.com/auth": Schema.Struct({ chatgpt_account_id: Schema.String }),
  }),
);

export function openAiConnection(auth: {
  authMethod: unknown;
  authToken: string | null;
}): OpenAiConnection | undefined {
  if (!auth.authToken) return undefined;
  if (auth.authMethod === "apikey")
    return {
      url: "https://api.openai.com/v1",
      headers: { Authorization: `Bearer ${auth.authToken}` },
      publicApi: true,
    };
  if (auth.authMethod !== "chatgpt" && auth.authMethod !== "chatgptAuthTokens") return undefined;
  // The CLI refreshes the login; only the account routing claim is decoded here.
  const claims = decodeClaims(
    JSON.parse(Buffer.from(auth.authToken.split(".")[1] ?? "", "base64url").toString()),
  );
  return {
    url: "https://chatgpt.com/backend-api/codex",
    headers: {
      Authorization: `Bearer ${auth.authToken}`,
      "ChatGPT-Account-ID": claims["https://api.openai.com/auth"].chatgpt_account_id,
      originator: "codex_cli_rs",
    },
    publicApi: false,
  };
}
