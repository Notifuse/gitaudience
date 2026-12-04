import { test as base } from '@playwright/test';
import { browserCoverageReport } from './browser-coverage.js';

const outputDir = process.env.E2E_COVERAGE_DIR;

export const test = outputDir
  ? base.extend({
      page: async ({ page, baseURL }, use) => {
        const assetsUrl = new URL('/assets/', baseURL).href;
        await page.coverage.startJSCoverage({ resetOnNavigation: false });
        try {
          await use(page);
        } finally {
          const entries = await page.coverage.stopJSCoverage();
          const appScripts = entries.filter(({ url, source }) => source && url.startsWith(assetsUrl));
          if (appScripts.length > 0) await browserCoverageReport(outputDir).add(appScripts);
        }
      },
    })
  : base;
