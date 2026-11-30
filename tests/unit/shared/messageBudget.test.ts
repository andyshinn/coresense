import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import {
  CLI_COMMAND_BUDGET,
  channelTextBudget,
  checkMessageFits,
  DM_TEXT_BUDGET,
  MAX_TEXT_LEN,
  messageTextBudget,
  truncateToBytes,
  utf8ByteLength,
} from '../../../src/shared/messageBudget';

describe('utf8ByteLength', () => {
  it.each([
    ['', 0],
    ['hello', 5],
    ['café', 5], // é is 2 bytes
    ['漢字', 6], // CJK is 3 bytes each
    ['🙂', 4], // astral plane: one surrogate pair, 4 bytes
    ['👍🏽', 8], // emoji + skin-tone modifier: two pairs
    ['a\nb', 3],
  ])('%j is %i bytes', (text, bytes) => {
    expect(utf8ByteLength(text)).toBe(bytes);
  });

  it('agrees with Buffer.byteLength, lone surrogates included', () => {
    for (const s of ['mixed ascii é 漢 🙂 text', '\ud83d', 'x\ude00y', '\ud83d\ud83d', '߿ࠀ']) {
      expect(utf8ByteLength(s)).toBe(Buffer.byteLength(s, 'utf8'));
    }
  });
});

describe('budgets', () => {
  it('derive from the firmware MAX_TEXT_LEN of 160 bytes', () => {
    expect(MAX_TEXT_LEN).toBe(160);
    expect(DM_TEXT_BUDGET).toBe(158);
    expect(CLI_COMMAND_BUDGET).toBe(160);
  });

  it('a channel spends "<name>: " of MAX_TEXT_LEN on the sender prefix', () => {
    expect(channelTextBudget('Node')).toBe(154); // matches meshcore-ts 0.10.0's "max 154"
    expect(channelTextBudget('')).toBe(158); // the ": " is still written
    expect(channelTextBudget('Café')).toBe(153); // the name is measured in bytes too
  });

  it('an unknown name assumes the longest the firmware stores (31 bytes)', () => {
    expect(channelTextBudget(null)).toBe(127);
    expect(channelTextBudget(undefined)).toBe(127);
  });

  it('picks the budget by conversation key', () => {
    expect(messageTextBudget('ch:Public', 'Node')).toBe(154);
    expect(messageTextBudget('c:abcd', 'Node')).toBe(158);
    expect(messageTextBudget('', 'Node')).toBe(154);
    expect(messageTextBudget('tool:x', 'A name long enough to matter')).toBe(130);
  });
});

describe('checkMessageFits at the boundary', () => {
  const name = 'Node'; // channel budget 154

  it.each([
    ['ASCII', 'ch:Public', 'x'.repeat(154), true],
    ['ASCII +1', 'ch:Public', 'x'.repeat(155), false],
    ['CJK at 153', 'ch:Public', '漢'.repeat(51), true],
    ['CJK at 156', 'ch:Public', '漢'.repeat(52), false],
    ['emoji at 152 + 2 ASCII', 'ch:Public', `${'🙂'.repeat(38)}xx`, true],
    ['emoji at 152 + 3 ASCII', 'ch:Public', `${'🙂'.repeat(38)}xxx`, false],
    ['DM at 158', 'c:abcd', 'x'.repeat(158), true],
    ['DM at 159', 'c:abcd', 'x'.repeat(159), false],
    ['DM CJK at 156', 'c:abcd', '漢'.repeat(52), true],
    ['DM CJK at 159', 'c:abcd', '漢'.repeat(53), false],
  ])('%s', (_label, key, text, fits) => {
    expect(checkMessageFits(key, text, name).ok).toBe(fits);
  });

  it('explains a refusal with both figures', () => {
    expect(checkMessageFits('c:abcd', 'x'.repeat(300), name)).toEqual({
      ok: false,
      bytes: 300,
      budget: 158,
      error: 'message is 300 bytes; a direct message fits at most 158 bytes in one packet',
    });
  });
});

describe('truncateToBytes', () => {
  it('leaves text within the budget alone', () => {
    expect(truncateToBytes('hello', 5)).toBe('hello');
  });

  it('cuts on a code-point boundary, never through a multi-byte char', () => {
    expect(truncateToBytes('ab漢', 4)).toBe('ab');
    expect(truncateToBytes('a🙂', 4)).toBe('a');
    expect(truncateToBytes('a🙂', 5)).toBe('a🙂');
    expect(truncateToBytes('abc', 0)).toBe('');
  });
});
