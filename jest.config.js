/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/**/*.test.ts'],
  globalSetup: '<rootDir>/tests/setup/globalSetup.ts',
  globalTeardown: '<rootDir>/tests/setup/globalTeardown.ts',
  setupFiles: ['<rootDir>/tests/setup/env.ts'],
  testTimeout: 60000,
  // Apollo Server 6 and its Express integration ship as ES modules only, which Jest's CommonJS
  // runtime can't load as they are, so Babel (see babel.config.json) converts them like our own files
  transformIgnorePatterns: [
    '[\\\\/]node_modules[\\\\/](?!(@apollo[\\\\/]server|@as-integrations)[\\\\/])'
  ]
};
