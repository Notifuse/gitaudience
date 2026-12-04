import { access, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cssColors, radii } from '../../apps/console/src/theme/palette.js';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const consoleSrc = path.join(repoRoot, 'apps/console/src');

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

async function listConsoleSourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === 'locales') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listConsoleSourceFiles(full)));
    } else if (/\.(ts|tsx|css)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files.sort();
}

describe('console theme parity (spec §2, §3.2, §7, #132)', () => {
  it('declares every @theme color equal to palette.ts and resets default Tailwind colors', async () => {
    const css = stripCssComments(await readFile(path.join(consoleSrc, 'styles.css'), 'utf8'));
    const match = /@theme(?:\s+static)?\s*\{([\s\S]*?)\}/.exec(css);
    expect(match).not.toBeNull();
    const body = match?.[1] ?? '';

    expect(body).toMatch(/--color-\*\s*:\s*initial\s*;/);

    const declaredColors: Record<string, string> = {};
    for (const entry of body.matchAll(/--color-([a-z0-9-]+)\s*:\s*([^;]+);/g)) {
      const name = entry[1];
      const value = entry[2];
      if (name !== undefined && value !== undefined) {
        declaredColors[name] = value.trim().toUpperCase();
      }
    }

    const expectedColors = Object.fromEntries(
      Object.entries(cssColors).map(([key, value]) => [key, value.toUpperCase()]),
    );
    expect(declaredColors).toEqual(expectedColors);
  });

  it('uses only declared color tokens in var(--color-*) across apps/console/src (#132)', async () => {
    const unknown: string[] = [];
    for (const fullPath of await listConsoleSourceFiles(consoleSrc)) {
      const relPath = path.relative(repoRoot, fullPath).split(path.sep).join('/');
      const source = stripCssComments(await readFile(fullPath, 'utf8'));
      for (const use of source.matchAll(/var\(--color-([a-z0-9-]+)/g)) {
        const name = use[1];
        if (name !== undefined && !(name in cssColors)) unknown.push(`${relPath}: --color-${name}`);
      }
    }
    expect(unknown).toEqual([]);
  });

  it('declares the 8/6/4 px radii tokens and light color-scheme in styles.css', async () => {
    const css = stripCssComments(await readFile(path.join(consoleSrc, 'styles.css'), 'utf8'));
    const body = /@theme(?:\s+static)?\s*\{([\s\S]*?)\}/.exec(css)?.[1] ?? '';

    const declaredRadii: Record<string, string> = {};
    for (const entry of body.matchAll(/--radius-([a-z0-9-]+)\s*:\s*([^;]+);/g)) {
      const name = entry[1];
      const value = entry[2];
      if (name !== undefined && value !== undefined) {
        declaredRadii[name] = value.trim();
      }
    }

    expect(declaredRadii).toEqual({
      box: `${radii.box}px`,
      field: `${radii.field}px`,
      selector: `${radii.selector}px`,
    });

    expect(css).toMatch(/:root\s*\{[^}]*color-scheme\s*:\s*light\s*;/);
  });

  it('removes Outfit fonts, piste E and sunset remnants, and restricts antd CSS overrides to the six spec rules', async () => {
    const css = stripCssComments(await readFile(path.join(consoleSrc, 'styles.css'), 'utf8'));
    const credits = await readFile(path.join(consoleSrc, 'assets/CREDITS.md'), 'utf8');

    expect(css).not.toMatch(/@font-face/i);
    expect(css).not.toMatch(/Outfit/i);
    expect(credits).not.toMatch(/Outfit/i);
    await expect(access(path.join(consoleSrc, 'assets/fonts'))).rejects.toThrow();
    await expect(access(path.join(consoleSrc, 'theme.ts'))).rejects.toThrow();
    await expect(access(path.join(consoleSrc, 'theme/sunset.ts'))).rejects.toThrow();

    expect(css).not.toMatch(
      /--(?:jade|mint|bg|surf|card|card2|field|btn-sec|line|line2|ink|muted|soft|lav|navy|citron|orange|warn-bg|warn-fg|err|err-fg)\s*:/,
    );
    expect(css).toMatch(/:focus-visible[^{]*\{[^}]*outline\s*:\s*2px\s+solid\s+var\(--color-primary-text\)\s*;/);
    expect(css).toMatch(/\.bg-neutral\s+:focus-visible[^{]*\{[^}]*outline-color\s*:\s*var\(--color-base-100\)\s*;/);
    // Sur la photo des parcours (en-têtes hors carte marqués `data-on-photo`), l'anneau passe en base-100 (§2.7, §4.1).
    expect(css).toMatch(
      /\[data-on-photo\]\s+:focus-visible[^{]*\{[^}]*outline-color\s*:\s*var\(--color-base-100\)\s*;/,
    );

    // Seules les six règles CSS de la spec §7 point 4 ciblent des classes `.ant-*` (hors exclusions `:not(.ant-btn)` du focus).
    const antdRuleSelectors = [...css.matchAll(/([^{}@]+)\{[^{}]+\}/g)]
      .map((match) => (match[1] ?? '').replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').trim())
      .filter((selector) => /\.ant-/.test(selector) && !selector.includes(':focus-visible'));

    expect(antdRuleSelectors).toEqual([
      '.ant-btn-color-default.ant-btn-variant-dashed',
      '.ant-btn-color-default.ant-btn-variant-filled',
      '.ant-btn-color-default.ant-btn-background-ghost',
      '.bg-neutral .ant-btn-color-default.ant-btn-background-ghost',
      '.ant-btn-color-primary:not(.ant-btn-variant-solid)',
      '.ant-btn-color-primary.ant-btn-variant-filled, .ant-btn-color-primary.ant-btn-variant-text',
      '.ant-modal-container, .ant-drawer-section',
    ]);
  });

  it('draws native checkboxes and radios like antd ones: control-border at rest, violet when checked, focus ring (#132)', async () => {
    const css = stripCssComments(await readFile(path.join(consoleSrc, 'styles.css'), 'utf8'));
    const rules = [...css.matchAll(/([^{}@]+)\{([^{}]+)\}/g)].map((match) => ({
      selector: (match[1] ?? '').replace(/\s+/g, ' ').trim(),
      body: match[2] ?? '',
    }));
    const ruleFor = (selector: string): string => rules.find((rule) => rule.selector === selector)?.body ?? '';

    // Au repos : plus de rendu du navigateur (dont le contour ne se règle pas), contour `control-border` (>= 3 : 1).
    const rest = ruleFor('input[type="checkbox"], input[type="radio"]');
    expect(rest).toMatch(/appearance\s*:\s*none\s*;/);
    expect(rest).toMatch(/border\s*:\s*1px\s+solid\s+var\(--color-control-border\)\s*;/);
    expect(rest).toMatch(/background-color\s*:\s*var\(--color-base-100\)\s*;/);
    // Cochées : violet `primary` (décision 8), comme les cases antd.
    const checked = ruleFor('input[type="checkbox"]:checked, input[type="radio"]:checked');
    expect(checked).toMatch(/border-color\s*:\s*var\(--color-primary\)\s*;/);
    expect(checked).toMatch(/background-color\s*:\s*var\(--color-primary\)\s*;/);
    // Focus clavier : même anneau que le reste de la console.
    const focus = ruleFor('input[type="checkbox"]:focus-visible, input[type="radio"]:focus-visible');
    expect(focus).toMatch(/outline\s*:\s*2px\s+solid\s+var\(--color-primary-text\)\s*;/);
  });

  it('draws the OTP boxes of the login page with control-border at rest, not the text field btn-border (#132)', async () => {
    const source = await readFile(path.join(consoleSrc, 'pages/LoginPage.tsx'), 'utf8');
    const otpClasses = /className=\{`h-\[52px\][^`]*`\}/.exec(source)?.[0] ?? '';
    expect(otpClasses).toContain('border-control-border');
    expect(otpClasses).not.toContain('border-btn-border');
    expect(otpClasses).toContain('focus:border-primary');
  });

  it('removes brand-on-photo everywhere because base-100 is already white in the light pastel theme (spec §7 point 3)', async () => {
    const files = await listConsoleSourceFiles(consoleSrc);
    const violations: string[] = [];
    for (const fullPath of files) {
      const relPath = path.relative(repoRoot, fullPath).split(path.sep).join('/');
      const raw = await readFile(fullPath, 'utf8');
      if (/brand-on-photo/.test(raw)) {
        violations.push(relPath);
      }
    }
    expect(violations).toEqual([]);
  });

  it('removes ga-btn-primary, btnSecondary, and btnCard imitations across apps/console/src', async () => {
    const files = await listConsoleSourceFiles(consoleSrc);
    const violations: string[] = [];
    for (const fullPath of files) {
      const relPath = path.relative(repoRoot, fullPath).split(path.sep).join('/');
      const raw = await readFile(fullPath, 'utf8');
      if (/\b(?:ga-btn-primary|btnSecondary|btnCard)\b/.test(raw)) {
        violations.push(relPath);
      }
    }
    expect(violations).toEqual([]);
  });

  it('removes beveled folder tabs, custom ga-tip tooltips, and hardcoded non-antd font families across apps/console/src', async () => {
    const files = await listConsoleSourceFiles(consoleSrc);
    const violations: string[] = [];
    for (const fullPath of files) {
      const relPath = path.relative(repoRoot, fullPath).split(path.sep).join('/');
      const raw = await readFile(fullPath, 'utf8');
      const cleaned = relPath.endsWith('.css') ? stripCssComments(raw) : raw;
      for (const pattern of [
        /\bga-ptab-active\b/,
        /\bga-folder-tab\b/,
        /\bga-tip(?:box(?:-(?:up|right|compact))?)?\b/,
        /JetBrains_Mono/,
      ]) {
        const match = pattern.exec(cleaned);
        if (match !== null) violations.push(`${relPath}: ${match[0]}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('leaves no piste E or sunset remnants, unused ga-* classes, or legacy aliases in apps/console', async () => {
    const files = await listConsoleSourceFiles(consoleSrc);
    const extraFiles = [path.join(repoRoot, 'apps/console/index.html'), path.join(consoleSrc, 'assets/CREDITS.md')];
    const violations: string[] = [];

    for (const fullPath of [...files, ...extraFiles]) {
      const relPath = path.relative(repoRoot, fullPath).split(path.sep).join('/');
      const raw = await readFile(fullPath, 'utf8');

      // Aucune trace d'Outfit, jade, mint ou sunset où que ce soit dans la console.
      for (const forbidden of [/\bOutfit\b/i, /\bjade\b/i, /\bmint\b/i, /\bsunset\b/i, /\bsunsetAlgorithm\b/]) {
        const match = forbidden.exec(raw);
        if (match !== null) violations.push(`${relPath}: legacy remnant "${match[0]}"`);
      }

      // #1B6E48 (ancien badge README sombre) ne subsiste nulle part : l'aperçu montre les fichiers SVG du site.
      if (/1B6E48/i.test(raw)) {
        violations.push(`${relPath}: piste E color 1B6E48`);
      }
    }

    // Seules les classes de barre de progression, l'id SVG du logo et les variables --ga-btn-* portent le préfixe ga-.
    const allowedGaTokens = new Set([
      'ga-star',
      'ga-btn-ink',
      'ga-btn-ink-hover',
      'ga-btn-ink-active',
      'ga-btn-soft-active',
      'ga-progress-stripes',
      'ga-progress-slide',
      'ga-progress-active',
      'ga-progress-info',
      'ga-stripe',
      'ga-progress-indeterminate',
    ]);
    for (const fullPath of files) {
      const relPath = path.relative(repoRoot, fullPath).split(path.sep).join('/');
      const raw = await readFile(fullPath, 'utf8');
      for (const match of raw.matchAll(/\bga-[a-zA-Z0-9_-]+\b/g)) {
        if (!allowedGaTokens.has(match[0])) {
          violations.push(`${relPath}: unexpected ga-* token "${match[0]}"`);
        }
      }
      for (const alias of [
        /\bcardAlt\b/,
        /\bcardWhite\b/,
        /\bpillLav\b/,
        /\bpillDark\b/,
        /\bpillOrange\b/,
        /\bpillDanger\b/,
      ]) {
        const match = alias.exec(raw);
        if (match !== null) violations.push(`${relPath}: legacy piste E alias "${match[0]}"`);
      }
    }

    const logoSrc = await readFile(path.join(consoleSrc, 'components/Logo.tsx'), 'utf8');
    if (/\btone\b/.test(logoSrc)) {
      violations.push('apps/console/src/components/Logo.tsx: dead piste E tone prop');
    }

    const langSrc = await readFile(path.join(consoleSrc, 'components/LanguageSwitch.tsx'), 'utf8');
    if (/'light'|'dark'|'bar'|\bvariant\b/.test(langSrc)) {
      violations.push('apps/console/src/components/LanguageSwitch.tsx: legacy variants');
    }

    expect(violations).toEqual([]);
  });
});
