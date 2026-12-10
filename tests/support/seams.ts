import { Buffer } from 'node:buffer';
import type { AppLifecycle } from '../../src/main/runtime/appLifecycle';
import type { SecretStore } from '../../src/main/runtime/secretStore';

export interface SpyLifecycle extends AppLifecycle {
  calls: string[];
}

/** AppLifecycle double that records calls instead of touching the process. */
export function spyLifecycle(): SpyLifecycle {
  const calls: string[] = [];
  return {
    calls,
    quit: () => void calls.push('quit'),
    relaunch: () => void calls.push('relaunch'),
  };
}

/** In-memory SecretStore double — no OS keychain. */
export function memorySecretStore(): SecretStore {
  return {
    available: async () => true,
    encryptString: async (s) => Buffer.from(s, 'utf8'),
    decryptString: async (b) => ({ result: b.toString('utf8'), shouldReEncrypt: false }),
  };
}
