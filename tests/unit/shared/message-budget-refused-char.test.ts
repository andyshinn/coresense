import { Protocol } from '@andyshinn/meshcore-ts';
import { describe, expect, it } from 'vitest';
import { findRefusedTextChar, refusedTextReason } from '../../../src/shared/messageBudget';

// shared/messageBudget.ts keeps a copy of the library's check for the
// renderer, which can't import meshcore-ts. This fails when the two drift.
describe('findRefusedTextChar (renderer copy)', () => {
  it('agrees with Protocol.findRefusedTextChar for every BMP code unit below U+0100', () => {
    for (let c = 0; c < 0x100; c++) {
      const s = `ab${String.fromCharCode(c)}cd`;
      expect(findRefusedTextChar(s), `U+${c.toString(16)}`).toBe(Protocol.findRefusedTextChar(s));
    }
  });

  it('agrees on emoji, lone surrogates and empty text', () => {
    for (const s of ['', '🙂 ok', '\ud83d', 'tab\there', 'nul\0']) {
      expect(findRefusedTextChar(s)).toBe(Protocol.findRefusedTextChar(s));
    }
  });
});

describe('refusedTextReason', () => {
  it('names the character for a DM', () => {
    expect(refusedTextReason(`c:${'ab'.repeat(32)}`, 'x\u001by')).toMatch(/U\+001B/);
  });

  it('never refuses channel text', () => {
    expect(refusedTextReason('ch:General', 'x\u001by')).toBeNull();
  });

  it('is null for clean text', () => {
    expect(refusedTextReason(`c:${'ab'.repeat(32)}`, 'line one\nline two')).toBeNull();
  });
});
