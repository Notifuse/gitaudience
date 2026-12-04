import { sampleCustomersConfig, sampleCustomersProfiles } from '@test/support/sample-config.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { type Config, configSchema, SINGLE_LINE } from './config.js';
import {
  buildPayloadSchema,
  checkCrawlDossier,
  checkPayload,
  crawlDossierSchema,
  dossierAck,
  dossierEmails,
  dossierForDecider,
  ISSUES_MAX,
  PAYLOAD_SCHEMA_CACHE_MAX,
  type PayloadProfile,
  payloadJsonSchema,
  payloadSchemaFor,
  payloadSourceIssues,
  type StoredPayload,
  storedCrawlDossierSchema,
  storedPayloadSchema,
  validationIssues,
} from './enrichment.js';
import { saveEnrichmentInputSchema } from './mcp.js';
import { searchPeopleInputSchema } from './mcp-read.js';

const config: Config = sampleCustomersConfig();
/** The two profiles of « Trouver des clients », with ids. */
const profiles: PayloadProfile[] = sampleCustomersProfiles().map((profile, index) => ({
  id: index + 1,
  description: profile.description,
  focus: profile.focus,
}));

/** A valid payload for « Trouver des clients » and its two profiles. */
function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    employer: { name: 'Lumora', domain: 'lumora.example', source: 's2' },
    facts: {
      roles: { values: [{ key: 'cto', source: 's1' }] },
      seniority: { value: 'lead', source: 's1' },
      employment: { value: 'unknown' },
      decision_maker: { value: true, source: 's1' },
      expressed_need: { value: false, source: 's1' },
      company_size: { value: '11-50', source: 's2' },
      industry: { value: 'saas', source: 's2' },
      competitor_tool: { values: [{ value: 'Brindle', source: 's2' }] },
    },
    profile_scores: {
      '1': { level: 'high', reason: 'CTO and decision maker of a company of 11 to 50 people.' },
      '2': { level: 'low' },
    },
    summary: 'CTO of a small SaaS company.',
    flags: [],
    confidence: 'high',
    ...overrides,
  };
}

function withFact(key: string, value: unknown): Record<string, unknown> {
  const facts = validPayload().facts as Record<string, unknown>; // the object written just above
  return validPayload({ facts: { ...facts, [key]: value } });
}

function withScore(id: string, value: unknown): Record<string, unknown> {
  const scores = validPayload().profile_scores as Record<string, unknown>; // the object written just above
  return validPayload({ profile_scores: { ...scores, [id]: value } });
}

const schema = buildPayloadSchema(config, profiles);
const accepts = (payload: unknown) => schema.safeParse(payload).success;

describe('payload schema built from the configuration and the profiles of the snapshot (model §4.4, fiche 16)', () => {
  it('accepts a valid payload', () => {
    expect(schema.safeParse(validPayload()).error?.issues).toBeUndefined();
  });

  it('T16.2 refuses a fact key outside the configuration, and a missing one', () => {
    expect(accepts(withFact('astronaut', { value: 'unknown' }))).toBe(false);
    const { roles: _left, ...missing } = validPayload().facts as Record<string, unknown>; // written above
    expect(accepts(validPayload({ facts: missing }))).toBe(false);
  });

  it('T16.2 refuses a key of profile_scores outside the snapshot, and a missing one', () => {
    expect(accepts(withScore('3', { level: 'low' }))).toBe(false);
    expect(accepts(validPayload({ profile_scores: { '1': { level: 'low' } } }))).toBe(false);
  });

  it('T16.2 refuses a bool (true or false) without source', () => {
    expect(accepts(withFact('decision_maker', { value: true }))).toBe(false);
    expect(accepts(withFact('decision_maker', { value: false }))).toBe(false);
    expect(accepts(withFact('decision_maker', { value: 'maybe', source: 's1' }))).toBe(false);
  });

  it('T16.2 refuses an option outside the options of a choice', () => {
    expect(accepts(withFact('seniority', { value: 'wizard', source: 's1' }))).toBe(false);
  });

  it('T16.2 refuses a multi with a key twice or with 11 values', () => {
    expect(
      accepts(
        withFact('roles', {
          values: [
            { key: 'cto', source: 's1' },
            { key: 'cto', source: 's2' },
          ],
        }),
      ),
    ).toBe(false);
    const keys = ['founder', 'cto', 'backend', 'frontend', 'fullstack', 'devops', 'data', 'product', 'devrel'];
    const ten = [...keys, 'marketing'].map((key) => ({ key, source: 's1' }));
    expect(accepts(withFact('roles', { values: ten }))).toBe(true);
    expect(accepts(withFact('roles', { values: [...ten, { key: 'agency', source: 's1' }] }))).toBe(false);
  });

  it('T16.2 refuses a list of 6 values, or with two values equal after valueNorm', () => {
    const five = ['A', 'B', 'C', 'D', 'E'].map((value) => ({ value, source: 's2' }));
    expect(accepts(withFact('competitor_tool', { values: five }))).toBe(true);
    expect(accepts(withFact('competitor_tool', { values: [...five, { value: 'F', source: 's2' }] }))).toBe(false);
    const twice = [
      { value: 'Brindle Cloud', source: 's2' },
      { value: ' brindle   CLOUD ', source: 's1' },
    ];
    expect(accepts(withFact('competitor_tool', { values: twice }))).toBe(false);
  });

  it('T16.2 refuses a text of 121 characters, on two lines, of spaces, with a control character or U+2028, or whose valueNorm is unknown; the same for an item of a list (81 characters)', () => {
    const text: Config = {
      ...config,
      facts: [
        ...config.facts,
        { key: 'main_product', label: 'Main product', description: '', type: 'text', scope: 'company' },
      ],
    };
    const textSchema = buildPayloadSchema(text, profiles);
    const facts = validPayload().facts as Record<string, unknown>; // written above
    const textValue = (value: string) =>
      textSchema.safeParse(validPayload({ facts: { ...facts, main_product: { value, source: 's2' } } })).success;
    const listItem = (value: string) => accepts(withFact('competitor_tool', { values: [{ value, source: 's2' }] }));
    expect(textValue('x'.repeat(120))).toBe(true);
    expect(listItem('x'.repeat(80))).toBe(true);
    for (const bad of ['two\nlines', '   ', 'tab\there', 'x y', 'Unknown', ' unknown ', 'UNKNOWN']) {
      expect(textValue(bad), JSON.stringify(bad)).toBe(false);
      expect(listItem(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(textValue('x'.repeat(121))).toBe(false);
    expect(listItem('x'.repeat(81))).toBe(false);
  });

  it('T16.2 refuses a level outside high, medium, low, unknown, a high or a medium without reason, and a reason of 201 characters', () => {
    expect(accepts(withScore('2', { level: 'great' }))).toBe(false);
    expect(accepts(withScore('1', { level: 'high' }))).toBe(false);
    expect(accepts(withScore('1', { level: 'medium' }))).toBe(false);
    expect(accepts(withScore('1', { level: 'high', reason: 'x'.repeat(200) }))).toBe(true);
    expect(accepts(withScore('1', { level: 'high', reason: 'x'.repeat(201) }))).toBe(false);
  });

  it('T16.2 accepts {value: "unknown"} for each type, a low or an unknown without reason, and empty facts and profile_scores without fact nor profile', () => {
    for (const key of ['roles', 'seniority', 'decision_maker', 'competitor_tool']) {
      expect(accepts(withFact(key, { value: 'unknown' })), key).toBe(true);
    }
    expect(accepts(withScore('2', { level: 'unknown' }))).toBe(true);
    expect(accepts(withScore('2', { level: 'low' }))).toBe(true);
    const empty = buildPayloadSchema({ facts: [] }, []);
    expect(empty.safeParse(validPayload({ facts: {}, profile_scores: {} })).success).toBe(true);
  });

  it('T16.2 the schema of the configuration refuses a fact key empty or longer than 80 characters', () => {
    const fact = (key: string) => ({ key, label: 'A fact', description: '', type: 'bool', scope: 'person' });
    expect(configSchema.safeParse({ ...config, facts: [fact('a'.repeat(80))] }).success).toBe(true);
    expect(configSchema.safeParse({ ...config, facts: [fact('')] }).success).toBe(false);
    expect(configSchema.safeParse({ ...config, facts: [fact('a'.repeat(81))] }).success).toBe(false);
  });

  it('refuses a key outside the payload, at any level, and an employer domain that is not a host name', () => {
    expect(accepts(validPayload({ role: 'cto' }))).toBe(false);
    expect(accepts(validPayload({ employer: { name: 'Lumora', domain: null, source: 's2', url: 'x' } }))).toBe(false);
    expect(
      accepts(validPayload({ employer: { name: 'Lumora', domain: 'https://lumora.example/', source: 's2' } })),
    ).toBe(false);
    expect(accepts(validPayload({ employer: 'unknown' }))).toBe(true);
    expect(accepts(validPayload({ flags: ['identity_uncertain', 'own_flag'] }))).toBe(true);
    expect(accepts(validPayload({ flags: ['Bad flag'] }))).toBe(false);
    expect(accepts(withFact('seniority', { value: 'lead', source: 's9' }))).toBe(false);
  });
});

describe('cache of the payload schema (model §4.4)', () => {
  it('builds once per version and revision, and again when the content of a key changes', () => {
    const first = payloadSchemaFor({ configVersion: 1, profilesRevision: 4 }, config, profiles);
    expect(payloadSchemaFor({ configVersion: 1, profilesRevision: 4 }, config, profiles).schema).toBe(first.schema);
    const other = payloadSchemaFor({ configVersion: 1, profilesRevision: 4 }, config, profiles.slice(0, 1));
    expect(other.schema).not.toBe(first.schema);
    expect(other.schema.safeParse(validPayload({ profile_scores: { '1': { level: 'low' } } })).success).toBe(true);
    expect(other.jsonSchema()).toBe(other.jsonSchema());
  });
});

describe('JSON Schema of the payload given to the agent (fiche 16, #87)', () => {
  const jsonSchema = z.toJSONSchema(buildPayloadSchema(config, profiles), { io: 'input' });
  const text = JSON.stringify(jsonSchema, null, 2);

  it('T16.3 snapshot for « Trouver des clients » and its two profiles: the unions of the facts and profile_scores are visible, with the description of each fact', async () => {
    for (const fact of config.facts) {
      expect(text).toContain(`"${fact.key}"`);
      expect(text).toContain(JSON.stringify(fact.description));
    }
    for (const value of ['true', 'false', '"unknown"', '"high"', '"medium"', '"low"']) {
      expect(text).toContain(`"const": ${value}`);
    }
    expect(text).toContain('"profile_scores"');
    expect(text).toContain(JSON.stringify(profiles[0]?.description));
    expect(payloadJsonSchema(buildPayloadSchema(config, profiles))).toBe(JSON.stringify(jsonSchema));
    await expect(`${text}\n`).toMatchFileSnapshot('./__snapshots__/payload-schema.customers.json');
  });

  it('T16.3 every pattern reads the same with and without the u flag, and the pattern « one line » refuses what the server refuses', () => {
    const patterns: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (typeof node === 'object' && node !== null) {
        for (const [key, value] of Object.entries(node)) {
          if (key === 'pattern' && typeof value === 'string') patterns.push(value);
          else walk(value);
        }
      }
    };
    walk(jsonSchema);
    expect(patterns).toContain(SINGLE_LINE.source);
    for (const pattern of patterns) {
      expect(pattern).not.toContain('\\p{');
      expect(pattern).not.toContain('\\u{');
      const plain = new RegExp(pattern);
      const unicode = new RegExp(pattern, 'u');
      for (const sample of [
        'policy',
        'p C c {Cc}',
        ' ',
        'a b',
        'tab\there',
        'abc\n',
        'x\u007fy',
        'x\u0085y',
        'x\u009fy',
        'x y',
        'x y',
      ]) {
        expect(plain.test(sample), `${pattern} ${JSON.stringify(sample)}`).toBe(unicode.test(sample));
      }
    }
    for (const sample of ['policy', 'p C c {Cc}', ' ', 'p', 'C', 'c', '{}'])
      expect(SINGLE_LINE.test(sample)).toBe(true);
    for (const sample of ['tab\there', 'abc\n', 'x\u007fy', 'x\u0085y', 'x\u009fy', 'x y', 'x y']) {
      expect(SINGLE_LINE.test(sample)).toBe(false);
      expect(new RegExp(SINGLE_LINE.source).test(sample)).toBe(false);
      // The control of the server refuses the same characters (an item of a list).
      expect(accepts(withFact('competitor_tool', { values: [{ value: sample, source: 's2' }] }))).toBe(false);
    }
  });
});

describe('storedPayloadSchema (model §4.4, P18)', () => {
  it('T16.4 reads back a payload of an earlier version whose fact was removed since, with its bounds relaxed', () => {
    const v1: Config = {
      ...config,
      facts: [...config.facts, { key: 'stack', label: 'Stack', description: '', type: 'list', scope: 'person' }],
    };
    const facts = validPayload().facts as Record<string, unknown>; // written above
    const longer = 'x'.repeat(500);
    const payload = validPayload({
      facts: {
        ...facts,
        stack: { values: ['Go', 'Rust', 'Zig', 'C', 'Ada', 'Lisp', longer].map((value) => ({ value, source: 's1' })) },
      },
      summary: longer,
    });
    expect(buildPayloadSchema(v1, profiles).safeParse(payload).success).toBe(false);
    expect(schema.safeParse(payload).success).toBe(false);
    const stored = storedPayloadSchema.safeParse(payload);
    expect(stored.success).toBe(true);
    expect(stored.data?.facts.stack).toEqual({
      values: ['Go', 'Rust', 'Zig', 'C', 'Ada', 'Lisp', longer].map((value) => ({ value, source: 's1' })),
    });
  });

  it('reads back each shape of a fact value and keeps the source of a value', () => {
    const stored = storedPayloadSchema.parse(validPayload());
    expect(stored.facts.decision_maker).toEqual({ value: true, source: 's1' });
    expect(stored.facts.employment).toEqual({ value: 'unknown' });
    expect(stored.facts.roles).toEqual({ values: [{ key: 'cto', source: 's1' }] });
    expect(stored.facts.competitor_tool).toEqual({ values: [{ value: 'Brindle', source: 's2' }] });
    expect(storedPayloadSchema.safeParse(validPayload({ facts: { x: { value: 3 } } })).success).toBe(false);
  });
});

describe('payloadSourceIssues: an unknown source_id (model §4.5)', () => {
  it('refuses a source the dossier does not have, at its path in the payload', () => {
    const payload: StoredPayload = storedPayloadSchema.parse(
      withFact('competitor_tool', { values: [{ value: 'Brindle', source: 's3' }] }),
    );
    expect(payloadSourceIssues(payload, { sources: [{ source_id: 's1' }, { source_id: 's2' }] })).toEqual([
      { path: 'facts.competitor_tool.values.0.source', message: 'not a source_id of the dossier' },
    ]);
    expect(payloadSourceIssues(payload, { sources: [{ source_id: 's1' }] }).map((issue) => issue.path)).toEqual([
      'employer.source',
      'facts.company_size.source',
      'facts.industry.source',
      'facts.competitor_tool.values.0.source',
    ]);
  });
});

const github = 'https://github.com/lena';

/** A valid dossier of the crawler for the lock of `lena`. */
function validDossier(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pages_attempted: ['https://lena.example/', 'https://lumora.example/team', 'https://lena.example/cv'],
    pages_visited: ['https://lena.example/', 'https://lumora.example/team'],
    sources: [
      { source_id: 's1', url: 'https://lena.example/', kind: 'page', notes: '- CTO at Lumora since 2023' },
      { source_id: 's2', url: 'https://lumora.example/team', kind: 'page', notes: '- "Lumora, SaaS, 30 people"' },
      { source_id: 's3', url: github, kind: 'github_profile', notes: '- bio: building Lumora' },
    ],
    emails: [{ email: 'lena@lena.example', source_url: 'https://lena.example/' }],
    emails_truncated: false,
    public_accounts: [{ type: 'x', url: 'https://x.com/lena', source_url: github }],
    searches: [],
    ...overrides,
  };
}

function withSource(index: number, source: Record<string, unknown>): Record<string, unknown> {
  const sources = [...(validDossier().sources as Record<string, unknown>[])]; // written above
  sources[index] = { ...sources[index], ...source };
  return validDossier({ sources });
}

const LOCK_ID = '00000000-0000-4000-8000-00000000000a';
const CAPABILITY = 'CrawlCapability_0123456789abcdefghij';
const context = { githubUrl: github, webSearch: false, lockId: LOCK_ID, capability: CAPABILITY };
const dossierAccepted = (value: unknown) => checkCrawlDossier(value, context).success;

describe('dossier of the crawler (model §4.4, #108)', () => {
  it('accepts a valid dossier', () => {
    const checked = checkCrawlDossier(validDossier(), context);
    expect(checked.success ? [] : checked.issues).toEqual([]);
  });

  it('refuses two sources with the same url_norm (HTTPS://Acme.example:443/a#x and https://acme.example/a)', () => {
    const dossier = validDossier({
      pages_visited: ['https://acme.example/a'],
      sources: [
        { source_id: 's1', url: 'HTTPS://Acme.example:443/a#x', kind: 'page', notes: '- a' },
        { source_id: 's2', url: 'https://acme.example/a', kind: 'page', notes: '- b' },
      ],
      emails: [],
      public_accounts: [],
    });
    expect(dossierAccepted(dossier)).toBe(false);
  });

  it('refuses a dossier larger than 10 KB of UTF-8, 6 pages attempted, 9 sources, 11 emails, 11 accounts', () => {
    expect(dossierAccepted(withSource(0, { notes: 'é'.repeat(2900) }))).toBe(true);
    const big = validDossier({
      sources: [0, 1, 2].map((index) => ({
        ...(validDossier().sources as Record<string, unknown>[])[index], // written above
        notes: 'é'.repeat(2000),
      })),
    });
    expect(dossierAccepted(big)).toBe(false);
    const six = Array.from({ length: 6 }, (_, index) => `https://lena.example/${index}`);
    expect(dossierAccepted(validDossier({ pages_attempted: six }))).toBe(false);
    const nine = Array.from({ length: 9 }, (_, index) => ({
      source_id: `s${index + 1}`,
      url: `https://github.com/lena?tab=${index}`,
      kind: 'github_profile',
      notes: '',
    }));
    expect(crawlDossierSchema.safeParse(validDossier({ sources: nine })).success).toBe(false);
    const emails = Array.from({ length: 11 }, (_, index) => ({ email: `l${index}@lena.example`, source_url: github }));
    expect(dossierAccepted(validDossier({ emails }))).toBe(false);
    expect(dossierAccepted(validDossier({ emails: emails.slice(0, 10), emails_truncated: true }))).toBe(true);
    const accounts = Array.from({ length: 11 }, (_, index) => ({
      type: 'other',
      url: `https://a.example/${index}`,
      source_url: github,
    }));
    expect(dossierAccepted(validDossier({ public_accounts: accounts }))).toBe(false);
  });

  it('refuses a source page outside pages_visited, a github_profile that is not the github_url, a search_snippet while web_search is off', () => {
    expect(dossierAccepted(withSource(0, { url: 'https://lena.example/other' }))).toBe(false);
    expect(dossierAccepted(withSource(2, { url: 'https://github.com/other' }))).toBe(false);
    const snippet = withSource(2, {
      url: 'https://www.linkedin.com/in/lena',
      kind: 'search_snippet',
      matched_on: ['name', 'employer'],
    });
    expect(dossierAccepted(snippet)).toBe(false);
    expect(checkCrawlDossier(snippet, { ...context, webSearch: true }).success).toBe(true);
    // A search result is a LinkedIn profile with 2 to 5 distinct hints; matched_on only on a search_snippet.
    const web = { ...context, webSearch: true };
    expect(
      checkCrawlDossier(
        withSource(2, { url: 'https://example.com/in/lena', kind: 'search_snippet', matched_on: ['name', 'employer'] }),
        web,
      ).success,
    ).toBe(false);
    expect(
      checkCrawlDossier(
        withSource(2, { url: 'https://www.linkedin.com/in/lena', kind: 'search_snippet', matched_on: ['name'] }),
        web,
      ).success,
    ).toBe(false);
    expect(
      checkCrawlDossier(
        withSource(2, {
          url: 'https://www.linkedin.com/in/lena',
          kind: 'search_snippet',
          matched_on: ['name', 'name'],
        }),
        web,
      ).success,
    ).toBe(false);
    expect(
      checkCrawlDossier(withSource(2, { url: 'https://www.linkedin.com/in/lena', kind: 'search_snippet' }), web)
        .success,
    ).toBe(false);
    expect(dossierAccepted(withSource(0, { matched_on: ['name', 'employer'] }))).toBe(false);
  });

  it('refuses a URL with credentials, javascript: or data:, an email whose source_url is neither a source nor the github_url, a source_id that is not s and its rank', () => {
    expect(dossierAccepted(validDossier({ pages_attempted: ['https://user@lena.example/'] }))).toBe(false);
    expect(dossierAccepted(withSource(0, { url: 'javascript:alert(1)' }))).toBe(false);
    expect(
      dossierAccepted(validDossier({ public_accounts: [{ type: 'x', url: 'data:text/html,x', source_url: github }] })),
    ).toBe(false);
    expect(
      dossierAccepted(
        validDossier({ emails: [{ email: 'lena@lena.example', source_url: 'https://elsewhere.example/' }] }),
      ),
    ).toBe(false);
    expect(
      dossierAccepted(validDossier({ emails: [{ email: 'lena@lena.example', source_url: `${github}#readme` }] })),
    ).toBe(true);
    expect(
      dossierAccepted(
        validDossier({
          public_accounts: [{ type: 'x', url: 'https://x.com/lena', source_url: 'https://elsewhere.example/' }],
        }),
      ),
    ).toBe(false);
    expect(dossierAccepted(withSource(1, { source_id: 's3' }))).toBe(false);
    expect(dossierAccepted(withSource(0, { source_id: 'S1' }))).toBe(false);
    expect(dossierAccepted(validDossier({ extra: true }))).toBe(false);
  });

  it('removes an invalid image_url, or one on a github_profile, keeps the reason, and keeps the rest of the dossier', () => {
    const images = validDossier({
      sources: [
        { source_id: 's1', url: 'https://lena.example/', kind: 'page', notes: '- a', image_url: 'javascript:alert(1)' },
        {
          source_id: 's2',
          url: 'https://lumora.example/team',
          kind: 'page',
          notes: '- b',
          image_url: `https://lumora.example/${'x'.repeat(2048)}`,
        },
        {
          source_id: 's3',
          url: github,
          kind: 'github_profile',
          notes: '- c',
          image_url: 'https://avatars.example/lena.png',
        },
      ],
    });
    const checked = checkCrawlDossier(images, context);
    expect(checked.success).toBe(true);
    if (!checked.success) return;
    expect(checked.data.sources.map((source) => [source.image_url, source.image_rejected])).toEqual([
      [undefined, 'invalid'],
      [undefined, 'invalid'],
      [undefined, 'github_profile'],
    ]);
    expect(checked.data.sources.every((source) => !('image_url' in source))).toBe(true);
    const kept = checkCrawlDossier(withSource(0, { image_url: 'https://lena.example/me.jpg' }), context);
    expect(kept.success && kept.data.sources[0]).toMatchObject({ image_url: 'https://lena.example/me.jpg' });
    expect(kept.success && kept.data.sources[0]?.image_rejected).toBeUndefined();
    expect(storedCrawlDossierSchema.safeParse(checked.data).success).toBe(true);
  });

  it('T14.56 reads image_url: null as absent, on a page and on a github_profile: not stored, no image_rejected; any other value that is not a string stays refused (validation), and an empty string keeps image_rejected invalid (#147)', () => {
    const nulls = validDossier({
      sources: [
        { source_id: 's1', url: 'https://lena.example/', kind: 'page', notes: '- a', image_url: null },
        { source_id: 's2', url: 'https://lumora.example/team', kind: 'page', notes: '- b' },
        { source_id: 's3', url: github, kind: 'github_profile', notes: '- c', image_url: null },
      ],
    });
    const checked = checkCrawlDossier(nulls, context);
    expect(checked.success).toBe(true);
    if (!checked.success) return;
    expect(checked.data.sources.every((source) => !('image_url' in source) && !('image_rejected' in source))).toBe(
      true,
    );
    expect(dossierAck(checked.data).images_rejected).toBe(0);
    const without = checkCrawlDossier(
      validDossier({
        sources: [
          { source_id: 's1', url: 'https://lena.example/', kind: 'page', notes: '- a' },
          { source_id: 's2', url: 'https://lumora.example/team', kind: 'page', notes: '- b' },
          { source_id: 's3', url: github, kind: 'github_profile', notes: '- c' },
        ],
      }),
      context,
    );
    expect(without.success && without.data).toEqual(checked.data);
    for (const value of [12, true, {}, []]) {
      const refused = checkCrawlDossier(withSource(0, { image_url: value }), context);
      expect(refused.success, JSON.stringify(value)).toBe(false);
      expect(refused.success ? [] : refused.issues).toEqual([
        { path: 'sources.0.image_url', message: 'expected string' },
      ]);
    }
    const empty = checkCrawlDossier(withSource(0, { image_url: '' }), context);
    expect(empty.success && empty.data.sources[0]).toMatchObject({ image_rejected: 'invalid' });
    expect(empty.success && 'image_url' in (empty.data.sources[0] ?? {})).toBe(false);
  });

  it('T14.56 the published input schema of the dossier keeps image_url optional and accepts a string or null (#147)', () => {
    const shape = z.object({
      properties: z.object({
        sources: z.object({
          items: z.object({ properties: z.record(z.string(), z.unknown()), required: z.array(z.string()).optional() }),
        }),
      }),
    });
    const source = shape.parse(z.toJSONSchema(crawlDossierSchema, { io: 'input' })).properties.sources.items;
    expect(source.required ?? []).not.toContain('image_url');
    expect(source.properties.image_url).toEqual({ type: ['string', 'null'] });
  });
});

describe('the web searches of the dossier (#145)', () => {
  const search = (query: string, used = false) => ({ query, used });
  const issuesOf = (value: unknown, of = context) => {
    const checked = checkCrawlDossier(value, of);
    return checked.success ? [] : checked.issues;
  };

  it('T14.30 searches is required: 0 to 3 strict entries {query, used}, kept and counted by the answer of save_dossier', () => {
    const { searches: _searches, ...without } = validDossier();
    expect(dossierAccepted(without)).toBe(false);
    expect(issuesOf(without).map((issue) => issue.path)).toEqual(['searches']);
    expect(dossierAccepted(validDossier({ searches: [] }))).toBe(true);
    const three = [search('"Lumora" company', true), search('lumora.example employees'), search('"Lumora" about')];
    const checked = checkCrawlDossier(validDossier({ searches: three }), context);
    expect(checked.success).toBe(true);
    if (!checked.success) return;
    expect(checked.data.searches).toEqual(three);
    expect(dossierAck(storedCrawlDossierSchema.parse(checked.data)).searches).toBe(3);
    expect(dossierAccepted(validDossier({ searches: [...three, search('"Lumora" size')] }))).toBe(false);
    expect(dossierAccepted(validDossier({ searches: [{ query: 'x', used: false, page: 'a' }] }))).toBe(false);
    expect(dossierAccepted(validDossier({ searches: [{ query: 'x' }] }))).toBe(false);
    expect(dossierAccepted(validDossier({ searches: [{ query: 'x', used: 'yes' }] }))).toBe(false);
  });

  it('T14.30 a query: 1 to 160 characters, one line (no control, line separator or bidirectional control), not only spaces, distinct after valueNorm; refused at its path, never with its value', () => {
    const refused = [
      '',
      '   ',
      'x'.repeat(161),
      '"Lumora"\ncompany',
      '"Lumora"\u2028company',
      '"Lumora"\u0007company',
      '"Lumora"\u202Ecompany',
      '"Lumora"\u2066company',
      '"Lumora"\u200Fcompany',
      'lone \uD800 surrogate',
      'nul \u0000 char',
    ];
    for (const query of refused) {
      const issues = issuesOf(validDossier({ searches: [search(query)] }));
      expect(issues.length, JSON.stringify(query)).toBeGreaterThan(0);
      expect(
        issues.every((issue) => issue.path === 'searches.0.query'),
        JSON.stringify(issues),
      ).toBe(true);
      for (const issue of issues) if (query.trim() !== '') expect(issue.message).not.toContain(query);
    }
    expect(dossierAccepted(validDossier({ searches: [search('x'.repeat(160))] }))).toBe(true);
    const duplicate = issuesOf(validDossier({ searches: [search('"Lumora"  Company'), search(' "lumora" company')] }));
    expect(duplicate.map((issue) => issue.path)).toEqual(['searches.1.query']);
  });

  it('T14.30 a query is kept in NFC, before the bound and the duplicates', () => {
    const decomposed = 'Caf\u0065\u0301 Lumora';
    const checked = checkCrawlDossier(validDossier({ searches: [search(decomposed)] }), context);
    expect(checked.success).toBe(true);
    if (!checked.success) return;
    expect(checked.data.searches[0]?.query).toBe('Caf\u00e9 Lumora');
    const twice = issuesOf(validDossier({ searches: [search(decomposed), search('Caf\u00e9 Lumora')] }));
    expect(twice.map((issue) => issue.path)).toEqual(['searches.1.query']);
  });

  it('T14.30 used is true only with a page attempted: used with pages_attempted empty is refused', () => {
    const empty = { pages_attempted: [], pages_visited: [], sources: [], emails: [], public_accounts: [] };
    expect(issuesOf(validDossier({ ...empty, searches: [search('"Lumora" company', true)] }))).toEqual([
      {
        path: 'searches.0.used',
        message: 'used is true only when a page opened from its results is in pages_attempted',
      },
    ]);
    expect(dossierAccepted(validDossier({ ...empty, searches: [search('"Lumora" company')] }))).toBe(true);
  });

  it('T04.31 a query that holds the lock_id, the capability (whatever the case), an email address or :// is refused at its path, without its value; a bare domain is accepted', () => {
    for (const query of [
      `Lumora ${LOCK_ID}`,
      `Lumora ${CAPABILITY.toUpperCase()}`,
      `Lumora ${CAPABILITY.toLowerCase()}`,
      'Lumora lena@lena.example',
      'Lumora http://lumora.example',
      'Lumora https://lumora.example/team',
    ]) {
      const issues = issuesOf(validDossier({ searches: [search('"Lumora" company'), search(query)] }));
      expect(
        issues.map((issue) => issue.path),
        query,
      ).toEqual(['searches.1.query']);
      expect(JSON.stringify(issues)).not.toContain(LOCK_ID);
      expect(JSON.stringify(issues).toLowerCase()).not.toContain(CAPABILITY.toLowerCase());
      expect(JSON.stringify(issues)).not.toContain('lena@');
    }
    expect(dossierAccepted(validDossier({ searches: [search('"Lumora" lumora.example employees')] }))).toBe(true);
  });

  it('T04.31 the fallback has no capability to check (save_enrichment does not receive it): the lock_id, an email and :// only', () => {
    const fallback = { githubUrl: github, webSearch: false, lockId: LOCK_ID };
    expect(checkCrawlDossier(validDossier({ searches: [search(`Lumora ${CAPABILITY}`)] }), fallback).success).toBe(
      true,
    );
    for (const query of [`Lumora ${LOCK_ID.toUpperCase()}`, 'Lumora lena@lena.example', 'Lumora https://x.example']) {
      expect(checkCrawlDossier(validDossier({ searches: [search(query)] }), fallback).success, query).toBe(false);
    }
  });

  it('T14.55 a dossier stored before #145 reads back without searches (never filled with []); its answer counts 0', () => {
    const { searches: _searches, ...old } = validDossier();
    const stored = storedCrawlDossierSchema.parse(old);
    expect('searches' in stored).toBe(false);
    expect(dossierAck(stored).searches).toBe(0);
    const recent = storedCrawlDossierSchema.parse(validDossier({ searches: [search('"Lumora" company')] }));
    expect(recent.searches).toEqual([search('"Lumora" company')]);
  });

  it('T14.31 T14.55 the decider never reads the searches', () => {
    const stored = storedCrawlDossierSchema.parse(
      validDossier({ searches: [search('"Lumora" company', true)], emails: [] }),
    );
    const view = dossierForDecider(stored);
    expect('searches' in view).toBe(false);
    expect(JSON.stringify(view)).not.toContain('"Lumora" company');
  });
});

describe('the views of a dossier (model §4.1)', () => {
  const stored = storedCrawlDossierSchema.parse(
    crawlDossierSchema.parse(
      validDossier({
        sources: [
          {
            source_id: 's1',
            url: 'https://lena.example/',
            kind: 'page',
            notes: '- a',
            image_url: 'https://lena.example/me.jpg',
          },
          { source_id: 's2', url: 'https://lumora.example/team', kind: 'page', notes: '- b', image_url: 'data:x' },
        ],
        emails: [
          { email: 'Lena@Lena.example', source_url: 'https://lena.example/' },
          { email: 'lena@lena.example', source_url: 'https://lumora.example/team' },
        ],
      }),
    ),
  );

  it('the answer of save_dossier gives numbers only', () => {
    const ack = dossierAck(stored);
    expect(ack).toEqual({
      pages_attempted: 3,
      pages_visited: 2,
      sources: 2,
      emails: 2,
      public_accounts: 1,
      images_rejected: 1,
      searches: 0,
    });
    expect(JSON.stringify(ack)).not.toContain('@');
  });

  it('the decider reads it without emails nor image_url, emails_truncated kept', () => {
    const view = dossierForDecider(stored);
    expect(JSON.stringify(view)).not.toContain('lena@');
    expect(JSON.stringify(view)).not.toContain('image');
    expect(view.emails_truncated).toBe(false);
    expect(view.sources.map((source) => source.source_id)).toEqual(['s1', 's2']);
  });

  it('person_emails keeps each address once, in lowercase, with the page of its first mention', () => {
    expect(dossierEmails(stored)).toEqual([{ emailNorm: 'lena@lena.example', sourceUrl: 'https://lena.example/' }]);
  });
});

describe('a score against the focus of its profile (model §4.4, #107)', () => {
  /** Every fact of the focus of the profile 1 (« Founders and CTOs ») unknown. */
  const noFocusFact = {
    roles: { value: 'unknown' },
    decision_maker: { value: 'unknown' },
    expressed_need: { value: 'unknown' },
    company_size: { value: 'unknown' },
  };
  const facts = validPayload().facts as Record<string, unknown>; // written above
  const scored = (level: string, reason?: string) =>
    validPayload({
      facts: { ...facts, ...noFocusFact },
      profile_scores: { '1': { level, ...(reason === undefined ? {} : { reason }) }, '2': { level: 'low' } },
    });

  it('T16.2 refuses a high or a medium when no fact of the focus is established, at the path of the level', () => {
    for (const level of ['high', 'medium']) {
      const result = schema.safeParse(scored(level, 'A reason.'));
      expect(result.success, level).toBe(false);
      expect(result.error?.issues.map((issue) => issue.path.join('.'))).toEqual(['profile_scores.1.level']);
    }
  });

  it('T16.2 accepts a low or an unknown without fact of the focus established, and a high once one fact of the focus is', () => {
    expect(accepts(scored('low'))).toBe(true);
    expect(accepts(scored('unknown'))).toBe(true);
    const oneKnown = validPayload({
      facts: { ...facts, ...noFocusFact, decision_maker: { value: true, source: 's1' } },
      profile_scores: { '1': { level: 'high', reason: 'Decision maker.' }, '2': { level: 'low' } },
    });
    expect(accepts(oneKnown)).toBe(true);
  });
});

describe('a reference to an option of the focus (decision 21)', () => {
  const facts = validPayload().facts as Record<string, unknown>; // written above
  const unknownRest = { decision_maker: { value: 'unknown' }, expressed_need: { value: 'unknown' } };
  const high = (factOverrides: Record<string, unknown>) =>
    validPayload({
      facts: { ...facts, ...unknownRest, ...factOverrides },
      profile_scores: { '1': { level: 'high', reason: 'A reason.' }, '2': { level: 'low' } },
    });

  it('T16.2 an option of the focus is established only when its fact has that option (choice and multi)', () => {
    // roles: founder and cto are in the focus, backend is not; company_size: 11-50 and 51-200 are, 1 is not.
    expect(
      accepts(
        high({ roles: { values: [{ key: 'backend', source: 's1' }] }, company_size: { value: '1', source: 's2' } }),
      ),
    ).toBe(false);
    expect(
      accepts(
        high({
          roles: {
            values: [
              { key: 'backend', source: 's1' },
              { key: 'cto', source: 's1' },
            ],
          },
          company_size: { value: '1', source: 's2' },
        }),
      ),
    ).toBe(true);
    expect(
      accepts(
        high({
          roles: { values: [{ key: 'backend', source: 's1' }] },
          company_size: { value: '51-200', source: 's2' },
        }),
      ),
    ).toBe(true);
  });

  it('T16.2 the focus of a profile of the snapshot is required', () => {
    // @ts-expect-error a profile of the snapshot always carries its focus (model §2.7).
    const missing: PayloadProfile = { id: 1 };
    expect(missing.id).toBe(1);
  });
});

describe('the input of save_enrichment keeps the data intact until the tool (model §4.2)', () => {
  it('T14.32 a nested reserved key (__proto__) reaches the tool, which refuses it', () => {
    const raw = JSON.parse(
      '{"lock_id":"00000000-0000-4000-8000-000000000001","config_version":1,"profile_versions":{},"payload":{"facts":{"__proto__":{"value":"unknown"}}}}',
    );
    const input = saveEnrichmentInputSchema.parse(raw);
    expect(Object.hasOwn((input.payload as { facts: object }).facts, '__proto__')).toBe(true);
    const payload = JSON.parse(
      JSON.stringify(validPayload()).replace('"facts":{', '"facts":{"__proto__":{"value":"unknown"},'),
    );
    expect(Object.hasOwn(payload.facts, '__proto__')).toBe(true);
    const parsed = saveEnrichmentInputSchema.parse({ ...raw, payload });
    expect(checkPayload(parsed.payload, schema, { sources: [{ source_id: 's1' }, { source_id: 's2' }] }).success).toBe(
      false,
    );
  });
});

describe('checkPayload: the validation of save_enrichment, inside the tool (model §4.2, controls 6)', () => {
  const dossier = { sources: [{ source_id: 's1' }, { source_id: 's2' }] };

  it('T14.32 a payload that is not an object is refused by the check of the tool, with its issues (not before the tool)', () => {
    for (const value of [null, 'payload', 3, [validPayload()]]) {
      const checked = checkPayload(value, schema, dossier);
      expect(checked.success, JSON.stringify(value)).toBe(false);
      expect(checked.success ? [] : checked.issues.length).toBeGreaterThan(0);
    }
  });

  it('T14.32 a valid payload is accepted and read back; an unknown source_id is refused', () => {
    const accepted = checkPayload(validPayload(), schema, dossier);
    expect(accepted.success && accepted.data.facts.seniority).toEqual({ value: 'lead', source: 's1' });
    const unknownSource = checkPayload(withFact('seniority', { value: 'lead', source: 's5' }), schema, dossier);
    expect(unknownSource.success ? [] : unknownSource.issues).toEqual([
      { path: 'facts.seniority.source', message: 'not a source_id of the dossier' },
    ]);
  });
});

describe('the issues of a refusal validation (model §4.2, control 6)', () => {
  it('T14.8 a message never repeats what was sent (an unknown key is not copied), and details.issues has 20 issues at most', () => {
    const secret = 'lena_private_key_zz';
    const result = schema.safeParse(validPayload({ [secret]: 1, facts: { [secret]: { value: 'unknown' } } }));
    expect(result.success).toBe(false);
    const issues = result.success ? [] : validationIssues(result.error, schema);
    expect(issues.length).toBeGreaterThan(0);
    expect(JSON.stringify(issues)).not.toContain(secret);
    const many = z.array(z.string()).safeParse(Array.from({ length: 30 }, () => 1));
    expect(many.success ? [] : validationIssues(many.error, z.array(z.string()))).toHaveLength(ISSUES_MAX);
    expect(ISSUES_MAX).toBe(20);
    const text = z.string().safeParse(`${secret}@x.example`);
    expect(JSON.stringify(text.success ? [] : validationIssues(text.error, z.string()))).not.toContain(secret);
  });

  it('T14.8 a key or an id sent in a record never appears in a path: its segment becomes *', () => {
    const issuesOf = (schema: z.ZodType, value: unknown) => {
      const parsed = schema.safeParse(value);
      return parsed.success ? [] : validationIssues(parsed.error, schema);
    };
    // A fact key unknown to the configuration, whose value is refused (search_people, fiche 19).
    const facts = issuesOf(searchPeopleInputSchema, { filter: { facts: { secret_probe_xyz: { values: [123] } } } });
    expect(facts.map((issue) => issue.path)).toEqual(['filter.facts.*.values.0']);
    expect(JSON.stringify(facts)).not.toContain('secret_probe_xyz');
    // A profile id with a refused level, and a key that is not an id.
    const profiles = issuesOf(searchPeopleInputSchema, {
      filter: { profiles: { '987654': 'top', zz_secret: 'high' } },
    });
    expect(profiles.map((issue) => issue.path)).toEqual(['filter.profiles.*', 'filter.profiles']);
    expect(JSON.stringify(profiles)).not.toMatch(/987654|zz_secret/);
    // The profile_versions of save_enrichment (model §4.1): neither the id sent nor its value.
    const versions = issuesOf(saveEnrichmentInputSchema, {
      lock_id: '00000000-0000-4000-8000-000000000001',
      config_version: 1,
      profile_versions: { '987654321': 'bad' },
      payload: {},
    });
    expect(versions).toEqual([{ path: 'profile_versions.*', message: 'expected number' }]);
    // The keys of the schema stay, and so do the indexes of an array.
    expect(issuesOf(z.object({ list: z.array(z.object({ name: z.string() })) }), { list: [{ name: 1 }] })).toEqual([
      { path: 'list.0.name', message: 'expected string' },
    ]);
    // A pipe whose output is an object: its keys are keys of the schema, they stay.
    const piped = z.object({ data: z.unknown().pipe(z.object({ known: z.string() })) });
    expect(issuesOf(piped, { data: { known: 1 } }).map((issue) => issue.path)).toEqual(['data.known']);
    // Below a value of any shape (z.unknown), nothing sent is named: the path stops there.
    const free = z.object({
      data: z.unknown().superRefine((_value, context) => {
        context.addIssue({ code: 'custom', path: ['secret_nested', 0], message: 'refused' });
      }),
    });
    expect(issuesOf(free, { data: { secret_nested: [1] } })).toEqual([{ path: 'data', message: 'refused' }]);
    const catchall = z.object({}).catchall(z.number());
    expect(issuesOf(catchall, { secret_key_zz: 'x' }).map((issue) => issue.path)).toEqual(['*']);
  });
});

describe('the bounded cache of the payload schema (model §4.4)', () => {
  it(`keeps the ${16} most recent keys only`, () => {
    expect(PAYLOAD_SCHEMA_CACHE_MAX).toBe(16);
    const first = payloadSchemaFor({ configVersion: 900, profilesRevision: 0 }, config, profiles).schema;
    for (let revision = 1; revision < PAYLOAD_SCHEMA_CACHE_MAX; revision += 1) {
      payloadSchemaFor({ configVersion: 900, profilesRevision: revision }, config, profiles);
    }
    // Still among the 16 most recent: read again, it becomes the most recent.
    expect(payloadSchemaFor({ configVersion: 900, profilesRevision: 0 }, config, profiles).schema).toBe(first);
    const second = payloadSchemaFor({ configVersion: 900, profilesRevision: 1 }, config, profiles).schema;
    for (let revision = 100; revision < 100 + PAYLOAD_SCHEMA_CACHE_MAX - 1; revision += 1) {
      payloadSchemaFor({ configVersion: 900, profilesRevision: revision }, config, profiles);
    }
    // 15 new keys after `second`: `first` (older) is gone, `second` is kept.
    expect(payloadSchemaFor({ configVersion: 900, profilesRevision: 1 }, config, profiles).schema).toBe(second);
    expect(payloadSchemaFor({ configVersion: 900, profilesRevision: 0 }, config, profiles).schema).not.toBe(first);
  });

  it('T16.2 cache key includes project_id: two projects sharing (config_version, snapshotKey) do not collide', () => {
    const configB: Config = {
      ...config,
      facts: [{ key: 'stage', label: 'Stage', description: '', type: 'text', scope: 'person' }],
    };
    const projectA = payloadSchemaFor({ projectId: 1, configVersion: 1, profilesRevision: 0 }, config, profiles).schema;
    const projectB = payloadSchemaFor({ projectId: 2, configVersion: 1, profilesRevision: 0 }, configB, []).schema;
    expect(projectA).not.toBe(projectB);
    expect(payloadSchemaFor({ projectId: 1, configVersion: 1, profilesRevision: 0 }, config, profiles).schema).toBe(
      projectA,
    );
    expect(payloadSchemaFor({ projectId: 2, configVersion: 1, profilesRevision: 0 }, configB, []).schema).toBe(
      projectB,
    );
  });
});
