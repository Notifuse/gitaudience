import type { FixtureMarker } from '@gitaudience/shared';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
}));

import { ShellBanner } from './FixtureBanner.js';

const marker = (scenario: FixtureMarker['scenario'], extra: Partial<FixtureMarker> = {}): FixtureMarker => ({
  scenario,
  seed: 1,
  now: '2026-11-20T08:00:00.000Z',
  stage: 'full',
  generator_version: 3,
  ...extra,
});

/**
 * Permanent banner of the authenticated shell (fiche 23 « Console », #131): shown on every page as soon as
 * `instance_settings.fixture` is set, in demo as on a local base; the former line of the About page is gone.
 */
describe('ShellBanner — fictitious data banner on every page (fiche 23, #131)', () => {
  it('(fiche 23, #131) a local base of the scenario dev shows « Generated fictitious data (scenario dev, seed 1) »', () => {
    const html = renderToStaticMarkup(
      <ShellBanner fixture={marker('dev')} demo={false} repo="acme/orbit" locale="en" />,
    );
    expect(html).toContain('Generated fictitious data (scenario dev, seed 1)');
    expect(html).toContain('Fictitious data');
    expect(html).toContain('role="note"');
    expect(html).not.toContain('none of these profiles exist');
  });

  it('(fiche 23) the scenario perf shows its own name and seed', () => {
    const html = renderToStaticMarkup(
      <ShellBanner fixture={marker('perf', { seed: 7 })} demo={false} repo="acme/orbit" locale="en" />,
    );
    expect(html).toContain('Generated fictitious data (scenario perf, seed 7)');
  });

  it('(fiche 23) in demo mode, the demo text replaces the generated one', () => {
    const html = renderToStaticMarkup(
      <ShellBanner
        fixture={marker('demo', { sample: { size: 5000, total: 210727 } })}
        demo
        repo="n8n-io/n8n"
        locale="en"
      />,
    );
    expect(html).toContain('no affiliation with n8n-io/n8n or its authors');
    expect(html).toContain('Fictitious sample of 5,000 stargazers out of 210,727.');
    expect(html).not.toContain('Generated fictitious data');
  });

  it('(fiche 23) a real base (no fixture marker) shows no banner', () => {
    expect(renderToStaticMarkup(<ShellBanner fixture={null} demo={false} repo="acme/orbit" locale="en" />)).toBe('');
  });
});
