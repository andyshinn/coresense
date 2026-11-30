import { truncateToBytes, utf8ByteLength } from '../../shared/messageBudget';

export interface CappedEdit {
  value: string;
  /** Where the caret belongs after a clamped edit (end of what was kept of
   *  the insertion); null when the edit went through untouched. */
  caret: number | null;
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** A UTF-8 byte `maxLength` for a text field: apply the edit `prev` → `next`
 *  but, if it grows the text past `budget` bytes, keep only as much of the
 *  inserted run as fits — the way the browser's own `maxLength` truncates a
 *  paste, only counting bytes. Edits that don't add bytes (deletions, or a
 *  replacement in text that is already over, e.g. after a macro expanded into
 *  it) always go through, so an over-budget value can still be shortened. */
export function capEditToBytes(prev: string, next: string, budget: number): CappedEdit {
  const nextBytes = utf8ByteLength(next);
  if (nextBytes <= budget || nextBytes <= utf8ByteLength(prev)) return { value: next, caret: null };

  // The inserted run is what lies between the common prefix and suffix.
  const max = Math.min(prev.length, next.length);
  let p = 0;
  while (p < max && prev.charCodeAt(p) === next.charCodeAt(p)) p++;
  // Don't split a surrogate pair: two emoji can share a high surrogate.
  if (p > 0 && isHigh(next.charCodeAt(p - 1))) p--;
  let s = 0;
  while (s < max - p && prev.charCodeAt(prev.length - 1 - s) === next.charCodeAt(next.length - 1 - s)) s++;
  if (s > 0 && isLow(next.charCodeAt(next.length - s))) s--;

  const head = next.slice(0, p);
  const tail = next.slice(next.length - s);
  const room = Math.max(0, budget - utf8ByteLength(head) - utf8ByteLength(tail));
  const kept = truncateToBytes(next.slice(p, next.length - s), room);
  return { value: head + kept + tail, caret: p + kept.length };
}
