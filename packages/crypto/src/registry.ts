import type { CircuitId, CryptoSuite, CryptoVersion, Proof } from './interfaces';

const ALLOWED_LABELS: readonly string[] = ['MOCK_NOT_PRIVATE', 'UNREVIEWED'];

/** Resolves suites by crypto version, so stored artefacts can always be matched with the code that made them. */
export class CryptoSuiteRegistry {
  readonly #suites = new Map<CryptoVersion, CryptoSuite>();

  /** Also re-checks at runtime what the types promise, so an untyped caller cannot register a suite claiming privacy. */
  register(suite: CryptoSuite): void {
    if (!ALLOWED_LABELS.includes(suite.label) || (suite.providesPrivacy as boolean) !== false) {
      throw new Error(`Crypto suite ${suite.version} claims a status no Phase A suite may claim`);
    }
    if (this.#suites.has(suite.version)) {
      throw new Error(`Crypto suite ${suite.version} is already registered`);
    }
    this.#suites.set(suite.version, suite);
  }

  get(version: CryptoVersion): CryptoSuite {
    const suite = this.#suites.get(version);
    if (!suite) {
      throw new Error(`No crypto suite registered for ${version}`);
    }
    return suite;
  }

  /** Throws unless the suite for `version` declares `circuit`. */
  resolveCircuit(version: CryptoVersion, circuit: CircuitId): CryptoSuite {
    const suite = this.get(version);
    if (!suite.circuits.includes(circuit)) {
      throw new Error(`Crypto suite ${version} has no circuit ${circuit}`);
    }
    return suite;
  }

  /** Verifies a proof with the suite and circuit it names; unknown pairs fail instead of falling back. */
  async verify(proof: Proof): Promise<boolean> {
    return await this.resolveCircuit(proof.cryptoVersion, proof.circuitId).verifier.verify(proof);
  }

  versions(): CryptoVersion[] {
    return [...this.#suites.keys()];
  }
}
