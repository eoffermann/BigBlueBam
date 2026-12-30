import { defineConfig } from 'tsup';

export default defineConfig({
  // outbound-url is Node-only (node:dns, undici) and ships as its own
  // subpath export so browser bundles that import the main entry never
  // pull it in. internal-addresses (the boot check) is Node-only for the
  // same reason.
  entry: ['src/index.ts', 'src/outbound-url.ts', 'src/internal-addresses.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  splitting: false,
  sourcemap: true,
});
