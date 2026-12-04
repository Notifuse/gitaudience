/**
 * The two normal forms of the enrichment (model §4.4, #106, #108): one
 * function each, used by the validation of the payload and of the dossier,
 * by the projections (`person_fact_values.value_norm`) and by the filters
 * of the list. Pure: packages/shared has no dependency and is bundled with
 * the console.
 */

/** The value of a fact that is not established (model §4.4): reserved, never a text value. */
export const UNKNOWN_VALUE = 'unknown';

/**
 * `valueNorm` (model §2.3, §4.4): NFC, every run of white space reduced to
 * one space, edges removed, lowercase. Two values of a `list` are equal when
 * their `valueNorm` are; a text whose `valueNorm` is `unknown` is refused
 * (the value `unknown` is written `{value: 'unknown'}`).
 */
export function valueNorm(text: string): string {
  return text.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase();
}

/**
 * A text on one line (#144, #145): no C0 nor C1 control, neither U+2028 nor
 * U+2029, and no bidirectional control (U+202A–U+202E, U+2066–U+2069,
 * U+200E, U+200F, U+061C). The rule of the descriptions of the repositories
 * and of the queries of the dossier.
 */
export const ONE_LINE_PATTERN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are what this pattern refuses.
  /^[^\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]*$/u;

/**
 * An email address (model §4.1, #93): a local part (letters and digits of
 * any script, and `.`, `_`, `+`, `-`), an at sign (`@`, `＠`, `﹫`, or `%40`
 * whatever its case), a domain (labels of letters, digits and `-`,
 * separated by dots, at least one dot). The pattern of the filter of the
 * outputs of /mcp (`maskEmails`) and of the queries of the dossier (#145).
 */
export const EMAIL_ADDRESS_PATTERN = /([\p{L}\p{N}._+-]+)(@|＠|﹫|%40)([\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)/giu;

/** Whether a text holds an email address (`EMAIL_ADDRESS_PATTERN`). */
export function hasEmailAddress(text: string): boolean {
  return new RegExp(EMAIL_ADDRESS_PATTERN.source, 'iu').test(text);
}

/**
 * A text PostgreSQL takes (code `22021` otherwise): no U+0000 and no lone
 * UTF-16 surrogate, the rule of the texts of the configuration (fiche 16)
 * and of the filters of the companies (fiche 17).
 */
export function isPgText(text: string): boolean {
  return !text.includes('\u0000') && text.isWellFormed();
}

/**
 * `url_norm` (model §4.4), after the WHATWG `URL`: scheme and host
 * lowercase, default port and fragment removed, path and query kept as they
 * are. Null when the text is not an absolute URL, or when it carries
 * credentials (`user@`, `user:password@`): such a URL is refused, never
 * normalised. It refuses the duplicates of `sources[]` and resolves the
 * evidence; whether the scheme is `http(s)` is checked apart.
 */
export function urlNorm(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') return null;
  // The parser already lowercases the scheme and the host and drops the default port.
  parsed.hash = '';
  return parsed.href;
}

/** The longest URL kept in a dossier (model §4.4). */
export const DOSSIER_URL_MAX = 2048;

/**
 * An URL a dossier may hold (model §4.4): `http(s)`, at most 2,048
 * characters, without credentials.
 */
export function isDossierUrl(url: string): boolean {
  if (url.length > DOSSIER_URL_MAX) return false;
  if (urlNorm(url) === null) return false;
  const protocol = new URL(url).protocol;
  return protocol === 'http:' || protocol === 'https:';
}
