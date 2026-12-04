import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { typographyTokens } from '../../apps/console/src/theme/palette.js';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const consoleSrc = path.join(repoRoot, 'apps/console/src');

const antdTypographyTokensSchema = z.object({
  fontFamily: z.string(),
  fontFamilyCode: z.string(),
  fontSizeSM: z.number(),
  fontSize: z.number(),
  fontSizeLG: z.number(),
  fontSizeHeading2: z.number(),
  fontSizeHeading3: z.number(),
  fontSizeHeading5: z.number(),
  lineHeight: z.number(),
  lineHeightSM: z.number(),
  lineHeightLG: z.number(),
  lineHeightHeading2: z.number(),
  lineHeightHeading3: z.number(),
});

/**
 * Lit les jetons de typographie par défaut d'antd par `theme.getDesignToken()` depuis les
 * dépendances de `apps/console` sans importer `@types/react` dans `test/tsconfig.json`.
 */
function readAntdDefaultTokens() {
  const requireFromConsole = createRequire(path.join(repoRoot, 'apps/console/package.json'));
  const antdMod: unknown = requireFromConsole('antd');
  if (typeof antdMod !== 'object' || antdMod === null) {
    throw new Error('antd module failed to load from apps/console');
  }
  const antdTheme: unknown = Reflect.get(antdMod, 'theme');
  if (typeof antdTheme !== 'object' || antdTheme === null) {
    throw new Error('antd.theme is missing');
  }
  const getDesignToken: unknown = Reflect.get(antdTheme, 'getDesignToken');
  if (typeof getDesignToken !== 'function') {
    throw new Error('antd.theme.getDesignToken is not a function');
  }
  return antdTypographyTokensSchema.parse(Reflect.apply(getDesignToken, antdTheme, []));
}

const TOKEN_NAMES = ['caption', 'body', 'title', 'page', 'figure'] as const;
const TOKEN_PATTERN = TOKEN_NAMES.join('|');
const ALLOWED_CSS_VAR_RE = new RegExp(`^var\\(--text-(?:${TOKEN_PATTERN})\\)(?:\\s*!important)?$`);
const ALLOWED_STYLE_VAR_RE = new RegExp(`^['"\`]var\\(--text-(?:${TOKEN_PATTERN})\\)['"\`]$`);

const TAILWIND_BUILTIN_OR_REMOVED_SIZE_RE =
  /(?<![\w-])(?:(?:[\w[\]&:_-]+):)*!?text-(?:xs|sm|small|base|lg|xl|[2-9]xl)(?:\/[\w.[\]-]+)?(?![\w-])/g;
const TAILWIND_ARBITRARY_SIZE_RE =
  /(?<![\w-])(?:(?:[\w[\]&:_-]+):)*!?text-\[\s*(?:\d+(?:\.\d+)?(?:px|rem|em|pt|ex|ch|vw|vh|vmin|vmax|svh|dvh|lvh|cqi|cqw|%)|length:|calc\(|clamp\(|min\(|max\(|var\(|inherit\b)[^\]]*\](?:\/[\w.[\]-]+)?/gi;
const TAILWIND_TYPED_LENGTH_RE = /(?<![\w-])(?:(?:[\w[\]&:_-]+):)*!?text-\(length:[^)]+\)/gi;
const CSS_FONT_SIZE_RE = /\bfont-size\s*:\s*([^;}\n]+)/gi;
const CSS_FONT_SHORTHAND_RE = /\bfont\s*:\s*([^;}\n]+)/gi;
const CSS_LITERAL_SIZE_RE = /\b\d+(?:\.\d+)?(?:px|rem|em|pt|%)\b/i;
const JSX_FONT_SIZE_ATTR_RE = /\bfontSize\s*=\s*(?:"[^"]*"|'[^']*'|\{[^}]*\})/g;
const OBJECT_FONT_SIZE_PROP_RE = /\bfontSize\w*\s*:\s*([^,}\n]+)/g;
const OBJECT_FONT_SHORTHAND_RE = /\bfont\s*:\s*['"`][^'"`]*\b\d+(?:\.\d+)?(?:px|rem|em|pt|%)\b[^'"`]*['"`]/gi;

/**
 * Supprime les commentaires bloc et (hors CSS) de ligne en conservant les sauts
 * de ligne pour garder des numéros de ligne exacts dans les rapports d'erreur.
 */
function stripComments(source: string, isCss: boolean): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  while (i < source.length) {
    const ch = source[i] ?? '';
    const next = source[i + 1] ?? '';
    if (quote !== null) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || (!isCss && ch === '`')) {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }
    if (!isCss && ch === '/' && next === '/') {
      const end = source.indexOf('\n', i + 2);
      const stop = end === -1 ? source.length : end;
      out += ' '.repeat(stop - i);
      i = stop;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function maskRange(source: string, start: number, end: number): string {
  return source.slice(0, start) + source.slice(start, end).replace(/[^\n]/g, ' ') + source.slice(end);
}

function findThemeBlock(css: string): { body: string; start: number; end: number } | null {
  const match = /@theme(?:\s+static)?\s*\{([\s\S]*?)\}/.exec(css);
  if (match === null || match[1] === undefined) return null;
  return { body: match[1], start: match.index, end: match.index + match[0].length };
}

function normalizeFontStack(value: string): string {
  return value
    .replace(/"/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ', ')
    .trim();
}

function findTypographyViolations(relPath: string, rawContent: string): string[] {
  const isCss = relPath.endsWith('.css');
  let cleaned = stripComments(rawContent, isCss);

  if (relPath === 'apps/console/src/styles.css') {
    const block = findThemeBlock(cleaned);
    if (block !== null) cleaned = maskRange(cleaned, block.start, block.end);
  }

  const violations: string[] = [];
  const lines = cleaned.split('\n');

  lines.forEach((line, index) => {
    const loc = `${relPath}:${index + 1}`;
    for (const match of line.matchAll(TAILWIND_BUILTIN_OR_REMOVED_SIZE_RE)) {
      violations.push(`${loc}: built-in or removed Tailwind font size "${match[0]}"`);
    }
    for (const match of line.matchAll(TAILWIND_ARBITRARY_SIZE_RE)) {
      violations.push(`${loc}: arbitrary Tailwind font size "${match[0]}"`);
    }
    for (const match of line.matchAll(TAILWIND_TYPED_LENGTH_RE)) {
      violations.push(`${loc}: typed Tailwind font size "${match[0]}"`);
    }
    for (const match of line.matchAll(CSS_FONT_SIZE_RE)) {
      const value = (match[1] ?? '').trim();
      if (value !== 'inherit' && !ALLOWED_CSS_VAR_RE.test(value)) {
        violations.push(`${loc}: hardcoded CSS font-size "${match[0].trim()}"`);
      }
    }
    if (isCss) {
      for (const match of line.matchAll(CSS_FONT_SHORTHAND_RE)) {
        const value = (match[1] ?? '').trim();
        if (CSS_LITERAL_SIZE_RE.test(value)) {
          violations.push(`${loc}: hardcoded CSS font shorthand "${match[0].trim()}"`);
        }
      }
      if (/--text-[\w-]+\s*:/.test(line)) {
        violations.push(`${loc}: custom --text-* token declared outside @theme`);
      }
    } else {
      for (const match of line.matchAll(JSX_FONT_SIZE_ATTR_RE)) {
        violations.push(`${loc}: JSX fontSize attribute "${match[0]}"`);
      }
      for (const match of line.matchAll(OBJECT_FONT_SIZE_PROP_RE)) {
        const value = (match[1] ?? '').trim();
        const allowed = ALLOWED_STYLE_VAR_RE.test(value) || value === "'inherit'";
        if (!allowed) {
          violations.push(`${loc}: hardcoded inline fontSize "${match[0].trim()}"`);
        }
      }
      for (const match of line.matchAll(OBJECT_FONT_SHORTHAND_RE)) {
        violations.push(`${loc}: hardcoded inline font shorthand "${match[0].trim()}"`);
      }
    }
  });

  return violations;
}

async function listConsoleSourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === 'locales' || entry.name === 'theme') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listConsoleSourceFiles(full)));
    } else if (/\.(ts|tsx|css)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files.sort();
}

describe('console typography aligned with Notifuse design tokens', () => {
  it('defines the 5 Tailwind text tokens equal to typographyTokens and disables default text-* sizes', async () => {
    const antdDefault = readAntdDefaultTokens();
    const css = stripComments(await readFile(path.join(consoleSrc, 'styles.css'), 'utf8'), true);
    const matches = [...css.matchAll(/@theme(?:\s+static)?\s*\{([\s\S]*?)\}/g)];
    expect(matches).toHaveLength(1);
    const body = matches[0]?.[1] ?? '';

    expect(body).toMatch(/--text-\*\s*:\s*initial\s*;/);

    const declaredSizes: Record<string, string> = {};
    for (const match of body.matchAll(/--text-([a-z]+)\s*:\s*([^;]+);/g)) {
      const name = match[1];
      const value = match[2];
      if (name !== undefined && value !== undefined) declaredSizes[name] = value.trim();
    }

    expect(declaredSizes).toEqual({
      caption: `${typographyTokens.caption.size}px`,
      body: `${typographyTokens.body.size}px`,
      title: `${typographyTokens.title.size}px`,
      page: `${typographyTokens.page.size}px`,
      figure: `${typographyTokens.figure.size}px`,
    });

    const fontSans = /--font-sans\s*:\s*([^;]+);/.exec(body)?.[1];
    const fontMono = /--font-mono\s*:\s*([^;]+);/.exec(body)?.[1];
    expect(fontSans).toBeDefined();
    expect(fontMono).toBeDefined();
    expect(normalizeFontStack(fontSans ?? '')).toBe(normalizeFontStack(antdDefault.fontFamily));
    expect(normalizeFontStack(fontMono ?? '')).toBe(normalizeFontStack(antdDefault.fontFamilyCode));

    const rootLineHeight = /html\s*,\s*body\s*,\s*#root\s*\{[^}]*line-height\s*:\s*([0-9.]+)\s*;/.exec(css)?.[1];
    expect(rootLineHeight).toBeDefined();
    expect(Number(rootLineHeight)).toBeCloseTo(typographyTokens.body.lineHeight, 4);

    const pageLineHeight = /--text-page--line-height\s*:\s*([0-9.]+)\s*;/.exec(body)?.[1];
    const figureLineHeight = /--text-figure--line-height\s*:\s*([0-9.]+)\s*;/.exec(body)?.[1];
    expect(pageLineHeight).toBeDefined();
    expect(figureLineHeight).toBeDefined();
    expect(Number(pageLineHeight)).toBeCloseTo(typographyTokens.page.lineHeight, 4);
    expect(Number(figureLineHeight)).toBeCloseTo(typographyTokens.figure.lineHeight, 4);
  });

  it('wires typographyTokens and Notifuse controlHeight tokens in apps/console/src/theme/antd.ts', async () => {
    const ts = stripComments(await readFile(path.join(consoleSrc, 'theme/antd.ts'), 'utf8'), false);
    expect(ts).toContain('fontSize: typographyTokens.body.size');
    expect(ts).toContain('controlHeight: typographyTokens.controlHeight');
    expect(ts).toContain('controlHeightSM: typographyTokens.controlHeightSM');
    expect(ts).toContain('controlHeightLG: typographyTokens.controlHeightLG');
  });

  it('forbids hardcoded or removed font sizes across apps/console/src outside @theme', async () => {
    const files = await listConsoleSourceFiles(consoleSrc);
    expect(files.length).toBeGreaterThan(40);

    const violations: string[] = [];
    for (const fullPath of files) {
      const relPath = path.relative(repoRoot, fullPath).split(path.sep).join('/');
      const content = await readFile(fullPath, 'utf8');
      violations.push(...findTypographyViolations(relPath, content));
    }
    expect(violations).toEqual([]);
  });

  it('catches every forbidden hardcoded or removed font size pattern and accepts the 5 scale tokens', () => {
    const badTsx = [
      '<span className="text-[13px] !text-[13.5px] [&_dt]:text-[12.5px] text-[0.875rem] text-[inherit] text-(length:--a)">',
      '<span className="text-xs text-sm text-small !text-small text-base text-lg text-xl text-2xl sm:text-sm/5 !text-lg">',
      '<text fontSize="11">a</text><text fontSize={12}>b</text>',
      '<div style={{ fontSize: 14, font: "500 13px/1.4 sans-serif" }} />',
      '<div style={{ fontSize: "13px" }} />',
    ].join('\n');

    expect(findTypographyViolations('apps/console/src/sample.tsx', badTsx)).toEqual([
      'apps/console/src/sample.tsx:1: arbitrary Tailwind font size "text-[13px]"',
      'apps/console/src/sample.tsx:1: arbitrary Tailwind font size "!text-[13.5px]"',
      'apps/console/src/sample.tsx:1: arbitrary Tailwind font size "[&_dt]:text-[12.5px]"',
      'apps/console/src/sample.tsx:1: arbitrary Tailwind font size "text-[0.875rem]"',
      'apps/console/src/sample.tsx:1: arbitrary Tailwind font size "text-[inherit]"',
      'apps/console/src/sample.tsx:1: typed Tailwind font size "text-(length:--a)"',
      'apps/console/src/sample.tsx:2: built-in or removed Tailwind font size "text-xs"',
      'apps/console/src/sample.tsx:2: built-in or removed Tailwind font size "text-sm"',
      'apps/console/src/sample.tsx:2: built-in or removed Tailwind font size "text-small"',
      'apps/console/src/sample.tsx:2: built-in or removed Tailwind font size "!text-small"',
      'apps/console/src/sample.tsx:2: built-in or removed Tailwind font size "text-base"',
      'apps/console/src/sample.tsx:2: built-in or removed Tailwind font size "text-lg"',
      'apps/console/src/sample.tsx:2: built-in or removed Tailwind font size "text-xl"',
      'apps/console/src/sample.tsx:2: built-in or removed Tailwind font size "text-2xl"',
      'apps/console/src/sample.tsx:2: built-in or removed Tailwind font size "sm:text-sm/5"',
      'apps/console/src/sample.tsx:2: built-in or removed Tailwind font size "!text-lg"',
      'apps/console/src/sample.tsx:3: JSX fontSize attribute "fontSize="11""',
      'apps/console/src/sample.tsx:3: JSX fontSize attribute "fontSize={12}"',
      'apps/console/src/sample.tsx:4: hardcoded inline fontSize "fontSize: 14"',
      'apps/console/src/sample.tsx:4: hardcoded inline font shorthand "font: "500 13px/1.4 sans-serif""',
      'apps/console/src/sample.tsx:5: hardcoded inline fontSize "fontSize: "13px""',
    ]);

    const badCss = [
      '.a { font-size: 14px; }',
      '.b { font-size: var(--text-small); }',
      '.c { font: 500 13px/1.4 sans-serif; }',
      ':root { --text-foo: 15px; }',
    ].join('\n');
    expect(findTypographyViolations('apps/console/src/extra.css', badCss)).toEqual([
      'apps/console/src/extra.css:1: hardcoded CSS font-size "font-size: 14px"',
      'apps/console/src/extra.css:2: hardcoded CSS font-size "font-size: var(--text-small)"',
      'apps/console/src/extra.css:3: hardcoded CSS font shorthand "font: 500 13px/1.4 sans-serif"',
      'apps/console/src/extra.css:4: custom --text-* token declared outside @theme',
    ]);

    const goodTsx = [
      '// text-[13px] text-sm text-small fontSize="11" in comment',
      '<span className="text-caption text-body text-title text-page text-figure !text-caption [&_dt]:text-caption">',
      '<span className="text-base-content text-base-content/70 text-primary text-left text-right text-center text-ellipsis">',
      '<div style={{ fontSize: "var(--text-body)" }} />',
    ].join('\n');
    expect(findTypographyViolations('apps/console/src/good.tsx', goodTsx)).toEqual([]);

    const goodCss = [
      '/* font-size: 14px; */',
      '.a { font-size: var(--text-body); }',
      '.b { font-size: var(--text-caption); }',
      '.c { font-size: inherit; }',
    ].join('\n');
    expect(findTypographyViolations('apps/console/src/good.css', goodCss)).toEqual([]);
  });
});
