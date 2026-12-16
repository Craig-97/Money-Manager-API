import { createRequire } from 'node:module';

/*
 * ESLint and its packages live in tools/lint (npm run lint:install), not in this package. The API
 * is on TypeScript 7, which has no JavaScript API yet, and typescript-eslint's type-aware rules
 * need one, so tools/lint has its own TypeScript 6 copy for the linter alone. Move these back here
 * as soon as typescript-eslint supports TypeScript 7: see tools/lint/README.md.
 */
const require = createRequire(new URL('./tools/lint/package.json', import.meta.url));
const js = require('@eslint/js');
const globals = require('globals');
const tseslint = require('typescript-eslint');

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'coverage/**', 'tools/**', '**/*.js', '**/*.mjs'] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    files: ['**/*.ts'],
    languageOptions: {
      globals: { ...globals.node },
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname
      }
    },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    rules: {
      // A forgotten await on a money change goes unnoticed, so these two are errors
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      // Mongoose documents, GraphQL arguments and Jest mocks are loosely typed here, so the
      // no-unsafe-* family reports hundreds of lines that aren't mistakes
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/restrict-template-expressions': 'off',
      // Stylistic: an async function with no await, and casts that don't change the type
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }
      ]
    }
  },
  {
    // Tests reach into loosely typed GraphQL responses, and jest.mock factories have to require()
    // what they mock, as they run before the file's imports
    files: ['tests/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-require-imports': 'off'
    }
  }
);
