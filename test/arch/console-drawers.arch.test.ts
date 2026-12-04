import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const consoleSrc = path.join(repoRoot, 'apps/console/src');

interface AstNode {
  type: string;
  loc?: { start?: { line?: number } };
  [key: string]: unknown;
}

function isNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && typeof Reflect.get(value, 'type') === 'string';
}

function walk(node: unknown, visit: (current: AstNode) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  if (!isNode(node)) return;
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue;
    walk(value, visit);
  }
}

function nameOf(node: unknown): string | null {
  if (!isNode(node)) return null;
  if ((node.type === 'Identifier' || node.type === 'JSXIdentifier') && typeof node.name === 'string') return node.name;
  if (node.type === 'StringLiteral' && typeof node.value === 'string') return node.value;
  if (node.type === 'JSXMemberExpression') {
    const object = nameOf(node.object);
    const property = nameOf(node.property);
    return object === null || property === null ? null : `${object}.${property}`;
  }
  return null;
}

/** The `<Drawer>` tags of a file: names under which `Drawer` is imported from antd (named, renamed or namespaced). */
function drawerOpeningElements(relPath: string, source: string): Array<{ tag: string; node: AstNode }> {
  const ast = parse(source, {
    sourceType: 'module',
    plugins: relPath.endsWith('x') ? ['typescript', 'jsx'] : ['typescript'],
  });
  const drawerTags = new Set<string>();
  walk(ast.program, (node) => {
    if (node.type !== 'ImportDeclaration' || !isNode(node.source) || node.source.value !== 'antd') return;
    for (const spec of Array.isArray(node.specifiers) ? node.specifiers : []) {
      if (!isNode(spec)) continue;
      const local = nameOf(spec.local);
      if (local === null) continue;
      if (spec.type === 'ImportSpecifier' && nameOf(spec.imported) === 'Drawer') drawerTags.add(local);
      if (spec.type === 'ImportNamespaceSpecifier') drawerTags.add(`${local}.Drawer`);
    }
  });
  const elements: Array<{ tag: string; node: AstNode }> = [];
  walk(ast.program, (node) => {
    if (node.type !== 'JSXOpeningElement') return;
    const tag = nameOf(node.name);
    if (tag !== null && drawerTags.has(tag)) elements.push({ tag, node });
  });
  return elements;
}

function attributesOf(node: AstNode): AstNode[] {
  return (Array.isArray(node.attributes) ? node.attributes : []).filter(
    (attr): attr is AstNode => isNode(attr) && attr.type === 'JSXAttribute',
  );
}

/** `width` on an antd `<Drawer>` (deprecated in antd 6): the width goes through `size` (spec §4.10, #130, #132). */
function findDrawerWidthViolations(relPath: string, source: string): string[] {
  const violations: string[] = [];
  for (const { tag, node } of drawerOpeningElements(relPath, source)) {
    for (const attr of attributesOf(node)) {
      if (nameOf(attr.name) === 'width') {
        violations.push(`${relPath}:${String(attr.loc?.start?.line ?? 1)}: width on <${tag}>, use size`);
      }
    }
  }
  return violations;
}

/**
 * A `<Drawer>` that exists only once open (`open` alone or `open={true}`), or without `destroyOnHidden`: its shell must
 * stay mounted, `<Drawer open={…} destroyOnHidden>`, so antd gives the keyboard focus back to the element that opened it
 * (spec §4.10, #132).
 */
function findDrawerShellViolations(relPath: string, source: string): string[] {
  const violations: string[] = [];
  for (const { tag, node } of drawerOpeningElements(relPath, source)) {
    const line = String(node.loc?.start?.line ?? 1);
    const attributes = attributesOf(node);
    const open = attributes.find((attr) => nameOf(attr.name) === 'open');
    const value = open?.value;
    const expression = isNode(value) && value.type === 'JSXExpressionContainer' ? value.expression : null;
    const literalTrue = isNode(expression) && expression.type === 'BooleanLiteral' && expression.value === true;
    if (open === undefined || value === null || value === undefined || literalTrue) {
      violations.push(`${relPath}:${line}: <${tag}> mounted only once open, use open={…}`);
    }
    if (!attributes.some((attr) => nameOf(attr.name) === 'destroyOnHidden')) {
      violations.push(`${relPath}:${line}: <${tag}> without destroyOnHidden`);
    }
  }
  return violations;
}

async function listConsoleFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === 'locales') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listConsoleFiles(full)));
    } else if (/\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files.sort();
}

describe('antd Drawer width (identite-graphique §4.10, #130, #132)', () => {
  it('sizes every Drawer of apps/console/src with size, never with the deprecated width', async () => {
    const files = await listConsoleFiles(consoleSrc);
    expect(files.length).toBeGreaterThan(40);
    const violations: string[] = [];
    for (const fullPath of files) {
      const relPath = path.relative(repoRoot, fullPath).split(path.sep).join('/');
      violations.push(...findDrawerWidthViolations(relPath, await readFile(fullPath, 'utf8')));
    }
    expect(violations).toEqual([]);
  });

  it('catches width on a named, renamed or namespaced Drawer and accepts size', () => {
    const bad = `
      import { Drawer, Drawer as Side } from 'antd';
      import * as A from 'antd';
      export const a = <Drawer open width={640} />;
      export const b = <Side open width="480px" />;
      export const c = <A.Drawer open width={960} />;
    `;
    expect(findDrawerWidthViolations('bad.tsx', bad)).toHaveLength(3);
    const good = `
      import { Drawer } from 'antd';
      export const a = <Drawer open size="min(640px, 92vw)" />;
      export const b = <div width={3} />;
    `;
    expect(findDrawerWidthViolations('good.tsx', good)).toEqual([]);
  });
});

describe('antd Drawer shell kept mounted (identite-graphique §4.10, #132)', () => {
  it('keeps every Drawer of apps/console/src mounted as <Drawer open={…} destroyOnHidden>', async () => {
    const files = await listConsoleFiles(consoleSrc);
    const violations: string[] = [];
    for (const fullPath of files) {
      const relPath = path.relative(repoRoot, fullPath).split(path.sep).join('/');
      violations.push(...findDrawerShellViolations(relPath, await readFile(fullPath, 'utf8')));
    }
    expect(violations).toEqual([]);
  });

  it('catches a Drawer mounted only once open or without destroyOnHidden, and accepts a mounted shell', () => {
    const bad = `
      import { Drawer, Drawer as Side } from 'antd';
      import * as A from 'antd';
      export const a = <Drawer open destroyOnHidden />;
      export const b = <Side open={true} destroyOnHidden />;
      export const c = <A.Drawer open={shown} />;
      export const d = <Drawer destroyOnHidden />;
    `;
    expect(findDrawerShellViolations('bad.tsx', bad)).toEqual([
      'bad.tsx:4: <Drawer> mounted only once open, use open={…}',
      'bad.tsx:5: <Side> mounted only once open, use open={…}',
      'bad.tsx:6: <A.Drawer> without destroyOnHidden',
      'bad.tsx:7: <Drawer> mounted only once open, use open={…}',
    ]);
    const good = `
      import { Drawer } from 'antd';
      export const a = <Drawer open={id !== null} destroyOnHidden size={640} />;
    `;
    expect(findDrawerShellViolations('good.tsx', good)).toEqual([]);
  });
});
