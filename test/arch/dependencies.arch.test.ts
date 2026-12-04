import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cruise, type IReporterOutput } from 'dependency-cruiser';
import extractTSConfig from 'dependency-cruiser/config-utl/extract-ts-config';
import { describe, expect, it } from 'vitest';
import { archRules, cruiseOptions, writeOwnership } from '../../scripts/arch-rules.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

interface Violation {
  rule: string;
  from: string;
  to: string;
}

async function violations(baseDir: string, paths: string[]): Promise<Violation[]> {
  const result: IReporterOutput = await cruise(paths, {
    ...cruiseOptions,
    baseDir,
    validate: true,
    ruleSet: { forbidden: archRules() },
  });
  if (typeof result.output === 'string') throw new Error('unexpected string output');
  return result.output.summary.violations
    .map((violation) => ({ rule: violation.rule.name, from: violation.from, to: violation.to }))
    .sort((a, b) => `${a.rule}${a.from}`.localeCompare(`${b.rule}${b.from}`));
}

/** The command of `make test-arch` (Makefile), run in `cwd`: its exit code and its output. */
async function depcruise(cwd: string, paths: string[]): Promise<{ code: number; output: string }> {
  const bin = `${repoRoot}node_modules/.bin/depcruise`;
  try {
    const { stdout, stderr } = await promisify(execFile)(
      bin,
      [...paths, '--config', `${repoRoot}.dependency-cruiser.mjs`],
      {
        cwd,
      },
    );
    return { code: 0, output: `${stdout}${stderr}` };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string }; // execFile rejects with these on exit ≠ 0
    return { code: failed.code ?? -1, output: `${failed.stdout ?? ''}${failed.stderr ?? ''}` };
  }
}

describe('dependency rules (dependency-cruiser)', () => {
  it('T01.8 guard of make test-arch: run as make test-arch runs it, dependency-cruiser sees the violations of TypeScript and TSX files', async () => {
    const { code, output } = await depcruise(`${fixtures}guard/`, ['apps', 'packages']);
    expect(code, output).not.toBe(0);
    expect(output).toContain('error console-not-to-db: apps/console/src/Page.tsx → packages/db/src/index.ts');
    expect(output).toContain(
      'error write-ownership-people: apps/api/src/people/forbidden.ts → packages/db/src/github/write.ts',
    );
    expect(output).toContain('x 2 dependency violations (2 errors, 0 warnings). 4 modules, 3 dependencies cruised.');
  });

  it('T01.1 fails when the console imports packages/db', async () => {
    const found = await violations(fixtures, ['apps/console', 'packages']);
    expect(found).toEqual([
      { rule: 'console-not-to-db', from: 'apps/console/src/page.ts', to: 'packages/db/src/index.ts' },
    ]);
  });

  it('T01.2 fails when apps/api/src/X imports a packages/db/src/Y/write outside the ownership table', async () => {
    const found = await violations(fixtures, ['apps/api', 'packages']);
    expect(found).toEqual([
      {
        rule: 'write-ownership-export',
        from: 'apps/api/src/export/forbidden.ts',
        to: 'packages/db/src/reports/write.ts',
      },
      {
        rule: 'write-ownership-other',
        from: 'apps/api/src/infra/forbidden.ts',
        to: 'packages/db/src/auth/write.ts',
      },
      {
        rule: 'write-ownership-people',
        from: 'apps/api/src/people/forbidden.ts',
        to: 'packages/db/src/github/write.ts',
      },
    ]);
  });

  it('T01.2 fails when a file of packages/db other than a write.ts imports a write.ts (re-export around the ownership table)', async () => {
    const found = await violations(`${fixtures}reexport/`, ['packages']);
    expect(found).toEqual([
      {
        rule: 'db-writes-only-from-writes',
        from: 'packages/db/src/migrator/other.ts',
        to: 'packages/db/src/lifecycle/write.ts',
      },
      {
        rule: 'db-writes-only-from-writes',
        from: 'packages/db/src/people/read.ts',
        to: 'packages/db/src/people/write.ts',
      },
      {
        rule: 'migrate-writes-lifecycle-only',
        from: 'packages/db/src/migrator/employer-keys.ts',
        to: 'packages/db/src/people/write.ts',
      },
    ]);
  });

  it('T01.2 imports by package name, by the @test alias and type-only imports resolve to the sources the rules match', async () => {
    const tsConfigPath = `${repoRoot}test/tsconfig.json`;
    const result: IReporterOutput = await cruise(
      ['apps/api/src/app.module.ts', 'apps/api/src/infra/jobs/jobs.int.test.ts'],
      { ...cruiseOptions, baseDir: repoRoot, tsConfig: { fileName: tsConfigPath } },
      {},
      { tsConfig: extractTSConfig(tsConfigPath) },
    );
    const output = result.output;
    if (typeof output === 'string') throw new Error('unexpected string output');
    const resolved = (source: string) =>
      output.modules.find((module) => module.source === source)?.dependencies.map((dep) => dep.resolved) ?? [];
    // app.module.ts: `import type { ApiEnv, WorkerEnv } from '@gitaudience/shared'`.
    expect(resolved('apps/api/src/app.module.ts')).toContain('packages/shared/src/index.ts');
    expect(resolved('apps/api/src/infra/jobs/jobs.int.test.ts')).toEqual(
      expect.arrayContaining(['packages/db/src/migrator/index.ts', 'test/support/jobs.ts']),
    );
  });

  it('T01.11 fails when production code imports test/ or imports CheckClient outside ProjectsModule', async () => {
    const found = await violations(`${fixtures}check-isolation/`, ['apps', 'test']);
    expect(found).toEqual([
      {
        rule: 'check-client-only-in-projects',
        from: 'apps/api/src/export/forbidden-check-client.ts',
        to: 'apps/api/src/projects/check-client.ts',
      },
      {
        rule: 'prod-not-to-test',
        from: 'apps/api/src/projects/forbidden-test-import.ts',
        to: 'test/fake-check/server.ts',
      },
    ]);
  });

  it('T01.2 the ownership table is the one of fiche 01 (v17)', () => {
    expect(writeOwnership).toEqual({
      auth: ['auth'],
      projects: ['projects', 'catalog'],
      instance: ['instance'],
      config: ['config'],
      github: ['github', 'catalog', 'alerts'],
      sync: ['sync', 'catalog', 'runs', 'lifecycle', 'alerts', 'projects'],
      people: ['people', 'lifecycle', 'runs'],
      enrichment: ['enrichment', 'lifecycle', 'runs'],
      companies: ['companies'],
      reports: ['reports'],
      export: [],
      demo: [],
    });
  });
});
