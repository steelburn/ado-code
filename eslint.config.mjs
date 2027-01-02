import js from '@eslint/js';
import tseslint from '@typescript-eslint/eslint-plugin';

// Flat config — ESLint 10 dropped eslintrc, so this replaces the old
// .eslintrc.json.
//
// Two real scopes now:
//   src/**/*.ts                      the extension host, shared code and tests
//   src/webview-ui/src/**/*.{ts,tsx} the React sources — tsconfig.json excludes
//                                    them and the old `src/**/*.ts` glob never
//                                    matched .tsx, so they were linted by nothing.
//
// Severities are a ratchet, not a wish list. A rule that still has hits is a
// warning and `npm run lint:ratchet` (scripts/lint-ratchet.js) compares the
// per-rule counts with scripts/lint-baseline.json — the baseline can go down
// freely, never up. The three rules with zero hits left are errors, so a new
// offender fails the gate outright.
//
// No react-hooks rules: @typescript-eslint is the only plugin installed and no
// dependency is added for lint. (The one react-hooks/exhaustive-deps disable
// comment in ConfigurationPage.tsx was removed with this change — it referred
// to a rule that was never loaded.)

/** Unused bindings: `_`-prefixed args and caught errors are the idiom here. */
const UNUSED_VARS_OPTIONS = {
  argsIgnorePattern: '^_',
  caughtErrorsIgnorePattern: '^_',
};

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
      reportUnusedDisableDirectives: 'off',
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['error', UNUSED_VARS_OPTIONS],
      'no-useless-assignment': 'error',
      'preserve-caught-error': 'error',
    },
  },
  {
    // The React sources. Same base rules, but no-unused-vars stays a warning
    // here: the .tsx files carry a dozen pre-existing ones (`onClose` props
    // that are plumbed but unused, dead useState pairs) that the ratchet will
    // burn down. They are not new defects and must not block a commit.
    files: ['src/webview-ui/src/**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
    linterOptions: {
      reportUnusedDisableDirectives: 'off',
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['warn', UNUSED_VARS_OPTIONS],
      'no-useless-assignment': 'error',
      'preserve-caught-error': 'error',
    },
  },
  {
    // Tests: 1000+ `as any` fixtures would dominate the baseline and hide
    // progress in production code. The baseline file records that split.
    files: ['src/test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
];
