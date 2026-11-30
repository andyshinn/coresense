import { describe, expect, it } from 'vitest';
import { capEditToBytes } from '../../../../src/renderer/lib/byteCap';

describe('capEditToBytes', () => {
  it('passes an edit that stays within the budget', () => {
    expect(capEditToBytes('ab', 'abc', 3)).toEqual({ value: 'abc', caret: null });
  });

  it('drops a keystroke past the budget', () => {
    expect(capEditToBytes('abc', 'abcd', 3)).toEqual({ value: 'abc', caret: 3 });
  });

  it('truncates a paste to what fits, at the paste point', () => {
    // Pasting "漢字" between "a" and "z" with 5 bytes free → only 漢 (3) fits.
    expect(capEditToBytes('az', 'a漢字z', 5)).toEqual({ value: 'a漢z', caret: 2 });
  });

  it('never splits an emoji', () => {
    expect(capEditToBytes('abc', 'abc🙂', 6)).toEqual({ value: 'abc', caret: 3 });
    expect(capEditToBytes('abc', 'abc🙂', 7)).toEqual({ value: 'abc🙂', caret: null });
  });

  it('handles two emoji that share a high surrogate', () => {
    // 😀 and 😁 both start with \ud83d; replacing one with two must not leave a
    // lone surrogate behind when the insertion is cut.
    const out = capEditToBytes('😀', '😁😁', 4);
    expect(out.value).toBe('😁');
  });

  it('lets an over-budget value be shortened, and not grown', () => {
    const long = 'x'.repeat(10);
    expect(capEditToBytes(long, 'x'.repeat(9), 5)).toEqual({ value: 'x'.repeat(9), caret: null });
    expect(capEditToBytes(long, `${long}y`, 5)).toEqual({ value: long, caret: 10 });
  });
});
