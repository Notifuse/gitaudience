import type { StoredFact } from './config.js';
import type { ProfileLevel } from './enrichment.js';
import { readFact, type StoredFactValueRow } from './facts.js';

/**
 * The CSV export of the list (fiche 19, model §7, v16 #106, #107, #109):
 * its columns, its cells escaped (model §1.7, fiche 04 threat 4) and its
 * rows. Nothing in the file depends on the language of the member: the
 * fixed headers, the prefixes `Company: ` and `Profile: ` and the marker
 * ` (removed)` are in English; the labels of the owner stay as written.
 */

/** A cell that starts with one of these is prefixed by an apostrophe (model §1.7): `=`, `+`, `-`, `@`, tab, CR. */
const FORMULA_START = /^[=+\-@\t\r]/;
/** A cell with one of these is quoted, its quotes doubled (RFC 4180). */
const NEEDS_QUOTES = /[",\r\n]/;

/** One cell: a formula start prefixed by `'`, then quoted when needed. */
export function csvCell(value: string): string {
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return NEEDS_QUOTES.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** One line of the file, ended by CRLF (RFC 4180). */
export function csvLine(cells: readonly string[]): string {
  return `${cells.map(csvCell).join(',')}\r\n`;
}

/** The first bytes of the file: a UTF-8 byte order mark, so that a spreadsheet reads the accents of the labels. */
export const CSV_BOM = '﻿';

/** The separator of the values of a list in one cell (model §7: « séparées par `; ` »). */
export const LIST_SEPARATOR = '; ';
/** The prefix of the column of a `company` fact (model §7). */
export const COMPANY_FACT_HEADER_PREFIX = 'Company: ';
/** The prefix of the column of a target profile (model §7). */
export const PROFILE_HEADER_PREFIX = 'Profile: ';
/** After the label of a value the published configuration no longer has (model §6, §7). */
export const REMOVED_MARKER = ' (removed)';

/** Maximum number of enriched (`done`) rows exported in `free` or `unknown` state (model §7, fiche 19). */
export const EXPORT_FREE_LIMIT = 500;

/** Download filename for a project CSV export (model §7, fiche 19): `gitaudience-<slug>-stargazers.csv`. */
export function exportFilename(slug: string): string {
  return `gitaudience-${slug}-stargazers.csv`;
}

/**
 * The fixed columns, in their order (model §7, fiche 19, v17 #115): 19 columns,
 * 20 with `Emails` (« avec les emails »). `Compare repositories` lists only the
 * project's `compare_repos` (the project's own repository is implicit across
 * the whole audience). Always in English, whatever the member's locale (#87).
 */
export const exportFixedColumns = [
  { key: 'github_id', header: 'GitHub ID' },
  { key: 'login', header: 'Login' },
  { key: 'name', header: 'Name' },
  { key: 'github_url', header: 'GitHub profile' },
  { key: 'emails', header: 'Emails', emails: true },
  { key: 'profile_company', header: 'GitHub company' },
  { key: 'location', header: 'Location' },
  { key: 'country', header: 'Country' },
  { key: 'bio', header: 'Bio' },
  { key: 'website', header: 'Website' },
  { key: 'twitter', header: 'Twitter' },
  { key: 'followers', header: 'Followers' },
  { key: 'public_repos', header: 'Public repositories' },
  { key: 'first_star', header: 'First star' },
  { key: 'repositories', header: 'Compare repositories' },
  { key: 'enrichment_state', header: 'Enrichment state' },
  { key: 'employer', header: 'Employer' },
  { key: 'last_compare_star', header: 'Last compare star' },
  { key: 'labels', header: 'Labels' },
  { key: 'suspect', header: 'Suspect' },
] as const satisfies readonly { key: string; header: string; emails?: true }[];

type FixedColumnKey = (typeof exportFixedColumns)[number]['key'];

/** A person as the export reads it: its `people` and `person_facts` rows, its emails, values, scores, repositories, labels. */
export interface ExportPerson {
  githubId: number;
  login: string;
  name: string | null;
  /** The addresses not removed, in the order of display (model §2.3). */
  emails: readonly string[];
  company: string | null;
  location: string | null;
  countryCode: string | null;
  bio: string | null;
  blog: string | null;
  twitter: string | null;
  followers: number;
  publicRepos: number;
  firstStarredAt: Date;
  /** The `full_name` of the followed repositories it starred. */
  repos: readonly string[];
  enrichState: string;
  employerName: string | null;
  /** `person_facts.employer_key`: which `company` values are eligible (model §4.6). */
  employerKey: string | null;
  lastCompareStarredAt: Date | null;
  labels: readonly string[];
  suspect: boolean;
  /** Its rows of `person_fact_values`, by fact key. */
  factValues: Readonly<Record<string, readonly StoredFactValueRow[]>>;
  /** Its effective level by active profile id (no key without a score). */
  profileLevels: Readonly<Record<string, ProfileLevel>>;
}

/** A fact of a configuration as the export reads it. */
export type ExportFact = Pick<StoredFact, 'key' | 'label' | 'type' | 'scope' | 'options'>;

export interface ExportContext {
  /** The facts of the published configuration (none before the first publication), in its order. */
  facts: readonly ExportFact[];
  /** The facts of the other published versions, the latest first: the labels of the options removed since. */
  olderFacts: ReadonlyArray<readonly ExportFact[]>;
  /** The active profiles, in the order `display_order`. */
  profiles: readonly { id: number; name: string }[];
  /** « avec les emails ». */
  emails: boolean;
  /** Fictitious data (`instance_settings.fixture` set, fiche 23): no URL `github.com` of a person. */
  fixture: boolean;
}

function fixedColumns(context: Pick<ExportContext, 'emails'>) {
  return exportFixedColumns.filter((column) => !('emails' in column) || context.emails);
}

/**
 * Unique headers (model §7): from the fixed columns on, in the order of the
 * columns, a name already taken (exact equality) gets the first free
 * suffix ` (n)`, n ≥ 2, the name obtained being checked again.
 */
export function uniqueHeaders(names: readonly string[]): string[] {
  const taken = new Set<string>();
  return names.map((name) => {
    let unique = name;
    while (taken.has(unique)) {
      let n = 2;
      while (taken.has(`${unique} (${n})`)) n += 1;
      unique = `${unique} (${n})`;
    }
    taken.add(unique);
    return unique;
  });
}

/**
 * The header line (model §7): the fixed columns, then one column per fact of
 * the published configuration in its order (`Company: {label}` for a
 * `company` fact), then one column per active profile (`Profile: {name}`),
 * each name unique.
 */
export function exportHeader(context: Pick<ExportContext, 'emails' | 'facts' | 'profiles'>): string[] {
  return uniqueHeaders(exportHeaderNames(context));
}

/**
 * The names of the columns before they are made unique: the server masks
 * in them the addresses removed by an owner (E21), then makes them unique
 * (review of step 8: two names made equal by the mask stay distinct).
 */
export function exportHeaderNames(context: Pick<ExportContext, 'emails' | 'facts' | 'profiles'>): string[] {
  return [
    ...fixedColumns(context).map((column) => column.header),
    ...context.facts.map((fact) =>
      fact.scope === 'company' ? `${COMPANY_FACT_HEADER_PREFIX}${fact.label}` : fact.label,
    ),
    ...context.profiles.map((profile) => `${PROFILE_HEADER_PREFIX}${profile.name}`),
  ];
}

/**
 * The label of an option (model §6, §7): the published one; otherwise the
 * label of the most recent version that has it, then ` (removed)`;
 * otherwise its key, then ` (removed)`.
 */
function optionLabel(context: ExportContext, fact: ExportFact, key: string): string {
  const current = fact.options?.find((option) => option.key === key);
  if (current !== undefined) return current.label;
  for (const facts of context.olderFacts) {
    const found = facts.find((older) => older.key === fact.key)?.options?.find((option) => option.key === key);
    if (found !== undefined) return `${found.label}${REMOVED_MARKER}`;
  }
  return `${key}${REMOVED_MARKER}`;
}

/**
 * The cell of a fact (model §7): `true` / `false`, the text, the label of
 * the option, the labels or the values separated by `; ` in the order of
 * `position`; `unknown` or `not_searched` otherwise; for a `company` fact,
 * the eligible value, otherwise `unknown`.
 */
function factCell(person: ExportPerson, context: ExportContext, fact: ExportFact): string {
  const rows = Object.hasOwn(person.factValues, fact.key) ? (person.factValues[fact.key] ?? []) : [];
  const reading = readFact(rows, person.employerKey);
  if (reading.state !== 'known') return reading.state;
  switch (fact.type) {
    case 'bool':
      return reading.values[0]?.valueNorm === 'true' ? 'true' : 'false';
    case 'text':
      return reading.values[0]?.valueDisplay ?? '';
    case 'choice':
    case 'multi':
      return reading.values.map((value) => optionLabel(context, fact, value.valueNorm)).join(LIST_SEPARATOR);
    case 'list':
      return reading.values.map((value) => value.valueDisplay).join(LIST_SEPARATOR);
  }
}

function fixedCell(person: ExportPerson, context: ExportContext, key: FixedColumnKey): string {
  switch (key) {
    case 'github_id':
      return String(person.githubId);
    case 'login':
      return person.login;
    case 'name':
      return person.name ?? '';
    case 'github_url':
      // Fictitious data: no URL github.com of a person (fiche 23).
      return context.fixture ? '' : `https://github.com/${person.login}`;
    case 'emails':
      return person.emails.join(LIST_SEPARATOR);
    case 'profile_company':
      return person.company ?? '';
    case 'location':
      return person.location ?? '';
    case 'country':
      return person.countryCode ?? '';
    case 'bio':
      return person.bio ?? '';
    case 'website':
      return person.blog ?? '';
    case 'twitter':
      return person.twitter ?? '';
    case 'followers':
      return String(person.followers);
    case 'public_repos':
      return String(person.publicRepos);
    case 'first_star':
      return person.firstStarredAt.toISOString();
    case 'repositories':
      return person.repos.join(LIST_SEPARATOR);
    case 'enrichment_state':
      return person.enrichState;
    case 'employer':
      return person.employerName ?? '';
    case 'last_compare_star':
      return person.lastCompareStarredAt?.toISOString() ?? '';
    case 'labels':
      return person.labels.join(LIST_SEPARATOR);
    case 'suspect':
      return String(person.suspect);
  }
}

/** The cells of one person, in the order of the header (unescaped: `csvLine` escapes them). */
export function exportCells(person: ExportPerson, context: ExportContext): string[] {
  return [
    ...fixedColumns(context).map((column) => fixedCell(person, context, column.key)),
    ...context.facts.map((fact) => factCell(person, context, fact)),
    ...context.profiles.map((profile) => {
      const key = String(profile.id);
      return Object.hasOwn(person.profileLevels, key) ? (person.profileLevels[key] ?? '') : '';
    }),
  ];
}
