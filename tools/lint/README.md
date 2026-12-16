# ESLint, kept apart

**To do: move this back into the main package as soon as typescript-eslint supports TypeScript 7.**

The API is on TypeScript 7, the native rewrite. TypeScript 7.0 has no JavaScript API for other tools to call: its main package only reports its version. typescript-eslint's type-aware rules, such as `no-floating-promises` (a money change started but never awaited), read types through that API, so typescript-eslint 8 only supports TypeScript up to 6.0. Its experimental TypeScript 7 backend needs nightly 7.1 builds and still asks for TypeScript 6 as well.

So ESLint and its own copy of TypeScript 6 live here, and only `npm run lint` uses them. The API's build, `npm run typecheck` and production all use TypeScript 7 from the main package.

- `npm run lint:install` (from the repo root) installs these packages. CI does the same.
- `eslint.config.mjs` at the root loads the ESLint packages from here.

## When typescript-eslint supports TypeScript 7

Check the `typescript` range in `typescript-eslint`'s peer dependencies (`npm view typescript-eslint peerDependencies`). Once it includes the TypeScript 7 the API uses:

1. Add `@eslint/js`, `eslint`, `globals` and `typescript-eslint` to the root `devDependencies`, at the versions here, without the TypeScript 6 copy.
2. In `eslint.config.mjs`, import them directly instead of through `createRequire`, and drop `tools/**` from the ignores.
3. Set the root `lint` script back to `eslint .`, and remove `lint:install`.
4. Remove the second `npm ci` and the extra `cache-dependency-path` line from `.github/workflows/ci.yml`.
5. Remove `tools` from `exclude` in `tsconfig.json` and `tsconfig.build.json`, then delete this folder.
