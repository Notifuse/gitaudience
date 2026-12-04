import { CoverageReport } from 'monocart-coverage-reports';

export function browserCoverageReport(outputDir: string): CoverageReport {
  return new CoverageReport({
    outputDir,
    reports: ['lcovonly'],
    sourceFilter: 'apps/console/src/**/*.{ts,tsx}',
    // Vite emits console paths relative to the app. Use repository-relative paths for Codecov.
    sourcePath: (path) => (path.startsWith('src/') ? `apps/console/${path}` : path),
  });
}

if (import.meta.main) {
  const outputDir = process.env.E2E_COVERAGE_DIR;
  if (!outputDir) throw new Error('E2E_COVERAGE_DIR is required');
  const report = await browserCoverageReport(outputDir).generate();
  if (!report?.files.length) throw new Error('No console coverage collected from Playwright');
}
