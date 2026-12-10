import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    env: {
      NODE_ENV: 'test',
      STRIPE_WEBHOOK_SECRET: 'whsec_test_secret',
      REDIS_URL: '',
      // Most tests fire hundreds of requests; tests/security.test.ts turns limits on itself.
      RATE_LIMIT_ENABLED: 'false',
      DATABASE_URL:
        process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/wallet_test',
    },
    globalSetup: ['./tests/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
