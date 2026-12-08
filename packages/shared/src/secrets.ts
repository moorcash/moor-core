/**
 * MOOR services never receive key material (ADR-0010). These checks back that rule on both sides of the wire:
 * clients refuse to send a payload that carries a secret, and the API rejects one that arrives anyway.
 */

/** Marker that client-side secret containers carry, so any package can recognise one without importing it. */
export const SECRET_MARKER: unique symbol = Symbol.for('moor.secret');

const FORBIDDEN_FIELD =
  /(privatekey|secretkey|spendingkey|spendkey|viewingkey|viewkey|detectionkey|nullifierkey|mnemonic|seedphrase|^seed$|^secret$)/;
/** Short names used for key material in shielded-pool designs, compared after normalisation. */
const EXACT_NAMES = new Set(['key', 'seed', 'sk', 'nsk', 'ivk', 'ovk', 'fvk', 'dtk', 'nk', 'xprv']);
const CONTAINED_WORDS = ['secret', 'mnemonic', 'seedphrase', 'seedwords', 'privkey', 'viewing'];
/** Names ending in "key" are refused unless they are known not to hold key material. */
const KEY_SUFFIX_ALLOWED = new Set(['idempotencykey', 'publickey']);

/** Matches the API guard depth, so a client never sends a body the API would refuse as too deep. */
const MAX_DEPTH = 16;

/**
 * Names are compared lowercased with separators removed, so `viewing_key`, `Viewing-Key` and `viewingKey` match.
 * Clients and the API share this one rule, so a client refuses exactly what the API would reject.
 */
export function isSecretFieldName(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (FORBIDDEN_FIELD.test(normalized) || EXACT_NAMES.has(normalized)) return true;
  if (CONTAINED_WORDS.some((word) => normalized.includes(word))) return true;
  return normalized.endsWith('key') && !KEY_SUFFIX_ALLOWED.has(normalized);
}

export function isMarkedSecret(value: unknown): boolean {
  return typeof value === 'object' && value !== null && SECRET_MARKER in value;
}

/**
 * Returns the path of the first field that looks like key material, or null. Matches marked secret containers
 * and field names that suggest a private, spending, viewing or detection key, a seed or a mnemonic.
 */
export function findSecretField(value: unknown, path = '$', depth = 0): string | null {
  if (depth > MAX_DEPTH) {
    return `${path} (nested too deeply to check)`;
  }
  if (isMarkedSecret(value)) {
    return path;
  }
  if (value === null || typeof value !== 'object') {
    return null;
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findSecretField(item, `${path}[${index}]`, depth + 1);
      if (found) return found;
    }
    return null;
  }
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (isSecretFieldName(key)) {
      return childPath;
    }
    const found = findSecretField(child, childPath, depth + 1);
    if (found) return found;
  }
  return null;
}

export class SecretInPayloadError extends Error {
  readonly code = 'KEY_MATERIAL_REJECTED';

  constructor(readonly path: string) {
    super(`Refusing to send key material to a MOOR service (found at ${path})`);
    this.name = 'SecretInPayloadError';
  }
}

export function assertNoSecrets(payload: unknown): void {
  const path = findSecretField(payload);
  if (path !== null) {
    throw new SecretInPayloadError(path);
  }
}
