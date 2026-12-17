import { defineConfig } from '@playwright/test';
import refundsConfig from './playwright.refunds.config.mjs';

export default defineConfig({
  ...refundsConfig,
  testMatch: 'shipment-reconciliation.spec.mjs',
  outputDir: '.playwright-output/shipment-reconciliation',
  webServer: {
    ...refundsConfig.webServer,
    env: {
      ...refundsConfig.webServer.env,
      CASAIO_PLAYWRIGHT_DIST_DIR: process.env.CASAIO_PLAYWRIGHT_DIST_DIR || '.next/shipment-playwright',
      SHIPROCKET_RATE_LOOKUPS_ENABLED: 'false',
      SHIPROCKET_OPERATIONS_ENABLED: 'false',
      RAZORPAY_LIVE_PAYMENTS_ENABLED: 'false',
      RAZORPAY_MODE: 'test',
    },
  },
});
