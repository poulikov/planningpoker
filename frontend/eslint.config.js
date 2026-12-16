import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import globals from 'globals';

const tsFiles = ['**/*.{ts,tsx}'];

function withTsFiles(config) {
  const entries = Array.isArray(config) ? config : [config];
  return entries.map((entry) => ({
    ...entry,
    files: entry.files ?? tsFiles,
  }));
}

export default [
  { ignores: ['dist'] },
  ...withTsFiles(js.configs.recommended),
  ...withTsFiles(tsPlugin.configs['flat/recommended']),
  {
    files: tsFiles,
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    linterOptions: {
      reportUnusedDisableDirectives: 'error',
    },
    rules: {
      // eslint-plugin-react-hooks 7.1 is required for ESLint 10. Its new
      // recommended preset adds React Compiler rules that the ESLint 8
      // config did not enable. Keep the previous recommended rules only.
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      'react-refresh/only-export-components': [
        'warn',
        { allowConstantExport: true },
      ],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
];
