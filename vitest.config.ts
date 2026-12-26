import { defineConfig } from 'vitest/config';

// Tests get their own database: they leave unfinished rounds behind, which the game server running
// in Docker would otherwise try to recover. The global setup DROPS and recreates it on every run,
// so this is fixed on purpose and ignores a DATABASE_URL from outside.
process.env.DATABASE_URL = 'postgres://wallet:wallet@localhost:5432/wallet_test';

// For the SQS client. Overrides any real AWS credentials in your shell.
process.env.AWS_REGION = process.env.AWS_ACCESS_KEY_ID = process.env.AWS_SECRET_ACCESS_KEY = 'local';

export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'services/*/src/**/*.test.ts', 'scripts/*.test.ts'],
    globalSetup: ['scripts/test-setup.ts'],
  },
});
