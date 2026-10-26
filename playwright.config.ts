import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  globalSetup: './tests/global-setup.ts',
  timeout: 30000,
  retries: 0,
  workers: 5,
  fullyParallel: true,
  reporter: 'list',
  use: {
    trace: 'on-first-retry',
  },
  projects: [
    // The macOS pasteboard is one per machine, so tests that read or write it take turns.
    { name: 'clipboard', grep: /@clipboard/, workers: 1 },
    { name: 'main', grepInvert: /@clipboard/ },
  ],
});
