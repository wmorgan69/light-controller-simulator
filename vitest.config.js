import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'jsdom',
    include: [
      'tests/**/*.component.test.tsx',
      'tests/building-control/ui/simulator-react-model.test.ts',
      'tests/instrumentation/ui/instrumentation-react-telemetry.test.ts'
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**/frontend/**/*.{ts,tsx}'],
      exclude: ['src/**/frontend/main.tsx', 'src/**/*.types.ts', 'src/**/frontend/types.ts'],
      reporter: ['text', 'json-summary']
    }
  }
});
