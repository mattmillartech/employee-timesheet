/* ESLint config for the Vite + React + TypeScript frontend. Lints `src` only
 * (see the `lint` script). Type-aware rules are intentionally omitted so lint
 * stays fast and doesn't require a tsconfig project graph — `npm run typecheck`
 * (tsc --noEmit) is the type gate. */
import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import tseslint from 'typescript-eslint';

export default defineConfig(
  { ignores: ['dist', 'node_modules'] },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: { globals: globals.browser },
    plugins: { 'react-hooks': reactHooks, 'react-refresh': reactRefresh },
    rules: {
      // The two classic hooks rules. The plugin's `recommended` set now also
      // holds the React Compiler rules, and this app doesn't use the compiler.
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      // Project rule: zero `any`. tsc already forbids implicit any; this catches
      // explicit ones too.
      '@typescript-eslint/no-explicit-any': 'error',
      // Honor the `_`-prefix convention for intentionally-unused bindings
      // (e.g. positional params kept for signature/documentation).
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
    },
  },
);
