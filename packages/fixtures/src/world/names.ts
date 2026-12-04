import { readFileSync } from 'node:fs';
import type { Stream } from '../prng.js';

/**
 * Fictitious names of employers and organisations (fiche 23, #82): invented
 * syllable by syllable (consonant-vowel templates, three syllables, no
 * legal form), never made of words. A name is refused when its normalized
 * form contains an entry of the denylist
 * (`packages/fixtures/data/denylist-employers.txt`) or a part of the
 * `full_name` of a real repository, read from the data. Names are unique in
 * a world, without a numeric suffix. This lowers the risk of a homonym of a
 * real company without ruling it out.
 */

export const NAME_CONSONANTS = ['b', 'd', 'f', 'g', 'k', 'l', 'm', 'n', 'p', 'r', 's', 't', 'v', 'z'] as const;
export const NAME_VOWELS = ['a', 'e', 'i', 'o', 'u'] as const;
export const NAME_SYLLABLES = 3;
/** Entries shorter than this cannot be told apart from syllables: they are ignored. */
export const MIN_ENTRY_LENGTH = 3;
/** Shape of every fictitious name, normalized. */
export const NAME_SHAPE = /^(?:[bdfgklmnprstvz][aeiou]){3}$/;

const ATTEMPTS = 1000;

/** The normalized form of a name: lower-case letters a-z only (accents removed). */
export function normalizeName(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z]+/g, '');
}

function fail(message: string): never {
  throw new Error(`packages/fixtures/data/denylist-employers.txt: ${message}`);
}

/** Entries of the denylist: one normalized entry per line, `#` comments. */
export function parseDenylist(text: string): string[] {
  const entries: string[] = [];
  for (const [k, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (!/^[a-z]+$/.test(line) || line.length < MIN_ENTRY_LENGTH)
      fail(`line ${k + 1} is not a normalized entry of ${MIN_ENTRY_LENGTH} letters or more`);
    entries.push(line);
  }
  return entries;
}

let cachedDenylist: readonly string[] | undefined;

export function denylist(): readonly string[] {
  if (cachedDenylist === undefined) {
    cachedDenylist = parseDenylist(readFileSync(new URL('../../data/denylist-employers.txt', import.meta.url), 'utf8'));
  }
  return cachedDenylist;
}

/** The parts (owner, name) of real `full_name`, normalized, of 3 letters or more. */
export function realNameParts(fullNames: Iterable<string>): string[] {
  const parts = new Set<string>();
  for (const fullName of fullNames) {
    for (const part of fullName.split('/')) {
      const normalized = normalizeName(part);
      if (normalized.length >= MIN_ENTRY_LENGTH) parts.add(normalized);
    }
  }
  return [...parts].sort();
}

/** The forbidden entries: a name is refused when it contains one of them. */
export class ForbiddenNames {
  private readonly entries: ReadonlySet<string>;
  private readonly longest: number;

  constructor(entries: Iterable<string>) {
    const kept = [...entries].filter((entry) => entry.length >= MIN_ENTRY_LENGTH);
    this.entries = new Set(kept);
    this.longest = Math.max(MIN_ENTRY_LENGTH, ...kept.map((entry) => entry.length));
  }

  /** The entry the normalized form of `name` contains, or null. */
  match(name: string): string | null {
    const text = normalizeName(name);
    for (let from = 0; from < text.length; from += 1) {
      const to = Math.min(text.length, from + this.longest);
      for (let end = from + MIN_ENTRY_LENGTH; end <= to; end += 1) {
        const part = text.slice(from, end);
        if (this.entries.has(part)) return part;
      }
    }
    return null;
  }
}

/** A name of the book: shown capitalized, its normalized form is its slug, login and domain stem. */
export interface FictitiousName {
  name: string;
  slug: string;
}

/**
 * The names of a world: drawn one after the other, each unique and allowed.
 * `reserve` marks fixed names (the owners of the fictitious repositories)
 * as used.
 */
export class NameBook {
  private readonly used = new Set<string>();

  constructor(private readonly forbidden: ForbiddenNames) {}

  reserve(name: string): void {
    this.used.add(normalizeName(name));
  }

  draw(s: Stream): FictitiousName {
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      let slug = '';
      for (let k = 0; k < NAME_SYLLABLES; k += 1) slug += `${s.pick(NAME_CONSONANTS)}${s.pick(NAME_VOWELS)}`;
      if (this.used.has(slug) || this.forbidden.match(slug) !== null) continue;
      this.used.add(slug);
      return { name: `${slug[0]?.toUpperCase() ?? ''}${slug.slice(1)}`, slug };
    }
    throw new Error(`no free fictitious name after ${ATTEMPTS} draws`);
  }
}
