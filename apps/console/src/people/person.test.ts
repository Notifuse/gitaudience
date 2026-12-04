import { IMAGE_MASK, REMOVED_EMAIL_MASK } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import {
  bareUrl,
  initials,
  overrideField,
  pendingGroups,
  personLinks,
  relaunchNeedsConfirmation,
  shownText,
} from './person.js';

describe('the fiche of a stargazer, what the console computes (fiche 20)', () => {
  it('shows the markers of the api in the language of the interface (E-SG-8)', () => {
    const marks = { email: '[adresse retirée]', image: '[image masquée]' };
    expect(shownText(`écrire à ${REMOVED_EMAIL_MASK}, ${REMOVED_EMAIL_MASK}`, marks)).toBe(
      'écrire à [adresse retirée], [adresse retirée]',
    );
    expect(shownText(`Portrait : ${IMAGE_MASK}.`, marks)).toBe('Portrait : [image masquée].');
    expect(shownText('rien', marks)).toBe('rien');
  });

  it('gives the initials of the name, else of the login', () => {
    expect(initials('Marc Olivier', 'mo-builds')).toBe('MO');
    expect(initials('Lena', 'lenakv')).toBe('L');
    expect(initials(null, 'mo-builds')).toBe('M');
    expect(initials('  ', '-')).toBe('?');
    expect(initials('élise ünal', 'x')).toBe('ÉÜ');
  });

  it('names a corrected field by the label of its fact or the name of its profile, else by its key (E-SG-7)', () => {
    const facts = [{ key: 'industry', label: 'Secteur' }];
    const profiles = [{ profileId: 7, name: 'Grandes entreprises' }];
    expect(overrideField('employer', facts, profiles)).toEqual({ kind: 'employer' });
    expect(overrideField('company_facts', facts, profiles)).toEqual({ kind: 'company_facts' });
    expect(overrideField('facts.industry', facts, profiles)).toEqual({ kind: 'named', name: 'Secteur' });
    expect(overrideField('facts.company_stage', facts, profiles)).toEqual({ kind: 'named', name: 'company_stage' });
    expect(overrideField('profiles.7', facts, profiles)).toEqual({ kind: 'named', name: 'Grandes entreprises' });
    expect(overrideField('profiles.9', facts, profiles)).toEqual({ kind: 'named', name: '9' });
  });

  it('makes one block « À confirmer » per earlier employer, with the labels of its facts (E-SG-5)', () => {
    const value = (fromEmployerKey: string) => ({
      value: 'x',
      display: 'x',
      removed: false,
      pending: true,
      fromEmployerKey,
    });
    const fact = (label: string, values: ReturnType<typeof value>[]) => ({
      key: label,
      label,
      type: 'choice' as const,
      scope: 'company' as const,
      state: 'unknown' as const,
      values,
      origin: 'agent' as const,
    });
    const view = {
      facts: [fact('Taille', [value('vatra')]), fact('Secteur', [value('vatra')]), fact('Produit', [value('old')])],
      companyFactsPending: {
        pending: true,
        employers: [
          { key: 'vatra', name: 'Vatra Systems' },
          { key: 'old', name: null },
        ],
      },
    };
    expect(pendingGroups(view)).toEqual([
      { key: 'vatra', name: 'Vatra Systems', facts: ['Taille', 'Secteur'] },
      { key: 'old', name: null, facts: ['Produit'] },
    ]);
    expect(pendingGroups({ ...view, companyFactsPending: { pending: false, employers: [] } })).toEqual([]);
  });

  it('asks a confirmation of the relaunch only while an « à revoir » waits (Q-SG-4)', () => {
    const enrichment = (reviewState: 'ok' | 'to_review' | 'hidden') => ({
      enrichmentId: 1,
      createdAt: '2026-11-17T00:00:00.000Z',
      configVersion: 1,
      modelDeclared: null,
      reviewState,
      agentReview: null,
      serverReview: null,
      summary: '',
    });
    expect(relaunchNeedsConfirmation({ enrichments: [enrichment('ok'), enrichment('to_review')] })).toBe(true);
    expect(relaunchNeedsConfirmation({ enrichments: [enrichment('ok'), enrichment('hidden')] })).toBe(false);
  });

  it('shows an address without its scheme', () => {
    expect(bareUrl('https://vatra.example/equipe/')).toBe('vatra.example/equipe');
    expect(bareUrl('http://x.com/mo_builds')).toBe('x.com/mo_builds');
  });

  it('collects and deduplicates links from blog, twitter, public accounts, external dossier pages and employer domain', () => {
    // NickiPR case: empty blog/twitter, personal website in dossier source s4, LinkedIn in publicAccounts, employer domain in s5.
    expect(
      personLinks({
        blog: null,
        twitter: null,
        employer: { name: 'Better Email ApS', domain: 'better.email', companyKey: 'better.email', origin: 'agent' },
        dossier: {
          pagesAttempted: [],
          pagesVisited: [],
          emailsTruncated: false,
          sources: [
            {
              sourceId: 's1',
              url: 'https://github.com/NickiPR',
              kind: 'github_profile',
              notes: '',
              matchedOn: [],
              imageRejected: null,
            },
            {
              sourceId: 's2',
              url: 'https://github.com/NickiPR/nickipabst',
              kind: 'page',
              notes: '',
              matchedOn: [],
              imageRejected: null,
            },
            {
              sourceId: 's4',
              url: 'https://nickipabst.dk',
              kind: 'page',
              notes: '',
              matchedOn: [],
              imageRejected: null,
            },
            {
              sourceId: 's5',
              url: 'https://better.email/about',
              kind: 'page',
              notes: '',
              matchedOn: [],
              imageRejected: null,
            },
          ],
          publicAccounts: [
            { type: 'linkedin', url: 'https://www.linkedin.com/in/nicki-pabst', sourceUrl: 'https://nickipabst.dk' },
          ],
        },
      }),
    ).toEqual([
      { url: 'https://nickipabst.dk/', label: 'nickipabst.dk', kind: 'website' },
      { url: 'https://www.linkedin.com/in/nicki-pabst', label: 'www.linkedin.com/in/nicki-pabst', kind: 'linkedin' },
      { url: 'https://better.email/', label: 'better.email', kind: 'company' },
    ]);

    // Deduplicates scheme-less blog, twitter vs x.com account, www vs bare host, and sub-pages on the same host.
    expect(
      personLinks({
        blog: 'sampledev.example',
        twitter: '@sampledev',
        employer: 'unknown',
        dossier: {
          pagesAttempted: [],
          pagesVisited: [],
          emailsTruncated: false,
          sources: [
            {
              sourceId: 's1',
              url: 'https://sampledev.example/about/',
              kind: 'page',
              notes: '',
              matchedOn: [],
              imageRejected: null,
            },
            {
              sourceId: 's2',
              url: 'https://raw.githubusercontent.com/sampledev/a/HEAD/README.md',
              kind: 'page',
              notes: '',
              matchedOn: [],
              imageRejected: null,
            },
            {
              sourceId: 's3',
              url: 'https://snippet.example/x',
              kind: 'search_snippet',
              notes: '',
              matchedOn: [],
              imageRejected: null,
            },
          ],
          publicAccounts: [
            { type: 'x', url: 'https://twitter.com/sampledev/', sourceUrl: 'https://sampledev.example' },
            { type: 'blog', url: 'https://sampledev.example/', sourceUrl: 'https://github.com/sampledev' },
          ],
        },
      }),
    ).toEqual([
      { url: 'https://sampledev.example/', label: 'sampledev.example', kind: 'website' },
      { url: 'https://x.com/sampledev', label: '@sampledev', kind: 'x' },
    ]);

    // Ignores emails, non-http schemes, and masked markers in blog; collapses multiple pages of an external host to shortest path.
    expect(
      personLinks({
        blog: 'alice@example.com',
        twitter: null,
        employer: 'unknown',
        dossier: {
          pagesAttempted: [],
          pagesVisited: [],
          emailsTruncated: false,
          sources: [
            {
              sourceId: 's1',
              url: 'https://studio.example/about',
              kind: 'page',
              notes: '',
              matchedOn: [],
              imageRejected: null,
            },
            {
              sourceId: 's2',
              url: 'https://studio.example/',
              kind: 'page',
              notes: '',
              matchedOn: [],
              imageRejected: null,
            },
            {
              sourceId: 's3',
              url: `https://mail.example/${REMOVED_EMAIL_MASK}`,
              kind: 'page',
              notes: '',
              matchedOn: [],
              imageRejected: null,
            },
          ],
          publicAccounts: [],
        },
      }),
    ).toEqual([{ url: 'https://studio.example/', label: 'studio.example', kind: 'website' }]);
  });
});
