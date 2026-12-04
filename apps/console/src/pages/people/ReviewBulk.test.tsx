import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const popconfirms: Array<Record<string, unknown>> = [];

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  return 'raw' in input
    ? input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '')
    : (input.message ?? '');
}

vi.mock('antd', async () => {
  const actual = await vi.importActual<typeof import('antd')>('antd');
  return {
    ...actual,
    Popconfirm: (props: Record<string, unknown>) => {
      popconfirms.push(props);
      return <>{props.children as ReactNode}</>;
    },
  };
});

vi.mock('@lingui/react/macro', () => ({
  Plural: ({ value, one, other }: { value: number; one?: string; other?: string }) =>
    ((value === 1 ? one : other) ?? '').replace('#', String(value)),
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { RelaunchAllButton, ReviewSelectionBar } from './ReviewBulk.js';

const text = (node: ReactNode) => renderToStaticMarkup(node);
// The props of the Popconfirm mocked above: its title is a node, its confirmation a callback.
const titleOf = (props: Record<string, unknown> | undefined) => text(props?.title as ReactNode);
function confirmOf(props: Record<string, unknown> | undefined): void {
  const onConfirm = props?.onConfirm;
  if (typeof onConfirm !== 'function') throw new Error('a Popconfirm with onConfirm');
  onConfirm();
}

beforeEach(() => {
  popconfirms.length = 0;
});

describe('T15.23 « Relancer tout » and « Relancer » of À revoir (fiche 15)', () => {
  it('T15.23 « Relaunch all » asks first, under the button, with the number of cases of the queue shown', () => {
    const onConfirm = vi.fn();
    const html = text(
      <RelaunchAllButton canRelaunch allowed total={120} target={{ review: 'agent' }} onConfirm={onConfirm} />,
    );
    expect(html).toContain('Relaunch all');
    expect(html).not.toContain('disabled');
    const [confirm] = popconfirms;
    expect(confirm?.placement).toBe('bottom');
    expect(titleOf(confirm)).toBe('Relaunch the 120 cases of this list?');
    expect(confirm?.disabled).toBe(false);
    confirmOf(confirm);
    expect(onConfirm).toHaveBeenCalledWith({ review: 'agent' });
  });

  it('T15.23 « Relaunch all » is absent without the right to relaunch; disabled in the demo, once blocked, or on an empty queue', () => {
    expect(
      text(<RelaunchAllButton canRelaunch={false} allowed={false} total={3} target={null} onConfirm={vi.fn()} />),
    ).toBe('');
    for (const props of [
      { allowed: false, total: 3, target: { review: 'all' as const } },
      { allowed: true, total: 0, target: null },
    ]) {
      popconfirms.length = 0;
      const html = text(<RelaunchAllButton canRelaunch {...props} onConfirm={vi.fn()} />);
      expect(html).toContain('disabled');
      expect(popconfirms[0]?.disabled).toBe(true);
    }
  });

  it('T15.23 the bar of the selection: the cases ticked on the page, then « tous les résultats » when the queue is longer; « Relaunch » asks first, under the button', () => {
    const onRelaunch = vi.fn();
    const ticked = text(
      <ReviewSelectionBar
        count={2}
        all={false}
        total={120}
        shown={50}
        allowed
        targets={[{ person_ids: [1, 2] }]}
        onSelectAll={vi.fn()}
        onRelaunch={onRelaunch}
      />,
    );
    expect(ticked).toContain('2 selected on this page');
    expect(ticked).toContain('Select all 120 cases');
    const [confirm] = popconfirms;
    expect(confirm?.placement).toBe('bottom');
    expect(titleOf(confirm)).toBe('Relaunch the 2 selected cases?');
    confirmOf(confirm);
    expect(onRelaunch).toHaveBeenCalledWith([{ person_ids: [1, 2] }]);

    popconfirms.length = 0;
    const every = text(
      <ReviewSelectionBar
        count={50}
        all
        total={120}
        shown={50}
        allowed
        targets={[{ review: 'all' }]}
        onSelectAll={vi.fn()}
        onRelaunch={vi.fn()}
      />,
    );
    expect(every).toContain('All 120 cases selected');
    expect(every).not.toContain('Select all 120 cases');
    expect(titleOf(popconfirms[0])).toBe('Relaunch the 120 selected cases?');
  });

  it('T15.23 nothing ticked: no bar; not allowed (demo, blocked): « Relaunch » disabled', () => {
    const none = text(
      <ReviewSelectionBar
        count={0}
        all={false}
        total={3}
        shown={3}
        allowed
        targets={null}
        onSelectAll={vi.fn()}
        onRelaunch={vi.fn()}
      />,
    );
    expect(none).toBe('');
    const html = text(
      <ReviewSelectionBar
        count={1}
        all={false}
        total={3}
        shown={3}
        allowed={false}
        targets={[{ person_ids: [1] }]}
        onSelectAll={vi.fn()}
        onRelaunch={vi.fn()}
      />,
    );
    expect(html).toContain('disabled');
    expect(popconfirms[0]?.disabled).toBe(true);
  });
});
