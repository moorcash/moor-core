import moor from '@moor/config/eslint';

const restrict = (files, patterns, message) => ({
  files,
  rules: {
    '@typescript-eslint/no-restricted-imports': [
      'error',
      { patterns: [{ group: patterns, message }] },
    ],
  },
});

export default [
  ...moor,
  {
    languageOptions: {
      parserOptions: {
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  // Shipped code never logs: a stray log could print keys, notes or addresses to the browser console.
  {
    files: ['apps/web/src/**/*.{ts,tsx}', 'packages/shielded/src/**/*.ts'],
    rules: { 'no-console': ['error', {}], 'no-debugger': 'error' },
  },
  // Dependency rules from docs/architecture.md.
  restrict(
    ['packages/**/*.{ts,tsx}'],
    ['@moor/api', '@moor/web'],
    'Packages never import from apps.',
  ),
  restrict(
    ['packages/shared/**/*.ts'],
    ['@moor/*'],
    '@moor/shared imports nothing from the workspace.',
  ),
  restrict(
    ['packages/crypto/**/*.ts', 'packages/wallet/**/*.ts', 'packages/sdk/**/*.ts'],
    ['@moor/crypto', '@moor/crypto/*', '@moor/wallet', '@moor/sdk'],
    'crypto, wallet and sdk depend only on shared; combine them in an app.',
  ),
  restrict(
    ['apps/api/**/*.ts'],
    ['@moor/crypto', '@moor/crypto/*', '@moor/wallet'],
    'The backend never handles key material (ADR-0010), so it does not use crypto or wallet.',
  ),
];
