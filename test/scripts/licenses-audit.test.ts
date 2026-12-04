import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  auditDependencyLicenses,
  auditWorkspaceManifests,
  evaluateLicense,
  extractLicense,
} from '../../scripts/licenses-audit.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'gitaudience-license-test-'));
  tempDirs.push(dir);
  return dir;
}

async function writePkg(dir: string, manifest: Record<string, unknown>): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('dependency license audit (ELv2, #124)', () => {
  describe('extractLicense', () => {
    it('reads standard string license, legacy object license, legacy licenses array, and missing license', () => {
      expect(extractLicense({ license: 'MIT' })).toEqual({ expression: 'MIT', raw: 'MIT' });
      expect(extractLicense({ license: '  Apache-2.0  ' })).toEqual({ expression: 'Apache-2.0', raw: 'Apache-2.0' });
      expect(extractLicense({ license: { type: 'ISC' } })).toEqual({ expression: 'ISC', raw: 'ISC' });
      expect(
        extractLicense({
          licenses: [{ type: 'MIT', url: 'https://example.invalid/LICENSE' }],
        }),
      ).toEqual({ expression: 'MIT', raw: 'MIT' });
      expect(
        extractLicense({
          licenses: [{ type: 'MIT' }, { type: 'Apache-2.0' }],
        }),
      ).toEqual({ expression: '(MIT OR Apache-2.0)', raw: '(MIT OR Apache-2.0)' });
      expect(extractLicense({})).toEqual({ expression: null, raw: 'MISSING' });
      expect(extractLicense({ license: '   ' })).toEqual({ expression: null, raw: 'MISSING' });
    });
  });

  describe('evaluateLicense', () => {
    it('accepts reviewed ELv2-compatible single and compound SPDX expressions', () => {
      for (const expr of [
        'MIT',
        'MIT-0',
        'ISC',
        'Apache-2.0',
        'BSD-2-Clause',
        'BSD-3-Clause',
        '0BSD',
        'BlueOak-1.0.0',
        'CC0-1.0',
        'CC-BY-4.0',
        'MPL-2.0',
        'Unlicense',
        '(MIT OR CC0-1.0)',
        'MIT OR Apache-2.0',
        'Apache-2.0 AND MIT',
        '(MIT OR GPL-3.0-only)',
        '(AGPL-3.0-only OR BSD-3-Clause)',
        'Apache-2.0 WITH LLVM-exception',
      ]) {
        expect(evaluateLicense(expr), expr).toEqual({ ok: true, kind: 'allowed' });
      }
    });

    it('rejects strong copyleft licenses (GPL, AGPL, SSPL) including AND combinations and WITH exceptions', () => {
      for (const expr of [
        'GPL-2.0-only',
        'GPL-2.0-or-later',
        'GPL-2.0+',
        'GPL-3.0-only',
        'GPL-3.0-or-later',
        'GPL-3.0',
        'GPLv3',
        'AGPL-3.0-only',
        'AGPL-3.0-or-later',
        'AGPL-3.0',
        'SSPL-1.0',
        'MIT AND GPL-3.0-only',
        '(MIT AND (ISC OR AGPL-3.0-only)) AND GPL-2.0-only',
        '(GPL-2.0-only OR AGPL-3.0-only)',
        'GPL-2.0-only WITH Classpath-exception-2.0',
        'GNU GPL v3',
      ]) {
        const res = evaluateLicense(expr);
        expect(res.ok, expr).toBe(false);
        expect(res.kind, expr).toBe('forbidden-copyleft');
      }
    });

    it('rejects missing, unreviewed (e.g. LGPL, UNLICENSED), and invalid SPDX expressions', () => {
      expect(evaluateLicense(null).kind).toBe('missing');
      expect(evaluateLicense('LGPL-3.0-only').kind).toBe('unreviewed');
      expect(evaluateLicense('UNLICENSED').kind).toBe('unreviewed');
      expect(evaluateLicense('MIT AND LGPL-2.1-only').kind).toBe('unreviewed');
      expect(evaluateLicense('SEE LICENSE IN LICENSE.md').kind).toBe('invalid');
      expect(evaluateLicense('(MIT OR').kind).toBe('invalid');
    });
  });

  describe('auditDependencyLicenses', () => {
    it('fails explicitly when node_modules/.pnpm is missing or empty', async () => {
      const root = await makeTempDir();
      await expect(auditDependencyLicenses(root)).rejects.toThrow(/node_modules\/\.pnpm/);
    });

    it('detects GPL, AGPL, missing, and bundled nested dependencies while ignoring symlinks', async () => {
      const root = await makeTempDir();
      const store = join(root, 'node_modules', '.pnpm');
      await writePkg(join(store, 'good@1.0.0', 'node_modules', 'good'), {
        name: 'good',
        version: '1.0.0',
        license: 'MIT',
      });
      await writePkg(join(store, '@scope+bad-gpl@2.0.0', 'node_modules', '@scope', 'bad-gpl'), {
        name: '@scope/bad-gpl',
        version: '2.0.0',
        license: 'GPL-3.0-only',
      });
      await writePkg(join(store, 'bad-agpl@1.2.3', 'node_modules', 'bad-agpl'), {
        name: 'bad-agpl',
        version: '1.2.3',
        license: 'MIT AND AGPL-3.0-or-later',
      });
      await writePkg(join(store, 'legacy-mit@0.1.0', 'node_modules', 'legacy-mit'), {
        name: 'legacy-mit',
        version: '0.1.0',
        licenses: [{ type: 'MIT' }],
      });
      await writePkg(join(store, 'host@1.0.0', 'node_modules', 'host'), {
        name: 'host',
        version: '1.0.0',
        license: 'Apache-2.0',
      });
      // Bundled nested dependency with a missing license.
      await writePkg(join(store, 'host@1.0.0', 'node_modules', 'host', 'node_modules', 'bundled-no-lic'), {
        name: 'bundled-no-lic',
        version: '0.0.1',
      });
      // Symlinked peer inside node_modules must not be double-counted or break traversal.
      await symlink(
        join(store, 'good@1.0.0', 'node_modules', 'good'),
        join(store, 'host@1.0.0', 'node_modules', 'good'),
      );

      const report = await auditDependencyLicenses(root);
      expect(report.packagesCount).toBe(6);
      expect(report.violations.map((v) => `${v.name}@${v.version}:${v.kind}`).sort()).toEqual([
        '@scope/bad-gpl@2.0.0:forbidden-copyleft',
        'bad-agpl@1.2.3:forbidden-copyleft',
        'bundled-no-lic@0.0.1:missing',
      ]);
    });

    it('reports zero license violations across the real repository dependencies', async () => {
      const report = await auditDependencyLicenses(repoRoot);
      expect(report.packagesCount).toBeGreaterThan(0);
      expect(report.violations).toEqual([]);
    });
  });

  it('does not accept workspace license references as third-party dependency licenses', () => {
    expect(evaluateLicense('SEE LICENSE IN LICENSE').ok).toBe(false);
    expect(evaluateLicense('LicenseRef-GitAudience-ELv2-Hosting-1.0').ok).toBe(false);
  });

  describe('auditWorkspaceManifests', () => {
    it('flags any workspace manifest whose license is not SEE LICENSE IN LICENSE', async () => {
      const root = await makeTempDir();
      await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n  - packages/*\n', 'utf8');
      await writePkg(root, { name: 'root', license: 'SEE LICENSE IN LICENSE' });
      await writePkg(join(root, 'apps', 'api'), { name: '@test/api', license: 'AGPL-3.0-only' });
      await writePkg(join(root, 'packages', 'shared'), { name: '@test/shared', license: 'SEE LICENSE IN LICENSE' });

      const report = await auditWorkspaceManifests(root);
      expect(report.checked).toHaveLength(3);
      expect(report.violations).toEqual([
        {
          file: 'apps/api/package.json',
          name: '@test/api',
          license: 'AGPL-3.0-only',
          reason: 'expected "SEE LICENSE IN LICENSE"',
        },
      ]);
    });

    it('ships the same full license with every workspace', async () => {
      const license = await readFile(join(repoRoot, 'LICENSE'), 'utf8');
      const report = await auditWorkspaceManifests(repoRoot);
      for (const workspace of report.checked) {
        expect(await readFile(join(repoRoot, dirname(workspace.file), 'LICENSE'), 'utf8'), workspace.file).toBe(
          license,
        );
      }
    });

    it('confirms all 6 GitAudience workspace manifests declare SEE LICENSE IN LICENSE', async () => {
      const report = await auditWorkspaceManifests(repoRoot);
      expect(report.checked).toHaveLength(6);
      expect(report.violations).toEqual([]);
    });
  });
});
