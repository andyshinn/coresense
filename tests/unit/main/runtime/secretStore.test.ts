import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it } from 'vitest';
import { assertOsBackedCipher, secretStore, setSecretStore } from '../../../../src/main/runtime/secretStore';

afterEach(() => setSecretStore(null));

describe('secretStore', () => {
  it('returns the injected implementation', async () => {
    setSecretStore({
      available: async () => true,
      encryptString: async (s) => Buffer.from(s, 'utf8'),
      decryptString: async (b) => ({ result: b.toString('utf8'), shouldReEncrypt: false }),
    });
    const s = secretStore();
    expect(await s.available()).toBe(true);
    const cipher = await s.encryptString('hello');
    expect(await s.decryptString(cipher)).toEqual({ result: 'hello', shouldReEncrypt: false });
  });

  it('throws when used before injection', () => {
    setSecretStore(null);
    expect(() => secretStore()).toThrow(/secretStore not set/i);
  });

  describe('assertOsBackedCipher', () => {
    const fallback = Buffer.from('v10\x01\x02', 'latin1');
    const libsecret = Buffer.from('v11\x01\x02', 'latin1');
    const portal = Buffer.from('v12\x01\x02', 'latin1');

    it('rejects the Linux hardcoded-key (v10) fallback', () => {
      expect(() => assertOsBackedCipher(fallback, 'linux')).toThrow(/not available/);
    });

    it('accepts OS-backed Linux providers', () => {
      expect(assertOsBackedCipher(libsecret, 'linux')).toBe(libsecret);
      expect(assertOsBackedCipher(portal, 'linux')).toBe(portal);
    });

    it('accepts v10 on macOS and Windows, where it is the Keychain/DPAPI key', () => {
      expect(assertOsBackedCipher(fallback, 'darwin')).toBe(fallback);
      expect(assertOsBackedCipher(fallback, 'win32')).toBe(fallback);
    });
  });
});
