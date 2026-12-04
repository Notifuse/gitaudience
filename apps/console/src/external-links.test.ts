import { describe, expect, it } from 'vitest';

/**
 * Fiche 04, threat 3: only `http(s)` URLs become links. No screen of the
 * console shows an URL from outside yet (À revoir shows none, revue V7 of
 * step 15); the case comes with the fiche of a person (fiche 20: evidence,
 * public accounts, website).
 */
describe('external links (fiche 04, threat 3)', () => {
  it('T04.3 URL: a javascript or data URL from a person is shown as text, without a link', async () => {
    const { personLink } = await import('./person-links.js');
    for (const url of [
      'javascript:alert(1)',
      'data:text/html,<b>x</b>',
      'file:///etc/passwd',
      'ftp://example.com',
      'bad',
    ]) {
      expect(personLink(url, false)).toBeNull();
    }
    expect(personLink('https://acme.example/a', false)).toBe('https://acme.example/a');
    expect(personLink('http://acme.example/a', false)).toBe('http://acme.example/a');
    expect(personLink('https://acme.example/a', true)).toBeNull();
  });
});
