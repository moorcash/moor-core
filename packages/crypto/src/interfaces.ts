/**
 * Cryptographic boundary for MOOR. Every primitive below is an interface only: the curve, hash instance, note
 * format, owner construction and circuits are open decisions (ADR-0005, ADR-0009, ADR-0010) and are deliberately
 * not chosen here. Concrete suites register under a crypto version so they can be replaced without touching
 * callers.
 */

/** Identifies a full set of primitives, e.g. "mock-v0". Stored alongside anything a suite produces. */
export type CryptoVersion = string & { readonly __brand: 'CryptoVersion' };

export function cryptoVersion(value: string): CryptoVersion {
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(value)) {
    throw new TypeError(`Invalid crypto version: ${value}`);
  }
  return value as CryptoVersion;
}

/**
 * Identifies one circuit inside a crypto version, e.g. "transfer". Proofs, provers and verifiers are always looked
 * up by the pair (crypto version, circuit id), so a circuit can be replaced without renaming its callers.
 */
export type CircuitId = string & { readonly __brand: 'CircuitId' };

export function circuitId(value: string): CircuitId {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(value)) {
    throw new TypeError(`Invalid circuit id: ${value}`);
  }
  return value as CircuitId;
}

/** Opaque byte strings. Their layout belongs to the suite that produced them. */
export type Bytes = Uint8Array;

export interface Hash {
  readonly name: string;
  digest(inputs: readonly Bytes[]): Promise<Bytes>;
}

/** Encodes and decodes notes. The note format itself is open; callers only see opaque plaintext fields. */
export interface NoteCodec<Note> {
  encode(note: Note): Bytes;
  decode(bytes: Bytes): Note;
}

export interface Commitment<Note> {
  commit(note: Note): Promise<Bytes>;
}

/** Derives the owner value placed in a note from client-held key material. Construction is open (ADR-0009). */
export interface OwnerDerivation<SecretKey> {
  deriveOwner(secret: SecretKey): Promise<Bytes>;
}

export interface Nullifier<Note, SecretKey> {
  derive(note: Note, secret: SecretKey): Promise<Bytes>;
}

/** Authorizes a spend. Runs on the client only; the secret never leaves it (ADR-0010). */
export interface SpendAuthorization<SecretKey> {
  sign(message: Bytes, secret: SecretKey): Promise<Bytes>;
  verify(message: Bytes, signature: Bytes, publicKey: Bytes): Promise<boolean>;
}

export interface Proof {
  readonly cryptoVersion: CryptoVersion;
  readonly circuitId: CircuitId;
  readonly bytes: Bytes;
  readonly publicInputs: readonly Bytes[];
}

export interface Prover<Witness> {
  prove(circuit: CircuitId, witness: Witness): Promise<Proof>;
}

export interface Verifier {
  verify(proof: Proof): Promise<boolean>;
}

/**
 * Read access to a shielded pool's public state. Deliberately has no freeze, seize, pause, withdraw-only or other
 * admin method, and no implementation may add one (ADR-0002).
 */
export interface ShieldedPool {
  readonly chainId: string;
  readonly cryptoVersion: CryptoVersion;
  currentRoot(): Promise<Bytes>;
  isKnownRoot(root: Bytes): Promise<boolean>;
  isNullifierSpent(nullifier: Bytes): Promise<boolean>;
}

/**
 * Finds the user's own notes among pool outputs. Runs only on the user's device: detection-capable secrets never
 * leave it and no MOOR service scans on a user's behalf (ADR-0010).
 */
export interface NoteDetector<Note, DetectionSecret> {
  readonly location: 'client-only';
  detect(outputs: readonly Bytes[], secret: DetectionSecret): Promise<Note[]>;
}

/**
 * `SecretKey` authorises spends; `DetectionSecret` only finds notes. They are separate parameters so a scanning
 * device can be given the detection secret without the spending key (ADR-0010: each device holds only the keys its
 * role needs).
 */
export interface CryptoSuite<
  Note = unknown,
  SecretKey = unknown,
  Witness = unknown,
  DetectionSecret = unknown,
> {
  readonly version: CryptoVersion;
  /** "MOCK_NOT_PRIVATE" for stand-ins. A real suite may claim nothing until its review is recorded. */
  readonly label: 'MOCK_NOT_PRIVATE' | 'UNREVIEWED';
  /** Circuits this suite can prove and verify. */
  readonly circuits: readonly CircuitId[];
  /**
   * Always false in Phase A, enforced by the type: no suite may claim privacy until a reviewed suite and a recorded
   * decision widen it. UI and services must surface this instead of claiming privacy.
   */
  readonly providesPrivacy: false;
  readonly hash: Hash;
  readonly noteCodec: NoteCodec<Note>;
  readonly commitment: Commitment<Note>;
  readonly ownerDerivation: OwnerDerivation<SecretKey>;
  readonly nullifier: Nullifier<Note, SecretKey>;
  readonly spendAuthorization: SpendAuthorization<SecretKey>;
  readonly noteDetector: NoteDetector<Note, DetectionSecret>;
  readonly prover: Prover<Witness>;
  readonly verifier: Verifier;
}
