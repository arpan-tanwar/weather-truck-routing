import { defineConfig, devices } from '@playwright/test'

/**
 * End-to-end tests run against the real local stack: Django (with the real
 * OSRM / Open-Meteo / Photon services) and the Vite dev server.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 120_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://127.0.0.1:5173',
    trace: 'retain-on-failure',
    viewport: { width: 1440, height: 900 },
    launchOptions: { args: ['--use-gl=angle', '--ignore-gpu-blocklist'] },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
  ],
  webServer: [
    {
      command: 'uv run python manage.py runserver 127.0.0.1:8000 --noreload',
      cwd: '../backend',
      url: 'http://127.0.0.1:8000/api/health',
      env: { DJANGO_DEBUG: '1', THROTTLE_PLAN: '200/min' },
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
    {
      command: 'npm run dev -- --host 127.0.0.1 --port 5173 --strictPort',
      url: 'http://127.0.0.1:5173',
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
  ],
})
