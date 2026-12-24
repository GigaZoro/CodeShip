import { useId, useState } from "react";
import { t } from "~/i18n";
import { Input } from "../ui/input";
import {
  cancelWholeNumberField,
  commitWholeNumberField,
  editWholeNumberField,
  failWholeNumberField,
  parseWholeNumber,
  syncWholeNumberField,
  wholeNumberField,
} from "./WholeNumberInput.logic";

/** A whole number saved once the edit is finished, by Enter or leaving the field. */
export function WholeNumberInput({
  value,
  min,
  max,
  label,
  onCommit,
}: {
  value: number;
  min: number;
  max: number;
  label: string;
  onCommit: (value: number, options: { onFailed: () => void }) => void;
}) {
  const rangeId = useId();
  const [stored, setField] = useState(() => wholeNumberField(value));
  const field = syncWholeNumberField(stored, value);
  if (field !== stored) setField(field);

  const commit = () => {
    const next = commitWholeNumberField(field, { min, max });
    setField(next.field);
    if (next.submit === null) return;
    const { revision } = next.field;
    onCommit(next.submit, {
      onFailed: () => setField((current) => failWholeNumberField(current, revision)),
    });
  };

  return (
    <div className="flex w-full flex-col gap-1 sm:w-24">
      <Input
        size="sm"
        type="number"
        min={min}
        max={max}
        value={field.draft}
        onChange={(event) => setField(editWholeNumberField(field, event.target.value))}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") commit();
          if (event.key === "Escape" && field.dirty) {
            // An unhandled Escape closes the settings page, and the blur that follows would save.
            event.preventDefault();
            event.stopPropagation();
            setField(cancelWholeNumberField(field));
          }
        }}
        aria-label={label}
        aria-describedby={rangeId}
        aria-invalid={parseWholeNumber(field.draft, { min, max }) === null || undefined}
      />
      <span id={rangeId} className="text-2xs text-muted-foreground">
        {t("{min} to {max}", { min, max })}
      </span>
    </div>
  );
}
