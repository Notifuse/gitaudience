import type { EntitlementStatusView } from '@gitaudience/shared';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const capturedModalProps: Array<Record<string, unknown>> = [];
const capturedCheckboxProps: Array<Record<string, unknown>> = [];

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  return 'raw' in input
    ? input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '')
    : (input.message ?? '');
}

vi.mock('antd', async () => {
  const actual = await vi.importActual<typeof import('antd')>('antd');
  return {
    ...actual,
    Modal: (props: Record<string, unknown>) => {
      capturedModalProps.push(props);
      return <div data-mock-modal="">{props.children as ReactNode}</div>;
    },
    Checkbox: (props: Record<string, unknown>) => {
      capturedCheckboxProps.push(props);
      return (
        <span data-mock-checkbox="" data-checked={String(props.checked)}>
          {props.children as ReactNode}
        </span>
      );
    },
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children?: ReactNode; to?: string }) => <a href={to}>{children}</a>,
}));

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { ExportModal } from './list-modals.js';

const unlimited: EntitlementStatusView = {
  state: 'unlimited',
  reason: 'badge',
  used: 120,
  limit: 500,
  blockedByLimit: false,
  canTrim: false,
};

function renderExportModal(onDownload: (emails: boolean) => void): string {
  return renderToStaticMarkup(
    <ExportModal
      slug="orbit"
      limit={unlimited}
      checking={false}
      error={null}
      onCancel={() => undefined}
      onDownload={onDownload}
    />,
  );
}

describe('ExportModal — the « Include emails » checkbox of the CSV export (fiche 19, model §7, #109)', () => {
  beforeEach(() => {
    capturedModalProps.length = 0;
    capturedCheckboxProps.length = 0;
  });

  it('T19.3 the export window shows an « Include emails » checkbox, unticked by default', () => {
    const html = renderExportModal(() => undefined);
    expect(html).toContain('Include emails');
    expect(capturedCheckboxProps).toHaveLength(1);
    expect(capturedCheckboxProps[0]?.checked).toBe(false);
  });

  it('T19.3 downloading without ticking the box exports without the emails (emails=false)', () => {
    const onDownload = vi.fn();
    renderExportModal(onDownload);
    const onOk = capturedModalProps[0]?.onOk;
    expect(typeof onOk).toBe('function');
    (onOk as () => void)();
    expect(onDownload).toHaveBeenCalledWith(false);
  });
});
