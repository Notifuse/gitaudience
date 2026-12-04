import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const consoleSrc = path.join(repoRoot, 'apps/console/src');

const ALLOWED_BUTTON_COLORS = new Set(['default', 'primary', 'danger']);
const BUTTON_PROPS_KEYS = new Set(['okButtonProps', 'cancelButtonProps']);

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

function lineOf(node: AstNode): number {
  return node.loc?.start?.line ?? 1;
}

function propKeyName(key: unknown): string | null {
  if (!isNode(key)) return null;
  if (key.type === 'Identifier' && typeof key.name === 'string') return key.name;
  if (key.type === 'StringLiteral' && typeof key.value === 'string') return key.value;
  return null;
}

/**
 * Vérifie que la valeur statique d'une prop `color` sur `<Button>` (ou `okButtonProps` /
 * `cancelButtonProps`) appartient uniquement à `'default' | 'primary' | 'danger'` (ou `undefined`).
 */
function checkColorValueNode(node: unknown, relPath: string, owner: string, violations: string[]): void {
  if (!isNode(node)) {
    violations.push(`${relPath}:1: non-static color on ${owner}`);
    return;
  }
  const loc = `${relPath}:${lineOf(node)}`;

  switch (node.type) {
    case 'StringLiteral': {
      const value = typeof node.value === 'string' ? node.value : '';
      if (!ALLOWED_BUTTON_COLORS.has(value)) {
        violations.push(`${loc}: forbidden Button color "${value}" on ${owner}`);
      }
      return;
    }
    case 'TemplateLiteral': {
      const expressions = Array.isArray(node.expressions) ? node.expressions : [];
      const quasis = Array.isArray(node.quasis) ? node.quasis : [];
      if (expressions.length === 0 && quasis.length === 1 && isNode(quasis[0])) {
        const cooked = Reflect.get(quasis[0], 'value');
        const value =
          typeof cooked === 'object' && cooked !== null && typeof Reflect.get(cooked, 'cooked') === 'string'
            ? String(Reflect.get(cooked, 'cooked'))
            : '';
        if (!ALLOWED_BUTTON_COLORS.has(value)) {
          violations.push(`${loc}: forbidden Button color "${value}" on ${owner}`);
        }
        return;
      }
      violations.push(`${loc}: dynamic template color on ${owner}`);
      return;
    }
    case 'Identifier': {
      if (node.name === 'undefined') return;
      violations.push(`${loc}: dynamic Button color "${String(node.name)}" on ${owner}`);
      return;
    }
    case 'ConditionalExpression': {
      checkColorValueNode(node.consequent, relPath, owner, violations);
      checkColorValueNode(node.alternate, relPath, owner, violations);
      return;
    }
    case 'LogicalExpression': {
      checkColorValueNode(node.right, relPath, owner, violations);
      if (node.operator === '||' || node.operator === '??') {
        checkColorValueNode(node.left, relPath, owner, violations);
      }
      return;
    }
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'ParenthesizedExpression': {
      checkColorValueNode(node.expression, relPath, owner, violations);
      return;
    }
    default: {
      violations.push(`${loc}: unsupported Button color expression (${node.type}) on ${owner}`);
    }
  }
}

function jsxTagName(nameNode: unknown): string | null {
  if (!isNode(nameNode)) return null;
  if (nameNode.type === 'JSXIdentifier' && typeof nameNode.name === 'string') return nameNode.name;
  if (nameNode.type === 'JSXMemberExpression') {
    const obj = jsxTagName(nameNode.object);
    const prop = jsxTagName(nameNode.property);
    return obj !== null && prop !== null ? `${obj}.${prop}` : null;
  }
  return null;
}

function findButtonColorViolations(relPath: string, source: string): string[] {
  const ast = parse(source, {
    sourceType: 'module',
    plugins: relPath.endsWith('x') ? ['typescript', 'jsx'] : ['typescript'],
  });

  const buttonTags = new Set<string>();
  const antdNamespaces = new Set<string>();

  walk(ast.program, (node) => {
    if (node.type !== 'ImportDeclaration') return;
    const mod = isNode(node.source) && typeof node.source.value === 'string' ? node.source.value : '';
    const specifiers = Array.isArray(node.specifiers) ? node.specifiers : [];

    for (const spec of specifiers) {
      if (!isNode(spec)) continue;
      if (mod === 'antd') {
        if (
          spec.type === 'ImportSpecifier' &&
          isNode(spec.imported) &&
          propKeyName(spec.imported) === 'Button' &&
          isNode(spec.local) &&
          typeof spec.local.name === 'string'
        ) {
          buttonTags.add(spec.local.name);
        } else if (
          spec.type === 'ImportNamespaceSpecifier' &&
          isNode(spec.local) &&
          typeof spec.local.name === 'string'
        ) {
          antdNamespaces.add(spec.local.name);
        }
      } else if (
        /(?:^|\/)LinkButton(?:\.(?:js|ts|tsx))?$/.test(mod) &&
        spec.type === 'ImportSpecifier' &&
        isNode(spec.imported) &&
        propKeyName(spec.imported) === 'LinkButton' &&
        isNode(spec.local) &&
        typeof spec.local.name === 'string'
      ) {
        buttonTags.add(spec.local.name);
      }
    }
  });

  const violations: string[] = [];

  walk(ast.program, (node) => {
    if (node.type === 'JSXOpeningElement') {
      const tag = jsxTagName(node.name);
      const isButton =
        tag !== null && (buttonTags.has(tag) || [...antdNamespaces].some((ns) => tag === `${ns}.Button`));
      const attributes = Array.isArray(node.attributes) ? node.attributes : [];

      for (const attr of attributes) {
        if (!isNode(attr) || attr.type !== 'JSXAttribute') continue;
        const attrName = isNode(attr.name) && typeof attr.name.name === 'string' ? attr.name.name : '';

        if (isButton && attrName === 'color') {
          if (attr.value === null) {
            violations.push(`${relPath}:${lineOf(attr)}: boolean color prop on <${tag}>`);
          } else if (isNode(attr.value) && attr.value.type === 'JSXExpressionContainer') {
            checkColorValueNode(attr.value.expression, relPath, `<${tag}>`, violations);
          } else {
            checkColorValueNode(attr.value, relPath, `<${tag}>`, violations);
          }
        }

        if (BUTTON_PROPS_KEYS.has(attrName) && isNode(attr.value) && attr.value.type === 'JSXExpressionContainer') {
          const expr = attr.value.expression;
          if (isNode(expr) && expr.type === 'ObjectExpression' && Array.isArray(expr.properties)) {
            for (const prop of expr.properties) {
              if (!isNode(prop) || prop.type !== 'ObjectProperty') continue;
              if (propKeyName(prop.key) === 'color') {
                checkColorValueNode(prop.value, relPath, attrName, violations);
              }
            }
          }
        }
      }
    }
  });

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
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files.sort();
}

describe('antd Button color restriction (spec §1, §4.1, §7 point 5)', () => {
  it('restricts Button color props across apps/console/src to default, primary, or danger', async () => {
    const files = await listConsoleFiles(consoleSrc);
    expect(files.length).toBeGreaterThan(40);

    const violations: string[] = [];
    for (const fullPath of files) {
      const relPath = path.relative(repoRoot, fullPath).split(path.sep).join('/');
      const source = await readFile(fullPath, 'utf8');
      violations.push(...findButtonColorViolations(relPath, source));
    }
    expect(violations).toEqual([]);
  });

  it('catches every preset or dynamic color prop and accepts default, primary, and danger', () => {
    const bad = `
      import { Button, Button as AntButton, Modal } from 'antd';
      import * as Antd from 'antd';
      import { LinkButton } from './LinkButton.js';
      export function Sample({ dynamic, flag }: { dynamic: 'blue'; flag: boolean }) {
        return (
          <>
            <Button color="blue">Blue</Button>
            <Button color={'pink'}>Pink</Button>
            <Button color={flag ? 'primary' : 'gold'}>Gold</Button>
            <AntButton color={dynamic}>Dynamic</AntButton>
            <Antd.Button color="cyan">Cyan</Antd.Button>
            <LinkButton color="purple" to="/">Purple</LinkButton>
            <Modal okButtonProps={{ color: 'green' }} cancelButtonProps={{ color: 'magenta' }} />
          </>
        );
      }
    `;
    expect(findButtonColorViolations('apps/console/src/bad.tsx', bad)).toEqual([
      'apps/console/src/bad.tsx:8: forbidden Button color "blue" on <Button>',
      'apps/console/src/bad.tsx:9: forbidden Button color "pink" on <Button>',
      'apps/console/src/bad.tsx:10: forbidden Button color "gold" on <Button>',
      'apps/console/src/bad.tsx:11: dynamic Button color "dynamic" on <AntButton>',
      'apps/console/src/bad.tsx:12: forbidden Button color "cyan" on <Antd.Button>',
      'apps/console/src/bad.tsx:13: forbidden Button color "purple" on <LinkButton>',
      'apps/console/src/bad.tsx:14: forbidden Button color "green" on okButtonProps',
      'apps/console/src/bad.tsx:14: forbidden Button color "magenta" on cancelButtonProps',
    ]);

    const good = `
      import { Button, Modal } from 'antd';
      import { LinkButton } from './LinkButton.js';
      export function Sample({ active }: { active: boolean }) {
        return (
          <>
            <Button>Neutral</Button>
            <Button color="default" variant="solid">Default</Button>
            <Button color="primary" variant="outlined">Primary</Button>
            <Button color="danger" variant="filled">Danger</Button>
            <Button color={active ? 'primary' : 'default'} variant="outlined">Page</Button>
            <LinkButton color="primary" variant="outlined" to="/">Go</LinkButton>
            <Modal okButtonProps={{ color: 'danger', variant: 'solid' }} />
            <svg><path color="blue" /></svg>
          </>
        );
      }
    `;
    expect(findButtonColorViolations('apps/console/src/good.tsx', good)).toEqual([]);
  });
});
