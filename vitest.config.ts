import { resolve } from 'path';
import { defineConfig } from 'vitest/config';

// Vitest configuration for unit/integration tests across all three processes.
// Aliases mirror electron.vite.config.ts and tsconfig.json so tests import the
// same modules the app builds.
export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared'),
      '@': resolve(__dirname, 'src/renderer/src')
    }
  },
  test: {
    // `node` suits main-process and pure-logic tests. Rendering React components
    // additionally needs `jsdom` plus @testing-library/react; install those and add
    // `environmentMatchGlobs` here so only component specs pay the jsdom cost.
    environment: 'node',
    // `.tsx` is included so renderer specs are actually discovered — with a
    // `.test.ts`-only glob a component spec silently never runs.
    include: ['src/**/*.test.{ts,tsx}'],
    globals: false,
    clearMocks: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      // Cover every process, not just main, so renderer gaps stay visible.
      include: ['src/**/*.{ts,tsx}'],
      exclude: [
        'src/**/*.test.{ts,tsx}',
        'src/**/*.d.ts',
        // Process entry points: side-effectful bootstrap, not unit-testable.
        'src/main/index.ts',
        'src/main/test-chat.ts',
        'src/renderer/src/main.tsx'
      ]
    }
  }
});
