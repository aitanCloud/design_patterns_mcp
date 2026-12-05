// Flat config (ESLint 9+/10), ported from the former .eslintrc.json. Equivalences:
// - eslint:recommended -> js.configs.recommended
// - plugin:@typescript-eslint/recommended + recommended-requiring-type-checking ->
//   tseslint.configs.recommendedTypeChecked (typescript-eslint v6+ renamed
//   recommended-requiring-type-checking to recommended-type-checked, which includes recommended)
// - ignorePatterns dist/, node_modules/, *.js -> the same, written as flat-config globs.
// Added: coverage/ and **/*.mjs (this config file itself; the old `--ext`-less eslintrc run
// never linted .mjs). Every linted .ts file is in tsconfig.json's include, so
// parserOptions.project covers it (an uncovered file is a parse error, not a skip).
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/', 'node_modules/', 'coverage/', '**/*.js', '**/*.mjs'] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    files: ['**/*.ts'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node, ...globals.es2022 },
      parserOptions: { project: './tsconfig.json', tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-non-null-assertion': 'warn',
      '@typescript-eslint/prefer-nullish-coalescing': 'error',
      '@typescript-eslint/prefer-optional-chain': 'error',
      'no-console': 'off',
      'prefer-const': 'error',
      'no-var': 'error',
    },
  }
);
