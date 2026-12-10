import { Buffer } from 'node:buffer';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearApiKey, getApiKey, hasApiKey, setApiKey } from '../../../../src/main/map/api-key';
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

  describe('rotation racing other mutations', () => {
    function deferred() {
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      return { gate, release };
    }

    /** v2 store that rotates v1 blobs; decrypt/encrypt can be held open. */
    function gatedStore(gates: { decrypt?: Promise<void>; encrypt?: Promise<void> }): SecretStore {
      const base = taggedStore('v2', { rotateFrom: 'v1' });
      return {
        ...base,
        decryptString: async (b) => {
          await gates.decrypt;
          return base.decryptString(b);
        },
        encryptString: async (s) => {
          if (s === 'abc123') await gates.encrypt;
          return base.encryptString(s);
        },
      };
    }

    beforeEach(async () => {
      setSecretStore(taggedStore('v1'));
      await setApiKey('abc123');
    });

    it('does not resurrect a blob cleared while decrypting', async () => {
      const d = deferred();
      setSecretStore(gatedStore({ decrypt: d.gate }));
      const read = getApiKey();
      await clearApiKey();
      d.release();
      expect(await read).toBe('abc123');
      expect(existsSync(join(dir, BLOB))).toBe(false);
    });

    it('does not overwrite a key replaced while decrypting', async () => {
      const d = deferred();
      setSecretStore(gatedStore({ decrypt: d.gate }));
      const read = getApiKey();
      await setApiKey('newkey');
      d.release();
      expect(await read).toBe('abc123');
      expect(readFileSync(join(dir, BLOB), 'utf8')).toBe('v2:newkey');
    });

    it('orders a clear issued mid-rewrite after the rewrite', async () => {
      const e = deferred();
      setSecretStore(gatedStore({ encrypt: e.gate }));
      const read = getApiKey();
      // Let getApiKey reach the rewrite's held encrypt before clearing.
      await new Promise((r) => setTimeout(r, 20));
      const cleared = clearApiKey();
      e.release();
      await Promise.all([read, cleared]);
      expect(existsSync(join(dir, BLOB))).toBe(false);
    });
  });
});
