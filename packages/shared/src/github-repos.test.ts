import { describe, expect, it } from 'vitest';
import { githubRepoSummaryOf, githubRepoSummarySchema, selectOwnRepos, userReposOfGraphql } from './github-repos.js';
import { isPgText } from './norm.js';

describe('T12.26 the repositories of a person (#144): selectOwnRepos and githubRepoSummarySchema', () => {
  const OWNER = 4242;
  /** A raw repository of `GET /users/{login}/repos`, overridable field by field. */
  const raw = (name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    name,
    fork: false,
    description: `About ${name}`,
    homepage: null,
    language: 'Go',
    stargazers_count: 0,
    pushed_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-02T00:00:00Z',
    created_at: '2020-01-01T00:00:00Z',
    archived: false,
    owner: { id: OWNER, login: 'lena' },
    ...overrides,
  });
  const select = (repos: unknown[], login = 'lena') => selectOwnRepos(repos, { login, githubId: OWNER });
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString();

  it('T12.26 forks are left out; the 10 most starred, then the most recently pushed, 20 at most; sorted by stars, pushed_at, name (ties included)', () => {
    const repos = [
      ...Array.from({ length: 12 }, (_, k) =>
        raw(`star${String(k).padStart(2, '0')}`, { stargazers_count: 100 + k, pushed_at: day(k) }),
      ),
      ...Array.from({ length: 15 }, (_, k) => raw(`recent${String(k).padStart(2, '0')}`, { pushed_at: day(100 + k) })),
      raw('forked', { fork: true, stargazers_count: 10_000 }),
    ];
    const kept = select(repos);
    expect(kept).not.toBeNull();
    const names = (kept ?? []).map((repo) => repo.name);
    expect(names).toHaveLength(20);
    expect(names).not.toContain('forked');
    // The 10 most starred (star11 … star02), then the 10 most recently pushed of the others.
    expect(names.slice(0, 10)).toEqual([
      'star11',
      'star10',
      'star09',
      'star08',
      'star07',
      'star06',
      'star05',
      'star04',
      'star03',
      'star02',
    ]);
    expect(names.slice(10)).toEqual([
      'recent14',
      'recent13',
      'recent12',
      'recent11',
      'recent10',
      'recent09',
      'recent08',
      'recent07',
      'recent06',
      'recent05',
    ]);
    // Ties: same stars → most recent push first; same stars and push → name.
    const ties = select([
      raw('b', { stargazers_count: 5, pushed_at: day(1) }),
      raw('a', { stargazers_count: 5, pushed_at: day(1) }),
      raw('c', { stargazers_count: 5, pushed_at: day(2) }),
      raw('z', { stargazers_count: 9, pushed_at: day(0) }),
    ]);
    expect(ties?.map((repo) => repo.name)).toEqual(['z', 'c', 'a', 'b']);
  });

  it('T12.26 the repository named like the login (any case) is always kept when it is in the page read', () => {
    const repos = [
      ...Array.from({ length: 25 }, (_, k) =>
        raw(`r${String(k).padStart(2, '0')}`, { stargazers_count: 50 + k, pushed_at: day(50 + k) }),
      ),
      raw('Lena', { stargazers_count: 0, pushed_at: day(0) }),
    ];
    const names = (select(repos) ?? []).map((repo) => repo.name);
    expect(names).toHaveLength(20);
    expect(names).toContain('Lena');
  });

  it('T12.26 a repository of another account (owner.id) gives null: nothing is written for the person; an empty list is []', () => {
    expect(select([raw('mine'), raw('theirs', { owner: { id: OWNER + 1, login: 'lena' } })])).toBeNull();
    expect(select([])).toEqual([]);
  });

  it('T12.26 a repository is read on its own: an atypical one is left out, the others are kept; pushed_at, else updated_at, else created_at', () => {
    const kept = select([
      raw('ok'),
      raw('no-stars', { stargazers_count: 'many' }),
      raw('bad name'),
      raw('.'),
      raw('..'),
      raw('x'.repeat(101)),
      raw('no-archived', { archived: undefined }),
      raw('updated', { pushed_at: null }),
      raw('created', { pushed_at: null, updated_at: null }),
      raw('nodate', { pushed_at: null, updated_at: null, created_at: null }),
      'not an object',
      null,
    ]);
    // Sorted by stars (all 0), then the most recent push first.
    expect(kept?.map((repo) => [repo.name, repo.pushed_at])).toEqual([
      ['updated', '2026-01-02T00:00:00.000Z'],
      ['ok', '2026-01-01T00:00:00.000Z'],
      ['created', '2020-01-01T00:00:00.000Z'],
    ]);
  });

  it('T12.26 description on one line (line breaks, controls, U+2028/U+2029, bidirectional controls removed), cut at 300 code points with …, empty → null', () => {
    const one = githubRepoSummaryOf(
      raw('a', { description: 'Line one\nline\ttwo\u2028three\u2029four\u0007 \u202Eevil\u2066x\u200F' }),
    );
    expect(one?.description).toBe('Line one line two three four evilx');
    expect(githubRepoSummaryOf(raw('a', { description: '  \n\t ' }))?.description).toBeNull();
    expect(githubRepoSummaryOf(raw('a', { description: null }))?.description).toBeNull();
    const long = githubRepoSummaryOf(raw('a', { description: 'é'.repeat(400) }));
    expect(long?.description).toBe(`${'é'.repeat(299)}…`);
    // An emoji at the edge of the 300 code points is never cut in half (no lone surrogate).
    const emoji = githubRepoSummaryOf(raw('a', { description: `${'a'.repeat(298)}😀😀😀` }));
    expect(emoji?.description).toBe(`${'a'.repeat(298)}😀…`);
    expect(isPgText(emoji?.description ?? '')).toBe(true);
    // A lone surrogate in the input is replaced, never stored.
    const lone = githubRepoSummaryOf(raw('a', { description: 'bad \uD800 text\u0000' }));
    expect(isPgText(lone?.description ?? '')).toBe(true);
    expect(lone?.description).toBe('bad \uFFFD text');
  });

  it('T12.26 language on one line, 40 at most (null beyond), empty → null', () => {
    expect(githubRepoSummaryOf(raw('a', { language: 'Type\nScript' }))?.language).toBe('Type Script');
    expect(githubRepoSummaryOf(raw('a', { language: '\u202EGo' }))?.language).toBe('Go');
    expect(githubRepoSummaryOf(raw('a', { language: 'x'.repeat(41) }))?.language).toBeNull();
    expect(githubRepoSummaryOf(raw('a', { language: 'x'.repeat(40) }))?.language).toBe('x'.repeat(40));
    expect(githubRepoSummaryOf(raw('a', { language: ' ' }))?.language).toBeNull();
  });

  it('T12.26 homepage: http(s) only, without credentials, 300 at most, no address, no control; without a scheme it is prefixed by https:// (as the declared site)', () => {
    const homepage = (value: unknown) => githubRepoSummaryOf(raw('a', { homepage: value }))?.homepage;
    expect(homepage('https://lena.example/app')).toBe('https://lena.example/app');
    expect(homepage('qaam.work')).toBe('https://qaam.work');
    expect(homepage('javascript:alert(1)')).toBeNull();
    expect(homepage('ftp://lena.example/')).toBeNull();
    expect(homepage('https://user:pw@lena.example/')).toBeNull();
    expect(homepage('https://lena.example/a@b.com')).toBeNull();
    expect(homepage(`https://lena.example/${'p'.repeat(300)}`)).toBeNull();
    expect(homepage('https://lena.example/\u202Eevil')).toBeNull();
    expect(homepage('https://lena.example/\nx')).toBeNull();
    expect(homepage('')).toBeNull();
    expect(homepage(null)).toBeNull();
  });

  it('T12.26 githubRepoSummarySchema reads back exactly what githubRepoSummaryOf writes, and refuses another key', () => {
    const summary = githubRepoSummaryOf(
      raw('lena.github.io', { stargazers_count: 3, archived: true, homepage: 'lena.github.io' }),
    );
    expect(summary).toEqual({
      name: 'lena.github.io',
      description: 'About lena.github.io',
      homepage: 'https://lena.github.io',
      language: 'Go',
      stars: 3,
      pushed_at: '2026-01-01T00:00:00.000Z',
      archived: true,
    });
    expect(githubRepoSummarySchema.parse(summary)).toEqual(summary);
    expect(githubRepoSummarySchema.safeParse({ ...summary, owner: 1 }).success).toBe(false);
    expect(githubRepoSummarySchema.safeParse({ ...summary, name: '..' }).success).toBe(false);
    expect(githubRepoSummarySchema.safeParse({ ...summary, description: 'a\nb' }).success).toBe(false);
  });
});

describe('T12.27 the repositories read by the GraphQL query UserRepos (#148): userReposOfGraphql', () => {
  const OWNER = 4242;
  /** A node of `UserRepos`, overridable field by field. */
  const node = (name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    name,
    description: `About ${name}`,
    homepageUrl: 'lena.example',
    primaryLanguage: { name: 'Go' },
    stargazerCount: 3,
    pushedAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    createdAt: '2020-01-01T00:00:00Z',
    isArchived: false,
    isFork: false,
    isPrivate: false,
    ...overrides,
  });
  const lists = (starred: unknown[] | null, recent: unknown[] | null = [], named: unknown = null) => ({
    databaseId: OWNER,
    starred: { nodes: starred },
    recent: { nodes: recent },
    named,
  });
  const names = (raw: readonly unknown[]) => raw.map(githubRepoSummaryOf).map((repo) => repo?.name ?? 'atypical');

  it('T12.27 a node is brought to the shape githubRepoSummaryOf reads (homepageUrl, primaryLanguage.name, stargazerCount, isArchived), its owner the user', () => {
    const [repo] = userReposOfGraphql(lists([node('tool', { isArchived: true, stargazerCount: 145 })]));
    expect(githubRepoSummaryOf(repo)).toEqual({
      name: 'tool',
      description: 'About tool',
      homepage: 'https://lena.example',
      language: 'Go',
      stars: 145,
      pushed_at: '2026-01-01T00:00:00.000Z',
      archived: true,
    });
    expect(selectOwnRepos(userReposOfGraphql(lists([node('tool')])), { login: 'lena', githubId: OWNER })).toHaveLength(
      1,
    );
    const bare = userReposOfGraphql(lists([node('bare', { primaryLanguage: null, homepageUrl: null })]));
    expect(githubRepoSummaryOf(bare[0])).toMatchObject({ language: null, homepage: null });
  });

  it('T12.27 pushedAt null falls back to updatedAt, then createdAt', () => {
    const raw = userReposOfGraphql(
      lists([node('a', { pushedAt: null }), node('b', { pushedAt: null, updatedAt: null })]),
    );
    expect(raw.map((repo) => githubRepoSummaryOf(repo)?.pushed_at)).toEqual([
      '2026-01-02T00:00:00.000Z',
      '2020-01-01T00:00:00.000Z',
    ]);
  });

  it('T12.27 fail-closed: a node isFork or isPrivate, or without these booleans, is left out, named included', () => {
    const raw = userReposOfGraphql(
      lists(
        [
          node('kept'),
          node('forked', { isFork: true }),
          node('private', { isPrivate: true }),
          node('no-private', { isPrivate: undefined }),
          node('no-fork', { isFork: null }),
        ],
        [node('private-too', { isPrivate: true })],
        node('lena', { isPrivate: true }),
      ),
    );
    expect(names(raw)).toEqual(['kept']);
    expect(names(userReposOfGraphql(lists([], [], node('lena', { isFork: true }))))).toEqual([]);
    expect(names(userReposOfGraphql(lists([], [], node('lena'))))).toEqual(['lena']);
  });

  it('T12.27 nodes null and null elements are ignored; the three lists are merged and deduplicated by name whatever the case, the first one kept', () => {
    expect(userReposOfGraphql(lists(null, null, null))).toEqual([]);
    const raw = userReposOfGraphql(
      lists(
        [null, node('Tool', { stargazerCount: 9 }), node('lib')],
        [node('tool', { stargazerCount: 1 }), null, node('new')],
        node('LIB'),
      ),
    );
    expect(names(raw)).toEqual(['Tool', 'lib', 'new']);
    expect(githubRepoSummaryOf(raw[0])?.stars).toBe(9);
  });
});
