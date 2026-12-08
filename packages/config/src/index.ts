/** Names of the shared TypeScript presets, as referenced from workspace tsconfig files. */
export const tsconfigPresets = {
  library: '@moor/config/tsconfig/library.json',
  react: '@moor/config/tsconfig/react.json',
  node: '@moor/config/tsconfig/node.json',
} as const;

export type TsconfigPreset = keyof typeof tsconfigPresets;
