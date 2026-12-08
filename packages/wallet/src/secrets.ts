import { SECRET_MARKER, assertNoSecrets } from '@moor/shared';

/** Kinds of client-held key material. None of them may ever reach a MOOR service (ADR-0010). */
export type SecretKind = 'seed' | 'spending-key' | 'viewing-key' | 'detection-key';

export class SecretSerializationError extends Error {
  constructor(kind: SecretKind) {
    super(`Refusing to serialize a ${kind}: key material never leaves the device`);
    this.name = 'SecretSerializationError';
  }
}

/**
 * Container for key material. The bytes sit in a private field, so they are invisible to JSON, object spread,
 * Object.entries, structuredClone and console output. `toJSON` throws, and the shared marker lets payload guards
 * recognise a secret whatever field it hides in.
 */
export class Secret<Kind extends SecretKind = SecretKind> {
  readonly [SECRET_MARKER] = true as const;
  readonly #bytes: Uint8Array;

  private constructor(
    readonly kind: Kind,
    bytes: Uint8Array,
  ) {
    this.#bytes = Uint8Array.from(bytes);
  }

  /** Copies `bytes`; the caller should wipe its own copy afterwards. */
  static fromBytes<K extends SecretKind>(kind: K, bytes: Uint8Array): Secret<K> {
    return new Secret(kind, bytes);
  }

  /** Lends a copy of the bytes to `use` and wipes the copy afterwards. */
  async use<T>(fn: (bytes: Uint8Array) => Promise<T> | T): Promise<T> {
    const copy = Uint8Array.from(this.#bytes);
    try {
      return await fn(copy);
    } finally {
      copy.fill(0);
    }
  }

  wipe(): void {
    this.#bytes.fill(0);
  }

  toJSON(): never {
    throw new SecretSerializationError(this.kind);
  }

  toString(): string {
    return `[Secret ${this.kind}]`;
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return this.toString();
  }
}

export type Seed = Secret<'seed'>;
export type SpendingKey = Secret<'spending-key'>;
export type ViewingKey = Secret<'viewing-key'>;
export type DetectionKey = Secret<'detection-key'>;

/** `T` with every Secret replaced by `never`, so a payload type that can hold a secret fails to compile. */
export type NoSecrets<T> = T extends Secret
  ? never
  : T extends readonly (infer Item)[]
    ? readonly NoSecrets<Item>[]
    : T extends object
      ? { [K in keyof T]: NoSecrets<T[K]> }
      : T;

/**
 * The only way wallet code should turn data into a request body. Fails to compile when the type can carry a
 * Secret, and throws at runtime when a secret or a key-like field slipped in through an untyped path.
 */
export function toApiPayload<T>(value: T & NoSecrets<T>): string {
  assertNoSecrets(value);
  return JSON.stringify(value);
}
