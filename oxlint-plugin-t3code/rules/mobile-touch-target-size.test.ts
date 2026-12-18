import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/mobile-touch-target-size", {
  filename: "apps/mobile/src/features/settings/TouchTargets.tsx",
});
const iosRule = createOxlintRuleHarness("t3code/mobile-touch-target-size", {
  filename: "apps/mobile/src/features/settings/TouchTargets.ios.tsx",
});

describe("t3code/mobile-touch-target-size", () => {
  rule.valid(
    "allows the touch size and point values on pressables",
    `
      const close = <Pressable className="size-touch items-center" onPress={close} />;
      const row = <Pressable className="min-h-touch min-w-touch px-4" onPress={open} />;
      const field = <TextInput className="min-h-[48px] rounded-xl" />;
    `,
  );

  rule.valid(
    "allows 44px when the same class names give Android 48px",
    `const row = <Pressable className="min-h-[44px] px-4 android:min-h-[48px]" onPress={open} />;`,
  );

  iosRule.valid(
    "allows 44px in an iOS-only file",
    `const close = <Pressable className="size-[44px] items-center" onPress={close} />;`,
  );

  rule.valid(
    "allows rem sizes on elements nobody presses",
    `
      const icon = <View className="h-12 w-10 rounded-lg bg-subtle" />;
      const skeleton = <View className="h-11 rounded-xl bg-subtle-strong" />;
    `,
  );

  rule.valid(
    "allows larger and smaller rem sizes on pressables",
    `const chip = <Pressable className="min-h-14 px-3" onPress={open}><View className="size-8" /></Pressable>;`,
  );

  rule.invalid(
    "reports a rem size on a Pressable",
    `const close = <Pressable className="size-11 items-center" onPress={close} />;`,
    (output) => {
      assert.match(output, /size-11 is 38\.5, not 44/);
      assert.match(output, /size-touch/);
    },
  );

  rule.invalid(
    "reports a rem minimum height on a text input",
    `const field = <AppTextInput className="min-h-12 rounded-xl px-3" />;`,
    (output) => {
      assert.match(output, /min-h-12 is 42, not 48/);
    },
  );

  rule.invalid(
    "reports any element with a press handler",
    `const pill = <ControlPill className="h-11 w-11 bg-glass-fallback" onLongPress={stop} />;`,
    (output) => {
      assert.match(output, /h-11 is 38\.5/);
      assert.match(output, /w-11 is 38\.5/);
    },
  );

  rule.invalid(
    "reports member expression pressables without a handler",
    `const trigger = <Animated.Pressable className="active:min-h-11" />;`,
  );

  rule.invalid(
    "reports rem sizes inside conditional and template class names",
    `
      const row = (
        <Pressable
          className={\`\${compact ? "min-h-11 py-2.5" : "min-h-13 py-3"} flex-row\`}
          onPress={open}
        />
      );
    `,
    (output) => {
      assert.match(output, /min-h-11 is 38\.5/);
    },
  );

  rule.invalid(
    "reports rem sizes held in a class name variable",
    `
      const rowClassName = \`h-11 flex-row items-center px-4 \${extra}\`;
      const row = <Pressable className={rowClassName} onPress={open} />;
    `,
    (output) => {
      assert.match(output, /h-11 is 38\.5/);
    },
  );

  rule.invalid(
    "reports 44px alone on a pressable, which is under 48dp on Android",
    `const attach = <Pressable className="size-[44px] shrink-0 rounded-full" onPress={attach} />;`,
    (output) => {
      assert.match(output, /size-\[44px\] is 44dp on Android, under its 48dp minimum/);
      assert.match(output, /size-touch/);
    },
  );

  rule.invalid(
    "reports 44px when the Android override sizes a different property",
    `const pill = <Pressable className="h-[44px] px-3 android:min-w-[48px]" onPress={open} />;`,
    (output) => {
      assert.match(output, /h-\[44px\] is 44dp on Android/);
    },
  );
});
