/**
 * Holds the user's MOOR key material on their own device. Callers get opaque handles and results, never the keys:
 * implementations must not export raw secrets or send them to any MOOR service (ADR-0010). What the keys are
 * (owner construction, spend authorization) is open (ADR-0009, NF-3), so this interface stays generic.
 */
export interface KeyHandle {
  readonly id: string;
}

export interface KeyManager {
  readonly storage: 'memory' | 'device';
  hasKeys(): Promise<boolean>;
  createKeys(): Promise<KeyHandle>;
  sign(handle: KeyHandle, message: Uint8Array): Promise<Uint8Array>;
  /** Forgets every key and overwrites the bytes it held. */
  wipe(): Promise<void>;
}
