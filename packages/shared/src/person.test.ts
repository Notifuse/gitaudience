import { describe, expect, it } from 'vitest';
import { personEmailRemoveInputSchema, personViewSchemaFor } from './person.js';
import { IMAGE_MASK, REMOVED_EMAIL_MASK } from './review-queue.js';

const at = '2026-11-23T10:00:00.000Z';

/** A fiche whose free texts mention the address removed by the owner. */
const view = {
  personId: 1,
  githubId: 2,
  login: 'lena',
  name: 'Lena',
  bio: 'Backend at Acme. Write to Lena@Acme.example',
  company: null,
  location: null,
  blog: 'https://acme.example/u/lena@acme.example',
  twitter: null,
  orgs: [],
  starredRepos: [],
  languages: [],
  followers: 0,
  publicRepos: 0,
  githubCreatedAt: null,
  profileUpdatedAt: null,
  firstStarredAt: at,
  countryCode: null,
  lastCompareStarredAt: null,
  enrichState: 'done',
  processed: true,
  suspect: false,
  suspectOverride: null,
  suspectReasons: [],
  fixture: true,
  currentEnrichmentId: 5,
  employer: 'unknown',
  facts: [],
  companyFactsPending: { pending: false, employers: [] },
  profiles: [],
  emails: [{ email: 'ops@acme.example', fromGithub: false, sourceUrl: 'https://acme.example/', firstSeenAt: at }],
  dossier: {
    pagesAttempted: [],
    pagesVisited: [],
    sources: [
      {
        sourceId: 's1',
        url: 'https://acme.example/',
        kind: 'page',
        notes: '- lena@acme.example',
        matchedOn: [],
        imageUrl: 'https://acme.example/me.jpg',
        imageRejected: null,
      },
    ],
    emailsTruncated: false,
    publicAccounts: [],
  },
  enrichments: [
    {
      enrichmentId: 5,
      createdAt: at,
      configVersion: 1,
      modelDeclared: null,
      reviewState: 'ok',
      agentReview: null,
      serverReview: null,
      summary: 'CTO, reachable at lena@acme.example.',
    },
  ],
  history: [],
  notes: [{ id: 1, body: 'Mail lena@acme.example first.', updatedBy: 3, updatedAt: at }],
  actors: [],
  labels: [],
};

describe('PersonView, an address removed by the owner (fiche 20, #109)', () => {
  it('T20.14 the address removed appears nowhere in the fiche: neither in the bio, the summary of an enrichment, a note of the team, the dossier', () => {
    const parsed = personViewSchemaFor({ removedEmails: new Set(['lena@acme.example']), fixture: false }).parse(view);
    const text = JSON.stringify(parsed).toLowerCase();
    expect(text).not.toContain('lena@acme.example');
    expect(parsed.bio).toBe(`Backend at Acme. Write to ${REMOVED_EMAIL_MASK}`);
    expect(parsed.enrichments[0]?.summary).toBe(`CTO, reachable at ${REMOVED_EMAIL_MASK}.`);
    expect(parsed.emails.map((email) => email.email)).toEqual(['ops@acme.example']);
  });

  it('T20.17 with fictitious data, PersonView has no imageUrl', () => {
    const parsed = personViewSchemaFor({ removedEmails: new Set(), fixture: true }).parse(view);
    expect(JSON.stringify(parsed)).not.toContain('imageUrl');
    expect(JSON.stringify(parsed)).not.toContain('me.jpg');
  });

  it('T20.17 with fictitious data, the URL of an image of the dossier is masked in the whole PersonView (bio, summary, notes)', () => {
    const image = 'https://acme.example/me.jpg';
    const leaky = {
      ...view,
      bio: `Me: ${image}`,
      enrichments: view.enrichments.map((enrichment) => ({ ...enrichment, summary: `Photo ${image}` })),
    };
    const parsed = personViewSchemaFor({ removedEmails: new Set(), fixture: true, imageUrls: new Set([image]) }).parse(
      leaky,
    );
    expect(JSON.stringify(parsed)).not.toContain('me.jpg');
    expect(parsed.bio).toBe(`Me: ${IMAGE_MASK}`);
  });

  it('the address to remove travels in the body, in lowercase; empty or longer than 254 characters is refused', () => {
    expect(personEmailRemoveInputSchema.parse({ email: ' Lena@Acme.example ' })).toEqual({
      email: 'lena@acme.example',
    });
    expect(personEmailRemoveInputSchema.safeParse({ email: '' }).success).toBe(false);
    expect(personEmailRemoveInputSchema.safeParse({ email: `${'a'.repeat(250)}@x.example` }).success).toBe(false);
  });
});
