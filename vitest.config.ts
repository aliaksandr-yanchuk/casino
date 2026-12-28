import { defineConfig } from 'vitest/config';

// Tests get their own database: they leave unfinished rounds behind, which the game server running
// in Docker would otherwise try to recover. The global setup DROPS and recreates it on every run,
// so this is fixed on purpose and ignores a DATABASE_URL from outside.
// DATABASE_URL is the owner, for what the tests do themselves. The services under test use their own logins,
// so that a missing permission makes a test fail.
process.env.DATABASE_URL = 'postgres://wallet:wallet@localhost:5432/wallet_test';
process.env.WALLET_DATABASE_URL = 'postgres://wallet_app:wallet_app@localhost:5432/wallet_test';
process.env.GAME_DATABASE_URL = 'postgres://game_app:game_app@localhost:5432/wallet_test';
process.env.REPORTING_DATABASE_URL = 'postgres://reporting_app:reporting_app@localhost:5432/wallet_test';

// For the SQS client. Overrides any real AWS credentials in your shell.
process.env.AWS_REGION = process.env.AWS_ACCESS_KEY_ID = process.env.AWS_SECRET_ACCESS_KEY = 'local';

export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'services/*/src/**/*.test.ts', 'scripts/*.test.ts'],
    globalSetup: ['scripts/test-setup.ts'],
  },
});
