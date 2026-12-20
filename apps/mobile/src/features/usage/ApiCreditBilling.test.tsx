import { ProviderInstanceId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { BillingReview } from "./ApiCreditBilling";

const controls = vi.hoisted(() => ({
  children: ({ children }: { children: ReactNode }) => children,
  edit: new Map<string, (value: string) => void>(),
  toggle: (_value: boolean) => {},
}));

vi.mock("react-native", () => ({
  View: controls.children,
  ScrollView: controls.children,
  TextInput: ({
    accessibilityLabel,
    onChangeText,
  }: {
    accessibilityLabel: string;
    onChangeText: (value: string) => void;
  }) => {
    controls.edit.set(accessibilityLabel, onChangeText);
    return null;
  },
}));
vi.mock("../../components/ui/Sheet", () => ({ Sheet: controls.children }));
vi.mock("../../components/ui/AppText", () => ({ AppText: controls.children }));
vi.mock("../../components/ui/ThemedSwitch", () => ({
  ThemedSwitch: ({ onValueChange }: { onValueChange: (value: boolean) => void }) => {
    controls.toggle = onValueChange;
    return null;
  },
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../state/server", () => ({ serverEnvironment: {} }));
vi.mock("../../lib/i18n", async () => import("@t3tools/shared/i18n"));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));

const fixture = {
  instanceId: ProviderInstanceId.make("claude_test"),
  displayName: "Research",
  planName: "Research",
  state: "charge_stopped",
  chargeStoppedAt: "2026-12-01T12:00:00.000Z",
  grantUsd: 200,
  spendUsd: 5,
  remainingUsd: null,
  remainingPercent: null,
  note: null,
  cycleEnd: "2026-12-26T00:00:00.000Z",
  expiresAt: "2026-12-15T15:30:00.000Z",
} as const;
const now = Date.parse("2026-12-11T10:00:00.000Z");
const expected = {
  reviewId: "test-review",
  instanceId: fixture.instanceId,
  confirmedNoAutoReload: true,
  confirmedUntil: "2026-12-15T15:30:00.000Z",
};

it.each(["charge_stopped", "unattested"] as const)(
  "requires explicit confirmation on mobile for %s",
  async (state) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    controls.edit.clear();
    const rootElement = document.createElement("div");
    const root = createRoot(rootElement);
    const prepare = vi.fn().mockResolvedValue({ reviewId: expected.reviewId });
    const save = vi.fn().mockResolvedValue(null);
    try {
      await act(async () =>
        root.render(
          <BillingReview
            account={{ ...fixture, state }}
            now={now}
            onPrepare={prepare}
            onSave={save}
          />,
        ),
      );
      const buttons = () => rootElement.querySelectorAll("button");
      expect(prepare).not.toHaveBeenCalled();
      await act(async () => buttons()[0]!.click());
      expect(prepare).toHaveBeenCalledExactlyOnceWith({
        instanceId: fixture.instanceId,
        grantUsd: fixture.grantUsd,
        cycleEnd: fixture.cycleEnd,
        ...(state === "charge_stopped" ? { chargeStoppedAt: fixture.chargeStoppedAt } : {}),
      });
      expect(buttons()[1]!.disabled).toBe(true);
      await act(async () => {
        controls.edit.get("Earlier of key and promotional credit expiration (UTC)")!(
          "2026-12-15 15:30",
        );
        controls.toggle(true);
      });
      if (state === "charge_stopped") {
        expect(buttons()[1]!.disabled).toBe(true);
        await act(async () =>
          controls.edit.get("Type claude_test to lift this charge stop.")!("claude_test"),
        );
      }
      expect(save).not.toHaveBeenCalled();
      expect(buttons()[1]!.disabled).toBe(false);
      await act(async () => buttons()[1]!.click());
      expect(save).toHaveBeenCalledExactlyOnceWith(
        state === "charge_stopped"
          ? { kind: "lift", input: { ...expected, chargeStoppedAt: fixture.chargeStoppedAt } }
          : { kind: "confirm", input: expected },
      );
      expect(buttons()).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
    }
  },
);
