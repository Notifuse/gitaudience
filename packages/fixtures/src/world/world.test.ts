import { readFileSync } from 'node:fs';
import type { FixtureScenario } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { createDraws, type DrawSource } from '../prng.js';
import { demoCompare, demoForbiddenNames, demoRepo } from '../scenarios/demo.js';
import { renderDossier, renderPayload } from './agent.js';
import { buildWorld, worldPeople } from './build.js';
import { canonicalJson, worldFingerprint, worldParts } from './canonical.js';
import { worldConfig, worldProfiles } from './config.js';
import { NAME_SHAPE, parseDenylist } from './names.js';
import { CHANGED_AND_SERVED_AGAIN, SERVED_SPECIALS } from './person.js';
import { specialCases } from './plan.js';
import { answerSnapshot, worldSnapshotAt } from './snapshots.js';
import { LOGIN_PATTERN } from './text.js';
import { DAY_MS, publicDayTime } from './time.js';
import type { World, WorldPerson } from './types.js';

const NOW = new Date('2026-11-18T00:00:00.000Z');
const TEN_TO_12 = 1_000_000_000_000;

const world = (
  scenario: FixtureScenario,
  options: { seed?: number; now?: Date; people?: number; draws?: DrawSource } = {},
) =>
  buildWorld({
    scenario,
    seed: options.seed ?? 1,
    now: options.now ?? NOW,
    people: options.people,
    draws: options.draws,
  });

/** Every Date of a value moved by `ms` (simulated dates); strings, public days included, untouched. */
function shiftDates(value: unknown, ms: number): unknown {
  if (value instanceof Date) return new Date(value.getTime() + ms);
  if (Array.isArray(value)) return value.map((item) => shiftDates(item, ms));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shiftDates(item, ms)]));
  }
  return value;
}

function plainWorld(w: World): { header: unknown; people: WorldPerson[] } {
  return { header: worldParts(w).header, people: [...worldPeople(w)] };
}

function* dates(value: unknown, path = ''): Generator<[string, Date]> {
  if (value instanceof Date) {
    yield [path, value];
    return;
  }
  if (Array.isArray(value)) {
    for (const [k, item] of value.entries()) yield* dates(item, `${path}[${k}]`);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) yield* dates(item, `${path}.${key}`);
  }
}

function* strings(value: unknown, path = ''): Generator<[string, string]> {
  if (typeof value === 'string') {
    yield [path, value];
    return;
  }
  if (value instanceof Date || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const [k, item] of value.entries()) yield* strings(item, `${path}[${k}]`);
    return;
  }
  for (const [key, item] of Object.entries(value)) yield* strings(item, `${path}.${key}`);
}

/** The answers of the agent of a person, rendered for the first and the last snapshot of the world (v16, #108). */
function renderedAnswers(w: World, person: WorldPerson) {
  const employer = person.intent.employer === null ? null : (w.employers[person.intent.employer] ?? null);
  const ids = { p1: 1, p2: 2, p3: 3, p4: 4 };
  return person.agent.flatMap((answer) => {
    if (answer.kind !== 'save') return [];
    const dossier = renderDossier(person, employer, answer);
    const payloads = [w.timeline.configV1, w.meta.now].map((at) => {
      const snapshot = worldSnapshotAt(w, at);
      if (snapshot === null) throw new Error('no snapshot');
      return renderPayload(person, employer, answer, answerSnapshot(w, snapshot, ids));
    });
    return [{ dossier, payloads }];
  });
}

/** The generated parts of the world: everything except the public metadata of the real repositories. */
function generated(w: World, people: readonly WorldPerson[] = [...worldPeople(w)]): [string, unknown][] {
  return [
    ['config', [worldConfig(w, 1), worldConfig(w, 2)]],
    ['profiles', worldProfiles],
    ['tools', w.tools],
    ['products', w.products],
    ...people.map((person): [string, unknown] => [`answers[${person.index}]`, renderedAnswers(w, person)]),
    ['instance', w.instance],
    ['members', w.members],
    ['tokens', w.tokens],
    ['employers', w.employers],
    ['specialNames', w.specialNames],
    ['orgs', w.orgs],
    ['fictitiousRepos', w.repos.filter((repo) => !repo.real)],
    ...people.map((person): [string, unknown] => [`people[${person.index}]`, person]),
  ];
}

describe('determinism of the world (T23.1)', () => {
  it('T23.1 same scenario, seed, now, stage and version give the same world (sha256 of the canonical JSON)', () => {
    expect(worldFingerprint(world('dev'))).toBe(worldFingerprint(world('dev')));
    expect(worldFingerprint(world('demo', { people: 300 }))).toBe(worldFingerprint(world('demo', { people: 300 })));
  });

  it('T23.1 another seed gives another world', () => {
    expect(worldFingerprint(world('dev', { seed: 2 }))).not.toBe(worldFingerprint(world('dev', { seed: 1 })));
  });

  it('T23.1 adding a draw to an entity type changes no draw of the other types', () => {
    const base = createDraws(1);
    // The person generator draws one more number at the start of each of its streams.
    const extra: DrawSource = {
      seed: 1,
      stream(type, index, name) {
        const stream = base.stream(type, index, name);
        if (type === 'person') stream.next();
        return stream;
      },
    };
    const before = world('dev');
    const after = world('dev', { draws: extra });
    const header = (w: World) => canonicalJson(worldParts(w).header);
    const catalog = (w: World) => canonicalJson([...worldParts(w).catalog()]);
    expect(header(after)).toBe(header(before));
    expect(catalog(after)).toBe(catalog(before));
    // The people did change: the decoration was really applied.
    expect(canonicalJson(after.person(100))).not.toBe(canonicalJson(before.person(100)));
  });
});

describe('dates relative to now (T23.2)', () => {
  for (const scenario of ['dev', 'demo'] as const) {
    it(`T23.2 ${scenario}: the world at now + 1 day is the world at now with every simulated date one day later`, () => {
      const today = plainWorld(world(scenario, { people: 300 }));
      const tomorrow = plainWorld(world(scenario, { people: 300, now: new Date(NOW.getTime() + DAY_MS) }));
      expect(canonicalJson(tomorrow)).toBe(canonicalJson(shiftDates(today, DAY_MS)));
    });
  }

  it('T23.2 the public dates of the real repositories do not move', () => {
    const tomorrow = world('demo', { people: 100, now: new Date(NOW.getTime() + DAY_MS) });
    const own = tomorrow.repos.find((repo) => repo.mode === 'own');
    expect(own?.createdAt).toBe(demoRepo.createdAt);
    expect(tomorrow.repos.filter((repo) => repo.real).every((repo) => typeof repo.createdAt === 'string')).toBe(true);
    expect(tomorrow.catalog.at(0).createdAt).toBe(world('demo', { people: 100 }).catalog.at(0).createdAt);
  });

  it('T23.2 perf: synthetic repositories are created relative to now, real ones keep their public day', () => {
    const today = world('perf', { people: 10 });
    const tomorrow = world('perf', { people: 10, now: new Date(NOW.getTime() + DAY_MS) });
    const rank = today.catalog.realCount + 7;
    const created = (w: World) => w.catalog.at(rank).createdAt;
    const [a, b] = [created(today), created(tomorrow)];
    if (!(a instanceof Date) || !(b instanceof Date)) throw new Error('a synthetic repository has a simulated date');
    expect(b.getTime() - a.getTime()).toBe(DAY_MS);
    expect(a.getTime()).toBeLessThanOrEqual(NOW.getTime() - 365 * DAY_MS);
    expect(tomorrow.catalog.at(0).createdAt).toBe(today.catalog.at(0).createdAt);
  });

  for (const scenario of ['dev', 'demo', 'perf'] as const) {
    it(`T23.2 ${scenario}: no date after now, no star before the creation of its repository`, () => {
      const w = world(scenario, { people: 300 });
      const late: string[] = [];
      for (const [path, date] of dates(plainWorld(w))) if (date.getTime() > NOW.getTime()) late.push(path);
      expect(late).toEqual([]);

      const createdAt = (githubId: number): number => {
        const repo = w.repos.find((candidate) => candidate.githubId === githubId);
        const created = repo?.createdAt ?? w.catalog.byGithubId(githubId)?.createdAt;
        if (created === undefined) throw new Error(`unknown repository ${githubId}`);
        return typeof created === 'string' ? publicDayTime(created) : created.getTime();
      };
      const early: string[] = [];
      for (const person of worldPeople(w)) {
        for (const star of person.ownStars) {
          const repo = w.repos.find((candidate) => candidate.key === star.repo);
          if (repo === undefined || star.starredAt.getTime() < createdAt(repo.githubId)) early.push(person.login);
        }
        for (const star of person.starredList.stars) {
          if (star.starredAt.getTime() < createdAt(star.repoGithubId)) early.push(person.login);
        }
      }
      expect(early).toEqual([]);
    });
  }

  it('T23.2 the last star of the world dates from the day before now', () => {
    const w = world('demo', { people: 300 });
    const latest = Math.max(
      ...[...worldPeople(w)].flatMap((person) => person.ownStars.map((star) => star.starredAt.getTime())),
    );
    expect(NOW.getTime() - latest).toBeGreaterThanOrEqual(DAY_MS);
    expect(NOW.getTime() - latest).toBeLessThan(2 * DAY_MS);
  });

  it('refuses a now before the record of the public figures', () => {
    expect(() => world('dev', { now: new Date('2026-11-16T00:00:00.000Z') })).toThrow('before 2026-11-17');
  });
});

const EMAIL = /[^\s@<>()"',;:]+@[^\s@<>()"',;:]+/g;
const URL_LIKE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)"'<>]+|javascript:[^\s]*/gi;
/** A bare domain in a free text (`www.real-company.com`, `acme.io/team`), outside an email (review G12). */
const BARE_DOMAIN = /(?<![@\w.-])(?:[a-z0-9-]+\.)+(?:com|io|dev|net|org|ai|co|app|so|sh)\b/gi;

/** Words of the former vocabulary of the employer and organisation names (version 1): test data (#82). */
const FORMER_WORDS = [
  ...['bright', 'nord', 'kestrel', 'lumen', 'quill', 'copper', 'silver', 'harbor', 'fern', 'granite', 'velvet'],
  ...['atlas', 'polar', 'sable', 'tidal', 'ember', 'cobalt', 'juniper', 'orchid', 'basalt', 'meadow', 'cinder'],
  ...['slate', 'alder', 'wave', 'forge', 'loop', 'stack', 'works', 'labs', 'data', 'flow', 'line', 'craft'],
  ...['path', 'gate', 'leaf', 'hive', 'open', 'tiny', 'river', 'paper', 'little', 'north', 'blue', 'green'],
  ...['quiet', 'swift', 'bold', 'kind', 'tools', 'collective', 'guild', 'devs', 'oss', 'club', 'lab', 'crew'],
  'circle',
];

/** The full_name of every real repository, read from the data (catalog, demo.repo, demo.compare). */
const REAL_REPOS = (() => {
  const raw = JSON.parse(readFileSync(new URL('../../data/catalog.json', import.meta.url), 'utf8')) as {
    repos: { github_id: number; full_name: string; topics: string[] }[];
  }; // a test reading the data file as it is; the generator parses it with its schema
  const demo = [demoRepo, ...demoCompare.map((spec) => spec.repo)].flatMap((repo) =>
    'fullName' in repo ? [{ github_id: repo.githubId, full_name: repo.fullName, topics: repo.topics }] : [],
  );
  return { catalog: raw.repos, demo, ids: new Set([...raw.repos, ...demo].map((repo) => repo.github_id)) };
})();

/** Entries a fictitious name must not contain (#82): the denylist and the parts of the real full_name. */
const FORBIDDEN_ENTRIES = [
  ...parseDenylist(readFileSync(new URL('../../data/denylist-employers.txt', import.meta.url), 'utf8')),
  ...[...REAL_REPOS.catalog, ...REAL_REPOS.demo]
    .flatMap((repo) => repo.full_name.split('/'))
    .map((part) => part.toLowerCase().replace(/[^a-z]/g, '')),
].filter((entry) => entry.length >= 3);

/** The fictitious names of a world, one per entity, with the forms that must follow the rule (#82). */
function fictitiousNames(w: World): { entity: string; forms: string[] }[] {
  return [
    ...w.employers.map((employer) => ({
      entity: `employer ${employer.index}`,
      forms: [employer.name, ...(employer.domain === null ? [] : [employer.domain.replace(/\.example$/, '')])],
    })),
    ...w.orgs.map((org) => ({ entity: `org ${org.login}`, forms: [org.name, org.login] })),
    { entity: 'long company', forms: [w.specialNames.longCompany] },
    { entity: 'equals company', forms: [w.specialNames.equalsCompany] },
    {
      entity: 'override employer',
      forms: [w.specialNames.overrideEmployer.name, w.specialNames.overrideEmployer.slug],
    },
    ...[...new Set(w.repos.filter((repo) => !repo.real).map((repo) => repo.fullName.split('/')[0] ?? ''))].map(
      (owner) => ({ entity: `owner ${owner}`, forms: [owner] }),
    ),
    // The fictitious tools and products (#86, #106): the alternatives of the configuration and the values of its facts.
    ...w.tools.map((tool) => ({ entity: `tool ${tool}`, forms: [tool] })),
    ...w.products.map((product) => ({ entity: `product ${product}`, forms: [product] })),
  ];
}

describe('rules of the fictitious data (T23.3)', () => {
  const sizes: Record<FixtureScenario, number | undefined> = { dev: undefined, demo: undefined, perf: 400 };
  for (const scenario of ['dev', 'demo', 'perf'] as const) {
    describe(scenario, () => {
      const w = world(scenario, { people: sizes[scenario] });
      // The people are built once per scenario (review G12).
      const people = [...worldPeople(w)];
      const parts = generated(w, people);
      const texts = parts.flatMap(([path, value]) => [...strings(value, path)]);

      it('T23.3 every email ends with @example.com, free texts included', () => {
        const wrong = texts.flatMap(([path, text]) =>
          [...text.matchAll(EMAIL)]
            .map((match) => match[0])
            .filter((email) => !email.endsWith('@example.com'))
            .map((email) => `${path}: ${email}`),
        );
        expect(wrong).toEqual([]);
        expect(texts.some(([path, text]) => path.endsWith('.bio') && text.includes('@example.com'))).toBe(true);
      });

      it('T23.3 every URL outside github.com is http(s) under .example, but the named javascript: blog', () => {
        const wrong: string[] = [];
        for (const [path, text] of texts) {
          for (const match of text.matchAll(URL_LIKE)) {
            const found = match[0];
            if (found.toLowerCase().startsWith('javascript:')) {
              if (!path.endsWith('.profile.blog')) wrong.push(`${path}: ${found}`);
              continue;
            }
            const url = new URL(found);
            if (url.protocol !== 'http:' && url.protocol !== 'https:') wrong.push(`${path}: ${found}`);
            else if (url.hostname !== 'github.com' && !url.hostname.endsWith('.example'))
              wrong.push(`${path}: ${found}`);
          }
        }
        expect(wrong).toEqual([]);
        const javascriptBlogs = people.filter((person) => person.profile.blog?.startsWith('javascript:'));
        expect(javascriptBlogs.map((person) => person.intent.special)).toEqual(['blog_javascript']);
      });

      it('T23.3 no bare domain outside .example in a free text', () => {
        const wrong = texts.flatMap(([path, text]) => [...text.matchAll(BARE_DOMAIN)].map((m) => `${path}: ${m[0]}`));
        expect(wrong).toEqual([]);
      });

      it('T23.3 github.com URLs name repositories of the catalog only', () => {
        const wrong: string[] = [];
        for (const [path, text] of texts) {
          for (const match of text.matchAll(URL_LIKE)) {
            if (!match[0].startsWith('http')) continue;
            const url = new URL(match[0]);
            if (url.hostname !== 'github.com') continue;
            const fullName = url.pathname.split('/').slice(1, 3).join('/');
            const known =
              w.repos.some((repo) => repo.fullName === fullName) ||
              [...worldParts(w).catalog()].some((repo) => (repo as { fullName: string }).fullName === fullName);
            if (!known) wrong.push(`${path}: ${match[0]}`);
          }
        }
        expect(wrong).toEqual([]);
      });

      it('T23.3 fictitious github_id are at least 10¹²', () => {
        const ids = [
          ...people.map((person) => person.githubId),
          ...w.orgs.map((org) => org.githubId),
          ...w.repos.filter((repo) => !repo.real).map((repo) => repo.githubId),
        ];
        if (w.catalog.size > 0) {
          const last = w.catalog.at(w.catalog.size - 1);
          if (last.synthetic) ids.push(last.githubId);
        }
        expect(ids.filter((id) => id < TEN_TO_12)).toEqual([]);
        expect(new Set(people.map((person) => person.githubId)).size).toBe(w.personCount);
      });

      it('T23.3 a repository absent from the real catalog, demo.repo and demo.compare has a github_id ≥ 10¹², a real one < 10¹²', () => {
        const wrong: string[] = [];
        const check = (githubId: number, where: string) => {
          const real = REAL_REPOS.ids.has(githubId);
          if (real !== githubId < TEN_TO_12) wrong.push(`${where}: ${githubId}`);
        };
        for (const repo of w.repos) {
          check(repo.githubId, repo.fullName);
          if (repo.real !== REAL_REPOS.ids.has(repo.githubId)) wrong.push(`${repo.fullName}: real = ${repo.real}`);
        }
        for (let rank = 0; rank < Math.min(w.catalog.size, w.catalog.realCount + 50); rank += 1) {
          const repo = w.catalog.at(rank);
          check(repo.githubId, `catalog ${rank}`);
          if (repo.synthetic === REAL_REPOS.ids.has(repo.githubId)) wrong.push(`catalog ${rank}: synthetic`);
        }
        for (const person of people) {
          for (const star of person.starredList.stars) check(star.repoGithubId, `list of ${person.login}`);
        }
        expect(wrong).toEqual([]);
      });

      it('T23.3 names of employers and organisations: invented syllable by syllable, never a denylist entry nor a part of a real repository, unique, no digit, domains under .example', () => {
        const names = fictitiousNames(w);
        const normalized = (form: string) => form.toLowerCase().replace(/[^a-z]/g, '');
        const forbidden = names.flatMap(({ entity, forms }) =>
          forms.flatMap((form) =>
            FORBIDDEN_ENTRIES.filter((entry) => normalized(form).includes(entry)).map(
              (entry) => `${entity}: ${form} contains ${entry}`,
            ),
          ),
        );
        expect(forbidden).toEqual([]);
        const former = names.flatMap(({ entity, forms }) =>
          forms.flatMap((form) =>
            FORMER_WORDS.filter((word) => normalized(form).includes(word)).map((word) => `${entity}: ${word}`),
          ),
        );
        expect(former).toEqual([]);
        const shapes = names.flatMap(({ entity, forms }) =>
          forms.filter((form) => /\d/.test(form) || !NAME_SHAPE.test(normalized(form))).map((f) => `${entity}: ${f}`),
        );
        expect(shapes).toEqual([]);
        const keys = names.map(({ forms }) => normalized(forms[0] ?? ''));
        expect(new Set(keys).size).toBe(keys.length);
        for (const employer of w.employers) {
          if (employer.domain !== null) expect(employer.domain).toBe(`${normalized(employer.name)}.example`);
        }
        expect(w.orgs.every((org) => org.login === normalized(org.name))).toBe(true);
      });

      it('T23.3 logins follow the GitHub syntax and are unique', () => {
        const logins = people.map((person) => person.login);
        expect(logins.filter((login) => !LOGIN_PATTERN.test(login))).toEqual([]);
        expect(new Set(logins).size).toBe(logins.length);
        expect(w.orgs.filter((org) => !LOGIN_PATTERN.test(org.login))).toEqual([]);
      });

      it('T23.3 Twitter handles are 16 characters or more: they can name no real account', () => {
        const handles = people.flatMap((person) => (person.profile.twitter === null ? [] : [person.profile.twitter]));
        expect(handles.length).toBeGreaterThan(0);
        expect(handles.filter((handle) => handle.length < 16 || !/^\w+$/.test(handle))).toEqual([]);
      });

      it('T23.3 no generated free text names the owner or a repository of demo.repo or demo.compare', () => {
        const forbidden = demoForbiddenNames();
        const wrong = texts.filter(([, text]) => forbidden.some((name) => text.toLowerCase().includes(name)));
        expect(wrong).toEqual([]);
      });

      it('T23.3 (v16) the dossiers: no image_url, no source github_profile nor search_snippet, no github_url as a source_url; every address under @example.com', () => {
        const wrong: string[] = [];
        let emails = 0;
        for (const person of people) {
          for (const { dossier } of renderedAnswers(w, person)) {
            for (const source of dossier.sources) {
              if ('image_url' in source) wrong.push(`${person.login}: image_url`);
              if (source.kind !== 'page') wrong.push(`${person.login}: source ${source.kind}`);
              if (source.url.includes('github.com')) wrong.push(`${person.login}: ${source.url}`);
            }
            for (const item of [...dossier.emails, ...dossier.public_accounts]) {
              if (item.source_url.includes('github.com')) wrong.push(`${person.login}: ${item.source_url}`);
            }
            for (const item of dossier.emails) {
              emails += 1;
              if (!item.email.endsWith('@example.com')) wrong.push(`${person.login}: an address outside example.com`);
            }
          }
        }
        expect(wrong).toEqual([]);
        expect(emails).toBeGreaterThan(0);
      });

      it('T23.3 (v16) no summary nor notes names the person (name or login)', () => {
        const wrong: string[] = [];
        for (const person of people) {
          const names = [person.login, person.profile.name, person.profileChange?.after.name]
            .filter((name): name is string => name !== null && name !== undefined && name.length > 2)
            .map((name) => name.toLowerCase());
          for (const { dossier, payloads } of renderedAnswers(w, person)) {
            const free = [
              ...dossier.sources.map((source) => source.notes),
              ...payloads.map((payload) => payload.summary),
            ];
            for (const text of free) {
              if (names.some((name) => text.toLowerCase().includes(name))) wrong.push(`${person.index}: ${text}`);
            }
          }
        }
        expect(wrong).toEqual([]);
      });

      it(`T23.3 ${scenario === 'perf' ? 'perf completes the real catalog with synthetic repositories' : 'no synthetic repository'}`, () => {
        const last = w.catalog.at(w.catalog.size - 1);
        if (scenario === 'perf') {
          expect(last.synthetic).toBe(true);
          expect(w.catalog.size).toBe(500_000);
        } else {
          expect(last.synthetic).toBe(false);
          expect(w.catalog.size).toBe(w.catalog.realCount);
          expect(w.catalog.realCount).toBeGreaterThanOrEqual(3200);
        }
      });
    });
  }

  it('T23.3 no description of a real repository (catalog, demo.repo, demo.compare) contains @ or ＠; the catalog records none', () => {
    const catalogText = readFileSync(new URL('../../data/catalog.json', import.meta.url), 'utf8');
    expect(catalogText).not.toMatch(/"description"/);
    expect(REAL_REPOS.catalog.length).toBe(3200);
    const descriptions = [demoRepo, ...demoCompare.map((spec) => spec.repo)].flatMap((repo) =>
      'fullName' in repo && repo.description !== null ? [[repo.fullName, repo.description]] : [],
    );
    expect(descriptions.length).toBe(6);
    expect(descriptions.filter(([, text]) => /[@＠]/.test(text ?? ''))).toEqual([]);
    const w = world('demo', { people: 50 });
    const realWithDescription = [];
    for (let rank = 0; rank < w.catalog.realCount; rank += 1) {
      const repo = w.catalog.at(rank);
      if (repo.description !== null) realWithDescription.push(repo.fullName);
    }
    expect(realWithDescription.sort()).toEqual(descriptions.map(([fullName]) => fullName).sort());
  });

  it('T23.3 the catalog holds exactly 3,200 repositories, all created at least 365 days before recorded_at (morluto/rea left out)', () => {
    const raw = JSON.parse(readFileSync(new URL('../../data/catalog.json', import.meta.url), 'utf8')) as {
      recorded_at: string;
      repos: { full_name: string; created_at: string }[];
    }; // a test reading the data file as it is; the generator parses it with its schema
    expect(raw.repos.length).toBe(3200);
    const limit = new Date(Date.parse(`${raw.recorded_at}T00:00:00Z`) - 365 * 86_400_000).toISOString().slice(0, 10);
    expect(raw.repos.filter((repo) => repo.created_at > limit).map((repo) => repo.full_name)).toEqual([]);
    expect(raw.repos.map((repo) => repo.full_name)).not.toContain('morluto/rea');
  });

  it('T23.3 topics of demo.repo and demo.compare come from the catalog; those of demo.repo are its first 10 in alphabetical order', () => {
    const wrong: string[] = [];
    for (const repo of REAL_REPOS.demo) {
      const recorded = REAL_REPOS.catalog.find((entry) => entry.github_id === repo.github_id);
      if (recorded === undefined) continue;
      for (const topic of repo.topics) if (!recorded.topics.includes(topic)) wrong.push(`${repo.full_name}: ${topic}`);
    }
    expect(wrong).toEqual([]);
    const n8n = REAL_REPOS.catalog.find((entry) => entry.github_id === demoRepo.githubId);
    expect(n8n?.topics.length).toBe(20);
    expect(demoRepo.topics).toEqual([...(n8n?.topics ?? [])].sort().slice(0, 10));
  });
});

describe('chronology of the world (review G3)', () => {
  for (const scenario of ['dev', 'demo', 'perf'] as const) {
    it(`${scenario}, seeds 1 to 5: a served special case stars before the first pass; the cases served again at step 7 change their profile after the enrichments and before the configuration v2`, () => {
      const wrong: string[] = [];
      for (let seed = 1; seed <= 5; seed += 1) {
        const w = world(scenario, { seed, people: scenario === 'dev' ? undefined : 200 });
        for (const person of worldPeople(w)) {
          const firstStar = Math.min(...person.ownStars.map((star) => star.starredAt.getTime()));
          const served = [...SERVED_SPECIALS].some((special) => special === person.intent.special);
          if (served && !(firstStar < w.timeline.firstPass.getTime()))
            wrong.push(`seed ${seed} ${person.intent.special}: star after the first pass`);
          const special = specialCases.find((candidate) => candidate === person.intent.special);
          if (
            special !== undefined &&
            CHANGED_AND_SERVED_AGAIN.has(special) &&
            !(
              person.profileChange !== null &&
              person.profileChange.at.getTime() > w.timeline.enrichTo.getTime() &&
              person.profileChange.at.getTime() < w.timeline.configV2.getTime()
            )
          )
            wrong.push(`seed ${seed} person ${person.index}: profile change outside the daily passes before the v2`);
        }
      }
      expect(wrong).toEqual([]);
    });
  }
});

describe('states planned by the world (fiche 23, "États couverts")', () => {
  for (const scenario of ['dev', 'demo'] as const) {
    it(`${scenario}: each special case once, each list state`, () => {
      const w = world(scenario, { people: scenario === 'demo' ? 1000 : undefined });
      const people = [...worldPeople(w)];
      expect(people.map((person) => person.intent.special).filter((special) => special !== null)).toEqual([
        ...specialCases,
      ]);

      expect(new Set(people.map((person) => person.starredList.state))).toEqual(
        new Set(['complete', 'capped', 'hidden', 'pending']),
      );
      const capped = people.filter((person) => person.starredList.state === 'capped');
      expect(
        capped.every((person) => person.starredList.stars.length === 3000 && person.starredList.totalCount > 3000),
      ).toBe(true);
      expect(people.some((person) => person.goneAt !== null)).toBe(true);
      expect(
        people.some((person) => person.ownStars.length > 0 && person.ownStars.every((star) => star.removedAt !== null)),
      ).toBe(true);
      expect(people.some((person) => person.profile.followers === 0 && person.profile.publicRepos === 0)).toBe(true);
      expect(
        people.some((person) => {
          const first = Math.min(...person.ownStars.map((star) => star.starredAt.getTime()));
          return first - person.profile.githubCreatedAt.getTime() < 30 * DAY_MS;
        }),
      ).toBe(true);

      expect(w.members.map((member) => [member.role, member.locale])).toEqual([
        ['owner', 'en'],
        ['member', 'fr'],
      ]);
      expect(w.tokens.map((token) => token.scope)).toEqual(
        scenario === 'dev' ? ['agent', 'read', 'agent'] : ['agent', 'read'],
      );
      expect(w.projects.map((project) => project.slug)).toEqual(scenario === 'dev' ? ['orbit', 'beacon'] : ['n8n']);
      expect(w.syncIncidents.length > 0).toBe(scenario === 'dev');
    });
  }

  it('edge cases of the profiles: 39-character login, 120-character name and company, empty fields, scripts, emojis', () => {
    const w = world('dev');
    const bySpecial = new Map([...worldPeople(w)].map((person) => [person.intent.special, person]));
    const long = bySpecial.get('long_fields');
    expect(long?.login).toHaveLength(39);
    expect(long?.profile.name).toHaveLength(120);
    expect(long?.profile.company).toHaveLength(120);
    const empty = bySpecial.get('empty_fields')?.profile;
    expect([empty?.name, empty?.bio, empty?.location, empty?.company]).toEqual([null, null, null, null]);
    expect(bySpecial.get('script_cyrillic')?.profile.name).toMatch(/\p{Script=Cyrillic}/u);
    expect(bySpecial.get('script_arabic')?.profile.name).toMatch(/\p{Script=Arabic}/u);
    expect(bySpecial.get('script_chinese')?.profile.name).toMatch(/\p{Script=Han}/u);
    expect(bySpecial.get('script_japanese')?.profile.name).toMatch(
      /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/u,
    );
    expect(bySpecial.get('script_latin_accented')?.profile.name).toMatch(/[éèêàçâ]/i);
    expect(bySpecial.get('bio_emoji')?.profile.bio).toMatch(/\p{Extended_Pictographic}/u);
    expect(bySpecial.get('company_equals')?.profile.company?.startsWith('=')).toBe(true);
    expect(long?.profile.company?.startsWith(`${w.specialNames.longCompany} `)).toBe(true);
    expect(bySpecial.get('company_equals')?.profile.company).toBe(`=${w.specialNames.equalsCompany}+1`);
  });
});

describe('shape of the perf scenario (small size; the 100,000 people stay for make perf)', () => {
  it('starred lists: median ≈ 40, mean ≈ 150, 3 % capped at 3,000; one comparison repository in 40 % of the read lists', () => {
    const w = world('perf', { people: 2000 });
    expect(w.catalog.size).toBe(500_000);
    expect(w.repos.filter((repo) => repo.mode === 'own')).toHaveLength(2);
    const compare = w.repos.filter((repo) => repo.mode === 'compare');
    expect(compare).toHaveLength(10);
    const read = [...worldPeople(w)]
      .map((person) => person.starredList)
      .filter((list) => list.state === 'complete' || list.state === 'capped');
    const sizes = read.map((list) => list.stars.length).sort((a, b) => a - b);
    const median = sizes[Math.floor(sizes.length / 2)] ?? 0;
    const mean = sizes.reduce((sum, size) => sum + size, 0) / sizes.length;
    const capped = read.filter((list) => list.state === 'capped').length / read.length;
    expect(median).toBeGreaterThanOrEqual(35);
    expect(median).toBeLessThanOrEqual(50);
    expect(mean).toBeGreaterThan(120);
    expect(mean).toBeLessThan(180);
    expect(capped).toBeGreaterThan(0.02);
    expect(capped).toBeLessThan(0.045);
    expect(Math.max(...sizes)).toBe(3000);
    const first = compare[0]?.githubId;
    const share = read.filter((list) => list.stars.some((star) => star.repoGithubId === first)).length / read.length;
    expect(share).toBeGreaterThan(0.36);
    expect(share).toBeLessThan(0.44);
  });
});
