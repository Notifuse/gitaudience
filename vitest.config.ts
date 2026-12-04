import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

// Workspace packages expose their TypeScript sources under the "gitaudience-source"
// export condition; tests run against the sources, never against dist/.
const conditions = ['gitaudience-source', 'module', 'node', 'development|production'];

// .claude/ holds local git worktrees of other branches: never part of this checkout's tests.
const exclude = ['**/node_modules/**', '**/dist/**', 'test/arch/fixtures/**', '.claude/**'];

/**
 * The perf tests run one file at a time, in the order of their names (make perf): the files that only read come
 * first, those that write (sync, starred lists, enrichments) after, on the same restored base. test/perf/run.sh
 * also runs them one file per vitest run, in that order: a project does not always keep its own sequencer.
 */
class ByName extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId));
  }
}

export default defineConfig({
  resolve: {
    conditions,
    alias: { '@test': fileURLToPath(new URL('./test', import.meta.url)) },
  },
  ssr: { resolve: { conditions } },
  environments: {
    ssr: { resolve: { conditions } },
    // Global setup files run in this environment.
    __vitest__: { resolve: { conditions } },
  },
  test: {
    coverage: {
      provider: 'v8',
      include: ['apps/{api,console}/src/**/*.{ts,tsx}', 'packages/{db,shared}/src/**/*.ts'],
      exclude: ['**/*.test.*', '**/*.spec.*', '**/*.d.ts', '**/locales/**'],
      reporter: ['text-summary', 'lcovonly'],
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['**/*.test.ts', '**/*.test.tsx'],
          exclude: [...exclude, '**/*.int.test.ts', '**/*.arch.test.ts', '**/*.perf.test.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'int',
          // Bound concurrent database workloads to the capacity of the shared Docker Postgres.
          maxWorkers: 4,
          include: ['**/*.int.test.ts'],
          exclude: [...exclude, '**/*.perf.test.ts'],
          globalSetup: ['test/support/postgres/global-setup.ts'],
          testTimeout: 60_000,
          hookTimeout: 120_000,
        },
      },
      {
        extends: true,
        test: {
          // make perf only (test/perf/run.sh): the CI set of 100,000 people in its own container.
          name: 'perf',
          include: ['test/perf/**/*.perf.test.ts'],
          exclude,
          fileParallelism: false,
          sequence: { sequencer: ByName },
          testTimeout: 3_600_000,
          hookTimeout: 1_800_000,
        },
      },
      {
        extends: true,
        test: {
          name: 'arch',
          include: ['**/*.arch.test.ts'],
          exclude,
          testTimeout: 60_000,
        },
      },
    ],
  },
});
