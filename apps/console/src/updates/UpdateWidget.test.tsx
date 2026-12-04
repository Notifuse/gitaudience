import type { UpdateCheckResponse } from '@gitaudience/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  if ('raw' in input) {
    return input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '');
  }
  return input.message ?? '';
}

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  Plural: ({ value, one, other }: { value: number; one?: string; other?: string }) =>
    (value === 1 ? (one ?? other ?? '') : (other ?? '')).replace('#', String(value)),
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { UpdatesPopoverContent, UpdateWidget } from './UpdateWidget.js';
import { UPDATES_CACHE_KEY, UPDATES_IGNORED_KEY } from './updates.js';

function makeResponse(overrides: Partial<UpdateCheckResponse> = {}): UpdateCheckResponse {
  return {
    current: '1.2.0',
    latest: '1.4.0',
    update_available: true,
    behind: 2,
    security: false,
    upgrade_url: 'https://github.com/Notifuse/gitaudience#updating',
    releases: [
      {
        version: '1.4.0',
        released_at: '2026-12-03',
        security: false,
        security_note: '',
        summary: 'Sidebar update widget.',
        highlights: ['Compact sidebar card with Popover'],
        before_upgrade: ['Run gitaudience migrate before restarting.'],
        changelog_url: 'https://github.com/Notifuse/gitaudience/releases/tag/v1.4.0',
      },
      {
        version: '1.3.0',
        released_at: '2026-11-20',
        security: false,
        security_note: '',
        summary: 'Six console languages.',
        highlights: ['Added 6 locales'],
        before_upgrade: [],
        changelog_url: 'https://github.com/Notifuse/gitaudience/releases/tag/v1.3.0',
      },
    ],
    ...overrides,
  };
}

function renderWithQueryData(
  version: string,
  checkForUpdates: boolean,
  cachedData?: UpdateCheckResponse | null,
): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (cachedData !== undefined) {
    qc.setQueryData(['v17', 'updates', version, 'en'], cachedData);
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <UpdateWidget version={version} checkForUpdates={checkForUpdates} />
    </QueryClientProvider>,
  );
}

describe('UpdateWidget and UpdatesPopoverContent (fiche 22, fiche 26, #153, T22.2, T26.16, T26.17)', () => {
  beforeEach(() => {
    vi.stubGlobal('navigator', { language: 'en-US', languages: ['en-US'] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('T22.2 / T26.16 renders quiet version row and never reads localStorage when checkForUpdates is false', () => {
    const getItem = vi.fn(() =>
      JSON.stringify({ at: Date.now(), version: '1.2.0', locale: 'en', response: makeResponse() }),
    );
    vi.stubGlobal('localStorage', { getItem, setItem: vi.fn() });

    const html = renderWithQueryData('1.2.0', false, makeResponse());
    expect(html).toContain('v1.2.0');
    expect(html).not.toContain('update-widget');
    expect(html).not.toContain('v1.4.0');
    expect(getItem).not.toHaveBeenCalled();
  });

  it('T26.17 renders compact violet widget with warning indicator and dismiss button for normal updates', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });

    const html = renderWithQueryData('1.2.0', true, makeResponse());
    expect(html).toContain('data-testid="update-widget"');
    expect(html).toContain('v1.4.0');
    expect(html).toContain('2 versions behind');
    expect(html).toContain('1 note before upgrading');
    expect(html).toContain('data-testid="update-widget-dismiss"');
  });

  it('T26.17 collapses normal update into discreet footer link when ignored in localStorage', () => {
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => (key === UPDATES_IGNORED_KEY ? '1.4.0' : null),
      setItem: vi.fn(),
    });

    const html = renderWithQueryData('1.2.0', true, makeResponse());
    expect(html).toContain('data-testid="update-footer-dismissed"');
    expect(html).toContain('data-testid="update-reopen-trigger"');
    expect(html).toContain('v1.2.0');
    expect(html).toContain('v1.4.0');
    expect(html).not.toContain('data-testid="update-widget-dismiss"');
  });

  it('T26.17 renders red security widget without dismiss button even when the version was previously ignored', () => {
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => (key === UPDATES_IGNORED_KEY ? '1.4.0' : key === UPDATES_CACHE_KEY ? '{}' : null),
      setItem: vi.fn(),
    });

    const response = makeResponse({
      security: true,
      releases: [
        {
          version: '1.4.0',
          released_at: '2026-12-03',
          security: true,
          security_note: 'Patches session cookie validation.',
          summary: 'Security patch.',
          highlights: ['Hardened session validation'],
          before_upgrade: [],
          changelog_url: 'https://github.com/Notifuse/gitaudience/releases/tag/v1.4.0',
        },
      ],
      behind: 1,
    });

    const html = renderWithQueryData('1.2.0', true, response);
    expect(html).toContain('data-testid="update-widget-security"');
    expect(html).toContain('Security update');
    expect(html).toContain('Fix in v1.4.0');
    expect(html).not.toContain('data-testid="update-widget-dismiss"');
    expect(html).not.toContain('data-testid="update-footer-dismissed"');
  });

  it('T26.16 renders UpdatesPopoverContent with safe links, callouts, empty security_note tolerance and cap notice', () => {
    const response = makeResponse({
      behind: 55,
      security: true,
      releases: [
        {
          version: '1.4.0',
          released_at: '2026-12-03',
          security: true,
          security_note: '',
          summary: 'Security fix without custom note.',
          highlights: ['Patched auth check'],
          before_upgrade: ['Backup database before upgrading.'],
          changelog_url: 'https://github.com/Notifuse/gitaudience/releases/tag/v1.4.0',
        },
        {
          version: '1.3.0',
          released_at: '2026-11-20',
          security: true,
          security_note: 'Fixes CSP header.',
          summary: 'CSP hardening.',
          highlights: ['Tightened CSP'],
          before_upgrade: [],
          // Untrusted URL must be omitted defensively by safeUpdateUrl.
          changelog_url: 'https://evil.example/phish',
        },
      ],
    });

    const html = renderToStaticMarkup(<UpdatesPopoverContent data={response} onClose={() => undefined} />);
    expect(html).toContain('data-testid="updates-popover"');
    expect(html).toContain('v1.2.0 → v1.4.0');
    expect(html).toContain('55 versions');
    expect(html).toContain('href="https://github.com/Notifuse/gitaudience#updating"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('href="https://github.com/Notifuse/gitaudience/releases/tag/v1.4.0"');
    expect(html).not.toContain('evil.example');
    expect(html).toContain('Fixes CSP header.');
    expect(html).toContain('Backup database before upgrading.');
    expect(html).toContain('Showing the 2 most recent releases out of 55.');
  });
});
