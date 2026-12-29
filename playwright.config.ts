import { defineConfig, devices } from '@playwright/test';

const webPort = process.env.WEB_PORT ?? '48132',
  apiPort = process.env.API_PORT ?? '48152';
const webUrl = 'http://127.0.0.1:' + webPort;
const external = process.env.PLAYWRIGHT_BASE_URL;
// The browser fixtures use demo login. Keep this web build out of dist and
// never require enabling demo accounts for a normal build or external target.
const vite = 'node node_modules/vite/bin/vite.js';
const fixtureDir = 'node_modules/.cache/cas-e2e';
export default defineConfig({
  testDir: './tests/e2e',
  // Local cases share one seeded student, budget, generation queue and
  // object store. The outstanding operations fixture already occupies one
  // student slot. Keep the suite sequential, including on CI. Individual
  // concurrency scenarios still open multiple sessions and race real writes.
  fullyParallel: Boolean(external),
  workers: external ? undefined : 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: 'list',
  use: { baseURL: external ?? webUrl, trace: 'on-first-retry' },
  globalSetup: external ? undefined : './apps/worker/tests/browser-environment.ts',
  webServer: external
    ? undefined
    : {
        command: `${vite} build --outDir ${fixtureDir} && ${vite} preview --outDir ${fixtureDir} --strictPort --host 127.0.0.1 --port ${webPort}`,
        cwd: 'apps/web',
        env: { API_PORT: apiPort, WEB_PORT: webPort, VITE_CAS_DEMO: '1' },
        url: webUrl,
      },
  projects: [
    {
      name: 'chromium-desktop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
    {
      name: 'chromium-mobile-student',
      testIgnore: '**/workflow.spec.ts',
      use: { ...devices['Desktop Chrome'], viewport: { width: 390, height: 844 } },
    },
  ],
});
