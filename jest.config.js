/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/tests'],
  // Tests must never reach the live memory store, whatever the shell has set.
  setupFiles: ['<rootDir>/tests/no-live-credentials.js'],
  testMatch: ['**/*.test.ts'],
  // Run tests sequentially to avoid state pollution from parallel execution
  maxWorkers: 1,
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  transform: {
    '^.+\\.tsx?$': ['ts-jest', {
      useESM: true,
    }],
    // Jest runs CommonJS. Transform the ESM-only dependencies it loads.
    // The built application uses Node's native module loader.
    'node_modules[\\\\/](chokidar|readdirp|uuid|jose)[\\\\/].+\\.js$': ['ts-jest', {
      tsconfig: {
        allowJs: true,
        module: 'commonjs',
        moduleResolution: 'node',
        target: 'ES2022',
        esModuleInterop: true,
        isolatedModules: true,
      },
      diagnostics: false,
    }],
  },
  transformIgnorePatterns: ['node_modules[\\\\/](?!(chokidar|readdirp|uuid|jose)[\\\\/])'],
  extensionsToTreatAsEsm: ['.ts'],
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/cli/**',
    '!src/**/*.d.ts',
  ],
  coverageThreshold: {
    global: {
      branches: 70,
      functions: 70,
      lines: 70,
      statements: 70,
    },
  },
};
