import {
  COMPANY_FACTS_OVERRIDE,
  EMPLOYER_OVERRIDE,
  FACT_OVERRIDE_PREFIX,
  IMAGE_MASK,
  type PersonView,
  PROFILE_OVERRIDE_PREFIX,
  REMOVED_EMAIL_MASK,
} from '@gitaudience/shared';

/**
 * What the fiche of a stargazer (fiche 20) and the screen À revoir
 * (fiche 15) compute from their views, without the language: the markers
 * of the api, the names of a corrected field, the blocks « À confirmer »,
 * what each source of the dossier supports.
 */

/** The markers of the api (`[email removed]`, `[image hidden]`), shown in the language of the interface (E-SG-8). */
export function shownText(text: string, marks: { email: string; image: string }): string {
  return text.split(REMOVED_EMAIL_MASK).join(marks.email).split(IMAGE_MASK).join(marks.image);
}

/** The initials of a person: the first letters of two words of its name, else of its login. */
export function initials(name: string | null, login: string): string {
  const words = (name ?? '').split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word));
  if (words.length >= 2) return `${firstLetter(words[0] ?? '')}${firstLetter(words[1] ?? '')}`.toUpperCase();
  if (words.length === 1) return firstLetter(words[0] ?? '').toUpperCase();
  return firstLetter(login).toUpperCase() || '?';
}

function firstLetter(word: string): string {
  return [...word].find((char) => /[\p{L}\p{N}]/u.test(char)) ?? '';
}

/** A corrected field of the history (`overridden`, `override_removed`): what names it. */
export type OverrideField =
  | { kind: 'employer' }
  | { kind: 'company_facts' }
  /** The label of the fact, or its key once it is removed from the configuration (E-SG-7). */
  | { kind: 'named'; name: string };

export function overrideField(
  field: string,
  facts: ReadonlyArray<{ key: string; label: string }>,
  profiles: ReadonlyArray<{ profileId: number; name: string }>,
): OverrideField {
  if (field === EMPLOYER_OVERRIDE) return { kind: 'employer' };
  if (field === COMPANY_FACTS_OVERRIDE) return { kind: 'company_facts' };
  if (field.startsWith(FACT_OVERRIDE_PREFIX)) {
    const key = field.slice(FACT_OVERRIDE_PREFIX.length);
    return { kind: 'named', name: facts.find((fact) => fact.key === key)?.label ?? key };
  }
  if (field.startsWith(PROFILE_OVERRIDE_PREFIX)) {
    const id = field.slice(PROFILE_OVERRIDE_PREFIX.length);
    return { kind: 'named', name: profiles.find((profile) => String(profile.profileId) === id)?.name ?? id };
  }
  return { kind: 'named', name: field };
}

/** A block « À confirmer » (E-SG-5): one per earlier employer, the labels of its facts in the order of the fiche. */
export interface PendingGroup {
  key: string;
  /** The name of the earlier employer, null when it is not known. */
  name: string | null;
  facts: string[];
}

export function pendingGroups(view: Pick<PersonView, 'facts' | 'companyFactsPending'>): PendingGroup[] {
  if (!view.companyFactsPending.pending) return [];
  return view.companyFactsPending.employers.map((employer) => ({
    key: employer.key,
    name: employer.name,
    facts: view.facts
      .filter((fact) => (fact.values ?? []).some((value) => value.pending && value.fromEmployerKey === employer.key))
      .map((fact) => fact.label),
  }));
}

/** « Relancer l'enrichissement » asks a confirmation when an « à revoir » waits (Q-SG-4). */
export function relaunchNeedsConfirmation(view: Pick<PersonView, 'enrichments'>): boolean {
  return view.enrichments.some((enrichment) => enrichment.reviewState === 'to_review');
}

/** The host and path of an address, without its scheme (« vatra.example/equipe »), as the maquettes show it. */
export function bareUrl(url: string): string {
  return url.replace(/^https?:\/\//i, '').replace(/\/$/, '');
}

export type PersonLinkKind = 'website' | 'linkedin' | 'x' | 'mastodon' | 'bluesky' | 'blog' | 'company' | 'other';

export interface PersonHeaderLink {
  url: string;
  label: string;
  kind: PersonLinkKind;
}

const GITHUB_HOSTS = new Set(['github.com', 'raw.githubusercontent.com', 'gist.github.com']);

function toHttpUrl(raw: string | null | undefined): URL | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || /\s/u.test(trimmed)) return null;
  if (trimmed.includes(REMOVED_EMAIL_MASK) || trimmed.includes(IMAGE_MASK)) return null;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  if (!hasScheme) {
    const slash = trimmed.indexOf('/');
    const beforeSlash = slash === -1 ? trimmed : trimmed.slice(0, slash);
    if (beforeSlash.includes('@')) return null;
  }
  try {
    const parsed = new URL(hasScheme ? trimmed : `https://${trimmed}`);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    if (!hasScheme && !parsed.hostname.includes('.')) return null;
    return parsed;
  } catch {
    return null;
  }
}

function bareHost(url: URL): string {
  return url.hostname.toLowerCase().replace(/^www\./, '');
}

function canonicalKey(url: URL): string {
  const rawHost = bareHost(url);
  const host = rawHost === 'twitter.com' ? 'x.com' : rawHost;
  const path = url.pathname.replace(/\/+$/, '');
  const normPath = host === 'x.com' || host === 'linkedin.com' ? path.toLowerCase() : path;
  return `${host}${normPath}${url.search}`;
}

function classifyUrl(url: URL, fallback: PersonLinkKind): PersonLinkKind {
  const host = bareHost(url);
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) return 'linkedin';
  if (host === 'x.com' || host === 'twitter.com') return 'x';
  if (host === 'bsky.app') return 'bluesky';
  return fallback;
}

function labelFor(url: URL, kind: PersonLinkKind): string {
  if (kind === 'x') {
    const handle = url.pathname.replace(/^\/+|\/+$/g, '');
    if (handle !== '' && !handle.includes('/')) return `@${handle}`;
  }
  return bareUrl(url.href);
}

/**
 * Deduplicated external links for a stargazer header: GitHub website & Twitter,
 * external pages visited in the research dossier (e.g. a personal site found via a
 * repository homepage), public accounts, and the employer website.
 */
export function personLinks(view: Pick<PersonView, 'blog' | 'twitter' | 'employer' | 'dossier'>): PersonHeaderLink[] {
  const links: PersonHeaderLink[] = [];
  const seenUrls = new Set<string>();
  const coveredHosts = new Set<string>();

  const push = (url: URL, kind: PersonLinkKind, coverHost = true): void => {
    const key = canonicalKey(url);
    if (seenUrls.has(key)) return;
    seenUrls.add(key);
    if (coverHost) coveredHosts.add(bareHost(url));
    links.push({ url: url.href, label: labelFor(url, kind), kind });
  };

  const employerUrl =
    view.employer !== 'unknown' && view.employer.domain !== null ? toHttpUrl(view.employer.domain) : null;
  const employerHost = employerUrl === null ? null : bareHost(employerUrl);

  const accountEntries = (view.dossier?.publicAccounts ?? []).flatMap((account) => {
    const parsed = toHttpUrl(account.url);
    return parsed === null ? [] : [{ url: parsed, kind: classifyUrl(parsed, account.type) }];
  });
  const accountHosts = new Set(accountEntries.map((entry) => bareHost(entry.url)));

  const blogUrl = toHttpUrl(view.blog);
  if (blogUrl !== null) {
    push(blogUrl, classifyUrl(blogUrl, 'website'));
  }

  // External crawled pages not already covered by blog, public accounts, GitHub or employer domain: keep shortest path per host.
  const bestByHost = new Map<string, URL>();
  for (const source of view.dossier?.sources ?? []) {
    if (source.kind !== 'page') continue;
    const parsed = toHttpUrl(source.url);
    if (parsed === null) continue;
    const host = bareHost(parsed);
    if (GITHUB_HOSTS.has(host) || host === employerHost || coveredHosts.has(host) || accountHosts.has(host)) continue;
    const current = bestByHost.get(host);
    if (current === undefined || parsed.pathname.length < current.pathname.length) {
      bestByHost.set(host, parsed);
    }
  }
  for (const parsed of bestByHost.values()) {
    push(parsed, classifyUrl(parsed, 'website'));
  }

  const twitterHandle = view.twitter?.trim().replace(/^@+/, '') ?? '';
  if (twitterHandle !== '' && !/\s|\//u.test(twitterHandle)) {
    const twitterUrl = toHttpUrl(`https://x.com/${encodeURIComponent(twitterHandle)}`);
    if (twitterUrl !== null) push(twitterUrl, 'x', false);
  }

  for (const entry of accountEntries) {
    push(entry.url, entry.kind);
  }

  if (employerUrl !== null && employerHost !== null && !coveredHosts.has(employerHost)) {
    push(employerUrl, 'company');
  }

  return links;
}
