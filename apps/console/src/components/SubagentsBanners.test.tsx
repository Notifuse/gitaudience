import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({
    i18n: { locale: 'en' },
    t: (input: TemplateStringsArray | { message?: string }, ...values: unknown[]) =>
      'raw' in input
        ? input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '')
        : (input.message ?? ''),
  }),
}));

import { SubagentsDraftBanner, SubagentsReinstallBanner } from './SubagentsBanners.js';

describe('Sub-agent banners (maquette « Sous-agents » : Modifie, Reinstaller)', () => {
  it('draft modified: an information that names the next version, with the publication and « Cancel the changes » when the screen allows them', () => {
    const html = renderToStaticMarkup(
      <SubagentsDraftBanner version={4} onPublish={() => undefined} onRevert={() => undefined} />,
    );
    expect(html).toContain('role="status"');
    expect(html).toContain(
      'Draft modified: these settings are not in the files yet. Publish version 4, then reinstall the files.',
    );
    expect(html).toContain('Publish version 4');
    expect(html).toContain('Cancel the changes');
  });

  it('draft modified, read only or published elsewhere: the sentence alone, or with the link given', () => {
    const html = renderToStaticMarkup(<SubagentsDraftBanner version={2} />);
    expect(html).toContain('Publish version 2, then reinstall the files.');
    expect(html).not.toContain('<button');
    const linked = renderToStaticMarkup(
      <SubagentsDraftBanner version={2} action={<a href="/p/orbit/settings/instructions">Agent instructions</a>} />,
    );
    expect(linked).toContain('href="/p/orbit/settings/instructions"');
  });

  it('published: a warning to reinstall the files and restart the session, with « Copy install command » and « Done »', () => {
    const html = renderToStaticMarkup(
      <SubagentsReinstallBanner version={4} installCommand="mkdir -p ~/.claude/agents" onDone={() => undefined} />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('The models changed in version 4.');
    expect(html).toContain(
      'Your installed sub-agent files still use the old settings: reinstall them, then restart your enrichment session.',
    );
    expect(html).toContain('Copy install command');
    expect(html).toContain('Done');
  });

  it('published, without an install command (server name invalid): no copy button, « Done » kept', () => {
    const html = renderToStaticMarkup(
      <SubagentsReinstallBanner version={4} installCommand="" onDone={() => undefined} />,
    );
    expect(html).not.toContain('Copy install command');
    expect(html).toContain('Done');
  });
});
