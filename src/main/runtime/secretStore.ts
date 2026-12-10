import type { Buffer } from 'node:buffer';

// Injectable wrapper over Electron safeStorage (used by map/api-key.ts).
// Production wires electron.safeStorage in bootstrap/seams.ts; tests inject an in-memory
// plaintext impl. Mirrors the async safeStorage API surface api-key.ts depends on
// (the synchronous safeStorage methods are deprecated in Electron 45, removed in 46).
export interface SecretStore {
  available(): Promise<boolean>;
  encryptString(plaintext: string): Promise<Buffer>;
  /** `shouldReEncrypt` is set when the OS key rotated or a stronger key became
   *  available; the caller should re-encrypt and persist the plaintext. */
  decryptString(cipher: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}

let injected: SecretStore | null = null;

export function setSecretStore(impl: SecretStore | null): void {
  injected = impl;
}

export function secretStore(): SecretStore {
  if (!injected) {
    throw new Error('secretStore not set — call setSecretStore() during bootstrap (bootstrap/seams.ts)');
  }
  return injected;
}

// Chromium's async OSCrypt prefixes ciphertext with the tag of the key provider
// that encrypted it. On Linux the providers are the Secret Portal (`v12`), the
// Secret Service / kwallet (`v11`), and a last-resort PosixKeyProvider (`v10`)
// whose key is hardcoded ("peanuts") — i.e. no protection at all. Electron 44's
// sync isEncryptionAvailable() returned false in that case (we never opted into
// the basic_text fallback), so we refused to store secrets; the async API
// silently uses the fallback instead. macOS and Windows also tag with `v10`
// but there it is the real Keychain/DPAPI key, so this is Linux-only.
const LINUX_HARDCODED_KEY_TAG = 'v10';

/** Throws if `cipher` was produced by the hardcoded-key Linux fallback, so
 *  callers keep the pre-Electron-45 "never persist without an OS keyring" policy. */
export function assertOsBackedCipher(cipher: Buffer, platform: NodeJS.Platform = process.platform): Buffer {
  if (platform === 'linux' && cipher.subarray(0, 3).toString('latin1') === LINUX_HARDCODED_KEY_TAG) {
    throw new Error('OS encryption (libsecret/kwallet) is not available; refusing the hardcoded-key fallback');
  }
  return cipher;
}
