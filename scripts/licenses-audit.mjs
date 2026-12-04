// Dependency and workspace manifest license audit (ELv2, #124).
// Pure SPDX expression evaluator + pnpm store / workspace scanner,
// tested in test/scripts/licenses-audit.test.ts and run by scripts/check-licenses.mjs.
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

export const EXPECTED_WORKSPACE_LICENSE = 'SEE LICENSE IN LICENSE';

/** Reviewed SPDX identifiers compatible with Elastic License 2.0 (no strong copyleft). */
export const ALLOWED_LICENSES = new Set([
  '0BSD',
  'Apache-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'CC0-1.0',
  'CC-BY-4.0',
  'ISC',
  'MIT',
  'MIT-0',
  'MPL-2.0',
  'Python-2.0',
  'Unlicense',
  'Zlib',
]);

/** Strong copyleft / network-copyleft families incompatible with Elastic License 2.0. */
const FORBIDDEN_COPYLEFT = /^(?:A?GPL|GNU|SSPL|EUPL|OSL|CPAL|SLEEPYCAT|CC-BY-SA)(?:[-.0-9+v]|$)/i;

/**
 * Extracts a normalized license expression from a parsed package.json manifest.
 * Handles string `license`, legacy object `{ type }`, and legacy `licenses` arrays.
 */
export function extractLicense(manifest) {
  if (typeof manifest?.license === 'string') {
    const trimmed = manifest.license.trim();
    if (trimmed.length > 0) return { expression: trimmed, raw: trimmed };
    return { expression: null, raw: 'MISSING' };
  }
  if (manifest?.license && typeof manifest.license === 'object' && typeof manifest.license.type === 'string') {
    const trimmed = manifest.license.type.trim();
    if (trimmed.length > 0) return { expression: trimmed, raw: trimmed };
  }
  if (Array.isArray(manifest?.licenses) && manifest.licenses.length > 0) {
    const types = [];
    for (const item of manifest.licenses) {
      const value =
        typeof item === 'string'
          ? item.trim()
          : item && typeof item === 'object' && typeof item.type === 'string'
            ? item.type.trim()
            : '';
      if (value.length === 0) return { expression: null, raw: JSON.stringify(manifest.licenses) };
      types.push(value);
    }
    const expr = types.length === 1 ? types[0] : `(${types.join(' OR ')})`;
    return { expression: expr, raw: expr };
  }
  return { expression: null, raw: 'MISSING' };
}

function tokenize(expression) {
  const tokens = [];
  let i = 0;
  while (i < expression.length) {
    const ch = expression[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ type: ch, value: ch });
      i += 1;
      continue;
    }
    const match = /^[A-Za-z0-9.+_-]+/.exec(expression.slice(i));
    if (!match) return null;
    const word = match[0];
    if (word === 'AND' || word === 'OR' || word === 'WITH') {
      tokens.push({ type: word, value: word });
    } else {
      tokens.push({ type: 'ID', value: word });
    }
    i += word.length;
  }
  return tokens;
}

function parseSpdx(tokens) {
  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => {
    const tok = tokens[pos];
    pos += 1;
    return tok;
  };

  function parseAtom() {
    const tok = peek();
    if (!tok) return null;
    if (tok.type === '(') {
      consume();
      const inner = parseOr();
      if (!inner || peek()?.type !== ')') return null;
      consume();
      return inner;
    }
    if (tok.type !== 'ID') return null;
    const id = consume().value;
    if (peek()?.type === 'WITH') {
      consume();
      const exc = peek();
      if (exc?.type !== 'ID') return null;
      consume();
      return { type: 'WITH', base: id, exception: exc.value };
    }
    return { type: 'ID', id };
  }

  function parseAnd() {
    let left = parseAtom();
    if (!left) return null;
    while (peek()?.type === 'AND') {
      consume();
      const right = parseAtom();
      if (!right) return null;
      left = { type: 'AND', left, right };
    }
    return left;
  }

  function parseOr() {
    let left = parseAnd();
    if (!left) return null;
    while (peek()?.type === 'OR') {
      consume();
      const right = parseAnd();
      if (!right) return null;
      left = { type: 'OR', left, right };
    }
    return left;
  }

  const ast = parseOr();
  if (!ast || pos !== tokens.length) return null;
  return ast;
}

function evalNode(node) {
  if (node.type === 'ID') {
    if (FORBIDDEN_COPYLEFT.test(node.id)) {
      return { ok: false, kind: 'forbidden-copyleft', details: [node.id] };
    }
    if (ALLOWED_LICENSES.has(node.id)) {
      return { ok: true, kind: 'allowed' };
    }
    return { ok: false, kind: 'unreviewed', details: [node.id] };
  }

  if (node.type === 'WITH') {
    const base = evalNode({ type: 'ID', id: node.base });
    const label = `${node.base} WITH ${node.exception}`;
    if (base.kind === 'forbidden-copyleft' || FORBIDDEN_COPYLEFT.test(node.exception)) {
      return { ok: false, kind: 'forbidden-copyleft', details: [label] };
    }
    if (base.ok) return { ok: true, kind: 'allowed' };
    return { ok: false, kind: 'unreviewed', details: [label] };
  }

  if (node.type === 'OR') {
    const left = evalNode(node.left);
    const right = evalNode(node.right);
    if (left.ok || right.ok) return { ok: true, kind: 'allowed' };
    const details = [...left.details, ...right.details];
    const kind =
      left.kind === 'forbidden-copyleft' || right.kind === 'forbidden-copyleft' ? 'forbidden-copyleft' : 'unreviewed';
    return { ok: false, kind, details };
  }

  // AND: every branch must be compatible.
  const left = evalNode(node.left);
  const right = evalNode(node.right);
  if (left.ok && right.ok) return { ok: true, kind: 'allowed' };
  const details = [...(left.ok ? [] : left.details), ...(right.ok ? [] : right.details)];
  const kind =
    (!left.ok && left.kind === 'forbidden-copyleft') || (!right.ok && right.kind === 'forbidden-copyleft')
      ? 'forbidden-copyleft'
      : 'unreviewed';
  return { ok: false, kind, details };
}

/** Evaluates an SPDX license expression for compatibility with Elastic License 2.0. */
export function evaluateLicense(expression) {
  if (expression === null || expression === undefined || expression.trim() === '') {
    return { ok: false, kind: 'missing', details: ['missing license field'] };
  }
  const trimmed = expression.trim();
  const tokens = tokenize(trimmed);
  const ast = tokens && tokens.length > 0 ? parseSpdx(tokens) : null;
  if (!ast) {
    const words = trimmed.split(/[^A-Za-z0-9.+_-]+/).filter(Boolean);
    if (words.some((word) => FORBIDDEN_COPYLEFT.test(word))) {
      return { ok: false, kind: 'forbidden-copyleft', details: [trimmed] };
    }
    return { ok: false, kind: 'invalid', details: [trimmed] };
  }
  return evalNode(ast);
}

async function isRealDirectory(dirPath) {
  try {
    const stat = await lstat(dirPath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'));
}

/**
 * Scans every installed third-party package in `node_modules/.pnpm` (including
 * real bundled `node_modules` inside packages) and evaluates its license.
 */
export async function auditDependencyLicenses(root) {
  const storeDir = join(root, 'node_modules', '.pnpm');
  if (!(await isRealDirectory(storeDir))) {
    throw new Error(`node_modules/.pnpm not found under ${root}; run "make setup" before auditing licenses`);
  }

  const seen = new Map();

  async function visitPackage(pkgDir) {
    const manifestPath = join(pkgDir, 'package.json');
    let manifest;
    try {
      manifest = await readJson(manifestPath);
    } catch {
      return;
    }
    if (typeof manifest?.name !== 'string' || typeof manifest?.version !== 'string') return;
    const key = `${manifest.name}@${manifest.version}`;
    if (!seen.has(key)) {
      const { expression, raw } = extractLicense(manifest);
      seen.set(key, {
        name: manifest.name,
        version: manifest.version,
        expression,
        raw,
        path: relative(root, pkgDir),
      });
    }
    const nestedNm = join(pkgDir, 'node_modules');
    if (await isRealDirectory(nestedNm)) {
      await scanNodeModules(nestedNm);
    }
  }

  async function scanNodeModules(nmDir) {
    const entries = await readdir(nmDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const entryPath = join(nmDir, entry.name);
      if (entry.name.startsWith('@')) {
        const scopedEntries = await readdir(entryPath, { withFileTypes: true });
        for (const sub of scopedEntries) {
          if (sub.name.startsWith('.') || sub.isSymbolicLink() || !sub.isDirectory()) continue;
          await visitPackage(join(entryPath, sub.name));
        }
      } else {
        await visitPackage(entryPath);
      }
    }
  }

  const storeEntries = await readdir(storeDir, { withFileTypes: true });
  for (const entry of storeEntries) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const nmDir = join(storeDir, entry.name, 'node_modules');
    if (await isRealDirectory(nmDir)) {
      await scanNodeModules(nmDir);
    }
  }

  if (seen.size === 0) {
    throw new Error(`node_modules/.pnpm under ${root} contains no installed packages; run "make setup" first`);
  }

  const byLicense = new Map();
  const violations = [];
  for (const key of [...seen.keys()].sort()) {
    const pkg = seen.get(key);
    byLicense.set(pkg.raw, (byLicense.get(pkg.raw) ?? 0) + 1);
    const verdict = evaluateLicense(pkg.expression);
    if (!verdict.ok) {
      violations.push({
        name: pkg.name,
        version: pkg.version,
        license: pkg.raw,
        kind: verdict.kind,
        details: verdict.details,
        path: pkg.path,
      });
    }
  }

  const sortedByLicense = Object.fromEntries([...byLicense.entries()].sort(([a], [b]) => a.localeCompare(b)));
  return {
    packagesCount: seen.size,
    byLicense: sortedByLicense,
    violations,
  };
}

function parseWorkspacePatterns(yamlText) {
  const patterns = [];
  let inPackages = false;
  for (const rawLine of yamlText.split('\n')) {
    const line = rawLine.replace(/#.*$/, '');
    if (/^\s*$/.test(line)) continue;
    if (/^packages\s*:/.test(line)) {
      inPackages = true;
      continue;
    }
    if (/^\S/.test(line)) {
      inPackages = false;
      continue;
    }
    if (!inPackages) continue;
    const item = /^\s*-\s+(.+?)\s*$/.exec(line);
    if (!item) continue;
    const value = item[1].replace(/^['"]|['"]$/g, '').replace(/\/+$/, '');
    if (value.length > 0 && !value.startsWith('!')) patterns.push(value);
  }
  return patterns;
}

/**
 * Verifies that the root package.json and every workspace package.json declare
 * `SEE LICENSE IN LICENSE` as their license (#155).
 */
export async function auditWorkspaceManifests(root) {
  const manifestRelPaths = new Set(['package.json']);
  try {
    const workspaceYaml = await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8');
    for (const pattern of parseWorkspacePatterns(workspaceYaml)) {
      if (pattern.endsWith('/*')) {
        const baseDir = pattern.slice(0, -2);
        const absBase = join(root, baseDir);
        if (!(await isRealDirectory(absBase))) continue;
        for (const entry of await readdir(absBase, { withFileTypes: true })) {
          if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
          const rel = join(baseDir, entry.name, 'package.json');
          try {
            await lstat(join(root, rel));
            manifestRelPaths.add(rel);
          } catch {
            // Directory without package.json.
          }
        }
      } else {
        const rel = join(pattern, 'package.json');
        try {
          await lstat(join(root, rel));
          manifestRelPaths.add(rel);
        } catch {
          // Pattern without package.json.
        }
      }
    }
  } catch {
    // No pnpm-workspace.yaml: check root package.json only.
  }

  const checked = [];
  const violations = [];
  for (const rel of [...manifestRelPaths].sort()) {
    const manifest = await readJson(join(root, rel));
    const name = typeof manifest.name === 'string' ? manifest.name : rel;
    const license = typeof manifest.license === 'string' ? manifest.license : 'MISSING';
    checked.push({ file: rel, name, license });
    if (license !== EXPECTED_WORKSPACE_LICENSE) {
      violations.push({
        file: rel,
        name,
        license,
        reason: `expected "${EXPECTED_WORKSPACE_LICENSE}"`,
      });
    }
  }
  return { checked, violations };
}
