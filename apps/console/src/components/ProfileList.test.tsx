import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  Plural: ({ value, one, other }: { value: number; one: string; other: string }) =>
    (value === 1 ? one : other).replace('#', String(value)),
}));

import { groupRefs, ProfileList, type ProfileListItem } from './ProfileList.js';

const LONG =
  'Owners, founders and partners at digital agencies who manage email for several clients. High score: a verified decision maker at an agency of 11 to 1,000 people. Medium score: a consultant. Low score: a student.';

const items: ProfileListItem[] = [
  {
    key: 'agencies',
    name: 'Agencies',
    description: LONG,
    refs: [
      { factKey: 'model', fact: 'Operating model', option: 'Agency' },
      { factKey: 'roles', fact: 'Job roles', option: 'Founder' },
      { factKey: 'decision', fact: 'Decision maker', option: null },
      { factKey: 'model', fact: 'Operating model', option: 'MSP' },
      { factKey: 'size', fact: 'Company size', option: null },
    ],
    actions: <button type="button">Edit</button>,
  },
  {
    key: 'devs',
    name: 'Developers',
    description: 'Working engineers at identifiable companies, with a description that is never cut.',
    refs: [{ factKey: 'roles', fact: 'Job roles', option: 'Engineer', missing: true }],
    notice: <span role="alert">Missing fact</span>,
  },
];

describe('ProfileList (target profiles in an expandable list)', () => {
  it('groups the values by fact, in the order of first citation, and puts the facts cited without a value under « Any value »', () => {
    const { groups, anyValue, factCount } = groupRefs(items[0]?.refs ?? []);
    expect(groups).toEqual([
      {
        factKey: 'model',
        label: 'Operating model',
        options: [
          { text: 'Agency', missing: false },
          { text: 'MSP', missing: false },
        ],
      },
      { factKey: 'roles', label: 'Job roles', options: [{ text: 'Founder', missing: false }] },
    ]);
    expect(anyValue.map((fact) => fact.text)).toEqual(['Decision maker', 'Company size']);
    expect(factCount).toBe(4);
  });

  it('opens the first profile only: one aria-expanded="true", whole description, grouped facts and actions', () => {
    const html = renderToStaticMarkup(<ProfileList items={items} testId="profile-card" />);
    expect(html.match(/data-testid="profile-card"/g)).toHaveLength(2);
    expect(html.match(/aria-expanded="true"/g)).toHaveLength(1);
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(1);
    expect(html.indexOf('aria-expanded="true"')).toBeLessThan(html.indexOf('Developers'));
    // The whole description, as written, in the open profile (and on one line in its row).
    expect(html.match(new RegExp(LONG.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'))).toHaveLength(2);
    expect(html).toContain('Description');
    expect(html).toContain('4 facts');
    expect(html).toContain('1 fact<');
    // Values grouped under their fact label, once.
    expect(html.match(/>Operating model</g)).toHaveLength(1);
    expect(html).toMatch(/>Operating model<\/span><span[^>]*><span[^>]*>Agency<\/span><span[^>]*>MSP<\/span>/);
    expect(html).toMatch(
      />Any value<\/span><span[^>]*><span[^>]*>Decision maker<\/span><span[^>]*>Company size<\/span>/,
    );
    expect(html).toContain('<button type="button">Edit</button>');
    // The closed profile shows neither its panel, nor its notice, nor its values.
    expect(html).not.toContain('Missing fact');
    expect(html).not.toContain('>Engineer<');
  });

  it('marks a missing value in red in the open profile, and shows its notice', () => {
    const second = items[1];
    if (second === undefined) throw new Error('fixture');
    const html = renderToStaticMarkup(<ProfileList items={[second]} testId="archived-profile-card" archived />);
    expect(html).toContain('data-testid="archived-profile-card"');
    expect(html).toMatch(/class="[^"]*bg-error-light[^"]*">Engineer</);
    expect(html).toContain('role="alert"');
  });

  it('shows nothing when there is no profile', () => {
    expect(renderToStaticMarkup(<ProfileList items={[]} testId="profile-card" />)).toBe('');
  });
});
