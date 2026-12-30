import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    // Array form so the subpath entry is matched before the bare package
    // alias (a string key would also rewrite '@bigbluebam/shared/...').
    alias: [
      {
        find: /^@bigbluebam\/shared\/outbound-url$/,
        replacement: resolve(__dirname, '../../packages/shared/src/outbound-url.ts'),
      },
      {
        find: /^@bigbluebam\/shared$/,
        replacement: resolve(__dirname, '../../packages/shared/src/index.ts'),
      },
    ],
  },
  test: {

    // CI runners sometimes blow through the 5s default on first-test-in-file

    // import cost (drizzle + peer-app-stubs can take multiple seconds).

    testTimeout: 180_000,

    hookTimeout: 180_000,
    globals: true,
    environment: 'node',
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/server.ts'],
    },
  },
});
