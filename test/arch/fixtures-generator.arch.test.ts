import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import { cruise, type IReporterOutput } from 'dependency-cruiser';
import { describe, expect, it } from 'vitest';
import { archRules, cruiseOptions } from '../../scripts/arch-rules.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/t23/', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

async function violations(baseDir: string, paths: string[]) {
  const result: IReporterOutput = await cruise(paths, {
    ...cruiseOptions,
    baseDir,
    validate: true,
    ruleSet: { forbidden: archRules() },
  });
  if (typeof result.output === 'string') throw new Error('unexpected string output');
  return result.output.summary.violations
    .filter((violation) => violation.rule.name.startsWith('fixtures-'))
    .map((violation) => `${violation.rule.name}: ${violation.from} → ${violation.to}`)
    .sort();
}

/** Every TypeScript file of the repository, tests included (node_modules and builds apart). */
async function everySource(dir: string, found: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.turbo', '.git', '.perf', 'coverage'].includes(entry.name)) continue;
    const path = join(dir, entry.name);
    // `.claude/worktrees` holds the git worktrees of agents (ignored by git): copies of the repository, not its code.
    if (relative(repoRoot, path) === join('.claude', 'worktrees')) continue;
    if (entry.isDirectory()) await everySource(path, found);
    else if (/\.(?:ts|tsx|mts|cts)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) found.push(path);
  }
  return found;
}

interface ModuleUse {
  module: string;
  /** The names imported or re-exported (their original names). */
  names: string[];
  /** The whole module: `import * as`, `import()`, `export * from`. */
  whole: boolean;
  form: string;
}

/** A node of the syntax tree as the walk reads it (the parser types its nodes; the walk needs only these keys). */
interface AstNode {
  type: string;
  [key: string]: unknown;
}

function isNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string'; // a node of the parser
}

function nameOf(node: unknown): string | null {
  if (!isNode(node)) return null;
  if (node.type === 'Identifier' && typeof node.name === 'string') return node.name;
  if (node.type === 'StringLiteral' && typeof node.value === 'string') return node.value;
  return null;
}

/**
 * The imports and the calls of a file, read by a parser of TypeScript (`@babel/parser`; the compiler of the
 * repository, TypeScript 7, has no JavaScript API), T23.9: static imports (named, default, namespace),
 * re-exports, dynamic imports and `require`; each call with the name of the function it is written in.
 */
function moduleUses(
  path: string,
  text: string,
): { imports: ModuleUse[]; calls: { callee: string; inside: string | null }[] } {
  const program = parse(text, {
    sourceType: 'module',
    plugins: path.endsWith('x') ? ['typescript', 'jsx', 'decorators-legacy'] : ['typescript', 'decorators-legacy'],
  });
  const imports: ModuleUse[] = [];
  const calls: { callee: string; inside: string | null }[] = [];
  const visit = (node: AstNode, inside: string | null): void => {
    let within = inside;
    if (
      (node.type === 'FunctionDeclaration' || node.type === 'ClassMethod' || node.type === 'ObjectMethod') &&
      node.id !== null
    ) {
      within = nameOf(node.id) ?? nameOf(node.key) ?? within;
    }
    if (node.type === 'VariableDeclarator' && isNode(node.init) && /Function/.test(node.init.type)) {
      within = nameOf(node.id) ?? within;
    }
    const source = nameOf(node.source);
    if (node.type === 'ImportDeclaration' && source !== null) {
      const specifiers = Array.isArray(node.specifiers) ? node.specifiers.filter(isNode) : [];
      const whole = specifiers.some((item) => item.type === 'ImportNamespaceSpecifier');
      const names = specifiers.flatMap((item) =>
        item.type === 'ImportSpecifier'
          ? [nameOf(item.imported) ?? '']
          : item.type === 'ImportDefaultSpecifier'
            ? ['default']
            : [],
      );
      imports.push({ module: source, names, whole, form: whole ? 'namespace' : 'named' });
    } else if (node.type === 'ExportNamedDeclaration' && source !== null) {
      const specifiers = Array.isArray(node.specifiers) ? node.specifiers.filter(isNode) : [];
      const whole = specifiers.some((item) => item.type === 'ExportNamespaceSpecifier');
      imports.push({
        module: source,
        names: specifiers.map((item) => nameOf(item.local) ?? ''),
        whole,
        form: 're-export',
      });
    } else if (node.type === 'ExportAllDeclaration' && source !== null) {
      imports.push({ module: source, names: [], whole: true, form: 'export *' });
    } else if (node.type === 'ImportExpression' && nameOf(node.source) !== null) {
      imports.push({ module: nameOf(node.source) ?? '', names: [], whole: true, form: 'dynamic' });
    } else if (node.type === 'CallExpression') {
      const [first] = Array.isArray(node.arguments) ? node.arguments : [];
      const callee = isNode(node.callee) ? node.callee : null;
      if (callee?.type === 'Import' && nameOf(first) !== null)
        imports.push({ module: nameOf(first) ?? '', names: [], whole: true, form: 'dynamic' });
      if (callee !== null && nameOf(callee) === 'require' && nameOf(first) !== null)
        imports.push({ module: nameOf(first) ?? '', names: [], whole: true, form: 'require' });
      const called =
        callee === null ? null : callee.type === 'MemberExpression' ? nameOf(callee.property) : nameOf(callee);
      if (called !== null) calls.push({ callee: called, inside: within });
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'leadingComments' || key === 'trailingComments')
        continue;
      if (Array.isArray(value)) for (const item of value) if (isNode(item)) visit(item, within);
      if (isNode(value)) visit(value, within);
    }
  };
  visit(program.program as unknown as AstNode, null); // the root of the tree, walked by its keys
  return { imports, calls };
}

async function productionSources(dir: string, found: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.turbo', 'migrations', 'data'].includes(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await productionSources(path, found);
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) found.push(path);
  }
  return found;
}

describe('rules of the fictitious data generator (T23.9)', () => {
  it('T23.9 packages/fixtures imports only packages/shared and packages/db (its read.ts and write.ts, types of its index); fixtures/write.ts only by packages/fixtures; in apps/, only seed and DemoModule import packages/fixtures, the console never', async () => {
    expect(await violations(fixtures, ['apps', 'packages', 'test'])).toEqual([
      'fixtures-db-index-types-only: packages/fixtures/src/forbidden-db.ts → packages/db/src/index.ts',
      'fixtures-db-through-read-and-write: packages/fixtures/src/forbidden-db.ts → packages/db/src/schema/index.ts',
      expect.stringMatching(
        /^fixtures-depends-on-shared-and-db: packages\/fixtures\/src\/forbidden\.ts → .*node_modules\/.*drizzle-orm/,
      ),
      expect.stringMatching(
        /^fixtures-depends-on-shared-and-db: packages\/fixtures\/src\/forbidden\.ts → .*node_modules\/.*pg\//,
      ),
      'fixtures-depends-on-shared-and-db: packages/fixtures/src/forbidden.ts → apps/api/src/entrypoints/seed.ts',
      'fixtures-depends-on-shared-and-db: packages/fixtures/src/forbidden.ts → test/support/helper.ts',
      'fixtures-only-from-seed-and-demo: apps/api/src/people/uses-fixtures.ts → packages/fixtures/src/allowed.ts',
      'fixtures-only-from-seed-and-demo: apps/console/src/page.ts → packages/fixtures/src/allowed.ts',
      'fixtures-write-only-from-fixtures: packages/db/src/sync/write.ts → packages/db/src/fixtures/write.ts',
    ]);
  });

  it('T23.9 the code of the repository follows these rules', async () => {
    expect(await violations(repoRoot, ['apps', 'packages'])).toEqual([]);
  });

  it('T23.9 reviewPayload is defined in packages/shared only, and imported from @gitaudience/shared only', async () => {
    const defined: string[] = [];
    const importedElsewhere: string[] = [];
    for (const file of [
      ...(await productionSources(join(repoRoot, 'apps'))),
      ...(await productionSources(join(repoRoot, 'packages'))),
    ]) {
      const text = await readFile(file, 'utf8');
      const path = relative(repoRoot, file);
      if (/\b(function|const|let|var|class)\s+reviewPayload\b/.test(text) && !path.startsWith('packages/shared/')) {
        defined.push(path);
      }
      for (const match of text.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*'([^']+)'/g)) {
        if (/\breviewPayload\b/.test(match[1] ?? '') && match[2] !== '@gitaudience/shared')
          importedElsewhere.push(path);
      }
    }
    expect({ defined, importedElsewhere }).toEqual({ defined: [], importedElsewhere: [] });
  });

  it('T23.9 only packages/fixtures calls the end of an own_repo pass with an expected count other than the totalCount read by the handler', async () => {
    const calls: { path: string; expected: string }[] = [];
    for (const file of [
      ...(await productionSources(join(repoRoot, 'apps'))),
      ...(await productionSources(join(repoRoot, 'packages'))),
    ]) {
      const path = relative(repoRoot, file);
      if (path.startsWith('packages/fixtures/') || path.startsWith('packages/db/src/sync/write.ts')) continue;
      const text = await readFile(file, 'utf8');
      for (const match of text.matchAll(/\bfinishOwnRepoPass\(([\s\S]*?)\n\s*\)/g)) {
        calls.push({ path, expected: /\bexpected\s*:\s*([^,}]+)/.exec(match[1] ?? '')?.[1]?.trim() ?? '(none)' });
      }
    }
    // The handler of sync.own_repo calls it once (its close), with the totalCount of the last page read (#90 (1)).
    expect(calls.length).toBeGreaterThanOrEqual(1);
    for (const call of calls) expect(call).toEqual({ path: call.path, expected: 'totalCount' });
  });

  it('T23.9 only packages/fixtures targets people when taking locks (the second service, #96): by takeLocksForFixtures of packages/db/src/fixtures/write.ts, which only packages/fixtures imports; takeLocks takes no personIds', async () => {
    const fixturesWrite = await readFile(join(repoRoot, 'packages/db/src/fixtures/write.ts'), 'utf8');
    expect(fixturesWrite).toMatch(/export async function takeLocksForFixtures\(/);
    // The write functions of next_people (enrichment/write.ts) cannot target anybody.
    expect(await readFile(join(repoRoot, 'packages/db/src/enrichment/write.ts'), 'utf8')).not.toMatch(/personIds/);
    // The imports: the rule fixtures-write-only-from-fixtures (dependency-cruiser) keeps fixtures/write.ts to
    // packages/fixtures, the code of the repository follows it (tests above); the generator does import it.
    const importers: string[] = [];
    for (const file of [
      ...(await productionSources(join(repoRoot, 'apps'))),
      ...(await productionSources(join(repoRoot, 'packages'))),
    ]) {
      const text = await readFile(file, 'utf8');
      if (/from '@gitaudience\/db\/fixtures\/write'/.test(text) && /\btakeLocksForFixtures\b/.test(text))
        importers.push(relative(repoRoot, file));
    }
    expect(importers.length).toBeGreaterThan(0);
    expect(importers.filter((path) => !path.startsWith('packages/fixtures/'))).toEqual([]);
  });

  it('T23.27 the generator and EnrichmentService write an accepted save and a schema refusal by the same functions of enrichment/write.ts (recordAcceptedEnrichment, recordSchemaRefusal); nobody else inserts an enrichment nor counts a refusal', async () => {
    const callers = new Map<string, Set<string>>();
    for (const file of [
      ...(await productionSources(join(repoRoot, 'apps'))),
      ...(await productionSources(join(repoRoot, 'packages'))),
    ]) {
      const path = relative(repoRoot, file);
      if (path === 'packages/db/src/enrichment/write.ts') continue;
      const text = await readFile(file, 'utf8');
      for (const name of ['recordAcceptedEnrichment', 'recordSchemaRefusal', 'insertEnrichment', 'addLockRefusal']) {
        if (new RegExp(`\\b${name}\\(`).test(text)) callers.set(name, (callers.get(name) ?? new Set()).add(path));
      }
    }
    expect([...(callers.get('recordAcceptedEnrichment') ?? [])].sort()).toEqual([
      'apps/api/src/enrichment/enrichment.service.ts',
      'packages/fixtures/src/writer/enrichment.ts',
    ]);
    expect([...(callers.get('recordSchemaRefusal') ?? [])].sort()).toEqual([
      'apps/api/src/enrichment/enrichment.service.ts',
      'packages/fixtures/src/writer/enrichment.ts',
    ]);
    expect(callers.get('insertEnrichment')).toBeUndefined();
    expect(callers.get('addLockRefusal')).toBeUndefined();
  });

  it('T23.9 lockPicked is used only by takeLocks and takeLocksForFixtures, and takeLocksForFixtures only from packages/fixtures: every file, tests included, every form of import (quotes, namespace, dynamic, re-export), read by a parser of TypeScript', async () => {
    const files = await everySource(repoRoot);
    const enrichmentWrite = /(?:^|\/)enrichment\/write(?:\.js|\.ts)?$/;
    const fixturesWrite = /(?:^|\/)fixtures\/write(?:\.js|\.ts)?$/;
    const lockPickedUses: string[] = [];
    const lockPickedCallers: string[] = [];
    const fixturesUses: string[] = [];
    for (const file of files) {
      const path = relative(repoRoot, file);
      const found = moduleUses(path, await readFile(file, 'utf8'));
      for (const use of found.imports) {
        // An import of the module that names lockPicked, or that takes it whole (namespace, dynamic, export *).
        if (enrichmentWrite.test(use.module) && (use.whole || use.names.includes('lockPicked')))
          lockPickedUses.push(`${path}: ${use.form}`);
        if (fixturesWrite.test(use.module) && (use.whole || use.names.includes('takeLocksForFixtures')))
          fixturesUses.push(path);
      }
      for (const call of found.calls.filter((item) => item.callee === 'lockPicked')) {
        lockPickedCallers.push(`${path}: ${call.inside ?? '(top level)'}`);
      }
    }
    expect(lockPickedUses).toEqual(['packages/db/src/fixtures/write.ts: named']);
    expect([...new Set(lockPickedCallers)].sort()).toEqual([
      'packages/db/src/enrichment/write.ts: takeLocks',
      'packages/db/src/enrichment/write.ts: takeLocksFree',
      'packages/db/src/fixtures/write.ts: takeLocksForFixtures',
    ]);
    expect(fixturesUses.length).toBeGreaterThan(0);
    expect(fixturesUses.filter((path) => !path.startsWith('packages/fixtures/'))).toEqual([]);
  });
});
