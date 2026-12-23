import { describe } from "@effect/vitest";
import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-icon-only-text-button-size", {
  filename: "fixture.tsx",
});
describe("t3code/no-icon-only-text-button-size", () => {
  rule.valid(
    "allows text with an icon",
    'const el = <Button size="xs"><CopyIcon /> Copy</Button>;',
  );
  rule.valid("allows a square button", 'const el = <Button size="icon-xs"><CopyIcon /></Button>;');
  rule.valid("keeps dynamic labels", 'const el = <Button size="xs"><CopyIcon />{label}</Button>;');
  rule.invalid(
    "checks trigger content",
    'const el = <TooltipTrigger render={<Button size="xs" />}><PencilIcon /></TooltipTrigger>;',
  );
  rule.invalid(
    "checks an icon the rendered button supplies itself",
    'const el = <DialogClose render={<Button size="xs"><XIcon /></Button>} />;',
  );
  rule.valid(
    "lets the trigger's text replace the rendered button's icon",
    'const el = <DialogClose render={<Button size="xs"><XIcon /></Button>}>Close</DialogClose>;',
  );
  rule.invalid(
    "recognizes a single icon",
    'const el = <Button size="xs" aria-label="Pin"> <PinIcon /> </Button>;',
  );
  rule.invalid(
    "recognizes a toggled icon",
    'const el = <Button size={"xs"}>{copied ? <CheckIcon /> : <CopyIcon />}</Button>;',
  );
});
