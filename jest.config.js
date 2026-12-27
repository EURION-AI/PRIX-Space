module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/src/**/*.test.ts'],
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/**/*.test.ts',
    '!src/eval/**'
  ],
  coverageDirectory: 'coverage',
  cache: true,
  cacheDirectory: '<rootDir>/.jest-cache',
  maxWorkers: Math.min(12, Math.max(2, Math.floor(require('os').availableParallelism() * 0.75))),
  workerIdleMemoryLimit: '512MB',
  coverageProvider: 'v8',
  clearMocks: true,
  testTimeout: 10000,
  roots: ['<rootDir>/src'],
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        tsconfig: 'tsconfig.test.json',
        diagnostics: false
      }
    ]
  }
}
