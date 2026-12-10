// The slice of snarkjs 0.7.6 this package uses; snarkjs ships no type declarations.
declare module 'snarkjs' {
  /** A path or URL, or the file's bytes held in memory. */
  type FileSource = string | { type: 'mem'; data: Uint8Array };

  export interface Groth16Proof {
    pi_a: string[];
    pi_b: string[][];
    pi_c: string[];
    protocol: string;
    curve: string;
  }

  export const groth16: {
    fullProve(
      input: Record<string, unknown>,
      wasm: FileSource,
      zkey: FileSource,
      logger?: unknown,
      wtnsCalcOptions?: unknown,
      proverOptions?: { singleThread?: boolean },
    ): Promise<{ proof: Groth16Proof; publicSignals: string[] }>;
    /** Proves from a witness computed by wtns.calculate. */
    prove(
      zkey: FileSource,
      witness: FileSource,
      logger?: unknown,
      options?: { singleThread?: boolean },
    ): Promise<{ proof: Groth16Proof; publicSignals: string[] }>;
    verify(vkey: unknown, publicSignals: string[], proof: Groth16Proof): Promise<boolean>;
  };

  export const wtns: {
    /** Fills `witness` (an empty { type: 'mem' } receives the bytes in `data`). */
    calculate(
      input: Record<string, unknown>,
      wasm: FileSource,
      witness: { type: 'mem'; data?: Uint8Array },
    ): Promise<void>;
  };

  export const curves: {
    getCurveFromName(
      name: string,
      options?: { singleThread?: boolean },
    ): Promise<{ terminate(): Promise<void> }>;
  };
}
