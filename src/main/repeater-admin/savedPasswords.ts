import type { Buffer } from 'node:buffer';
import { existsSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { errorMessage } from '../../shared/errors';
import { child } from '../log';
import { secretStore } from '../runtime/secretStore';
import { userDataDir } from '../runtime/userData';

// Remembered remote-admin passwords, one per repeater / room / sensor, keyed
// by contact key. Stored the same way as the Protomaps key (map/api-key.ts):
// one OS-encrypted blob (Keychain / DPAPI / libsecret via safeStorage) holding
// a JSON object. If OS encryption isn't available we refuse to store anything
// rather than write plaintext.
//
// The plaintext never leaves main: routes answer only whether a password is
// saved, and a login with `useSaved` reads it here.

const FILE = 'repeater-passwords.enc';
const log = child('repeater-passwords');

type Passwords = Map<string, string>;

/** The decrypted blob, loaded on first use. Null until loaded, and after a
 *  read that couldn't decrypt (so a later read retries). */
let cache: Passwords | null = null;
/** The one in-flight cold load. Every caller shares it, so a slow decrypt can't
 *  finish after a save/forget and put a stale map back in `cache`. */
let loading: Promise<Passwords> | null = null;
/** The encryption probe, memoized once it succeeds; see savedPasswordsAvailable. */
let availability: Promise<boolean> | null = null;

// Serializes every blob mutation (save, forget, key-rotation rewrite) so they
// can't interleave across awaits or share the .tmp file mid-write.
let mutations: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = mutations.then(fn, fn);
  mutations = run.catch(() => undefined);
  return run;
}

function blobPath(): string {
  return join(userDataDir(), FILE);
}

function parse(json: string): Passwords {
  const raw: unknown = JSON.parse(json);
  const map: Passwords = new Map();
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') map.set(k, v);
  }
  return map;
}

/** Whether a save can work. `available()` alone isn't enough: on Linux the
 *  async API reports true while using its hardcoded-key fallback, which the
 *  production seam refuses at encrypt time. So probe a real encrypt once. */
export function savedPasswordsAvailable(): Promise<boolean> {
  availability ??= (async () => {
    if (!(await secretStore().available())) return false;
    await secretStore().encryptString('probe');
    return true;
  })().catch((err) => {
    log.info(`saved passwords unavailable: ${errorMessage(err)}`);
    return false;
  });
  const result = availability;
  // Only a success is remembered, so a keyring unlocked later is picked up.
  void result.then((ok) => {
    if (!ok && availability === result) availability = null;
  });
  return result;
}

/** Throws when the blob exists but can't be read, so callers that write never
 *  replace passwords they couldn't see. */
function load(): Promise<Passwords> {
  if (cache) return Promise.resolve(cache);
  loading ??= loadFromDisk().finally(() => {
    loading = null;
  });
  return loading;
}

async function loadFromDisk(): Promise<Passwords> {
  const path = blobPath();
  if (!existsSync(path)) {
    cache = new Map();
    return cache;
  }
  if (!(await secretStore().available())) {
    throw new Error('OS encryption (keychain/DPAPI/libsecret) is not available');
  }
  const cipher = await readFile(path);
  const { result, shouldReEncrypt } = await secretStore().decryptString(cipher);
  const map = parse(result);
  cache = map;
  if (shouldReEncrypt) {
    // The OS key rotated (or a stronger one became available): rewrite the
    // blob under the current key. Best-effort — the old blob still decrypts.
    // Only commit if the blob is still the one we decrypted.
    void serialized(async () => {
      const current = await readFile(path).catch(() => null);
      if (current?.equals(cipher)) await writeBlob(map);
    }).catch((err) => log.warn(`failed to re-encrypt saved passwords: ${errorMessage(err)}`));
  }
  return map;
}

/** For reads: a blob that can't be decrypted reads as empty (and is logged). */
async function loadForRead(): Promise<Passwords> {
  try {
    return await load();
  } catch (err) {
    log.error(`failed to read saved passwords: ${errorMessage(err)}`);
    return new Map();
  }
}

export async function hasSavedPassword(contactKey: string): Promise<boolean> {
  return (await loadForRead()).has(contactKey);
}

export async function getSavedPassword(contactKey: string): Promise<string | null> {
  return (await loadForRead()).get(contactKey) ?? null;
}

/** Saves (or replaces) a contact's password. Rejects when OS encryption is
 *  unavailable or the existing blob can't be read. A blank password is not a
 *  secret (it's the guest / saved-ACL login) and is refused. */
export async function savePassword(contactKey: string, password: string): Promise<void> {
  if (!password) throw new Error('password is empty');
  await serialized(async () => {
    if (!(await secretStore().available())) {
      throw new Error('OS encryption (keychain/DPAPI/libsecret) is not available');
    }
    const next = new Map(await load());
    next.set(contactKey, password);
    await writeBlob(next);
    cache = next;
  });
}

export async function forgetPassword(contactKey: string): Promise<void> {
  await serialized(async () => {
    const current = existsSync(blobPath()) ? await load() : new Map<string, string>();
    if (!current.has(contactKey)) return;
    const next = new Map(current);
    next.delete(contactKey);
    if (next.size === 0) await rm(blobPath(), { force: true });
    else await writeBlob(next);
    cache = next;
  });
}

/** Callers must hold the `serialized` lock. */
async function writeBlob(map: Passwords): Promise<void> {
  const cipher: Buffer = await secretStore().encryptString(JSON.stringify(Object.fromEntries(map)));
  const path = blobPath();
  const tmp = `${path}.tmp`;
  // Two-step write so a crash mid-encrypt can't leave a truncated blob in place.
  await writeFile(tmp, cipher, { mode: 0o600 });
  await rename(tmp, path);
}

/** Tests: drop the in-memory copy (each test gets a fresh userData dir). */
export function resetSavedPasswordsCache(): void {
  cache = null;
  loading = null;
  availability = null;
}
