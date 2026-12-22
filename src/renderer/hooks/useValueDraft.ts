import { type Dispatch, type SetStateAction, useState } from 'react';

/**
 * An editable draft of `value` that resets whenever `value` changes.
 *
 * The reset happens while rendering, not in an effect: an effect also runs
 * after the first paint, and overwrites an edit made before it gets there.
 */
export function useValueDraft<T>(value: T): [T, Dispatch<SetStateAction<T>>] {
  const [draft, setDraft] = useState(value);
  const [seen, setSeen] = useState(value);
  if (!Object.is(seen, value)) {
    setSeen(value);
    setDraft(value);
  }
  return [draft, setDraft];
}
