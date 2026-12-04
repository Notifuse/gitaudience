import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({
    t: (input: TemplateStringsArray | { message?: string }) =>
      'raw' in input ? input.join('') : (input.message ?? ''),
  }),
}));

import { BADGE_PREVIEW_SIZES, BadgePicker, BadgePreview } from './BadgePicker.js';

const badgeFile = (id: 'light' | 'dark' | 'compact') =>
  readFileSync(fileURLToPath(new URL(`../assets/badges/${id}.svg`, import.meta.url)), 'utf8');

describe('README badge preview (fiche 25, maquettes E-Limite, E-Reglages)', () => {
  it('shows the real badge files of the site as <img>, at their own size, with an empty alt', () => {
    for (const id of ['light', 'dark', 'compact'] as const) {
      const html = renderToStaticMarkup(<BadgePreview id={id} />);
      const size = BADGE_PREVIEW_SIZES[id];
      expect(html, id).toMatch(new RegExp(`<img src="[^"]*${id}\\.svg" width="${size.width}" height="20" alt=""/>`));
      expect(html, id).not.toContain('<svg');
    }
  });

  it('keeps the text variant as an underlined text link, without an image', () => {
    const html = renderToStaticMarkup(<BadgePreview id="text" />);
    expect(html).toContain('Audience insights by GitAudience');
    expect(html).toContain('underline');
    expect(html).not.toContain('<img');
  });

  it('opens on the light badge in the picker', () => {
    const html = renderToStaticMarkup(<BadgePicker />);
    expect(html).toMatch(/<img src="[^"]*light\.svg" width="201" height="20" alt=""\/>/);
    const light = /<button[^>]*data-testid="badge-variant-light"[^>]*>/.exec(html)?.[0] ?? '';
    expect(light).toContain('aria-checked="true"');
    expect(light).toContain('tabindex="0"');
    expect(html).toContain('[![Audience insights by GitAudience](https://www.gitaudience.com/badges/light.svg)');
  });

  it('shows the 4 styles as radio thumbnails, each with the real badge (dark on a dark ground) and its label', () => {
    const html = renderToStaticMarkup(<BadgePicker />);
    expect(html).toContain('role="radiogroup" aria-label="Badge style"');
    const radios = html.match(/<button[^>]*role="radio"[^>]*>[\s\S]*?<\/button>/g) ?? [];
    expect(radios).toHaveLength(4);
    const [light, dark, compact, text] = radios;
    for (const [radio, id, label] of [
      [light, 'light', 'Light'],
      [dark, 'dark', 'Dark'],
      [compact, 'compact', 'Compact'],
    ] as const) {
      expect(radio, id).toMatch(new RegExp(`<img src="[^"]*${id}\\.svg"`));
      expect(radio, id).toContain(`>${label}</span>`);
    }
    expect(dark).toContain('bg-base-content');
    expect(light).not.toContain('bg-base-content');
    expect(text).not.toContain('<img');
    expect(text).toContain('underline');
    expect(text).toContain('>Text link</span>');
    for (const radio of [dark, compact, text]) {
      expect(radio).toContain('aria-checked="false"');
      expect(radio).toContain('tabindex="-1"');
      expect(radio).toContain('border-btn-border');
    }
    expect(light).toContain('border-primary');
    expect(html).toContain('Copy Markdown');
  });

  it('adds the sponsor line only when asked (blocking window), not in the limit card', () => {
    const withSponsor = renderToStaticMarkup(<BadgePicker />);
    expect(withSponsor).toContain('Become a sponsor');
    const without = renderToStaticMarkup(<BadgePicker withSponsor={false} />);
    expect(without).not.toContain('Become a sponsor');
    expect(without).not.toContain('Add this line to your repository README');
  });

  it('serves badge files that are safe and whose size is the one of the preview (no script, no remote resource)', () => {
    for (const id of ['light', 'dark', 'compact'] as const) {
      const svg = badgeFile(id);
      expect(svg, id).not.toMatch(/<script|<foreignObject|href=|url\((?!#)|@import|<image|on[a-z]+=/i);
      expect(svg, id).toContain('<title>Audience insights by GitAudience</title>');
      expect(svg, id).toContain('aria-label="Audience insights by GitAudience"');
      const root = /^<svg [^>]*>/.exec(svg)?.[0] ?? '';
      expect(root, id).toContain(`width="${BADGE_PREVIEW_SIZES[id].width}"`);
      expect(root, id).toContain(`height="${BADGE_PREVIEW_SIZES[id].height}"`);
    }
  });
});
