import { defineConfig, devices } from '@playwright/test';

const webPort = process.env.WEB_PORT ?? '48132',
  apiPort = process.env.API_PORT ?? '48152';
const webUrl = 'http://127.0.0.1:' + webPort;
const external = process.env.PLAYWRIGHT_BASE_URL;
export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: 'list',
  use: { baseURL: external ?? webUrl, trace: 'on-first-retry' },
  globalSetup: external ? undefined : './apps/worker/tests/browser-environment.ts',
  webServer: external
    ? undefined
    : {
        command:
          'node node_modules/vite/bin/vite.js preview --strictPort --host 127.0.0.1 --port ' +
          webPort,
        cwd: 'apps/web',
        env: { API_PORT: apiPort, WEB_PORT: webPort },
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
