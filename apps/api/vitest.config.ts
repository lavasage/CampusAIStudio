import './src/environment.js';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The HTTP suites share their listener when a single test port is requested.
  test: { fileParallelism: !process.env.CAIS_TEST_API_PORT },
});
