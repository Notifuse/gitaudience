import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const consoleSrc = path.join(repoRoot, 'apps/console/src');

// Couleurs écrites en dur : hexadécimal (#RGB, #RGBA, #RRGGBB, #RRGGBBAA), notation Tailwind [#…], fonctions CSS.
const HEX_COLOR_RE = /(?<![\w&])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F\w-])/g;
const TAILWIND_ARBITRARY_HEX_RE = /\[#[0-9a-fA-F]{3,8}\]/g;
const FUNC_COLOR_RE = /(?<![a-zA-Z0-9-])(?:rgba?|hsla?|oklch|oklab|hwb|lch|lab)\s*\(/gi;

// Palette Tailwind par défaut (retirée par `--color-*: initial`, spec §1 et §7) : `neutral` sans nuance reste permis.
const TAILWIND_DEFAULT_PALETTE_RE =
  /(?<![\w-])(?:(?:[\w[\]&:_-]+):)*!?(?:text|bg|border|border-[trblxyse]|outline|divide|ring|fill|stroke|from|to|via|accent|decoration|placeholder|caret|shadow)-(?:white|black|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})(?:\/[\w.[\]-]+)?(?![\w-])/g;

// Rayons en dur `rounded-[…]` (y compris directionnels `rounded-t-[…]`, préfixés, importants).
const HARDCODED_ROUNDED_RE = /(?<![\w-])(?:(?:[\w[\]&:_-]+):)*!?rounded(?:-[trblse]{1,2})?-\[[^\]]+\]/g;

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

function findThemeBlock(css: string): { start: number; end: number } | null {
  const match = /@theme(?:\s+static)?\s*\{([\s\S]*?)\}/.exec(css);
  if (match === null) return null;
  return { start: match.index, end: match.index + match[0].length };
}

function findColorAndRadiusViolations(relPath: string, rawContent: string): string[] {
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
    const arbitrarySpans: Array<[number, number]> = [];

    for (const match of line.matchAll(TAILWIND_ARBITRARY_HEX_RE)) {
      const start = match.index;
      arbitrarySpans.push([start, start + match[0].length]);
      violations.push(`${loc}: hardcoded arbitrary color "${match[0]}"`);
    }
    for (const match of line.matchAll(HEX_COLOR_RE)) {
      const start = match.index;
      const insideArbitrary = arbitrarySpans.some(([from, to]) => start >= from && start < to);
      if (!insideArbitrary) {
        violations.push(`${loc}: hardcoded hex color "${match[0]}"`);
      }
    }
    for (const match of line.matchAll(FUNC_COLOR_RE)) {
      violations.push(`${loc}: hardcoded color function "${match[0].trim()}"`);
    }
    for (const match of line.matchAll(TAILWIND_DEFAULT_PALETTE_RE)) {
      violations.push(`${loc}: default Tailwind palette color "${match[0]}"`);
    }
    for (const match of line.matchAll(HARDCODED_ROUNDED_RE)) {
      violations.push(`${loc}: hardcoded border-radius "${match[0]}"`);
    }
  });

  return violations;
}

async function listCheckedConsoleFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === 'locales' || entry.name === 'theme') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listCheckedConsoleFiles(full)));
    } else if (/\.(ts|tsx|css)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files.sort();
}

describe('console pastel colors and radii discipline (spec §1, §3.2, §7)', () => {
  it('forbids hardcoded colors (#..., rgb/rgba, [#...], default Tailwind palette) and rounded-[...] outside theme/', async () => {
    const files = await listCheckedConsoleFiles(consoleSrc);
    expect(files.length).toBeGreaterThan(40);

    const violations: string[] = [];
    for (const fullPath of files) {
      const relPath = path.relative(repoRoot, fullPath).split(path.sep).join('/');
      const raw = await readFile(fullPath, 'utf8');
      violations.push(...findColorAndRadiusViolations(relPath, raw));
    }
    expect(violations).toEqual([]);
  });

  it('catches every forbidden hardcoded color and radius pattern and accepts pastel tokens', () => {
    const badTsx = [
      '<div className="bg-[#1B6E48] text-[#121314] hover:border-[#D8D9DE]/50" />',
      '<div style={{ color: "#9FB9D0", background: "rgba(0, 0, 0, 0.45)" }} />',
      '<svg><rect fill="#FFF" stroke="rgb(18, 19, 20)" /></svg>',
      '<div className="bg-white text-white/75 border-white/20 bg-black/30 bg-blue-500 text-neutral-500" />',
      '<div className="shadow-[0_16px_40px_rgba(18,19,20,0.28)] rounded-[6px] rounded-t-[4px] [&_button]:rounded-[3px]" />',
    ].join('\n');

    expect(findColorAndRadiusViolations('apps/console/src/sample.tsx', badTsx)).toEqual([
      'apps/console/src/sample.tsx:1: hardcoded arbitrary color "[#1B6E48]"',
      'apps/console/src/sample.tsx:1: hardcoded arbitrary color "[#121314]"',
      'apps/console/src/sample.tsx:1: hardcoded arbitrary color "[#D8D9DE]"',
      'apps/console/src/sample.tsx:2: hardcoded hex color "#9FB9D0"',
      'apps/console/src/sample.tsx:2: hardcoded color function "rgba("',
      'apps/console/src/sample.tsx:3: hardcoded hex color "#FFF"',
      'apps/console/src/sample.tsx:3: hardcoded color function "rgb("',
      'apps/console/src/sample.tsx:4: default Tailwind palette color "bg-white"',
      'apps/console/src/sample.tsx:4: default Tailwind palette color "text-white/75"',
      'apps/console/src/sample.tsx:4: default Tailwind palette color "border-white/20"',
      'apps/console/src/sample.tsx:4: default Tailwind palette color "bg-black/30"',
      'apps/console/src/sample.tsx:4: default Tailwind palette color "bg-blue-500"',
      'apps/console/src/sample.tsx:4: default Tailwind palette color "text-neutral-500"',
      'apps/console/src/sample.tsx:5: hardcoded color function "rgba("',
      'apps/console/src/sample.tsx:5: hardcoded border-radius "rounded-[6px]"',
      'apps/console/src/sample.tsx:5: hardcoded border-radius "rounded-t-[4px]"',
      'apps/console/src/sample.tsx:5: hardcoded border-radius "[&_button]:rounded-[3px]"',
    ]);

    const badCss = [
      '.tip { background: #121314; color: #ffffff; box-shadow: 0 8px 20px rgba(0, 0, 0, 0.25); }',
      '.x { color: oklch(70% 0.1 200); }',
    ].join('\n');
    expect(findColorAndRadiusViolations('apps/console/src/extra.css', badCss)).toEqual([
      'apps/console/src/extra.css:1: hardcoded hex color "#121314"',
      'apps/console/src/extra.css:1: hardcoded hex color "#ffffff"',
      'apps/console/src/extra.css:1: hardcoded color function "rgba("',
      'apps/console/src/extra.css:2: hardcoded color function "oklch("',
    ]);

    const goodTsx = [
      '// #127 #1B6E48 rgba(0,0,0,0.5) bg-white rounded-[6px] in comment',
      '<div className="bg-base-100 text-base-content text-base-content/70 border-[0.5px] border-base-300 rounded-box" />',
      '<button className="bg-neutral text-base-100 hover:bg-neutral-hover rounded-field" />',
      '<span className="bg-primary text-primary-content rounded-selector" />',
      '<span className="bg-warning-light text-warning-content rounded-selector" />',
      '<span className="bg-warning-soft border-warning-soft-border text-base-content/80 rounded-xs rounded-full" />',
      '<a href="#concurrents">Section</a>',
    ].join('\n');
    expect(findColorAndRadiusViolations('apps/console/src/good.tsx', goodTsx)).toEqual([]);

    const goodCss = [
      '/* #121314 rgba(0, 0, 0, 0.2) */',
      '@theme static { --color-base-100: #ffffff; }',
      '.box { background: var(--color-neutral); color: var(--color-base-100); }',
    ].join('\n');
    expect(findColorAndRadiusViolations('apps/console/src/styles.css', goodCss)).toEqual([]);
  });
});
