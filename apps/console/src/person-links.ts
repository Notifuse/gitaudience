/** Only HTTP(S) personal data becomes a link; fixtures never link outside the instance (T04.3, T23.23). */
export function personLink(value: string, fixture: boolean): string | null {
  if (fixture) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}
