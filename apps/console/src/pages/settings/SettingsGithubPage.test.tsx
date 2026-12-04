import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../i18n/i18n.js', () => ({ activateLocale: () => undefined, i18n: {} }));

vi.mock('@lingui/react/macro', () => ({
  Plural: ({ value, one, other }: { value: number; one?: string; other?: string }) =>
    (value === 1 ? (one ?? other ?? '') : (other ?? one ?? '')).replace('#', String(value)),
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: (input: TemplateStringsArray) => input.join('') }),
}));

import { GithubAppsEmpty } from './SettingsGithubPage.js';

describe('Settings › GitHub Apps without any App (fiche 22)', () => {
  it('T22.18 the owner reads that no App is connected yet; a member reads that an owner must create it', () => {
    expect(renderToStaticMarkup(<GithubAppsEmpty memberRole="owner" />)).toContain('No GitHub App connected yet.');
    const member = renderToStaticMarkup(<GithubAppsEmpty memberRole="member" />);
    expect(member).toContain('No GitHub App yet: an owner must create it.');
    expect(member).not.toContain('No GitHub App connected yet.');
  });
});
