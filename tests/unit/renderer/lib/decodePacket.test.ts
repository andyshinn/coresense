import { describe, expect, it } from 'vitest';
import { summarizePacket } from '../../../../src/renderer/lib/decodePacket';
import { frameHex } from '../../../support/frames';

describe('summarizePacket', () => {
  it('returns a structured summary without throwing on a real mesh frame', () => {
    const summary = summarizePacket(frameHex('meshPacketRaw'));
    expect(typeof summary.routeName).toBe('string');
    expect(typeof summary.typeName).toBe('string');
    expect(typeof summary.isValid).toBe('boolean');
  });

  it('reports an invalid result for non-hex input instead of throwing', () => {
    const summary = summarizePacket('zzzz');
    expect(summary.isValid).toBe(false);
    expect(summary.typeName).toBe('invalid');
  });

  describe('a PATH reply', () => {
    // Header 0x21 (flood, PATH), path len 0, then dest F3 · src 69 · MAC 4D46 ·
    // 16 bytes of ciphertext — a real reply from the mock-radio packet-log suite.
    const PATH_REPLY = '2100f3694d46f0dd2cd6f117af548f927b802e5121f6';

    it('is summarised like a DM — hashes and sealed size — never a path length from the ciphertext', () => {
      const summary = summarizePacket(PATH_REPLY);
      expect(summary).toMatchObject({ typeName: 'Path', isValid: true, detail: '69→F3 16B encrypted' });
    });

    it('agrees with a DM of the same body on how the hashes are printed', () => {
      // Same bytes with the payload type switched to TXT_MSG (0x09 → header 0x09).
      const dm = summarizePacket(`09${PATH_REPLY.slice(2)}`);
      expect(dm.detail).toBe('69→F3 16B');
    });

    it('notes the hops a routed reply took', () => {
      // Flood with two 1-byte hops (AA, BB) before the same payload.
      const summary = summarizePacket(`2102aabb${PATH_REPLY.slice(4)}`);
      expect(summary.detail).toBe('69→F3 16B encrypted hop=2');
    });

    it('calls a ciphertext that is missing or not whole AES blocks malformed', () => {
      expect(summarizePacket('2100f3694d46').detail).toBe('69→F3 0B malformed');
      expect(summarizePacket(`${PATH_REPLY}aa`).detail).toBe('69→F3 17B malformed');
    });

    it('has no detail when the payload is too short to hold the hashes and MAC', () => {
      expect(summarizePacket('2100f369').detail).toBeNull();
    });
  });
});
