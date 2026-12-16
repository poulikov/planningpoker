import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';

const tsFiles = ['**/*.ts'];

function withTsFiles(config) {
  const entries = Array.isArray(config) ? config : [config];
  return entries.map((entry) => ({
    ...entry,
    files: entry.files ?? tsFiles,
  }));
}

// Backend package.json is CommonJS, so this flat config is .mjs.
// Rules match the previous .eslintrc.js: eslint:recommended,
// @typescript-eslint/recommended, and the same explicit overrides.
export default [
  // ESLint 10 removed --ext and still lints .js/.mjs/.cjs by default.
  // Ignore those, plus build output, so `eslint .` covers the same
  // TypeScript files as the old `eslint . --ext .ts`.
  { ignores: ['dist', '**/*.js', '**/*.cjs', '**/*.mjs'] },
  ...withTsFiles(js.configs.recommended),
  ...withTsFiles(tsPlugin.configs['flat/recommended']),
  {
    files: tsFiles,
    languageOptions: {
      ecmaVersion: 2020,
      sourceType: 'module',
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
    },
  },
];
