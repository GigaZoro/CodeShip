import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const FILE = "apps/web/src/components/Saver.tsx";
const strict = createOxlintRuleHarness("t3code/no-disabled-busy-button", {
  filename: FILE,
  ruleOptions: [{ grandfathered: {} }],
});
const grandfathered = createOxlintRuleHarness("t3code/no-disabled-busy-button", {
  filename: FILE,
  ruleOptions: [{ grandfathered: { [FILE]: 1 } }],
});

const IMPORT = `import { Button } from "~/components/ui/button";`;

describe("t3code/no-disabled-busy-button", () => {
  strict.valid(
    "allows pending for the busy state and disabled for an unavailable button",
    `${IMPORT}
      declare const saving: boolean;
      declare const canSave: boolean;
      const el = <Button pending={saving} disabled={!canSave}>Save</Button>;
    `,
  );

  strict.valid(
    "allows disabled that reads only the opposite of a busy flag",
    `${IMPORT}
      declare const pending: boolean;
      const el = <Button disabled={!pending}>Cancel</Button>;
    `,
  );

  strict.valid(
    "leaves names that only mention a busy word alone",
    `${IMPORT}
      declare const hasPendingChanges: boolean;
      declare const hasPending: boolean;
      declare const pendingCount: number;
      declare const isLoaded: boolean;
      const el = <Button disabled={hasPendingChanges || hasPending || pendingCount > 0 || isLoaded}>Close</Button>;
    `,
  );

  strict.valid(
    "leaves a Button from another module and native buttons alone",
    `import { Button } from "react-native";
      declare const busy: boolean;
      const a = <Button disabled={busy} title="Go" />;
      const b = <button type="button" disabled={busy}>Go</button>;
    `,
  );

  strict.invalid(
    "reports a busy flag on its own",
    `${IMPORT}
      declare const pending: boolean;
      const el = <Button disabled={pending}>Save</Button>;
    `,
    (output) => {
      assert.match(output, /drops keyboard focus/);
      assert.match(output, /pending=\{…\}/);
      assert.match(output, /allows 0/);
    },
  );

  strict.invalid(
    "reports busy flags inside a larger condition and on members",
    `import { Button as UiButton } from "../ui/button";
      declare const redeem: { busy: boolean; canManage: boolean };
      declare const mutation: { isPending: boolean };
      declare const isRefreshing: boolean;
      declare const actionBusy: boolean;
      declare const importInFlight: boolean;
      declare const isLoadingWslState: boolean;
      declare const loading: boolean;
      const a = <UiButton disabled={redeem.busy || !redeem.canManage}>Use</UiButton>;
      const b = <UiButton disabled={mutation.isPending}>Send</UiButton>;
      const c = <UiButton disabled={isRefreshing}>Refresh</UiButton>;
      const d = <UiButton disabled={actionBusy && true}>Run</UiButton>;
      const e = <UiButton disabled={importInFlight}>Import</UiButton>;
      const f = <UiButton disabled={isLoadingWslState}>Detect</UiButton>;
      const g = <UiButton disabled={loading}>Load</UiButton>;
    `,
    (output) => {
      assert.match(output, /has 7 busy disabled Buttons/);
    },
  );

  grandfathered.valid(
    "allows the busy disabled Buttons the baseline still counts for the file",
    `${IMPORT}
      declare const busy: boolean;
      const el = <Button disabled={busy}>Save</Button>;
    `,
  );

  grandfathered.invalid(
    "reports every busy disabled Button once the file has more than its baseline",
    `${IMPORT}
      declare const busy: boolean;
      declare const saving: boolean;
      const a = <Button disabled={busy}>Save</Button>;
      const b = <Button disabled={saving}>Apply</Button>;
    `,
    (output) => {
      assert.match(output, /has 2 busy disabled Buttons/);
      assert.match(output, /allows 1/);
    },
  );

  grandfathered.invalid(
    "asks to lower the baseline once the file has fewer than it allows",
    `${IMPORT}
      declare const busy: boolean;
      const el = <Button pending={busy}>Save</Button>;
    `,
    (output) => {
      assert.match(output, /still allows 1/);
      assert.match(output, /node scripts\/lint-baseline\.ts no-disabled-busy-button/);
    },
  );
});
