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
