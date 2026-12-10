// The slice of snarkjs 0.7.6 this package uses; snarkjs ships no type declarations.
declare module 'snarkjs' {
  interface Logger {
    info(message: string): void;
    debug(message: string): void;
    warn(message: string): void;
    error(message: string): void;
  }
  type FileTarget = string | { type: 'mem'; data?: Uint8Array };

  export interface R1csJson {
    n8: number;
    prime: bigint | string;
    nVars: number;
    nOutputs: number;
    nPubInputs: number;
    nPrvInputs: number;
    nConstraints: number;
    constraints: [Record<string, string>, Record<string, string>, Record<string, string>][];
  }

  export const r1cs: {
    info(r1csFile: string, logger?: Logger): Promise<R1csJson>;
    exportJson(r1csFile: string, logger?: Logger): Promise<R1csJson>;
  };

  export const wtns: {
    calculate(input: Record<string, unknown>, wasm: string, out: FileTarget): Promise<void>;
    exportJson(wtns: FileTarget): Promise<bigint[]>;
    check(r1cs: string, wtns: FileTarget, logger?: Logger): Promise<boolean>;
  };

  export const powersOfTau: {
    newAccumulator(
      curve: unknown,
      power: number,
      out: FileTarget,
      logger?: Logger,
    ): Promise<unknown>;
    contribute(
      oldPtau: FileTarget,
      newPtau: FileTarget,
      name: string,
      entropy: string,
      logger?: Logger,
    ): Promise<unknown>;
    preparePhase2(oldPtau: FileTarget, newPtau: FileTarget, logger?: Logger): Promise<unknown>;
  };

  export const zKey: {
    newZKey(r1cs: string, ptau: FileTarget, zkey: FileTarget, logger?: Logger): Promise<unknown>;
    exportVerificationKey(zkey: FileTarget, logger?: Logger): Promise<unknown>;
  };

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
      wasm: string,
      zkey: FileTarget,
      logger?: Logger,
    ): Promise<{ proof: Groth16Proof; publicSignals: string[] }>;
    verify(
      vkey: unknown,
      publicSignals: string[],
      proof: Groth16Proof,
      logger?: Logger,
    ): Promise<boolean>;
  };

  export const curves: {
    getCurveFromName(name: string, singleThread?: boolean): Promise<{ terminate(): Promise<void> }>;
  };
}
