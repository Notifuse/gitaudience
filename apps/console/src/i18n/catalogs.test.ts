import { readFile } from 'node:fs/promises';
import { memberLocales } from '@gitaudience/shared';
import { setupI18n } from '@lingui/core';
import { formatter } from '@lingui/format-po';
import { describe, expect, it } from 'vitest';
import config from '../../lingui.config.js';
import { detectLocale } from './locale.js';

const po = formatter();

async function catalog(locale: string): Promise<Record<string, string>> {
  const path = new URL(`../locales/${locale}/messages.po`, import.meta.url);
  const parsed = await po.parse(await readFile(path, 'utf8'), {
    locale,
    sourceLocale: 'en',
    filename: path.pathname,
  });
  return Object.fromEntries(
    Object.entries(parsed ?? {}).map(([id, entry]) => [
      id,
      entry.translation || (locale === 'en' ? (entry.message ?? '') : ''),
    ]),
  );
}

async function catalogByMessage(locale: string): Promise<Record<string, string>> {
  const path = new URL(`../locales/${locale}/messages.po`, import.meta.url);
  const parsed = await po.parse(await readFile(path, 'utf8'), {
    locale,
    sourceLocale: 'en',
    filename: path.pathname,
  });
  return Object.fromEntries(
    Object.values(parsed ?? {}).flatMap((entry) => {
      if (entry.message === undefined || (entry.context !== undefined && entry.context !== '')) return [];
      return [[entry.message, entry.translation || (locale === 'en' ? entry.message : '')]];
    }),
  );
}

/** Extracts top-level ICU placeholder variable names (`{name}` / `{name, plural, ...}`) and rich tags (`<0>`, `</0>`). */
function extractPlaceholders(text: string): { vars: string[]; tags: string[] } {
  const vars = new Set<string>();
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') {
      if (depth === 0) {
        const rest = text.slice(i + 1);
        const match = /^\s*([A-Za-z0-9_]+)\s*[,}]/.exec(rest);
        if (match?.[1] !== undefined) vars.add(match[1]);
      }
      depth += 1;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
    }
  }
  const tags = [...text.matchAll(/<\/?\d+>/g)].map((m) => m[0]).sort();
  return { vars: [...vars].sort(), tags };
}

describe('Lingui catalogs (AGENTS.md §8, #71, #152)', () => {
  it('declares all 6 canonical locales (en, fr, de, es, pt-BR, zh-CN), English by default', () => {
    expect(config.locales).toEqual([...memberLocales]);
    expect(config.sourceLocale).toBe('en');
  });

  it('every message has a non-empty text, matching ICU placeholders and rich tags, and compiles in all 6 locales', async () => {
    const en = await catalog('en');
    const enKeys = Object.keys(en).sort();
    expect(enKeys.length).toBeGreaterThan(0);

    for (const locale of memberLocales) {
      const cat = await catalog(locale);
      expect(Object.keys(cat).sort(), `keys for ${locale}`).toEqual(enKeys);
      for (const [id, text] of Object.entries(cat)) {
        expect(text.trim(), `${locale} empty for ${id}`).not.toBe('');
        const src = en[id] ?? '';
        const expectedPh = extractPlaceholders(src);
        const actualPh = extractPlaceholders(text);
        expect(actualPh.vars, `${locale} vars mismatch for ${id}: "${text}"`).toEqual(expectedPh.vars);
        expect(actualPh.tags, `${locale} tags mismatch for ${id}: "${text}"`).toEqual(expectedPh.tags);
      }
      // Verify Lingui runtime can load and parse every message without syntax error.
      const messages = await catalogByMessage(locale);
      const instance = setupI18n({ locale, messages: { [locale]: messages } });
      expect(instance.locale).toBe(locale);
    }
  });

  it('detectLocale follows BCP 47 primary-language-subtag priority including en, and rejects prefix false positives (#152)', () => {
    // Explicit en in preference order must win over a later supported language!
    expect(detectLocale(['en-US', 'fr-FR'])).toBe('en');
    expect(detectLocale(['en-GB', 'de-DE'])).toBe('en');
    expect(detectLocale([])).toBe('en');

    // Supported primary subtags & regional / script variants.
    expect(detectLocale(['fr-FR', 'en'])).toBe('fr');
    expect(detectLocale(['FR'])).toBe('fr');
    expect(detectLocale(['nl-NL', 'fr-CA', 'en'])).toBe('fr');
    expect(detectLocale(['de-DE', 'en-US'])).toBe('de');
    expect(detectLocale(['de-CH'])).toBe('de');
    expect(detectLocale(['nl-NL', 'de-AT'])).toBe('de');
    expect(detectLocale(['es-ES', 'en'])).toBe('es');
    expect(detectLocale(['es-419'])).toBe('es');
    expect(detectLocale(['pt-BR'])).toBe('pt-BR');
    expect(detectLocale(['pt-PT'])).toBe('pt-BR');
    expect(detectLocale(['pt'])).toBe('pt-BR');
    expect(detectLocale(['pt_BR'])).toBe('pt-BR');
    expect(detectLocale(['zh-CN'])).toBe('zh-CN');
    expect(detectLocale(['ZH_cn'])).toBe('zh-CN');
    expect(detectLocale(['zh-Hans', 'en'])).toBe('zh-CN');
    expect(detectLocale(['zh-Hans-CN'])).toBe('zh-CN');
    expect(detectLocale(['zh-SG'])).toBe('zh-CN');
    expect(detectLocale(['zh-TW'])).toBe('zh-CN');
    expect(detectLocale(['zh-HK'])).toBe('zh-CN');
    expect(detectLocale(['zh-Hant'])).toBe('zh-CN');

    // ISO 639-3 prefix false positives must NOT match 2-letter primary subtags!
    expect(detectLocale(['frr'])).toBe('en');
    expect(detectLocale(['est'])).toBe('en');
    expect(detectLocale(['del'])).toBe('en');
    expect(detectLocale(['zha'])).toBe('en');
    expect(detectLocale(['ptp'])).toBe('en');
    expect(detectLocale(['', '   ', 'ja-JP', 'ko-KR'])).toBe('en');
  });

  it('T21.29 renders real catalogs for calibration counter and breakdown across 0, 1 and plural counts in all 6 locales', async () => {
    const counterId = '{0} / {1, plural, one {# stargazer processed} other {# stargazers processed}}';
    const detailId = '{enriched} enriched · {toReview} to review · {skipped} skipped · {error} in error';

    const en = setupI18n({ locale: 'en', messages: { en: await catalogByMessage('en') } });
    const fr = setupI18n({ locale: 'fr', messages: { fr: await catalogByMessage('fr') } });

    expect(en._(counterId, { 0: 0, 1: 1 })).toBe('0 / 1 stargazer processed');
    expect(en._(counterId, { 0: 1, 1: 50 })).toBe('1 / 50 stargazers processed');
    expect(en._(detailId, { enriched: 0, toReview: 0, skipped: 0, error: 0 })).toBe(
      '0 enriched · 0 to review · 0 skipped · 0 in error',
    );
    expect(en._(detailId, { enriched: 1, toReview: 2, skipped: 1, error: 3 })).toBe(
      '1 enriched · 2 to review · 1 skipped · 3 in error',
    );

    expect(fr._(counterId, { 0: 0, 1: 1 })).toBe('0 / 1 stargazer traité');
    expect(fr._(counterId, { 0: 1, 1: 50 })).toBe('1 / 50 stargazers traités');
    expect(fr._(detailId, { enriched: 0, toReview: 0, skipped: 0, error: 0 })).toBe(
      '0 enrichi · 0 à revoir · 0 ignoré · 0 en erreur',
    );
    expect(fr._(detailId, { enriched: 1, toReview: 1, skipped: 1, error: 1 })).toBe(
      '1 enrichi · 1 à revoir · 1 ignoré · 1 en erreur',
    );
    expect(fr._(detailId, { enriched: 3, toReview: 2, skipped: 4, error: 1 })).toBe(
      '3 enrichis · 2 à revoir · 4 ignorés · 1 en erreur',
    );

    // Every additional locale also formats 0, 1 and plural counts cleanly without raw placeholders.
    for (const locale of ['de', 'es', 'pt-BR', 'zh-CN'] as const) {
      const i18n = setupI18n({ locale, messages: { [locale]: await catalogByMessage(locale) } });
      for (const [a, b] of [
        [0, 1],
        [1, 50],
      ] as const) {
        const rendered = i18n._(counterId, { 0: a, 1: b });
        expect(rendered, `${locale} counter ${a}/${b}`).toContain(`${a} / ${b}`);
        expect(rendered, `${locale} counter ${a}/${b}`).not.toMatch(/[{}#]/);
      }
      const detail = i18n._(detailId, { enriched: 3, toReview: 2, skipped: 1, error: 0 });
      expect(detail, `${locale} detail`).toContain('3');
      expect(detail, `${locale} detail`).toContain('2');
      expect(detail, `${locale} detail`).not.toMatch(/[{}]/);
    }
  });
});
