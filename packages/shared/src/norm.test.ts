import { describe, expect, it } from 'vitest';
import { isDossierUrl, urlNorm, valueNorm } from './norm.js';

describe('valueNorm (model §4.4)', () => {
  it('NFC, white space reduced, edges removed, lowercase', () => {
    expect(valueNorm('  Brindle \t  CLOUD\n')).toBe('brindle cloud');
    expect(valueNorm('Café')).toBe(valueNorm('Café'));
    expect(valueNorm('A B')).toBe('a b');
    expect(valueNorm(' Unknown ')).toBe('unknown');
    expect(valueNorm('   ')).toBe('');
  });
});

describe('url_norm (model §4.4)', () => {
  it('scheme and host lowercase, default port and fragment removed, path and query kept', () => {
    expect(urlNorm('HTTPS://Acme.example:443/a#x')).toBe('https://acme.example/a');
    expect(urlNorm('https://acme.example/a')).toBe('https://acme.example/a');
    expect(urlNorm('http://Acme.example:80/A/b?Q=1#top')).toBe('http://acme.example/A/b?Q=1');
    expect(urlNorm('https://acme.example:8443/')).toBe('https://acme.example:8443/');
    expect(urlNorm('https://acme.example/a?')).not.toBe(urlNorm('https://acme.example/a?b'));
  });

  it('refuses credentials and what is not an absolute URL', () => {
    expect(urlNorm('https://user@acme.example/')).toBeNull();
    expect(urlNorm('https://user:pw@acme.example/')).toBeNull();
    expect(urlNorm('acme.example/a')).toBeNull();
    expect(urlNorm('')).toBeNull();
  });

  it('a URL of a dossier is http(s), 2,048 characters at most, without credentials', () => {
    expect(isDossierUrl('https://acme.example/')).toBe(true);
    expect(isDossierUrl('javascript:alert(1)')).toBe(false);
    expect(isDossierUrl('data:text/html,x')).toBe(false);
    expect(isDossierUrl('https://user@acme.example/')).toBe(false);
    expect(isDossierUrl(`https://acme.example/${'x'.repeat(2027)}`)).toBe(true);
    expect(isDossierUrl(`https://acme.example/${'x'.repeat(2028)}`)).toBe(false);
  });
});
