import { defineConfig } from '@playwright/test'

/**
 * Component-level DOM tests for the frontend.
 *
 * Deliberately separate from the repo's root `playwright.config.ts`: that one
 * has a `globalSetup` that logs into a RUNNING stack over HTTP, which these
 * tests do not need — they bundle the component and drive it on `about:blank`
 * with no server behind it.
 */
export default defineConfig({
  testDir: '.',
  testMatch: '**/*.dom.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  timeout: 60_000,
  expect: { timeout: 10_000 },
})
