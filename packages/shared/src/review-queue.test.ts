import { describe, expect, it } from 'vitest';
import { storedCrawlDossierSchema } from './enrichment.js';
import {
  agentReviewReasonSchema,
  dossierImageUrls,
  dossierView,
  dossierViewSchema,
  enrichmentIdParamSchema,
  enrichmentViewSchemaFor,
  IMAGE_MASK,
  lookupEnrichmentId,
  REMOVED_EMAIL_MASK,
  reviewItemSchema,
  reviewQueueQuerySchema,
  scrubView,
} from './review-queue.js';

const dossier = storedCrawlDossierSchema.parse({
  pages_attempted: ['https://lena.example/', 'https://lena.example/cv'],
  pages_visited: ['https://lena.example/'],
  sources: [
    {
      source_id: 's1',
      url: 'https://lena.example/',
      kind: 'page',
      notes: '- CTO',
      image_url: 'https://lena.example/me.jpg',
    },
    {
      source_id: 's2',
      url: 'https://github.com/lena',
      kind: 'github_profile',
      notes: '- bio',
      image_rejected: 'github_profile',
    },
  ],
  emails: [
    { email: 'Lena@Lena.example', source_url: 'https://lena.example/' },
    { email: 'ops@lena.example', source_url: 'https://lena.example/' },
  ],
  emails_truncated: true,
  public_accounts: [{ type: 'x', url: 'https://x.com/lena', source_url: 'https://github.com/lena' }],
});

describe('« À revoir » (fiche 15, v16)', () => {
  it('the queue takes a filter and a page from 1 to 10,000; an item carries the v16 reasons', () => {
    expect(reviewQueueQuerySchema.parse({})).toEqual({ filter: 'all', page: 1 });
    expect(reviewQueueQuerySchema.safeParse({ filter: 'other' }).success).toBe(false);
    expect(reviewQueueQuerySchema.safeParse({ page: '10001' }).success).toBe(false);
    const item = {
      enrichmentId: 1,
      personId: 2,
      login: 'lena',
      createdAt: '2026-11-23T10:00:00.000Z',
      modelDeclared: null,
      summary: 'CTO.',
      agentReasons: ['low_confidence', 'flag:own_flag'],
      serverReasons: ['evidence_not_admissible', 'sampled'],
    };
    expect(reviewItemSchema.safeParse(item).success).toBe(true);
    expect(reviewItemSchema.safeParse({ ...item, serverReasons: ['url_not_visited'] }).success).toBe(false);
    expect(agentReviewReasonSchema.safeParse('flag:Bad').success).toBe(false);
  });

  it('the id of an enrichment is a positive bigint kept as its decimal text, never a number; otherwise validation', () => {
    expect(enrichmentIdParamSchema.parse('42')).toBe('42');
    // Beyond Number.MAX_SAFE_INTEGER: still a valid bigint, kept exact (revue de l'étape 5).
    expect(enrichmentIdParamSchema.parse('9007199254740993')).toBe('9007199254740993');
    expect(enrichmentIdParamSchema.parse('9223372036854775807')).toBe('9223372036854775807');
    for (const id of ['0', '-1', 'x', '1.5', '', '042', '9223372036854775808', '99999999999999999999']) {
      expect(enrichmentIdParamSchema.safeParse(id).success, id).toBe(false);
    }
  });

  it('T15.10 an id is looked up only up to Number.MAX_SAFE_INTEGER: beyond, null (not_found without any query)', () => {
    expect(lookupEnrichmentId('42')).toBe(42);
    expect(lookupEnrichmentId(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
    expect(lookupEnrichmentId('9007199254740992')).toBeNull();
    expect(lookupEnrichmentId('9007199254740993')).toBeNull();
    expect(lookupEnrichmentId('9223372036854775807')).toBeNull();
  });

  it('with fictitious data, the address of an image is masked before the removed addresses: an image URL holding a removed address leaves nothing of itself', () => {
    const image = 'https://img.example/lena@lena.example/me.jpg';
    const withImage = storedCrawlDossierSchema.parse({
      ...dossier,
      sources: [
        { source_id: 's1', url: 'https://lena.example/', kind: 'page', notes: `Photo ${image}`, image_url: image },
      ],
    });
    const options = {
      fixture: true,
      removedEmails: new Set(['lena@lena.example']),
      imageUrls: dossierImageUrls(withImage),
    };
    const view = dossierView(withImage, options);
    expect(view.sources[0]?.notes).toBe(`Photo ${IMAGE_MASK}`);
    const parsed = enrichmentViewSchemaFor(options).parse({
      enrichmentId: 5,
      personId: 1,
      login: 'lena',
      createdAt: '2026-11-23T10:00:00.000Z',
      modelDeclared: null,
      configVersion: 1,
      reviewState: 'to_review',
      confidence: 'high',
      summary: `CTO, photo at ${image}`,
      agentReasons: [],
      serverReasons: [],
      employer: 'unknown',
      facts: [],
      profiles: [],
      dossier: { ...view },
      findings: [],
    });
    expect(parsed.summary).toBe(`CTO, photo at ${IMAGE_MASK}`);
    expect(JSON.stringify(parsed)).not.toContain('img.example');
    expect(JSON.stringify(parsed)).not.toContain('me.jpg');
  });

  it('the dossier as the console shows it: sources in their order, the address of an image, the emails save those removed', () => {
    const view = dossierView(dossier, { fixture: false, removedEmails: new Set(['lena@lena.example']) });
    expect(view.sources.map((source) => [source.sourceId, source.imageUrl, source.imageRejected])).toEqual([
      ['s1', 'https://lena.example/me.jpg', null],
      ['s2', undefined, 'github_profile'],
    ]);
    expect('imageUrl' in (view.sources[1] ?? {})).toBe(false);
    expect(view.emails).toEqual([{ email: 'ops@lena.example', sourceUrl: 'https://lena.example/' }]);
    expect(view.emailsTruncated).toBe(true);
    expect(view.publicAccounts).toEqual([
      { type: 'x', url: 'https://x.com/lena', sourceUrl: 'https://github.com/lena' },
    ]);
  });

  it('T20.14 an address removed by the owner appears nowhere: neither in the emails, nor in the notes, the URLs or the pages of the dossier', () => {
    const leaky = storedCrawlDossierSchema.parse({
      ...dossier,
      pages_visited: ['https://lena.example/', 'https://lena.example/u/LENA@lena.example'],
      sources: [
        { ...dossier.sources[0], notes: '- Write to Lena@Lena.example or lena%40lena.example; ops@lena.example' },
        dossier.sources[1],
      ],
      public_accounts: [
        { type: 'other', url: 'https://acme.example/?e=lena@lena.example', source_url: 'https://github.com/lena' },
      ],
    });
    const view = dossierView(leaky, { fixture: false, removedEmails: new Set(['lena@lena.example']) });
    const text = JSON.stringify(view).toLowerCase();
    expect(text).not.toContain('lena@lena.example');
    expect(text).not.toContain('lena%40lena.example');
    expect(view.sources[0]?.notes).toBe(`- Write to ${REMOVED_EMAIL_MASK} or ${REMOVED_EMAIL_MASK}; ops@lena.example`);
    expect(view.pagesVisited[1]).toBe(`https://lena.example/u/${REMOVED_EMAIL_MASK}`);
    expect(view.emails.map((item) => item.email)).toEqual(['ops@lena.example']);
  });

  it('T14.55 T20.14 the searches of the dossier as the console shows them (#145): query and used, a removed address masked in a query, the address of an image masked with fictitious data; absent for a dossier stored before #145', () => {
    const searched = storedCrawlDossierSchema.parse({
      ...dossier,
      searches: [
        { query: '"Lumora" company', used: true },
        { query: 'Lumora LENA@lena.example https://lena.example/me.jpg', used: false },
      ],
    });
    const view = dossierView(searched, { fixture: false, removedEmails: new Set(['lena@lena.example']) });
    expect(view.searches).toEqual([
      { query: '"Lumora" company', used: true },
      { query: `Lumora ${REMOVED_EMAIL_MASK} https://lena.example/me.jpg`, used: false },
    ]);
    expect(dossierViewSchema.parse(view).searches).toHaveLength(2);
    const fictitious = dossierView(searched, { fixture: true, removedEmails: new Set() });
    expect(fictitious.searches?.[1]?.query).toBe(`Lumora LENA@lena.example ${IMAGE_MASK}`);
    // Before #145: no key, never an empty list.
    const old = dossierView(dossier, { fixture: false, removedEmails: new Set() });
    expect('searches' in old).toBe(false);
    expect(dossierViewSchema.parse(old).searches).toBeUndefined();
    expect(dossierView({ ...dossier, searches: [] }, { fixture: false, removedEmails: new Set() }).searches).toEqual(
      [],
    );
  });

  it('T20.14 the rule of confidentiality (precision 151, decision of the review of step 9): the removed address is masked unless a letter, a digit or one of . _ - + precedes it; masking too much is accepted, never too little', () => {
    const options = { fixture: false, removedEmails: new Set(['alice@acme.example']) };
    // A longer local part of a letter, a digit or . _ - +: another address, kept; likewise a longer domain.
    const others = [
      'x+alice@acme.example',
      'a.alice@acme.example',
      'a_alice@acme.example',
      'a-alice@acme.example',
      'oalice@acme.example',
      '1alice@acme.example',
      'alice@acme.example.org',
      'alice@acme.example-x',
    ];
    for (const other of others) expect(scrubView(`see ${other} now`, options), other).toBe(`see ${other} now`);
    for (const [text, masked] of [
      // Any other character is a delimiter, quotes, & and = included: o'alice@ and x&alice@ are masked by the rule.
      ["o'alice@acme.example", `o'${REMOVED_EMAIL_MASK}`],
      ['x&alice@acme.example', `x&${REMOVED_EMAIL_MASK}`],
      ['!alice@acme.example', `!${REMOVED_EMAIL_MASK}`],
      ["email='alice@acme.example'", `email='${REMOVED_EMAIL_MASK}'`],
      ['?a=1&alice@acme.example', `?a=1&${REMOVED_EMAIL_MASK}`],
      ["'alice@acme.example'", `'${REMOVED_EMAIL_MASK}'`],
      ['"alice@acme.example"', `"${REMOVED_EMAIL_MASK}"`],
      ['(alice@acme.example)', `(${REMOVED_EMAIL_MASK})`],
      ['<Alice@Acme.example>,', `<${REMOVED_EMAIL_MASK}>,`],
      ['mailto:alice@acme.example', `mailto:${REMOVED_EMAIL_MASK}`],
      ['https://x.example/?to=alice%40acme.example&a=1', `https://x.example/?to=${REMOVED_EMAIL_MASK}&a=1`],
      ['https://x.example/#alice@acme.example', `https://x.example/#${REMOVED_EMAIL_MASK}`],
      ['alice@acme.example', REMOVED_EMAIL_MASK],
    ]) {
      expect(scrubView(text, options), text).toBe(masked);
    }
  });

  it('T15.17 T20.17 fictitious data (instance_settings.fixture set): the key imageUrl is absent, never null', () => {
    const mentioned = storedCrawlDossierSchema.parse({
      ...dossier,
      sources: [{ ...dossier.sources[0], notes: '- photo: https://lena.example/me.jpg' }, dossier.sources[1]],
    });
    const view = dossierView(mentioned, { fixture: true, removedEmails: new Set() });
    for (const source of view.sources) expect('imageUrl' in source, source.sourceId).toBe(false);
    // No string of the answer holds the address of the image.
    expect(JSON.stringify(view)).not.toContain('me.jpg');
    expect(dossierViewSchema.parse(view).sources.every((source) => !('imageUrl' in source))).toBe(true);
  });

  it('T20.14 T15.17 EnrichmentView masks a removed address in every text (summary, reason, values) and has no imageUrl with fictitious data', () => {
    const enrichment = {
      enrichmentId: 5,
      personId: 1,
      login: 'lena',
      createdAt: '2026-11-23T10:00:00.000Z',
      modelDeclared: null,
      configVersion: 1,
      reviewState: 'to_review',
      confidence: 'high',
      summary: 'CTO; lena@lena.example',
      agentReasons: [],
      serverReasons: [],
      employer: 'unknown',
      facts: [
        {
          key: 'tool',
          label: 'Tool',
          type: 'list',
          scope: 'company',
          state: 'known',
          values: [{ value: 'x lena@lena.example', display: 'x lena@lena.example', sourceId: 's1' }],
        },
      ],
      profiles: [{ profileId: 1, name: 'P', version: 1, level: 'low', reason: 'Wrote from lena@lena.example' }],
      dossier: { ...dossierView(dossier, { fixture: false, removedEmails: new Set() }) },
      findings: [],
    };
    const parsed = enrichmentViewSchemaFor({ removedEmails: new Set(['lena@lena.example']), fixture: true }).parse(
      enrichment,
    );
    const text = JSON.stringify(parsed).toLowerCase();
    expect(text).not.toContain('lena@lena.example');
    expect(text).not.toContain('imageurl');
    expect(parsed.summary).toBe(`CTO; ${REMOVED_EMAIL_MASK}`);
  });

  it('T15.17 with fictitious data, the URL of an image of the dossier is masked in the whole EnrichmentView, summary included', () => {
    const image = 'https://lena.example/me.jpg';
    const enrichment = {
      enrichmentId: 5,
      personId: 1,
      login: 'lena',
      createdAt: '2026-11-23T10:00:00.000Z',
      modelDeclared: null,
      configVersion: 1,
      reviewState: 'to_review',
      confidence: 'high',
      summary: `CTO, photo at ${image}`,
      agentReasons: [],
      serverReasons: [],
      employer: 'unknown',
      facts: [],
      profiles: [{ profileId: 1, name: 'P', version: 1, level: 'low', reason: `See ${image}` }],
      dossier: dossierView(dossier, { fixture: true, removedEmails: new Set() }),
      findings: [],
    };
    const options = { fixture: true, removedEmails: new Set<string>(), imageUrls: dossierImageUrls(dossier) };
    const parsed = enrichmentViewSchemaFor(options).parse(enrichment);
    expect(JSON.stringify(parsed)).not.toContain('me.jpg');
    expect(parsed.summary).toBe(`CTO, photo at ${IMAGE_MASK}`);
    // Out of fixture mode, the summary is kept as written.
    const real = enrichmentViewSchemaFor({ ...options, fixture: false }).parse(enrichment);
    expect(real.summary).toBe(`CTO, photo at ${image}`);
  });
});
