import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import { config } from 'dotenv'
import { fileURLToPath } from 'node:url'

// Load environment variables from .env file
config()

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '~~': fileURLToPath(new URL('.', import.meta.url)),
      '~': fileURLToPath(new URL('.', import.meta.url)),
      '@@': fileURLToPath(new URL('.', import.meta.url)),
      '@': fileURLToPath(new URL('.', import.meta.url))
    }
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['test/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
    exclude: ['test/integration/**'],
    fileParallelism: false,
    // Vitest 5 defaults clearMocks to true (4.x: false). vitest-cucumber runs each
    // Gherkin step as a separate test, so the default would wipe mock call history
    // between a When step and the Then step that asserts on it. Specs clear mocks
    // explicitly in their Background steps instead.
    clearMocks: false,
    testTimeout: 60000, // 60 seconds for e2e tests
    hookTimeout: 60000, // 60 seconds for beforeAll/afterAll
    setupFiles: ['./test/setup/h3-globals.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary', 'json', 'html', 'lcov'],
      reportOnFailure: true,
      reportsDirectory: './coverage',
      exclude: [
        'node_modules/**',
        'dist/**',
        '.nuxt/**',
        '.output/**',
        '**/*.d.ts',
        '**/*.config.*',
        '**/mockData/**',
        'test/**',
        'app/pages/**',
        'app/components/**',
        'app/plugins/**',
        'schema/scripts/**',
        'server/scripts/**',
        // server/api/** excluded until route handlers have HTTP-level test
        // coverage via the integration suite (tracked in #430)
        'server/api/**',
      ],
    },
    env: {
      AUTH_SECRET: process.env.AUTH_SECRET || 'test-secret-for-vitest',
      GITHUB_CLIENT_ID: process.env.GITHUB_CLIENT_ID || 'test-client-id',
      GITHUB_CLIENT_SECRET: process.env.GITHUB_CLIENT_SECRET || 'test-client-secret',
    },
  },
})
