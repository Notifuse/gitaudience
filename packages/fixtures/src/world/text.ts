/** Lower-case ASCII letters and digits only (accents removed). */
export function ascii(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/ł/g, 'l')
    .replace(/Ł/g, 'L')
    .replace(/ø/g, 'o')
    .replace(/Ø/g, 'O')
    .replace(/ı/g, 'i')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

/** GitHub login syntax: letters, digits and single hyphens, not at either end, 39 characters at most. */
export const LOGIN_PATTERN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/;
export const LOGIN_MAX = 39;

/**
 * A valid login made of `parts` joined by hyphens or not, ending with a
 * decimal `suffix` that keeps it unique; cut to 39 characters, the suffix
 * kept.
 */
export function makeLogin(parts: string[], joinWithHyphen: boolean, suffix: string): string {
  const base = parts.map(ascii).filter((part) => part.length > 0);
  let head = base.join(joinWithHyphen ? '-' : '');
  if (head.length === 0) head = 'dev';
  const room = LOGIN_MAX - suffix.length;
  head = head.slice(0, room).replace(/-+$/, '');
  return `${head}${suffix}`;
}

/** A slug for a domain or an organisation login: lower-case ASCII words joined by hyphens. */
export function slug(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function capitalize(text: string): string {
  return text.length === 0 ? text : `${text[0]?.toUpperCase()}${text.slice(1)}`;
}
