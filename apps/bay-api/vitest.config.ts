import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The first test in a file pays the import cost (fastify, drizzle,
    // ioredis, the permissions plugin), which can pass the 5 s and 10 s
    // defaults on a busy machine. Same timeouts as the sibling packages.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    environment: 'node',
  },
});
