import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // The first test in a file loads the route module graph (drizzle,
    // fastify, @bigbluebam/* packages), which can pass 5s on a cold cache.
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
