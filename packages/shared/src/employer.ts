/**
 * Key of an employer (model §4.6, fiche 17): the normalised domain of the
 * employer, otherwise `name:` and its normalised name. Same value as
 * `companies.key` (`coalesce(domain, 'name:' || name_key)`), stored in
 * `person_facts.employer_key` when it is written.
 */

/**
 * Version of the two lists below and of the normalisation: bump it when they
 * change. `gitaudience migrate` then recomputes every
 * `person_facts.employer_key` (model §4.6, `recomputeEmployerKeys`); T17.8
 * fails when a list changes without a new version.
 */
export const EMPLOYER_KEY_VERSION = 1;

/**
 * Generic domains (mail, hosting, publishing, social networks): they say
 * nothing about the employer, so the key falls back to the name. A
 * subdomain of one of them is generic too (`acme.github.io`).
 */
export const genericDomains: readonly string[] = [
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'gmx.net',
  'yandex.ru',
  'qq.com',
  '163.com',
  'github.io',
  'github.com',
  'gitlab.io',
  'gitlab.com',
  'medium.com',
  'substack.com',
  'dev.to',
  'hashnode.dev',
  'wordpress.com',
  'blogspot.com',
  'notion.site',
  'vercel.app',
  'netlify.app',
  'herokuapp.com',
  'pages.dev',
  'linkedin.com',
  'twitter.com',
  'x.com',
  'facebook.com',
  'youtube.com',
];

/** Legal forms removed from the end of a company name. */
export const legalForms: readonly string[] = [
  'ab',
  'ag',
  'aps',
  'as',
  'bv',
  'co',
  'corp',
  'corporation',
  'eurl',
  'gmbh',
  'inc',
  'incorporated',
  'kft',
  'kk',
  'limited',
  'llc',
  'llp',
  'ltd',
  'nv',
  'oy',
  'plc',
  'pte',
  'pty',
  'sa',
  'sarl',
  'sas',
  'sasu',
  'se',
  'sl',
  'spa',
  'srl',
  'sro',
];
const legalFormSet = new Set(legalForms);

const hostname = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** A domain lowercased, without scheme, `www.`, port, path or final dot; null when it is not a host name. */
export function employerDomain(value: string): string | null {
  let domain = value.trim().toLowerCase();
  domain = domain.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  domain = domain.split(/[/?#]/, 1)[0] ?? '';
  domain = domain
    .replace(/:\d+$/, '')
    .replace(/\.$/, '')
    .replace(/^www\./, '');
  return hostname.test(domain) ? domain : null;
}

export function isGenericDomain(domain: string): boolean {
  return genericDomains.some((generic) => domain === generic || domain.endsWith(`.${generic}`));
}

/**
 * Normalised company name (as `people.company_key`, model §2.2): without
 * `@`, lowercased, punctuation and spaces collapsed, legal forms removed
 * from the end. Null when nothing is left.
 */
export function companyNameKey(name: string): string | null {
  const words = name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/@/g, ' ')
    .replace(/[.,;:!?()[\]{}"'’]/g, ' ')
    .split(/\s+/)
    .filter((word) => word !== '');
  while (words.length > 0 && legalFormSet.has(words[words.length - 1] ?? '')) words.pop();
  return words.length === 0 ? null : words.join(' ');
}

/**
 * The most UTF-16 units one UTF-16 unit of a name may become under NFKC and
 * lowercase (U+FDFA gives 18): the bound of `EMPLOYER_KEY_MAX`, checked over
 * every code point by the tests.
 */
export const EMPLOYER_KEY_GROWTH = 18;

/** The longest name of an employer (`payloadBounds.employerNameMax`, the tests check they are equal). */
const EMPLOYER_NAME_MAX = 120;

/**
 * The longest key `employerKey` can give (review of step 6): `name:` and a
 * name of 120 units, each grown 18 times; longer than any domain (253).
 * The route of a company accepts a key up to this length.
 */
export const EMPLOYER_KEY_MAX = 'name:'.length + EMPLOYER_NAME_MAX * EMPLOYER_KEY_GROWTH;

export interface EmployerRef {
  name: string;
  domain: string | null;
}

/** `person_facts.employer_key`: domain if usable and not generic, else `name:<name key>`, else null. */
export function employerKey(employer: EmployerRef | null): string | null {
  if (employer === null) return null;
  const domain = employer.domain === null ? null : employerDomain(employer.domain);
  if (domain !== null && !isGenericDomain(domain)) return domain;
  const name = companyNameKey(employer.name);
  return name === null ? null : `name:${name}`;
}
