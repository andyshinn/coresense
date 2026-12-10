import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it } from 'vitest';
import { secretStore, setSecretStore } from '../../../../src/main/runtime/secretStore';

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
});
