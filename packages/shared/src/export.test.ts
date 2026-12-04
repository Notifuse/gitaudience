import { describe, expect, it } from 'vitest';
import {
  CSV_BOM,
  csvCell,
  csvLine,
  EXPORT_FREE_LIMIT,
  type ExportContext,
  type ExportFact,
  type ExportPerson,
  exportCells,
  exportFilename,
  exportFixedColumns,
  exportHeader,
  uniqueHeaders,
} from './export.js';
import type { StoredFactValueRow } from './facts.js';

const person = (scope: 'person' | 'company', values: Array<[string, string]>, employerKey: string | null = null) =>
  values.map(
    ([valueNorm, valueDisplay], position): StoredFactValueRow => ({
      valueNorm,
      valueDisplay,
      position,
      scope,
      employerKey,
    }),
  );

const facts: ExportFact[] = [
  { key: 'decision_maker', label: 'Decision maker', type: 'bool', scope: 'person' },
  { key: 'main_product', label: 'Main product', type: 'text', scope: 'company' },
  {
    key: 'seniority',
    label: 'Seniority',
    type: 'choice',
    scope: 'person',
    options: [
      { key: 'junior', label: 'Junior' },
      { key: 'lead', label: 'Lead' },
    ],
  },
  { key: 'roles', label: 'Roles', type: 'multi', scope: 'person', options: [{ key: 'cto', label: 'CTO' }] },
  { key: 'competitor_tool', label: 'Competitor tool', type: 'list', scope: 'company' },
  { key: 'expressed_need', label: 'Expressed need', type: 'bool', scope: 'person' },
];

const context: ExportContext = {
  facts,
  olderFacts: [
    [{ key: 'roles', label: 'Roles', type: 'multi', scope: 'person', options: [{ key: 'agency', label: 'Agency' }] }],
  ],
  profiles: [
    { id: 1, name: 'Founders' },
    { id: 2, name: 'Agencies' },
  ],
  emails: false,
  fixture: false,
};

const lena: ExportPerson = {
  githubId: 7,
  login: 'lena',
  name: 'Lena',
  emails: ['lena@acme.example', 'lena@lena.example'],
  company: '@lumora',
  location: 'Lyon',
  countryCode: 'FR',
  bio: '=cmd',
  blog: null,
  twitter: null,
  followers: 3,
  publicRepos: 4,
  firstStarredAt: new Date('2026-11-20T08:00:00.000Z'),
  repos: ['a/b', 'c/d'],
  enrichState: 'done',
  employerName: 'Lumora',
  employerKey: 'lumora.example',
  lastCompareStarredAt: null,
  labels: ['vip'],
  suspect: false,
  factValues: {
    decision_maker: person('person', [['true', 'true']]),
    main_product: person('company', [['lumora flow', 'Lumora Flow']], 'name:acme'),
    seniority: person('person', [['lead', 'Lead']]),
    roles: person('person', [
      ['cto', 'CTO'],
      ['agency', 'Agency'],
    ]),
    competitor_tool: person(
      'company',
      [
        ['brindle', 'Brindle'],
        ['quillon', 'Quillon'],
      ],
      'lumora.example',
    ),
  },
  profileLevels: { '1': 'high' },
};

describe('export CSV (model §7, fiche 19)', () => {
  it('T19.4 a cell =HYPERLINK(...) is prefixed', () => {
    expect(csvCell('=HYPERLINK("http://x","y")')).toBe(`"'=HYPERLINK(""http://x"",""y"")"`);
    for (const start of ['=', '+', '-', '@', '\t', '\r']) expect(csvCell(`${start}1`).includes(`'${start}`)).toBe(true);
    expect(csvLine(['a', 'b,c'])).toBe('a,"b,c"\r\n');
    expect(CSV_BOM).toBe('﻿');
  });

  it('T19.12 19 fixed columns (20 with emails) in the order of the model §7, no column of the v15', () => {
    const fixed = (emails: boolean) => exportHeader({ emails, facts: [], profiles: [] });
    expect(fixed(false)).toHaveLength(19);
    expect(fixed(true)).toEqual([
      'GitHub ID',
      'Login',
      'Name',
      'GitHub profile',
      'Emails',
      'GitHub company',
      'Location',
      'Country',
      'Bio',
      'Website',
      'Twitter',
      'Followers',
      'Public repositories',
      'First star',
      'Compare repositories',
      'Enrichment state',
      'Employer',
      'Last compare star',
      'Labels',
      'Suspect',
    ]);
    for (const old of [
      'Repositories',
      'Email',
      'Secondary email',
      'Role',
      'Tags',
      'Seniority',
      'Employment',
      'Company size',
      'Industry',
      'Fit',
      'Signals',
    ]) {
      expect(exportFixedColumns.map((column) => column.header as string)).not.toContain(old);
    }
  });

  it('T19.12 then one column per fact of the published configuration in its order, text included, Company: for a company fact, then Profile: per active profile', () => {
    expect(exportHeader(context).slice(19)).toEqual([
      'Decision maker',
      'Company: Main product',
      'Seniority',
      'Roles',
      'Company: Competitor tool',
      'Expressed need',
      'Profile: Founders',
      'Profile: Agencies',
    ]);
  });

  it('T19.12 values: true / false, text, label of the option, multi and list separated by `; ` in the order of position, a removed option with (removed), unknown, not_searched; the level of a profile, empty without a score', () => {
    const cells = exportCells(lena, context);
    expect(cells.slice(19)).toEqual([
      'true',
      // A company value of an earlier employer is not eligible: unknown.
      'unknown',
      'Lead',
      'CTO; Agency (removed)',
      'Brindle; Quillon',
      'not_searched',
      'high',
      '',
    ]);
    expect(cells[3]).toBe('https://github.com/lena');
    expect(cells[12]).toBe('2026-11-20T08:00:00.000Z');
    expect(cells[17]).toBe('vip');
    // A value that starts with = is prefixed once escaped.
    expect(csvLine(cells)).toContain(`,'=cmd,`);
  });

  it('T19.12 a person never enriched: not_searched in each column of a fact without a row, the value of its correction in a corrected fact', () => {
    const never: ExportPerson = {
      ...lena,
      enrichState: 'pending',
      factValues: { seniority: person('person', [['junior', 'Junior']]) },
      profileLevels: {},
    };
    expect(exportCells(never, context).slice(19)).toEqual([
      'not_searched',
      'not_searched',
      'Junior',
      'not_searched',
      'not_searched',
      'not_searched',
      '',
      '',
    ]);
  });

  it('T19.12 with emails, the column Emails holds the addresses separated by `; `; fixture data have no GitHub URL', () => {
    const cells = exportCells(lena, { ...context, emails: true, fixture: true });
    expect(cells[3]).toBe('');
    expect(cells[4]).toBe('lena@acme.example; lena@lena.example');
  });

  it('T19.12 a label =HYPERLINK("x") gives a header prefixed, between doubled quotes, that does not start with =', () => {
    const header = exportHeader({
      ...context,
      facts: [{ key: 'x', label: '=HYPERLINK("x")', type: 'bool', scope: 'person' }],
    });
    const line = csvLine(header);
    expect(line).toContain(`,"'=HYPERLINK(""x"")",`);
    expect(line.startsWith('=')).toBe(false);
  });

  it('T19.12 unique headers: Employer gives Employer (2); Name then Name (2) give Name (2) then Name (2) (2); Name (2) then Name give Name (2) then Name (3); a company fact X and a profile X keep their prefixes; a fact Profile: X and a profile X give Profile: X then Profile: X (2)', () => {
    const headers = (labels: Array<[string, 'person' | 'company']>, profiles: string[] = []) =>
      exportHeader({
        emails: false,
        facts: labels.map(([label, scope], index) => ({ key: `f${index}`, label, type: 'bool', scope })),
        profiles: profiles.map((name, index) => ({ id: index + 1, name })),
      }).slice(19);
    expect(headers([['Employer', 'person']])).toEqual(['Employer (2)']);
    expect(
      headers([
        ['Name', 'person'],
        ['Name (2)', 'person'],
      ]),
    ).toEqual(['Name (2)', 'Name (2) (2)']);
    expect(
      headers([
        ['Name (2)', 'person'],
        ['Name', 'person'],
      ]),
    ).toEqual(['Name (2)', 'Name (3)']);
    expect(headers([['X', 'company']], ['X'])).toEqual(['Company: X', 'Profile: X']);
    expect(headers([['Profile: X', 'person']], ['X'])).toEqual(['Profile: X', 'Profile: X (2)']);
    expect(uniqueHeaders(['a', 'a', 'a'])).toEqual(['a', 'a (2)', 'a (3)']);
  });

  it('T19.12 exports gitaudience-<slug>-stargazers.csv and caps free exports at 500', () => {
    expect(EXPORT_FREE_LIMIT).toBe(500);
    expect(exportFilename('orbit')).toBe('gitaudience-orbit-stargazers.csv');
  });
});
