import { Buffer } from 'node:buffer';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  forgetPassword,
  getSavedPassword,
  hasSavedPassword,
  resetSavedPasswordsCache,
  savedPasswordsAvailable,
  savePassword,
} from '../../../../src/main/repeater-admin/savedPasswords';
import { type SecretStore, setSecretStore } from '../../../../src/main/runtime/secretStore';
import { setUserDataDir } from '../../../../src/main/runtime/userData';

const BLOB = 'repeater-passwords.enc';
const A = `c:${'aa'.repeat(32)}`;
const B = `c:${'bb'.repeat(32)}`;
let dir: string;

/** Prefix-tagged fake cipher so tests can see which "key" wrote the blob. */
function taggedStore(tag: string, opts: { available?: boolean; rotateFrom?: string } = {}): SecretStore {
  return {
    available: async () => opts.available ?? true,
    encryptString: async (s) => Buffer.from(`${tag}|${s}`, 'utf8'),
    decryptString: async (b) => {
      const s = b.toString('utf8');
      const i = s.indexOf('|');
      return { result: s.slice(i + 1), shouldReEncrypt: s.slice(0, i) === opts.rotateFrom };
    },
  };
}

const blob = () => readFileSync(join(dir, BLOB), 'utf8');
/** Simulate a restart: the next read comes from disk. */
const restart = () => resetSavedPasswordsCache();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'coresense-repeater-pw-'));
  setUserDataDir(dir);
  resetSavedPasswordsCache();
});
afterEach(() => {
  setSecretStore(null);
  setUserDataDir(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('saved repeater passwords', () => {
  it('round-trips per contact through one encrypted blob', async () => {
    setSecretStore(taggedStore('v1'));
    await savePassword(A, 'hunter2');
    await savePassword(B, 'p|w:"x"');
    expect(blob()).toBe(`v1|${JSON.stringify({ [A]: 'hunter2', [B]: 'p|w:"x"' })}`);
    // Windows synthesizes mode bits, so only POSIX can check 0600.
    if (process.platform !== 'win32') expect(statSync(join(dir, BLOB)).mode & 0o777).toBe(0o600);

    restart();
    expect(await hasSavedPassword(A)).toBe(true);
    expect(await getSavedPassword(A)).toBe('hunter2');
    expect(await getSavedPassword(B)).toBe('p|w:"x"');
    expect(await getSavedPassword(`c:${'cc'.repeat(32)}`)).toBeNull();
  });

  it('replaces a contact’s password', async () => {
    setSecretStore(taggedStore('v1'));
    await savePassword(A, 'old');
    await savePassword(A, 'new');
    restart();
    expect(await getSavedPassword(A)).toBe('new');
  });

  it('refuses a blank password', async () => {
    setSecretStore(taggedStore('v1'));
    await expect(savePassword(A, '')).rejects.toThrow(/empty/);
    expect(existsSync(join(dir, BLOB))).toBe(false);
  });

  it('forgets one contact, and removes the blob with the last one', async () => {
    setSecretStore(taggedStore('v1'));
    await savePassword(A, 'a');
    await savePassword(B, 'b');
    await forgetPassword(A);
    restart();
    expect(await hasSavedPassword(A)).toBe(false);
    expect(await getSavedPassword(B)).toBe('b');
    await forgetPassword(B);
    expect(existsSync(join(dir, BLOB))).toBe(false);
    await forgetPassword(B); // no-op
  });

  it('refuses to store when encryption is unavailable, and reads nothing', async () => {
    setSecretStore(taggedStore('v1'));
    await savePassword(A, 'a');
    restart();
    setSecretStore(taggedStore('v1', { available: false }));
    await expect(savePassword(B, 'b')).rejects.toThrow(/not available/);
    expect(await hasSavedPassword(A)).toBe(false);
    // The existing blob is untouched.
    expect(blob()).toBe(`v1|${JSON.stringify({ [A]: 'a' })}`);
  });

  it('never overwrites a blob it could not decrypt', async () => {
    setSecretStore(taggedStore('v1'));
    await savePassword(A, 'a');
    restart();
    setSecretStore({
      ...taggedStore('v1'),
      decryptString: async () => {
        throw new Error('keychain locked');
      },
    });
    expect(await getSavedPassword(A)).toBeNull();
    await expect(savePassword(B, 'b')).rejects.toThrow(/keychain locked/);
    expect(blob()).toBe(`v1|${JSON.stringify({ [A]: 'a' })}`);
  });

  it('rewrites the blob under the current key when shouldReEncrypt is set', async () => {
    setSecretStore(taggedStore('v1'));
    await savePassword(A, 'a');
    restart();
    setSecretStore(taggedStore('v2', { rotateFrom: 'v1' }));
    expect(await getSavedPassword(A)).toBe('a');
    await forgetPassword(B); // queues behind the rewrite
    expect(blob()).toBe(`v2|${JSON.stringify({ [A]: 'a' })}`);
  });

  it('a slow cold read cannot restore a password forgotten meanwhile', async () => {
    setSecretStore(taggedStore('v1'));
    await savePassword(A, 'a');
    await savePassword(B, 'b');
    restart();
    const base = taggedStore('v1');
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let calls = 0;
    setSecretStore({
      ...base,
      decryptString: async (b) => {
        calls += 1;
        if (calls === 1) await firstHeld;
        return base.decryptString(b);
      },
    });
    const slowRead = getSavedPassword(A);
    const forget = forgetPassword(A);
    releaseFirst();
    expect(await slowRead).toBe('a');
    await forget;
    expect(await getSavedPassword(A)).toBeNull();
    expect(await getSavedPassword(B)).toBe('b');
    expect(calls).toBe(1); // one shared decrypt, not two racing ones
  });

  it('reports unavailable when the guarded encrypt refuses (the Linux hardcoded-key fallback)', async () => {
    setSecretStore({
      ...taggedStore('v10'),
      encryptString: async () => {
        throw new Error('OS encryption (libsecret/kwallet) is not available');
      },
    });
    expect(await savedPasswordsAvailable()).toBe(false);
    setSecretStore(taggedStore('v11'));
    expect(await savedPasswordsAvailable()).toBe(true); // a failure isn't memoized
  });

  it('serializes concurrent saves so none is lost', async () => {
    setSecretStore(taggedStore('v1'));
    await Promise.all([savePassword(A, 'a'), savePassword(B, 'b')]);
    restart();
    expect(await getSavedPassword(A)).toBe('a');
    expect(await getSavedPassword(B)).toBe('b');
  });
});
