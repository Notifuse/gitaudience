// Dependency rules of fiche 01 (docs/architecture/01-modules.md) and model §2.6 (v17).
// Shared by .dependency-cruiser.mjs and the architecture tests (T01.1, T01.2).

/** Write files each NestJS module of apps/api/src may import (fiche 01, "Propriété des écritures"). */
export const writeOwnership = {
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
};

const WRITE = '^packages/db/src/[^/]+/write\\.ts$';
const TEST_FILE = '\\.test\\.tsx?$';
/** The step of migrate that calls recomputeEmployerKeys (model §2.6: `migrate` imports lifecycle for it only). */
const MIGRATE_EMPLOYER_KEYS = '^packages/db/src/migrator/employer-keys\\.ts$';

function writeRules() {
  const modules = Object.keys(writeOwnership);
  const rules = modules.map((module) => {
    const allowed = writeOwnership[module];
    return {
      name: `write-ownership-${module}`,
      comment:
        allowed.length === 0
          ? `apps/api/src/${module} imports no write.ts of packages/db (fiche 01).`
          : `apps/api/src/${module} imports only these write.ts of packages/db: ${allowed.join(', ')} (fiche 01).`,
      severity: 'error',
      from: { path: `^apps/api/src/${module}/`, pathNot: TEST_FILE },
      to:
        allowed.length === 0
          ? { path: WRITE }
          : { path: WRITE, pathNot: `^packages/db/src/(${allowed.join('|')})/write\\.ts$` },
    };
  });
  rules.push({
    name: 'db-writes-only-from-writes',
    comment:
      'Inside packages/db, only a write.ts imports a write.ts: an index.ts or a read.ts that re-exports a write would bypass the ownership table (fiche 01).',
    severity: 'error',
    from: { path: '^packages/db/src/', pathNot: ['/write\\.ts$', TEST_FILE, MIGRATE_EMPLOYER_KEYS] },
    to: { path: WRITE },
  });
  rules.push({
    name: 'migrate-writes-lifecycle-only',
    comment:
      'migrate imports one write.ts only: lifecycle, for recomputeEmployerKeys (model §2.6, §4.6, #81), from migrator/employer-keys.ts.',
    severity: 'error',
    from: { path: MIGRATE_EMPLOYER_KEYS },
    to: { path: WRITE, pathNot: '^packages/db/src/lifecycle/write\\.ts$' },
  });
  rules.push({
    name: 'write-ownership-other',
    comment: 'Only the business modules of the ownership table import a write.ts of packages/db (fiche 01).',
    severity: 'error',
    from: { path: '^apps/', pathNot: [`^apps/api/src/(${modules.join('|')})/`, TEST_FILE] },
    to: { path: WRITE },
  });
  return rules;
}

const FIXTURES_WRITE = '^packages/db/src/fixtures/write\\.ts$';
const SEED_OR_DEMO = '^apps/api/src/(entrypoints/seed\\.ts|demo/)';

function fixturesRules() {
  return [
    {
      name: 'fixtures-depends-on-shared-and-db',
      comment:
        'packages/fixtures imports packages/shared and packages/db only: neither apps/, test/, drizzle-orm nor pg (fiche 23, T23.9).',
      severity: 'error',
      from: { path: '^packages/fixtures/', pathNot: TEST_FILE },
      to: { pathNot: '^packages/(fixtures|shared|db)/', dependencyTypesNot: ['core'] },
    },
    {
      name: 'fixtures-db-through-read-and-write',
      comment:
        'packages/fixtures reaches packages/db through its read.ts and write.ts only, never its schema: no SQL of its own (T23.9, review G4).',
      severity: 'error',
      from: { path: '^packages/fixtures/', pathNot: TEST_FILE },
      to: {
        path: '^packages/db/',
        pathNot: ['^packages/db/src/[^/]+/(read|write)\\.ts$', '^packages/db/src/index\\.ts$'],
      },
    },
    {
      name: 'fixtures-db-index-types-only',
      comment:
        'packages/fixtures imports types only from the index of packages/db (Executor), which exports the schema and createDb (T23.9, review G4).',
      severity: 'error',
      from: { path: '^packages/fixtures/', pathNot: TEST_FILE },
      to: { path: '^packages/db/src/index\\.ts$', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'fixtures-write-only-from-fixtures',
      comment: 'packages/db/src/fixtures/write.ts is imported by packages/fixtures only (fiche 23, T23.9).',
      severity: 'error',
      from: { pathNot: '^packages/fixtures/' },
      to: { path: FIXTURES_WRITE },
    },
    {
      name: 'fixtures-only-from-seed-and-demo',
      comment:
        'In apps/, only the seed sub-command and DemoModule import packages/fixtures; the console never (T23.9).',
      severity: 'error',
      from: { path: '^apps/', pathNot: [SEED_OR_DEMO, TEST_FILE] },
      to: { path: '^packages/fixtures/' },
    },
  ];
}

export function archRules() {
  return [
    {
      name: 'console-not-to-db',
      comment: 'The console never imports packages/db (fiche 01, T01.1).',
      severity: 'error',
      from: { path: '^apps/console/' },
      to: { path: '^packages/db/' },
    },
    {
      name: 'console-not-to-api',
      comment: 'The console talks to the api over HTTP only.',
      severity: 'error',
      from: { path: '^apps/console/' },
      to: { path: '^apps/api/' },
    },
    {
      name: 'prod-not-to-test',
      comment: 'Production code under apps/ and packages/ never imports test/ (fiche 01, fiche 26, T01.11).',
      severity: 'error',
      from: { path: '^(apps|packages)/', pathNot: TEST_FILE },
      to: { path: '^test/' },
    },
    {
      name: 'check-client-only-in-projects',
      comment:
        'Only ProjectsModule imports CheckClient; other modules read entitlement via EntitlementService (model §2.6, fiche 01, T01.11).',
      severity: 'error',
      from: { path: '^(apps|packages)/', pathNot: ['^apps/api/src/projects/', TEST_FILE] },
      to: { path: '^apps/api/src/projects/check-client\\.ts$' },
    },
    {
      name: 'shared-depends-on-nothing',
      comment: 'packages/shared depends on nothing but zod (fiche 01).',
      severity: 'error',
      from: { path: '^packages/shared/' },
      to: {
        path: '^(apps|packages)/|node_modules/',
        pathNot: ['^packages/shared/', '/zod/'],
      },
    },
    {
      name: 'db-without-nest',
      comment: 'packages/db does not know NestJS nor the apps (fiche 01).',
      severity: 'error',
      from: { path: '^packages/db/' },
      to: { path: '^apps/|node_modules/@nestjs/' },
    },
    ...writeRules(),
    ...fixturesRules(),
    {
      name: 'no-circular',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
    {
      name: 'not-to-unresolvable',
      severity: 'error',
      from: {},
      to: { couldNotResolve: true },
    },
  ];
}

export const cruiseOptions = {
  doNotFollow: { path: 'node_modules' },
  exclude: { path: '(^|/)(dist|\\.turbo|coverage)/' },
  tsPreCompilationDeps: true,
  parser: 'swc',
  enhancedResolveOptions: {
    exportsFields: ['exports'],
    conditionNames: ['gitaudience-source', 'import', 'require', 'node', 'default'],
  },
};
