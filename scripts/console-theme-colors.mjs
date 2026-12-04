#!/usr/bin/env node
// Conversion automatique des couleurs et rayons piste E vers les jetons daisyUI « pastel »
// dans `apps/console/src` (`docs/identite-graphique.md` §2, §3.2, §7).
//
// Usage :
//   node scripts/console-theme-colors.mjs                 # simulation (affiche le résumé et le rapport)
//   node scripts/console-theme-colors.mjs --write         # applique les remplacements sur disque
//   node scripts/console-theme-colors.mjs --report <path> # écrit le rapport Markdown des cas non traités

import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const defaultTargetDir = path.join(repoRoot, 'apps/console/src');

// Classes Tailwind arbitraires `[#RRGGBB]` (avec préfixes de variantes, `!` et `/NN` optionnels).
const ARBITRARY_COLOR_CLASS_RE =
  /(?<![\w-])((?:(?:[\w[\]&:_-]+):)*)(!?)(text|bg|border|border-[trblxyse]|outline|divide|accent)-\[#([0-9a-fA-F]{3,8})\](?:\/(\d+))?(?![\w-])/g;

// Rayons en dur `rounded-[Npx]` (avec préfixes de variantes, `!` et direction optionnels).
const HARDCODED_ROUNDED_RE = /(?<![\w-])((?:(?:[\w[\]&:_-]+):)*)(!?)rounded(-[trblse]{1,2})?-\[(\d+)px\](?![\w-])/g;

// Motifs détectés dans le rapport des cas non traités après conversion automatique.
const HEX_COLOR_RE = /(?<![\w&])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F\w-])/g;
const FUNC_COLOR_RE = /(?<![a-zA-Z0-9-])(?:rgba?|hsla?|oklch|oklab|hwb|lch|lab)\s*\(/gi;
const TAILWIND_DEFAULT_PALETTE_RE =
  /(?<![\w-])(?:(?:[\w[\]&:_-]+):)*!?(?:text|bg|border|border-[trblxyse]|outline|divide|ring|fill|stroke|from|to|via|accent|decoration|placeholder|caret|shadow)-(?:white|black|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})(?:\/[\w.[\]-]+)?(?![\w-])/g;
const ANY_ROUNDED_ARBITRARY_RE = /(?<![\w-])(?:(?:[\w[\]&:_-]+):)*!?rounded(?:-[trblse]{1,2})?-\[[^\]]+\]/g;

/**
 * Table de conversion mécanique d'après `docs/identite-graphique.md`
 * (§2.2 teintes douces oklab, §2.3 transparences AA, §2.7 contrastes, §4.6 filets).
 *
 * Renvoie `null` pour tout cas ambigu ou contextuel afin qu'il figure dans le rapport
 * des cas non traités et soit corrigé à la main d'après la spec.
 */
export function mapArbitraryColorClass({ variants, important, prop, hex, alpha }) {
  const upper = hex.toUpperCase();
  const isHover = /(?:^|:)hover:$/.test(variants);
  const isDisabled = /(?:^|:)disabled:/.test(variants);
  const baseProp = prop.startsWith('border-') ? 'border' : prop;

  let token = null;

  if (baseProp === 'text') {
    switch (upper) {
      case '121314':
        if (alpha === undefined) token = 'base-content';
        else if (alpha === '75' || alpha === '80' || alpha === '85') token = 'base-content/80';
        break;
      case '1B6E48':
        if (alpha === undefined) token = isHover ? 'primary-text-hover' : 'primary-text';
        break;
      case '155739':
      case '145336':
        if (alpha === undefined && isHover) token = 'primary-text-hover';
        break;
      case '5C5F66':
      case '7E828B':
        if (alpha === undefined) {
          token = isDisabled ? 'base-content/20' : 'base-content/70';
        }
        break;
      case '7A3410':
        if (alpha === undefined || alpha === '90') token = 'warning-content';
        break;
      case 'C2541A':
      case 'C8372D':
      case '9A3A12':
      case '9E241C':
      case '9A4B16':
        if (alpha === undefined) token = 'error-content';
        break;
      default:
        break;
    }
  } else if (baseProp === 'bg') {
    switch (upper) {
      case '121314':
        if (alpha === undefined) token = 'neutral';
        else if (alpha === '5' && isHover) token = 'base-content/10';
        break;
      case '1B6E48':
      case '2F9E6A':
        if (alpha === undefined) token = 'primary';
        break;
      case '155739':
      case '145336':
        if (alpha === undefined && isHover) token = 'primary-hover';
        break;
      case 'DADBE0':
      case 'F4F5F6':
        if (alpha === undefined) token = 'base-100';
        break;
      case 'EBECEE':
        if (alpha === undefined) token = 'base-200';
        break;
      case 'E4E5E8':
      case 'EDEEF0':
      case 'ECEDEF':
        if (alpha === undefined) token = isHover ? 'base-content/10' : 'base-300';
        break;
      case 'D8D9DE':
        if (alpha === undefined && (isHover || variants.includes(':hover]:'))) token = 'base-content/10';
        break;
      case 'E2E3E8':
        if (alpha === undefined) token = 'base-content/10';
        break;
      case 'EEF5F0':
        if (alpha === undefined) token = 'primary-soft';
        break;
      case 'CDEBD8':
        if (alpha === undefined) token = 'primary-soft';
        else if ((alpha === '40' || alpha === '45') && variants.includes('td]:')) token = 'base-content/5';
        break;
      case '2C2F45':
        if (alpha === undefined) token = 'neutral';
        break;
      case 'E4F2A6':
        if (alpha === undefined) token = 'secondary-soft';
        break;
      case 'EE7A3B':
        if (alpha === undefined) token = 'warning';
        break;
      case 'F8D9C6':
        if (alpha === undefined) token = 'warning-soft';
        break;
      case 'FDECEA':
        if (alpha === undefined) token = 'error-soft';
        break;
      default:
        break;
    }
  } else if (baseProp === 'border' || baseProp === 'divide') {
    switch (upper) {
      case '121314':
        if (alpha === undefined) token = 'base-content';
        else if (alpha === '8' || alpha === '10' || alpha === '12' || alpha === '14' || alpha === '15') {
          token = 'base-content/10';
        } else if (alpha === '18' || alpha === '20' || alpha === '28' || alpha === '35') {
          token = 'base-content/50';
        }
        break;
      case '1B6E48':
        if (alpha === undefined) token = 'primary-text';
        break;
      case '155739':
      case '145336':
        if (alpha === undefined && isHover) token = 'primary-text-hover';
        break;
      case 'D8D9DE':
      case 'E2E3E8':
      case 'ECEDEF':
        if (alpha === undefined) token = 'base-content/10';
        break;
      case '2C2F45':
        if (alpha === undefined) token = 'neutral';
        break;
      case 'CDEBD8':
        if (alpha === undefined) token = 'primary-soft-border';
        break;
      case 'C8372D':
      case 'C2541A':
        if (alpha === undefined || alpha === '45' || alpha === '50') token = 'error-content';
        break;
      default:
        break;
    }
  } else if (baseProp === 'outline') {
    if (upper === '1B6E48' && alpha === undefined) token = 'primary-text';
  } else if (baseProp === 'accent') {
    if (upper === '1B6E48' && alpha === undefined) token = 'base-content';
  }

  if (token === null) return null;
  return `${variants}${important}${prop}-${token}`;
}

/**
 * Convertit `rounded-[Npx]` vers les jetons de rayon pastel (§3.2) :
 * - `3px` : `rounded-xs` (2 px, barres et pastilles de légende) ou `rounded-selector` sur `[&_button]:` ;
 * - `4px` / `5px` : `rounded-selector` (8 px, pastilles, compteurs, initiales) ;
 * - `6px` : `rounded-field` sur les contrôles interactifs (boutons, champs, onglets), `rounded-box` ailleurs.
 */
export function mapRoundedClass({ variants, important, side, px, line }) {
  const dir = side ?? '';
  if (px === '3') {
    const token = variants.includes('button') ? 'selector' : 'xs';
    return `${variants}${important}rounded${dir}-${token}`;
  }
  if (px === '4' || px === '5') {
    return `${variants}${important}rounded${dir}-selector`;
  }
  if (px === '6') {
    const looksLikeField =
      /\b(?:cursor-pointer|cursor-not-allowed|focus:|h-7\b|h-11\b|h-\[30px\]|h-\[38px\]|h-\[54px\]|ga-ptab-active|<input\b|<button\b|<select\b)/.test(
        line,
      );
    const token = looksLikeField ? 'field' : 'box';
    return `${variants}${important}rounded${dir}-${token}`;
  }
  return null;
}

/** Supprime les commentaires en préservant les sauts de ligne. */
function stripComments(source, isCss) {
  let out = '';
  let i = 0;
  let quote = null;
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

function maskThemeBlock(css) {
  return css.replace(/@theme(?:\s+static)?\s*\{[\s\S]*?\}/, (match) => match.replace(/[^\n]/g, ' '));
}

function scanUnhandled(relPath, content) {
  const isCss = relPath.endsWith('.css');
  let cleaned = stripComments(content, isCss);
  if (relPath === 'apps/console/src/styles.css') cleaned = maskThemeBlock(cleaned);

  const items = [];
  const lines = cleaned.split('\n');
  lines.forEach((line, index) => {
    const lineNo = index + 1;
    const arbitrarySpans = [];

    for (const m of line.matchAll(ARBITRARY_COLOR_CLASS_RE)) {
      arbitrarySpans.push([m.index, m.index + m[0].length]);
      items.push({ file: relPath, line: lineNo, kind: 'arbitrary-color', token: m[0], snippet: line.trim() });
    }
    for (const m of line.matchAll(HEX_COLOR_RE)) {
      const inside = arbitrarySpans.some(([from, to]) => m.index >= from && m.index < to);
      if (!inside) {
        items.push({ file: relPath, line: lineNo, kind: 'raw-hex', token: m[0], snippet: line.trim() });
      }
    }
    for (const m of line.matchAll(FUNC_COLOR_RE)) {
      items.push({ file: relPath, line: lineNo, kind: 'color-function', token: m[0].trim(), snippet: line.trim() });
    }
    for (const m of line.matchAll(TAILWIND_DEFAULT_PALETTE_RE)) {
      items.push({ file: relPath, line: lineNo, kind: 'tailwind-default', token: m[0], snippet: line.trim() });
    }
    for (const m of line.matchAll(ANY_ROUNDED_ARBITRARY_RE)) {
      items.push({ file: relPath, line: lineNo, kind: 'rounded', token: m[0], snippet: line.trim() });
    }
  });
  return items;
}

export function transformSource(content) {
  let colorReplacements = 0;
  let radiusReplacements = 0;

  const lines = content.split('\n');
  const nextLines = lines.map((line) => {
    let updated = line.replace(ARBITRARY_COLOR_CLASS_RE, (full, variants, important, prop, hex, alpha) => {
      const mapped = mapArbitraryColorClass({ variants, important, prop, hex, alpha });
      if (mapped === null) return full;
      colorReplacements += 1;
      return mapped;
    });

    updated = updated.replace(HARDCODED_ROUNDED_RE, (full, variants, important, side, px) => {
      const mapped = mapRoundedClass({ variants, important, side, px, line: updated });
      if (mapped === null) return full;
      radiusReplacements += 1;
      return mapped;
    });

    return updated;
  });

  return {
    output: nextLines.join('\n'),
    colorReplacements,
    radiusReplacements,
  };
}

async function listTargetFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name === 'locales' || entry.name === 'theme') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listTargetFiles(full)));
    } else if (/\.(ts|tsx|css)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files.sort();
}

function formatMarkdownReport({ mode, filesChanged, colorReplacements, radiusReplacements, unhandled }) {
  const byKind = new Map();
  for (const item of unhandled) {
    byKind.set(item.kind, (byKind.get(item.kind) ?? 0) + 1);
  }

  const lines = [
    '# Rapport de conversion automatique (`scripts/console-theme-colors.mjs`)',
    '',
    `- Mode : \`${mode}\``,
    `- Fichiers modifiés : **${filesChanged}**`,
    `- Remplacements de couleurs arbitraires : **${colorReplacements}**`,
    `- Remplacements de rayons \`rounded-[Npx]\` : **${radiusReplacements}**`,
    `- Cas non traités restants : **${unhandled.length}**`,
    '',
  ];

  if (unhandled.length === 0) {
    lines.push('Aucun cas non traité.');
    return `${lines.join('\n')}\n`;
  }

  lines.push('## Répartition des cas non traités', '');
  for (const [kind, count] of [...byKind.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`- \`${kind}\` : ${count}`);
  }
  lines.push('', '## Détail par fichier', '');

  const byFile = new Map();
  for (const item of unhandled) {
    const list = byFile.get(item.file) ?? [];
    list.push(item);
    byFile.set(item.file, list);
  }

  for (const [file, items] of byFile) {
    lines.push(`### \`${file}\` (${items.length})`, '');
    for (const item of items) {
      lines.push(`- L${item.line} [\`${item.kind}\`] \`${item.token}\``);
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

async function main() {
  const args = process.argv.slice(2);
  const shouldWrite = args.includes('--write');
  const reportIndex = args.indexOf('--report');
  const reportPath = reportIndex === -1 ? null : (args[reportIndex + 1] ?? null);

  const files = await listTargetFiles(defaultTargetDir);
  let filesChanged = 0;
  let totalColors = 0;
  let totalRadii = 0;
  const unhandled = [];

  for (const fullPath of files) {
    const relPath = path.relative(repoRoot, fullPath).split(path.sep).join('/');
    const raw = await readFile(fullPath, 'utf8');
    const isCss = relPath.endsWith('.css');

    let nextContent = raw;
    if (!isCss) {
      const result = transformSource(raw);
      nextContent = result.output;
      totalColors += result.colorReplacements;
      totalRadii += result.radiusReplacements;
      if (nextContent !== raw) {
        filesChanged += 1;
        if (shouldWrite) {
          await writeFile(fullPath, nextContent, 'utf8');
        }
      }
    }

    unhandled.push(...scanUnhandled(relPath, nextContent));
  }

  const report = formatMarkdownReport({
    mode: shouldWrite ? 'write' : 'dry-run',
    filesChanged,
    colorReplacements: totalColors,
    radiusReplacements: totalRadii,
    unhandled,
  });

  if (reportPath !== null) {
    await writeFile(reportPath, report, 'utf8');
    console.log(
      `console-theme-colors (${shouldWrite ? 'write' : 'dry-run'}): ${filesChanged} files, ${totalColors} colors, ${totalRadii} radii replaced; ${unhandled.length} unhandled -> ${reportPath}`,
    );
  } else {
    process.stdout.write(report);
  }
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await main();
}
