// The slice of snarkjs 0.7.6 the ceremony worker uses, beside the declarations @moor/shielded ships.
declare module 'snarkjs' {
  export const zKey: {
    /** Adds one contribution; `newZkey` as an empty { type: 'mem' } receives the bytes in `data`. Returns its hash. */
    contribute(
      oldZkey: { type: 'mem'; data: Uint8Array },
      newZkey: { type: 'mem'; data?: Uint8Array },
      name: string,
      entropy: string,
    ): Promise<Uint8Array>;
  };
}
