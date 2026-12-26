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
  maxWorkers: Math.min(6, Math.max(2, require('os').availableParallelism() - 1)),
  workerIdleMemoryLimit: '512MB',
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
