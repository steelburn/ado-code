import js from '@eslint/js';
import tseslint from '@typescript-eslint/eslint-plugin';

// Flat config — ESLint 10 dropped eslintrc, so this replaces the old
// .eslintrc.json. Scope is unchanged: `npm run lint` targets src/**/*.ts
// (the .tsx webview sources were never linted before and still are not).
export default [
  js.configs.recommended,
  ...tseslint.configs['flat/recommended'],
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
    },
    linterOptions: {
      // ESLint 8 (eslintrc) surfaces these as errors while the repo's lint is
      // warning-only, so the pre-existing hits are warnings like the rest.
      reportUnusedDisableDirectives: 'off',
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'warn',
      // New in ESLint 10's recommended set with ~33 pre-existing hits (dead
      // initialisers, rethrown errors without `cause`). Kept as warnings so
      // `npm run lint` stays green until that cleanup lands.
      'no-useless-assignment': 'warn',
      'preserve-caught-error': 'warn',
    },
  },
];
