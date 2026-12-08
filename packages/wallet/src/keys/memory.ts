import { assertMockAllowed } from '@moor/shared';
import type { BuildTarget, MockPolicy } from '@moor/shared';

import { Secret } from '../secrets';
import type { Seed } from '../secrets';
import type { KeyHandle, KeyManager } from './key-manager';

/**
 * MOCK_NOT_PRIVATE key manager. Keeps a random seed in memory only (lost on reload) and "signs" with SHA-256 of
 * seed and message, which is not a signature scheme anyone can verify. It exists so flows can run end to end in
 * previews; it refuses to run in a production build.
 */
export class MemoryKeyManager implements KeyManager {
  readonly storage = 'memory' as const;
  readonly #keys = new Map<string, Seed>();

  constructor(policy: BuildTarget | MockPolicy) {
    assertMockAllowed(policy, 'Memory key manager');
  }

  hasKeys(): Promise<boolean> {
    return Promise.resolve(this.#keys.size > 0);
  }

  createKeys(): Promise<KeyHandle> {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const handle = { id: crypto.randomUUID() };
    this.#keys.set(handle.id, Secret.fromBytes('seed', bytes));
    bytes.fill(0);
    return Promise.resolve(handle);
  }

  async sign(handle: KeyHandle, message: Uint8Array): Promise<Uint8Array> {
    const seed = this.#keys.get(handle.id);
    if (!seed) {
      throw new Error('Unknown key handle');
    }
    return seed.use(async (bytes) => {
      const input = new Uint8Array(bytes.length + message.length);
      input.set(bytes);
      input.set(message, bytes.length);
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
      input.fill(0);
      return digest;
    });
  }

  wipe(): Promise<void> {
    for (const seed of this.#keys.values()) seed.wipe();
    this.#keys.clear();
    return Promise.resolve();
  }
}
