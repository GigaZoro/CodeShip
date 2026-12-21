import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { T3_HOME } from "../e2e.config.ts";
import { runPromise, test, WEB } from "./t3.ts";

const settingsJson = Schema.fromJsonString(
  Schema.StructWithRest(
    Schema.Struct({ providerInstances: Schema.Record(Schema.String, Schema.Unknown) }),
    [Schema.Record(Schema.String, Schema.Unknown)],
  ),
);
const decodeSettings = Schema.decodeEffect(settingsJson);
const encodeSettings = Schema.encodeEffect(settingsJson);

const installTestGrant = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(T3_HOME, "userdata/settings.json");
  const original = yield* fs.readFileString(file);
  const settings = yield* decodeSettings(original);
  const binaryPath = writeFakeCli({
    directory: path.join(T3_HOME, "bin"),
    name: "credit-fixture",
    source:
      'if (process.argv.includes("--version")) { console.log("2.1.130 (Claude Code)"); process.exit(0); }\nif (process.argv.includes("auth")) { console.log(JSON.stringify({loggedIn:true,authMethod:"claude.ai",subscriptionType:"max"})); process.exit(0); }\nprocess.stderr.write("Synthetic credit fixture never runs models.\\n");process.exit(1);',
  });
  const claudeAgent = {
    driver: "claudeAgent",
    displayName: "Research",
    enabled: true,
    config: {
      binaryPath,
      apiKey: "synthetic-credit-test-value",
      apiCreditsEnabled: true,
      apiCreditGrantUsd: 200,
      apiCreditCycleEnd: "2099-12-26T00:00:00Z",
    },
  };
  yield* fs.writeFileString(
    file,
    yield* encodeSettings({
      ...settings,
      providerInstances: { ...settings.providerInstances, claudeAgent },
    }),
  );
  return fs.writeFileString(file, original);
});

test(
  "Usage withholds a new Claude grant until billing is confirmed on this machine",
  WEB,
  async ({ t3, app, screen }) => {
    const restore = await runPromise(installTestGrant);
    try {
      await t3.open("/usage");
      await screen.getByRole("button", "Cost", { exact: true }).tap();
      const review = screen.getByRole("button", "Review billing for Research");
      await screen.getByText("Research", { exact: true }).first().scrollIntoView();
      await app.screenshot("claude-credit-before-review");
      await expect(review).toBeVisible();
      await review.tap();
      const submit = screen.getByRole("button", "Confirm billing", { exact: true });
      await screen
        .getByRole("textbox", "Earlier of key and promotional credit expiration (UTC)")
        .fill("2099-12-15 15:30");
      await expect(submit).toBeDisabled();
      await app.screenshot("claude-credit-review");
      await screen.getByRole("checkbox", "I verified this key", { exact: false }).tap();
      await submit.tap();
      await expect(screen.getByText("$180.00 left of $200.00", { exact: false })).toBeVisible();
      await app.screenshot("claude-credit-confirmed");
    } finally {
      await runPromise(restore);
    }
  },
);
