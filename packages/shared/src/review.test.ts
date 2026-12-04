import { sampleCustomersConfig } from '@test/support/sample-config.js';
import { describe, expect, it } from 'vitest';
import {
  buildPayloadSchema,
  checkCrawlDossier,
  FLAG_PATTERN,
  payloadSourceIssues,
  type StoredCrawlDossier,
  type StoredPayload,
  storedCrawlDossierSchema,
  storedPayloadSchema,
  suggestedFlags,
} from './enrichment.js';
import type { GithubRepoSummary } from './github-repos.js';
import {
  assertsNothing,
  EMPTY_PROFILE_FLAGS,
  GENERIC_COMPANIES,
  hasNonTrivialRepo,
  isEmptyProfile,
  isGenericCompany,
  type ProfileLeads,
  profileLeadsOf,
  type ReviewContext,
  reviewFindings,
  reviewPayload,
  sampledForReview,
  splitReasons,
} from './review.js';

/** A deterministic sequence of distinct UUIDs (model §4.2: the generator of the tests). */
function lockIdAt(n: number): string {
  const hex = n.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex}`;
}

/** The first lock ids of the sequence that the 2 % draw takes, and does not take. */
const notSampled = Array.from({ length: 200 }, (_, n) => lockIdAt(n)).find((id) => !sampledForReview(id)) ?? '';
const sampled = Array.from({ length: 2000 }, (_, n) => lockIdAt(n)).find((id) => sampledForReview(id)) ?? '';

const config = sampleCustomersConfig();
const facts = config.facts.map((fact) => ({ key: fact.key, scope: fact.scope, type: fact.type }));
/** No lead of #144, but a profile that is not empty (#145): its repositories are not known. */
const noLeads: ProfileLeads = {
  website: false,
  company: false,
  ownRepos: false,
  reposKnown: false,
  bio: false,
  orgs: false,
};
/** A profile without any lead (#145): nothing to read, its repositories known (none), no bio, no organisation. */
const emptyLeads: ProfileLeads = { ...noLeads, reposKnown: true };
const context: ReviewContext = { lockId: notSampled, phase: 'open', facts, profileLeads: noLeads };
const github = 'https://github.com/lena';

function dossier(overrides: Partial<StoredCrawlDossier> = {}): StoredCrawlDossier {
  return storedCrawlDossierSchema.parse({
    pages_attempted: ['https://lena.example/', 'https://lumora.example/team'],
    pages_visited: ['https://lena.example/', 'https://lumora.example/team'],
    sources: [
      { source_id: 's1', url: 'https://lena.example/', kind: 'page', notes: '- CTO at Lumora since 2023' },
      { source_id: 's2', url: 'https://lumora.example/team', kind: 'page', notes: '- Lumora, SaaS, 30 people' },
      { source_id: 's3', url: github, kind: 'github_profile', notes: '- bio: building Lumora' },
    ],
    emails: [],
    emails_truncated: false,
    public_accounts: [],
    ...overrides,
  });
}

function payload(overrides: Record<string, unknown> = {}, factOverrides: Record<string, unknown> = {}): StoredPayload {
  return storedPayloadSchema.parse({
    employer: { name: 'Lumora', domain: 'lumora.example', source: 's2' },
    facts: {
      roles: { values: [{ key: 'cto', source: 's1' }] },
      seniority: { value: 'lead', source: 's1' },
      employment: { value: 'unknown' },
      decision_maker: { value: true, source: 's1' },
      expressed_need: { value: 'unknown' },
      company_size: { value: '11-50', source: 's2' },
      industry: { value: 'saas', source: 's2' },
      competitor_tool: { value: 'unknown' },
      ...factOverrides,
    },
    profile_scores: { '1': { level: 'high', reason: 'CTO and decision maker.' } },
    summary: 'CTO of a small SaaS company.',
    flags: [],
    confidence: 'high',
    ...overrides,
  });
}

function withNotes(id: string, notes: string): StoredCrawlDossier {
  const base = dossier();
  return { ...base, sources: base.sources.map((source) => (source.source_id === id ? { ...source, notes } : source)) };
}

const review = (p: StoredPayload, d: StoredCrawlDossier, c: ReviewContext = context) => reviewPayload(p, d, c);

describe('reviewPayload, the server checks (model §4.5, fiche 15)', () => {
  it('nothing fires on a clean payload and dossier', () => {
    expect(review(payload(), dossier())).toEqual({ reviewState: 'ok', serverReview: null, agentReview: null });
  });

  it('T15.1 evidence_not_admissible: a cited source with empty notes, github_profile included, cited by the employer, a false, an item of a multi or of a list; the same source with notes does not fire', () => {
    const empty = withNotes('s2', '');
    expect(review(payload(), empty).serverReview).toBe('evidence_not_admissible');
    const githubOnly = payload({ employer: { name: 'Lumora', domain: null, source: 's3' } });
    expect(review(githubOnly, withNotes('s3', '')).serverReview).toBe('evidence_not_admissible');
    expect(review(githubOnly, dossier()).serverReview).toBeNull();
    const byFalse = payload(
      { employer: 'unknown' },
      {
        company_size: { value: 'unknown' },
        industry: { value: 'unknown' },
        decision_maker: { value: false, source: 's3' },
      },
    );
    expect(review(byFalse, withNotes('s3', '')).serverReview).toBe('evidence_not_admissible');
    const byMulti = payload(
      {},
      {
        roles: {
          values: [
            { key: 'cto', source: 's2' },
            { key: 'founder', source: 's3' },
          ],
        },
      },
    );
    expect(review(byMulti, withNotes('s3', '')).serverReview).toBe('evidence_not_admissible');
    const byList = payload({}, { competitor_tool: { values: [{ value: 'Brindle', source: 's3' }] } });
    expect(review(byList, withNotes('s3', '')).serverReview).toBe('evidence_not_admissible');
    // Notes made only of spaces are empty.
    expect(review(payload(), withNotes('s1', '  \n ')).serverReview).toBe('evidence_not_admissible');
    // A source cited by no fact may have empty notes.
    expect(review(payload(), withNotes('s3', '')).serverReview).toBeNull();
  });

  it('T15.1 an address present only in pages_visited, public_accounts or image_url supports no fact', () => {
    const base = withNotes('s1', '');
    const elsewhere: StoredCrawlDossier = {
      ...base,
      public_accounts: [{ type: 'blog', url: 'https://lena.example/', source_url: github }],
      sources: base.sources.map((source) =>
        source.source_id === 's3' ? { ...source, image_url: 'https://lena.example/' } : source,
      ),
    };
    expect(review(payload(), elsewhere).serverReview).toBe('evidence_not_admissible');
  });

  it('T15.1 a URL really absent from sources (only in pages_visited, public_accounts or an image_url) cannot be cited: refused', () => {
    const elsewhere = 'https://elsewhere.example/about';
    const base = dossier();
    const read: StoredCrawlDossier = {
      ...base,
      pages_visited: [...base.pages_visited, elsewhere],
      public_accounts: [{ type: 'blog', url: elsewhere, source_url: github }],
      sources: base.sources.map((source) => (source.source_id === 's1' ? { ...source, image_url: elsewhere } : source)),
    };
    expect(read.sources.some((source) => source.url === elsewhere)).toBe(false);
    // Cited by the id it would have, or by its URL: neither is a source of the dossier.
    for (const source of ['s4', elsewhere]) {
      const cites = payload({}, { seniority: { value: 'lead', source } });
      expect(payloadSourceIssues(cites, read), source).toEqual([
        { path: 'facts.seniority.source', message: 'not a source_id of the dossier' },
      ]);
    }
    const schema = buildPayloadSchema(config, [{ id: 1, focus: [{ fact_key: 'roles' }] }]);
    expect(schema.safeParse({ ...payload({}, { seniority: { value: 'lead', source: elsewhere } }) }).success).toBe(
      false,
    );
  });

  it('T15.1 sensitive_text reads the values of the facts text and list only, by the type of the fact, never an option key', () => {
    const sensitiveOption = {
      key: 'condition',
      scope: 'person' as const,
      type: 'choice' as const,
    };
    const cites = payload({}, { condition: { value: 'cancer', source: 's1' } });
    expect(review(cites, dossier(), { ...context, facts: [...facts, sensitiveOption] }).serverReview).toBeNull();
    const multi = payload({}, { conditions: { values: [{ key: 'hiv', source: 's1' }] } });
    const multiFact = { key: 'conditions', scope: 'person' as const, type: 'multi' as const };
    expect(review(multi, dossier(), { ...context, facts: [...facts, multiFact] }).serverReview).toBeNull();
    // The same word as a text value fires.
    const textFact = { key: 'condition', scope: 'person' as const, type: 'text' as const };
    expect(review(cites, dossier(), { ...context, facts: [...facts, textFact] }).serverReview).toBe('sensitive_text');
  });

  it('T15.1 company_fact_without_employer: a company fact asserted with employer unknown fires, {value: unknown} does not; a company bool {value: false, source} fires', () => {
    expect(review(payload({ employer: 'unknown' }), dossier()).serverReview).toBe('company_fact_without_employer');
    const unknownCompany = payload(
      { employer: 'unknown' },
      { company_size: { value: 'unknown' }, industry: { value: 'unknown' } },
    );
    expect(review(unknownCompany, dossier()).serverReview).toBeNull();
    const boolFacts = [...facts, { key: 'self_hosted', scope: 'company' as const, type: 'bool' as const }];
    const falseBool = payload(
      { employer: 'unknown' },
      {
        company_size: { value: 'unknown' },
        industry: { value: 'unknown' },
        self_hosted: { value: false, source: 's1' },
      },
    );
    expect(review(falseBool, dossier(), { ...context, facts: boolFacts }).serverReview).toBe(
      'company_fact_without_employer',
    );
  });

  it('T15.1 sensitive_text: a sensitive term in the notes of a source, a reason, a text value, a list value, the summary, the name of the employer', () => {
    const term = 'diagnosed with cancer';
    expect(review(payload(), withNotes('s1', `- ${term}`)).serverReview).toBe('sensitive_text');
    // In the notes of a source cited by no fact, too.
    expect(review(payload(), withNotes('s3', `- ${term}`)).serverReview).toBe('sensitive_text');
    expect(review(payload({ profile_scores: { '1': { level: 'high', reason: term } } }), dossier()).serverReview).toBe(
      'sensitive_text',
    );
    const textFacts = [...facts, { key: 'main_product', scope: 'company' as const, type: 'text' as const }];
    const text = payload({}, { main_product: { value: `Tool for ${term}`, source: 's2' } });
    expect(review(text, dossier(), { ...context, facts: textFacts }).serverReview).toBe('sensitive_text');
    const list = payload({}, { competitor_tool: { values: [{ value: `HIV tracker`, source: 's2' }] } });
    expect(review(list, dossier()).serverReview).toBe('sensitive_text');
    expect(review(payload({ summary: `CTO, ${term}.` }), dossier()).serverReview).toBe('sensitive_text');
    expect(
      review(payload({ employer: { name: 'Cancer Care', domain: null, source: 's2' } }), dossier()).serverReview,
    ).toBe('sensitive_text');
  });

  it('T15.1 search_snippet_evidence: a cited search_snippet fires during the calibration, not in phase open', () => {
    const snippet = dossier({
      sources: [
        ...dossier().sources,
        {
          source_id: 's4',
          url: 'https://www.linkedin.com/in/lena',
          kind: 'search_snippet',
          notes: '- CTO, Lumora',
          matched_on: ['name', 'employer'],
        },
      ],
    });
    const cites = payload({}, { seniority: { value: 'lead', source: 's4' } });
    expect(review(cites, snippet, { ...context, phase: 'calibration' }).serverReview).toBe('search_snippet_evidence');
    expect(review(cites, snippet, { ...context, phase: 'open' }).serverReview).toBeNull();
    // Not cited: nothing fires, even during the calibration.
    expect(review(payload(), snippet, { ...context, phase: 'calibration' }).serverReview).toBeNull();
  });

  it('T15.1 refusal validation for an unknown source_id, and for unknown written as a text value or as an item of a list (Unknown with spaces too)', () => {
    expect(payloadSourceIssues(payload({}, { seniority: { value: 'lead', source: 's7' } }), dossier())).toHaveLength(1);
    const schema = buildPayloadSchema(
      {
        facts: [
          ...config.facts,
          { key: 'main_product', label: 'Main', description: '', type: 'text', scope: 'company' },
        ],
      },
      [{ id: 1, focus: [{ fact_key: 'roles' }] }],
    );
    const raw = (factOverrides: Record<string, unknown>) => ({
      ...payload({}, { main_product: { value: 'Lumora Flow', source: 's2' }, ...factOverrides }),
    });
    expect(schema.safeParse(raw({})).success).toBe(true);
    expect(schema.safeParse(raw({ main_product: { value: ' Unknown ', source: 's2' } })).success).toBe(false);
    expect(schema.safeParse(raw({ competitor_tool: { values: [{ value: ' Unknown ', source: 's2' }] } })).success).toBe(
      false,
    );
  });

  it('T15.1 several codes are written in the order of the model §4.5', () => {
    const all = payload(
      { employer: 'unknown', summary: 'Has a disability.' },
      { seniority: { value: 'lead', source: 's4' } },
    );
    const snippet = dossier({
      sources: [
        ...withNotes('s1', '').sources,
        {
          source_id: 's4',
          url: 'https://www.linkedin.com/in/lena',
          kind: 'search_snippet',
          notes: '- CTO',
          matched_on: ['name', 'location'],
        },
      ],
    });
    expect(review(all, snippet, { ...context, lockId: sampled, phase: 'calibration' }).serverReview).toBe(
      'evidence_not_admissible,company_fact_without_employer,sensitive_text,search_snippet_evidence,sampled',
    );
    // T15.24: insufficient_research sits between search_snippet_evidence and sampled.
    const unread = { ...snippet, pages_visited: [], sources: snippet.sources.filter((s) => s.kind !== 'page') };
    const cited = payload(
      { employer: 'unknown', summary: 'Has a disability.' },
      {
        roles: { value: 'unknown' },
        seniority: { value: 'lead', source: 's4' },
        decision_maker: { value: 'unknown' },
        company_size: { value: 'unknown' },
        industry: { value: '11-50', source: 's4' },
      },
    );
    expect(
      review(cited, unread, {
        ...context,
        lockId: sampled,
        phase: 'calibration',
        profileLeads: { ...noLeads, website: true },
      }).serverReview,
    ).toBe('company_fact_without_employer,sensitive_text,search_snippet_evidence,insufficient_research,sampled');
  });

  it('T15.1 the same results on the crawl_dossier of the fallback (checked by the same schema, then read back)', () => {
    const fallback = checkCrawlDossier(
      {
        pages_attempted: ['https://lena.example/'],
        pages_visited: ['https://lena.example/'],
        sources: [
          { source_id: 's1', url: 'https://lena.example/', kind: 'page', notes: '' },
          { source_id: 's2', url: 'https://lumora.example/team', kind: 'github_profile', notes: '- x' },
        ],
        emails: [],
        emails_truncated: false,
        public_accounts: [],
        searches: [],
      },
      { githubUrl: 'https://lumora.example/team', webSearch: false, lockId: notSampled },
    );
    expect(fallback.success).toBe(true);
    if (!fallback.success) return;
    const read = storedCrawlDossierSchema.parse(fallback.data);
    expect(review(payload(), read).serverReview).toBe(review(payload(), withNotes('s1', '')).serverReview);
  });

  it('a low confidence or a flag of the agent sends to review (agent_review)', () => {
    expect(review(payload({ confidence: 'low', flags: ['identity_uncertain'] }), dossier())).toEqual({
      reviewState: 'to_review',
      serverReview: null,
      agentReview: 'low_confidence,flag:identity_uncertain',
    });
  });
});

describe('T15.24 insufficient_research (#144)', () => {
  const unread = (overrides: Partial<StoredCrawlDossier> = {}) =>
    dossier({
      pages_attempted: ['https://lena.example/'],
      pages_visited: [],
      sources: [{ source_id: 's1', url: github, kind: 'github_profile', notes: '- bio: building Lumora' }],
      ...overrides,
    });
  const fromProfile = (employer: Record<string, unknown> | 'unknown' = 'unknown') =>
    payload(
      { employer, profile_scores: { '1': { level: 'unknown' } }, confidence: 'low', summary: 'Little is known.' },
      {
        roles: { value: 'unknown' },
        seniority: { value: 'unknown' },
        employment: { value: 'unknown' },
        decision_maker: { value: 'unknown' },
        expressed_need: { value: 'unknown' },
        company_size: { value: 'unknown' },
        industry: { value: 'unknown' },
        competitor_tool: { value: 'unknown' },
      },
    );
  const withLeads = (profileLeads: ProfileLeads): ReviewContext => ({ ...context, profileLeads });

  it('T15.24 fires for an empty pages_visited with a declared website, a company or a non-trivial repository, each alone', () => {
    for (const lead of ['website', 'company', 'ownRepos'] as const) {
      expect(review(fromProfile(), unread(), withLeads({ ...noLeads, [lead]: true }))).toEqual({
        reviewState: 'to_review',
        serverReview: 'insufficient_research',
        agentReview: null,
      });
    }
    // On a payload that asserts something too.
    const asserted = fromProfile({ name: 'Lumora', domain: null, source: 's1' });
    expect(review(asserted, unread(), withLeads({ ...noLeads, company: true })).serverReview).toBe(
      'insufficient_research',
    );
  });

  it('T15.24 does not fire with a page read, nor without any lead of the profile', () => {
    expect(
      review(fromProfile(), dossier(), withLeads({ ...noLeads, website: true, company: true, ownRepos: true })),
    ).toEqual({
      reviewState: 'ok',
      serverReview: null,
      agentReview: null,
    });
    expect(review(fromProfile(), unread(), withLeads(noLeads)).serverReview).toBeNull();
    // A page attempted that failed is not read.
    expect(
      review(
        fromProfile(),
        unread({ pages_attempted: ['https://lena.example/'] }),
        withLeads({ ...noLeads, website: true }),
      ).serverReview,
    ).toBe('insufficient_research');
  });

  it('T15.24 has no place (findings), like sampled', () => {
    expect(reviewFindings(fromProfile(), unread(), facts, 'insufficient_research')).toEqual([]);
  });

  it('T15.24 the same results on the crawl_dossier of the fallback', () => {
    const fallback = checkCrawlDossier(
      {
        pages_attempted: ['https://lena.example/'],
        pages_visited: [],
        sources: [{ source_id: 's1', url: github, kind: 'github_profile', notes: '- bio: building Lumora' }],
        emails: [],
        emails_truncated: false,
        public_accounts: [],
        searches: [],
      },
      { githubUrl: github, webSearch: false, lockId: notSampled },
    );
    expect(fallback.success).toBe(true);
    if (!fallback.success) return;
    expect(review(fromProfile(), fallback.data, withLeads({ ...noLeads, website: true })).serverReview).toBe(
      'insufficient_research',
    );
  });

  it('T15.24 a generic company is no lead: each value of the closed list, its case variants, punctuation or spaces only, @freelance; @acme is', () => {
    expect([...GENERIC_COMPANIES]).toEqual(['freelance', 'self employed', 'student', 'none', 'n a', 'na']);
    const generic = [
      'Freelance',
      'FREELANCE',
      'Self-employed',
      'self employed',
      'Self Employed',
      'Student',
      'student',
      'None',
      'NONE',
      'N/A',
      'n/a',
      'NA',
      'na',
      '-',
      '   ',
      '',
      '—',
      '@freelance',
      ' @Freelance ',
    ];
    for (const value of generic) expect(isGenericCompany(value), value).toBe(true);
    for (const value of ['@acme', 'Acme', 'Freelance Inc', 'Students of Code', 'Nonesuch']) {
      expect(isGenericCompany(value), value).toBe(false);
    }
  });

  it('T15.24 trivial repositories are no lead: dotfiles, .github and the one named like the login (any case), and an empty one (#145); <login>.github.io never is; unread repositories are none', () => {
    const repo = (name: string, more: Partial<GithubRepoSummary> = {}): GithubRepoSummary => ({
      name,
      description: 'A mailer',
      homepage: null,
      language: null,
      stars: 0,
      pushed_at: '2026-01-01T00:00:00.000Z',
      archived: false,
      ...more,
    });
    expect(hasNonTrivialRepo('Lena', [repo('dotfiles'), repo('.github'), repo('lena')])).toBe(false);
    expect(hasNonTrivialRepo('lena', [repo('DotFiles'), repo('.GitHub'), repo('LENA')])).toBe(false);
    expect(hasNonTrivialRepo('lena', [repo('Lena.github.io')])).toBe(true);
    expect(hasNonTrivialRepo('lena', [repo('dotfiles'), repo('mailer')])).toBe(true);
    expect(hasNonTrivialRepo('lena', [])).toBe(false);
    // #145 (R1): an empty repository (no description, language, homepage nor star) is trivial; <login>.github.io empty is not.
    const empty = { description: null, language: null, homepage: null, stars: 0 };
    expect(hasNonTrivialRepo('lena', [repo('Marketing', empty)])).toBe(false);
    expect(hasNonTrivialRepo('lena', [repo('LENA.github.io', empty)])).toBe(true);
    expect(hasNonTrivialRepo('lena', [repo('other.github.io', empty)])).toBe(false);
    for (const one of [
      { stars: 1 },
      { description: 'Notes' },
      { language: 'Go' },
      { homepage: 'https://lena.example/' },
    ]) {
      expect(hasNonTrivialRepo('lena', [repo('Marketing', { ...empty, ...one })]), JSON.stringify(one)).toBe(true);
    }

    const base = { ...profileOf(), repos: [repo('mailer')] };
    expect(profileLeadsOf(base)).toEqual(noLeads);
    expect(profileLeadsOf({ ...base, reposReadAt: new Date('2026-11-01T00:00:00Z') })).toEqual({
      ...noLeads,
      ownRepos: true,
      reposKnown: true,
    });
    expect(
      profileLeadsOf({ ...base, repos: [repo('dotfiles')], reposReadAt: new Date('2026-11-01T00:00:00Z') }),
    ).toEqual({ ...noLeads, reposKnown: true });
    expect(
      profileLeadsOf({ ...base, repos: [repo('Marketing', empty)], reposReadAt: new Date('2026-11-01T00:00:00Z') })
        .ownRepos,
    ).toBe(false);
  });

  it('T15.24 a declared website is a blog that gives a link (as links); an email address gives none; a company counts when not generic', () => {
    const base = profileOf();
    expect(profileLeadsOf({ ...base, blog: 'lena.example' }).website).toBe(true);
    expect(profileLeadsOf({ ...base, blog: 'https://lena.example/' }).website).toBe(true);
    expect(profileLeadsOf({ ...base, blog: 'lena@lena.example' }).website).toBe(false);
    expect(profileLeadsOf({ ...base, blog: 'javascript:alert(1)' }).website).toBe(false);
    expect(profileLeadsOf({ ...base, blog: '   ' }).website).toBe(false);
    expect(profileLeadsOf({ ...base, company: '@acme' }).company).toBe(true);
    expect(profileLeadsOf({ ...base, company: 'Self-employed' }).company).toBe(false);
  });
});

/** A profile row as `readProfileLeads` reads it: nothing to read, organisations read and none, 3 repositories not read. */
function profileOf(): Parameters<typeof profileLeadsOf>[0] {
  return {
    login: 'lena',
    blog: null,
    company: null,
    bio: null,
    orgs: [],
    orgsReadAt: new Date('2026-11-01T00:00:00Z'),
    publicRepos: 3,
    repos: [],
    reposReadAt: null,
  };
}

describe('T15.26 the flags of the agent (#145)', () => {
  it('T15.26 the decider is told of identity_uncertain, employer_unconfirmed, company_account (#148), sensitive_content and non_factual; any flag of the pattern stays accepted', () => {
    expect([...suggestedFlags]).toEqual([
      'identity_uncertain',
      'employer_unconfirmed',
      'company_account',
      'sensitive_content',
      'non_factual',
    ]);
    for (const flag of suggestedFlags) expect(FLAG_PATTERN.test(flag)).toBe(true);
  });

  it('T15.26 employer_unconfirmed sends to review (flag:employer_unconfirmed), on a payload that asserts nothing and on a profile without any lead too', () => {
    const flagged = { reviewState: 'to_review', serverReview: null, agentReview: 'flag:employer_unconfirmed' };
    expect(review(payload({ flags: ['employer_unconfirmed'] }), dossier())).toEqual(flagged);
    const nothing = payload(
      { employer: 'unknown', profile_scores: { '1': { level: 'unknown' } }, flags: ['employer_unconfirmed'] },
      {
        roles: { value: 'unknown' },
        seniority: { value: 'unknown' },
        decision_maker: { value: 'unknown' },
        company_size: { value: 'unknown' },
        industry: { value: 'unknown' },
      },
    );
    expect(assertsNothing(nothing)).toBe(true);
    expect(review(nothing, dossier())).toEqual(flagged);
    expect(review(nothing, dossier(), { ...context, profileLeads: emptyLeads })).toEqual(flagged);
  });
});

describe('T15.30 the flag company_account (#148)', () => {
  it('T15.30 suggestedFlags has company_account, which is not in EMPTY_PROFILE_FLAGS', () => {
    expect(suggestedFlags).toContain('company_account');
    expect(FLAG_PATTERN.test('company_account')).toBe(true);
    expect([...EMPTY_PROFILE_FLAGS]).not.toContain('company_account');
  });

  it('T15.30 company_account always sends to review (flag:company_account): on a payload that asserts, on one that asserts nothing (#136) and on a profile without any lead', () => {
    const flagged = { reviewState: 'to_review', serverReview: null, agentReview: 'flag:company_account' };
    expect(review(payload({ flags: ['company_account'] }), dossier())).toEqual(flagged);
    expect(
      review(payload({ flags: ['company_account'] }), dossier(), { ...context, profileLeads: emptyLeads }),
    ).toEqual(flagged);
    const nothing = payload(
      { employer: 'unknown', profile_scores: { '1': { level: 'unknown' } }, flags: ['company_account'] },
      {
        roles: { value: 'unknown' },
        seniority: { value: 'unknown' },
        decision_maker: { value: 'unknown' },
        company_size: { value: 'unknown' },
        industry: { value: 'unknown' },
      },
    );
    expect(assertsNothing(nothing)).toBe(true);
    expect(review(nothing, dossier())).toEqual(flagged);
    expect(review(nothing, dossier(), { ...context, profileLeads: emptyLeads })).toEqual(flagged);
    // With the flag sparse_profile on a profile without any lead, only company_account is kept.
    expect(
      review(payload({ flags: ['sparse_profile', 'company_account'] }), dossier(), {
        ...context,
        profileLeads: emptyLeads,
      }),
    ).toEqual(flagged);
  });
});

describe('T15.27 a profile without any lead (#145)', () => {
  const at = new Date('2026-11-01T00:00:00Z');
  const empty = { ...profileOf(), publicRepos: 0 };

  it('T15.27 isEmptyProfile is true only without website, non-generic company, non-trivial repository, bio nor organisation, its repositories known', () => {
    expect(isEmptyProfile(profileLeadsOf(empty))).toBe(true);
    // Repositories known: read, or none at all; organisations read and none.
    expect(isEmptyProfile(profileLeadsOf({ ...empty, publicRepos: 3, reposReadAt: at }))).toBe(true);
    expect(
      isEmptyProfile(
        profileLeadsOf({
          ...empty,
          publicRepos: 1,
          reposReadAt: at,
          repos: [
            {
              name: 'Marketing',
              description: null,
              homepage: null,
              language: null,
              stars: 0,
            },
          ],
        }),
      ),
    ).toBe(true);
    expect(isEmptyProfile(profileLeadsOf({ ...empty, company: 'Self-employed', bio: '   ' }))).toBe(true);
    // Each one alone makes it not empty.
    for (const [label, row] of [
      ['a website', { ...empty, blog: 'lena.example' }],
      ['a company', { ...empty, company: 'Lumora' }],
      [
        'a repository that is not trivial',
        {
          ...empty,
          publicRepos: 1,
          reposReadAt: at,
          repos: [
            {
              name: 'mailer',
              description: 'A mailer',
              homepage: null,
              language: null,
              stars: 0,
            },
          ],
        },
      ],
      ['repositories not read', { ...empty, publicRepos: 3 }],
      ['a bio', { ...empty, bio: 'CTO at Lumora' }],
      ['an organisation', { ...empty, orgs: ['lumora'] }],
      ['organisations not read', { ...empty, orgsReadAt: null }],
    ] as const) {
      expect(isEmptyProfile(profileLeadsOf(row)), label).toBe(false);
    }
    expect(isEmptyProfile(noLeads)).toBe(false);
    expect([...EMPTY_PROFILE_FLAGS]).toEqual(['sparse_profile']);
  });

  const asserted = () => payload({ confidence: 'low' });
  const onEmpty: ReviewContext = { ...context, profileLeads: emptyLeads };

  it('T15.27 on a profile without any lead, a low confidence on a payload that asserts something and the flag sparse_profile send nothing to review', () => {
    expect(assertsNothing(asserted())).toBe(false);
    const ok = { reviewState: 'ok', serverReview: null, agentReview: null };
    expect(review(asserted(), dossier(), onEmpty)).toEqual(ok);
    expect(review(payload({ flags: ['sparse_profile'] }), dossier(), onEmpty)).toEqual(ok);
    expect(review(payload({ confidence: 'low', flags: ['sparse_profile'] }), dossier(), onEmpty)).toEqual(ok);
    // The payload keeps its flags; agent_review only leaves them out.
    expect(payload({ flags: ['sparse_profile'] }).flags).toEqual(['sparse_profile']);
  });

  it('T15.27 any other flag, the server checks and the draw keep their effect on a profile without any lead', () => {
    expect(review(payload({ flags: ['sparse_profile', 'identity_uncertain'] }), dossier(), onEmpty)).toEqual({
      reviewState: 'to_review',
      serverReview: null,
      agentReview: 'flag:identity_uncertain',
    });
    expect(review(payload({ confidence: 'low', flags: ['thin_profile'] }), dossier(), onEmpty).agentReview).toBe(
      'flag:thin_profile',
    );
    expect(review(asserted(), dossier(), { ...onEmpty, lockId: sampled })).toEqual({
      reviewState: 'to_review',
      serverReview: 'sampled',
      agentReview: null,
    });
    expect(review(asserted(), withNotes('s1', '- treated for depression in 2022'), onEmpty).serverReview).toBe(
      'sensitive_text',
    );
    expect(review(asserted(), withNotes('s2', ''), onEmpty).serverReview).toBe('evidence_not_admissible');
  });

  it('T15.27 on a profile that has a lead (or is not empty), low_confidence and flag:sparse_profile send to review as before', () => {
    for (const leads of [noLeads, { ...emptyLeads, bio: true }, { ...emptyLeads, company: true }]) {
      expect(
        review(payload({ confidence: 'low', flags: ['sparse_profile'] }), dossier(), {
          ...context,
          profileLeads: leads,
        }),
      ).toEqual({
        reviewState: 'to_review',
        serverReview: null,
        agentReview: 'low_confidence,flag:sparse_profile',
      });
    }
  });

  it('T15.27 the same results on the crawl_dossier of the fallback', () => {
    const fallback = checkCrawlDossier(
      {
        pages_attempted: ['https://lena.example/'],
        pages_visited: ['https://lena.example/'],
        sources: [{ source_id: 's1', url: 'https://lena.example/', kind: 'page', notes: '- CTO at Lumora since 2023' }],
        emails: [],
        emails_truncated: false,
        public_accounts: [],
        searches: [],
      },
      { githubUrl: github, webSearch: false, lockId: notSampled },
    );
    expect(fallback.success).toBe(true);
    if (!fallback.success) return;
    const flagged = payload(
      { employer: 'unknown', confidence: 'low', flags: ['sparse_profile'], profile_scores: { '1': { level: 'low' } } },
      {
        company_size: { value: 'unknown' },
        industry: { value: 'unknown' },
        seniority: { value: 'lead', source: 's1' },
        roles: { value: 'unknown' },
        decision_maker: { value: 'unknown' },
      },
    );
    expect(review(flagged, fallback.data, onEmpty)).toEqual({
      reviewState: 'ok',
      serverReview: null,
      agentReview: null,
    });
    expect(review(flagged, fallback.data).agentReview).toBe('low_confidence,flag:sparse_profile');
  });

  it('T15.27 sensitive_text reads the queries of the searches too, its place named searches.<i>', () => {
    const searched = (query: string): StoredCrawlDossier => ({
      ...dossier(),
      searches: [
        { query: '"Lumora" company', used: true },
        { query, used: false },
      ],
    });
    expect(review(payload(), searched('"Lumora" about')).serverReview).toBeNull();
    expect(review(payload(), searched('"Lumora" depression')).serverReview).toBe('sensitive_text');
    expect(reviewFindings(payload(), searched('"Lumora" depression'), facts, 'sensitive_text')).toEqual([
      { code: 'sensitive_text', sources: [], fields: ['searches.1'] },
    ]);
    // A dossier stored before #145 has no searches.
    expect(review(payload(), dossier()).serverReview).toBeNull();
  });
});

describe('T15.21 a payload that asserts nothing (#136)', () => {
  const nothing = (overrides: Record<string, unknown> = {}, factOverrides: Record<string, unknown> = {}) =>
    payload(
      { employer: 'unknown', profile_scores: { '1': { level: 'unknown' } }, confidence: 'low', ...overrides },
      {
        roles: { value: 'unknown' },
        seniority: { value: 'unknown' },
        employment: { value: 'unknown' },
        decision_maker: { value: 'unknown' },
        expressed_need: { value: 'unknown' },
        company_size: { value: 'unknown' },
        industry: { value: 'unknown' },
        competitor_tool: { value: 'unknown' },
        ...factOverrides,
      },
    );

  it('T15.21 employer, every fact and every profile score unknown with a low confidence: ok, no agent reason', () => {
    expect(assertsNothing(nothing())).toBe(true);
    expect(review(nothing(), dossier())).toEqual({ reviewState: 'ok', serverReview: null, agentReview: null });
    // No fact and no profile in the snapshot (empty objects) asserts nothing either.
    expect(review(nothing({ facts: {}, profile_scores: {} }), dossier()).reviewState).toBe('ok');
  });

  it('T15.21 one thing asserted with a low confidence: low_confidence, for each of the 5 types of facts (bool true and false, text, choice, multi, list), the employer, a known profile score (low included)', () => {
    const lowOnly = { reviewState: 'to_review', serverReview: null, agentReview: 'low_confidence' };
    // A person `text` fact and a person `list` fact besides those of the sample configuration.
    const withMore: ReviewContext = {
      ...context,
      facts: [
        ...facts,
        { key: 'headline', scope: 'person', type: 'text' },
        { key: 'tools', scope: 'person', type: 'list' },
      ],
    };
    const more = { headline: { value: 'unknown' }, tools: { value: 'unknown' } };
    expect(review(nothing({}, more), dossier(), withMore)).toEqual({
      reviewState: 'ok',
      serverReview: null,
      agentReview: null,
    });
    for (const fact of [
      { decision_maker: { value: true, source: 's1' } },
      { decision_maker: { value: false, source: 's1' } },
      { headline: { value: 'Builds billing systems', source: 's1' } },
      { seniority: { value: 'lead', source: 's1' } },
      { roles: { values: [{ key: 'cto', source: 's1' }] } },
      { tools: { values: [{ value: 'Brindle', source: 's1' }] } },
    ]) {
      expect(assertsNothing(nothing({}, { ...more, ...fact }))).toBe(false);
      expect(review(nothing({}, { ...more, ...fact }), dossier(), withMore)).toEqual(lowOnly);
    }
    expect(review(nothing({ employer: { name: 'Lumora', domain: null, source: 's2' } }), dossier())).toEqual(lowOnly);
    expect(review(nothing({ profile_scores: { '1': { level: 'low' } } }), dossier())).toEqual(lowOnly);
  });

  it('T15.21 a reason on an unknown profile score asserts nothing: ok when clean, sensitive_text without agent reason when it holds a sensitive term', () => {
    const clean = nothing({ profile_scores: { '1': { level: 'unknown', reason: 'No source names a role.' } } });
    expect(assertsNothing(clean)).toBe(true);
    expect(review(clean, dossier())).toEqual({ reviewState: 'ok', serverReview: null, agentReview: null });
    const sensitive = nothing({ profile_scores: { '1': { level: 'unknown', reason: 'Mentions depression only.' } } });
    expect(review(sensitive, dossier())).toEqual({
      reviewState: 'to_review',
      serverReview: 'sensitive_text',
      agentReview: null,
    });
  });

  it('T15.21 asserting nothing ignores the confidence only: a flag of the agent and the checks of the server (draw, sensitive term in the notes or the summary) still send to review', () => {
    expect(review(nothing({ flags: ['identity_uncertain'] }), dossier())).toEqual({
      reviewState: 'to_review',
      serverReview: null,
      agentReview: 'flag:identity_uncertain',
    });
    expect(review(nothing(), dossier(), { ...context, lockId: sampled })).toEqual({
      reviewState: 'to_review',
      serverReview: 'sampled',
      agentReview: null,
    });
    const sensitiveOnly = { reviewState: 'to_review', serverReview: 'sensitive_text', agentReview: null };
    expect(review(nothing(), withNotes('s1', '- treated for depression in 2022'))).toEqual(sensitiveOnly);
    expect(review(nothing({ summary: 'Writes about depression.' }), dossier())).toEqual(sensitiveOnly);
  });
});

describe('the draw of 2 % (model §4.5, P20)', () => {
  it('T15.2 the same lock_id gives the same result; among 10,000 lock ids of a deterministic sequence, between 1 % and 3 % are drawn', () => {
    expect(sampledForReview(sampled)).toBe(true);
    expect(sampledForReview(sampled)).toBe(true);
    expect(sampledForReview(notSampled)).toBe(false);
    const drawn = Array.from({ length: 10_000 }, (_, n) => lockIdAt(n)).filter(sampledForReview).length;
    expect(drawn).toBeGreaterThanOrEqual(100);
    expect(drawn).toBeLessThanOrEqual(300);
    expect(review(payload(), dossier(), { ...context, lockId: sampled }).serverReview).toBe('sampled');
  });
});

describe('findings: the places of the codes of server_review (fiche 15, « Lire un cas »)', () => {
  it('gives a place to the codes present in server_review only, computed again with the configuration of the enrichment', () => {
    const p = payload({ employer: 'unknown', summary: 'Has a disability.' });
    const d = withNotes('s1', '');
    const stored = review(p, d).serverReview;
    expect(stored).toBe('evidence_not_admissible,company_fact_without_employer,sensitive_text');
    expect(reviewFindings(p, d, facts, stored)).toEqual([
      { code: 'evidence_not_admissible', sources: ['s1'], fields: [] },
      { code: 'company_fact_without_employer', sources: [], fields: ['facts.company_size', 'facts.industry'] },
      { code: 'sensitive_text', sources: [], fields: ['summary'] },
    ]);
    // A code absent of server_review gets no place, even if it would fire now; sampled has none.
    expect(reviewFindings(p, d, facts, 'sampled')).toEqual([]);
    expect(reviewFindings(p, d, facts, null)).toEqual([]);
  });

  it('search_snippet_evidence names its sources after the calibration too; sensitive_text may have no place', () => {
    const d = dossier({
      sources: [
        ...dossier().sources,
        {
          source_id: 's4',
          url: 'https://www.linkedin.com/in/lena',
          kind: 'search_snippet',
          notes: '- CTO',
          matched_on: ['name', 'employer'],
        },
      ],
    });
    const p = payload({}, { seniority: { value: 'lead', source: 's4' } });
    expect(reviewFindings(p, d, facts, 'search_snippet_evidence,sensitive_text')).toEqual([
      { code: 'sensitive_text', sources: [], fields: [] },
      { code: 'search_snippet_evidence', sources: ['s4'], fields: [] },
    ]);
  });

  it('splits the stored reasons', () => {
    expect(splitReasons('a,b')).toEqual(['a', 'b']);
    expect(splitReasons(null)).toEqual([]);
    expect(splitReasons('')).toEqual([]);
  });
});
