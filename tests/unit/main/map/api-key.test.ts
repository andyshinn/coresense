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

  it('keeps the existing blob and rejects new writes when encryption is refused', async () => {
    setSecretStore(taggedStore('v1'));
    await setApiKey('abc123');
    // What the seam does on Linux when safeStorage falls back to its hardcoded key.
    const refusing: SecretStore = {
      ...taggedStore('v2', { rotateFrom: 'v1' }),
      encryptString: async () => {
        throw new Error('OS encryption (libsecret/kwallet) is not available');
      },
    };
    setSecretStore(refusing);
    await expect(setApiKey('newkey')).rejects.toThrow(/not available/);
    expect(await getApiKey()).toBe('abc123'); // rotation attempted and refused
    expect(readFileSync(join(dir, BLOB), 'utf8')).toBe('v1:abc123');
  });

  describe('rotation racing other mutations', () => {
    function deferred() {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    }

    /** v2 store that rotates v1 blobs. A held step signals `entered` once the
     *  call reaches it, then waits for `release`. */
    function gatedStore(step: 'decrypt' | 'encrypt') {
      const entered = deferred();
      const release = deferred();
      const base = taggedStore('v2', { rotateFrom: 'v1' });
      const hold = async () => {
        entered.resolve();
        await release.promise;
      };
      const store: SecretStore = {
        ...base,
        decryptString: async (b) => {
          if (step === 'decrypt') await hold();
          return base.decryptString(b);
        },
        encryptString: async (s) => {
          if (step === 'encrypt' && s === 'abc123') await hold();
          return base.encryptString(s);
        },
      };
      return { store, entered: entered.promise, release: release.resolve };
    }

    beforeEach(async () => {
      setSecretStore(taggedStore('v1'));
      await setApiKey('abc123');
    });

    it('does not resurrect a blob cleared while decrypting', async () => {
      const g = gatedStore('decrypt');
      setSecretStore(g.store);
      const read = getApiKey();
      await g.entered;
      await clearApiKey();
      g.release();
      expect(await read).toBe('abc123');
      expect(existsSync(join(dir, BLOB))).toBe(false);
    });

    it('does not overwrite a key replaced while decrypting', async () => {
      const g = gatedStore('decrypt');
      setSecretStore(g.store);
      const read = getApiKey();
      await g.entered;
      await setApiKey('newkey');
      g.release();
      expect(await read).toBe('abc123');
      expect(readFileSync(join(dir, BLOB), 'utf8')).toBe('v2:newkey');
    });

    it('orders a clear issued mid-rewrite after the rewrite', async () => {
      const g = gatedStore('encrypt');
      setSecretStore(g.store);
      const read = getApiKey();
      await g.entered;
      const cleared = clearApiKey();
      g.release();
      await Promise.all([read, cleared]);
      expect(existsSync(join(dir, BLOB))).toBe(false);
    });
  });
});
