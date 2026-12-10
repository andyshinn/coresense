import { Buffer } from 'node:buffer';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getApiKey, hasApiKey, setApiKey } from '../../../../src/main/map/api-key';
import { type SecretStore, setSecretStore } from '../../../../src/main/runtime/secretStore';
import { setUserDataDir } from '../../../../src/main/runtime/userData';

const BLOB = 'protomaps-api-key.enc';
let dir: string;

/** Prefix-tagged fake cipher so tests can see which "key" wrote the blob. */
function taggedStore(tag: string, opts: { available?: boolean; rotateFrom?: string } = {}): SecretStore {
  return {
    available: async () => opts.available ?? true,
    encryptString: async (s) => Buffer.from(`${tag}:${s}`, 'utf8'),
    decryptString: async (b) => {
      const [t, ...rest] = b.toString('utf8').split(':');
      return { result: rest.join(':'), shouldReEncrypt: t === opts.rotateFrom };
    },
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'coresense-apikey-'));
  setUserDataDir(dir);
});
afterEach(() => {
  setSecretStore(null);
  setUserDataDir(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('map api-key', () => {
  it('round-trips the key through the secret store', async () => {
    setSecretStore(taggedStore('v1'));
    await setApiKey('  abc123  ');
    expect(hasApiKey()).toBe(true);
    expect(readFileSync(join(dir, BLOB), 'utf8')).toBe('v1:abc123');
    expect(await getApiKey()).toBe('abc123');
  });

  it('refuses to store or read when encryption is unavailable', async () => {
    setSecretStore(taggedStore('v1'));
    await setApiKey('abc123');
    setSecretStore(taggedStore('v1', { available: false }));
    await expect(setApiKey('xyz')).rejects.toThrow(/not available/);
    expect(await getApiKey()).toBeNull();
  });

  it('rewrites the blob under the current key when shouldReEncrypt is set', async () => {
    setSecretStore(taggedStore('v1'));
    await setApiKey('abc123');
    setSecretStore(taggedStore('v2', { rotateFrom: 'v1' }));
    expect(await getApiKey()).toBe('abc123');
    expect(readFileSync(join(dir, BLOB), 'utf8')).toBe('v2:abc123');
  });

  it('still returns the key if re-encryption fails', async () => {
    setSecretStore(taggedStore('v1'));
    await setApiKey('abc123');
    setSecretStore({
      ...taggedStore('v2', { rotateFrom: 'v1' }),
      encryptString: async () => {
        throw new Error('keychain locked');
      },
    });
    expect(await getApiKey()).toBe('abc123');
    expect(readFileSync(join(dir, BLOB), 'utf8')).toBe('v1:abc123');
  });
});
