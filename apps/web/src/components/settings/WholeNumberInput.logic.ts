export interface WholeNumberRange {
  readonly min: number;
  readonly max: number;
}

/** The typed number, or null when it is not a whole number in the range. */
export function parseWholeNumber(draft: string, { min, max }: WholeNumberRange): number | null {
  const number = draft.trim() === "" ? Number.NaN : Number(draft);
  return Number.isInteger(number) && number >= min && number <= max ? number : null;
}

/**
 * Some numbers act at once, such as a shorter age settling threads, so typing stays in `draft` until the edit is
 * finished. `pending` is the submission in flight; `saved` is the only value a draft falls back to.
 */
export interface WholeNumberField {
  readonly saved: number;
  readonly draft: string;
  readonly dirty: boolean;
  readonly pending: number | null;
  readonly revision: number;
}

export function wholeNumberField(saved: number): WholeNumberField {
  return { saved, draft: String(saved), dirty: false, pending: null, revision: 0 };
}

export function syncWholeNumberField(field: WholeNumberField, saved: number): WholeNumberField {
  // An earlier save can be confirmed while a later one is still in flight.
  const pending = field.pending === saved ? null : field.pending;
  if (field.saved === saved && pending === field.pending) return field;
  return {
    ...field,
    saved,
    pending,
    draft: field.dirty ? field.draft : String(pending ?? saved),
  };
}

export function editWholeNumberField(field: WholeNumberField, draft: string): WholeNumberField {
  return { ...field, draft, dirty: true };
}

export function cancelWholeNumberField(field: WholeNumberField): WholeNumberField {
  return { ...field, draft: String(field.pending ?? field.saved), dirty: false };
}

export function commitWholeNumberField(
  field: WholeNumberField,
  range: WholeNumberRange,
): {
  readonly field: WholeNumberField;
  readonly submit: number | null;
} {
  const current = field.pending ?? field.saved;
  const number = parseWholeNumber(field.draft, range);
  if (number === null) {
    return { field: { ...field, draft: String(current), dirty: false }, submit: null };
  }
  const settled = { ...field, draft: String(number), dirty: false };
  // An edit ending on the saved value is sent again: a save can land on the shown environment
  // and fail on another, and retyping the number is how it is retried.
  if (!field.dirty || number === field.pending) return { field: settled, submit: null };
  return { field: { ...settled, pending: number, revision: field.revision + 1 }, submit: number };
}

export function failWholeNumberField(field: WholeNumberField, revision: number): WholeNumberField {
  if (field.revision !== revision) return field;
  return { ...field, pending: null, draft: field.dirty ? field.draft : String(field.saved) };
}
