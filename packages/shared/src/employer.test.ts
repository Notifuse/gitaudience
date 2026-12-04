import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  companyNameKey,
  EMPLOYER_KEY_GROWTH,
  EMPLOYER_KEY_MAX,
  EMPLOYER_KEY_VERSION,
  employerDomain,
  employerKey,
  genericDomains,
  legalForms,
} from './employer.js';
import { payloadBounds } from './enrichment.js';

/**
 * T17.8: the lists of each EMPLOYER_KEY_VERSION, as a SHA-256 of their JSON.
 * Changing a list without bumping the version makes the test fail; a new
 * version adds its line here (and migrate recomputes the keys, model §4.6).
 */
const listsByVersion: Readonly<Record<number, string>> = {
  1: '4f1e0987c813bf4f9078c886c10ca04c8c3cff2c4b1408eb45a6448f15908715',
};

describe('employer key (model §4.6, fiche 17)', () => {
  it('T17.1 the key is the normalised domain of the employer', () => {
    expect(employerKey({ name: 'Acme', domain: 'acme.com' })).toBe('acme.com');
    expect(employerKey({ name: 'Acme', domain: 'https://WWW.Acme.com/about?x=1' })).toBe('acme.com');
    expect(employerKey({ name: 'Acme', domain: ' Acme.COM. ' })).toBe('acme.com');
    expect(employerKey({ name: 'Acme', domain: 'acme.com:8080' })).toBe('acme.com');
    expect(employerKey({ name: 'Acme EU', domain: 'eu.acme.com' })).toBe('eu.acme.com');
  });

  it('T17.1 a generic domain (or one of its subdomains) gives the key by name', () => {
    expect(employerKey({ name: 'Jane Doe Consulting', domain: 'gmail.com' })).toBe('name:jane doe consulting');
    expect(employerKey({ name: 'Acme', domain: 'acme.github.io' })).toBe('name:acme');
    expect(employerKey({ name: 'Acme', domain: 'acme.vercel.app' })).toBe('name:acme');
    for (const domain of ['gmail.com', 'outlook.com', 'github.io', 'medium.com', 'substack.com', 'linkedin.com']) {
      expect(genericDomains).toContain(domain);
    }
  });

  it('T17.1 without a usable domain, the key is "name:" and the normalised name, as companies.key', () => {
    expect(employerKey({ name: '@Acme, Inc.', domain: null })).toBe('name:acme');
    expect(employerKey({ name: 'ACME   Labs GmbH', domain: 'not a domain' })).toBe('name:acme labs');
    expect(employerKey({ name: 'Société Générale SA', domain: null })).toBe('name:société générale');
  });

  it('T17.1 no employer, or nothing left after normalisation: no key', () => {
    expect(employerKey(null)).toBeNull();
    expect(employerKey({ name: ' @ ', domain: null })).toBeNull();
    expect(employerKey({ name: 'Inc.', domain: 'gmail.com' })).toBeNull();
  });

  it('T17.8 the lists of employer.ts are those stored with their EMPLOYER_KEY_VERSION', () => {
    const lists = JSON.stringify({ genericDomains, legalForms });
    expect(createHash('sha256').update(lists).digest('hex')).toBe(listsByVersion[EMPLOYER_KEY_VERSION]);
  });

  it('T17.1 legal forms are removed from the end of the name only', () => {
    expect(companyNameKey('  The Acme Co. ')).toBe('the acme');
    expect(companyNameKey('Acme Ltd Limited')).toBe('acme');
    expect(companyNameKey('Inc Acme')).toBe('inc acme');
  });

  it('normalises domains on their own', () => {
    expect(employerDomain('ACME.io')).toBe('acme.io');
    expect(employerDomain('localhost')).toBeNull();
    expect(employerDomain('')).toBeNull();
  });

  it('T17.1 EMPLOYER_KEY_MAX bounds every key: no code point grows by more than 18 UTF-16 units under NFKC and lowercase; a name of 120 such characters reaches it', () => {
    let worst = 0;
    for (let point = 0; point <= 0x10ffff; point += 1) {
      if (point >= 0xd800 && point <= 0xdfff) continue;
      const char = String.fromCodePoint(point);
      worst = Math.max(worst, char.normalize('NFKC').toLowerCase().length / char.length);
    }
    expect(worst).toBe(EMPLOYER_KEY_GROWTH);
    expect(EMPLOYER_KEY_MAX).toBe('name:'.length + payloadBounds.employerNameMax * EMPLOYER_KEY_GROWTH);
    const longest = employerKey({ name: '\uFDFA'.repeat(payloadBounds.employerNameMax), domain: null });
    expect(longest?.length).toBe(EMPLOYER_KEY_MAX);
    expect(payloadBounds.domainMax).toBeLessThan(EMPLOYER_KEY_MAX);
  });
});
