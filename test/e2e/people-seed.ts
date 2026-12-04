import { ONBOARDING_DONE, type StoredCrawlDossier } from '@gitaudience/shared';
import {
  ensureDefaultProjectId,
  makeAudienceStar,
  makeCompareRepo,
  makeCrawlDossier,
  makeGithubRepo,
  makePayload,
  makePersonEmail,
  makeProject,
  makeStarredRead,
} from '../factories/index.js';
import {
  enrich,
  ensureProjectPublished,
  HOUR,
  NOW,
  next,
  person,
  relaunch,
  runSeed,
  type Scenario,
  TAG,
  token,
} from './seed-kit.js';

/**
 * The data of the journeys of the list, the fiche and À revoir (fiches 19,
 * 20, 15, console v16), written by the factories and the planned writes
 * (`seed-kit.ts`). Each scenario writes what one test needs, under logins
 * and labels of its own.
 */

/** A host that is never reached: the journeys check that no request goes to it (fiches 15 and 20). */
const IMAGE_HOST = 'img.e2e-images.example';

function imageDossier(prefix: string): StoredCrawlDossier {
  return makeCrawlDossier({
    pages_attempted: [
      `https://${prefix}.example/about`,
      `https://${prefix}.example/team`,
      `https://${prefix}.example/press`,
    ],
    pages_visited: [`https://${prefix}.example/about`, `https://${prefix}.example/team`],
    sources: [
      {
        source_id: 's1',
        url: `https://${prefix}.example/about`,
        kind: 'page',
        notes: 'Backend engineer at Acme, writes about Go.',
        image_url: `https://${IMAGE_HOST}/${prefix}/portrait.jpg`,
      },
      {
        source_id: 's2',
        url: `https://${prefix}.example/team`,
        kind: 'page',
        notes: 'The team page of Acme.',
        image_url: `https://${IMAGE_HOST}/${prefix}/rejected.jpg`,
        image_rejected: 'invalid',
      },
    ],
    public_accounts: [{ type: 'x', url: `https://x.com/${prefix}`, source_url: `https://${prefix}.example/about` }],
  });
}

const toReview = (confidence: 'low' | 'medium' = 'low') => ({
  reviewState: 'to_review' as const,
  payload: makePayload({ confidence }),
  agentReview: 'low_confidence',
  serverReview: null,
});

const scenarios: Record<string, Scenario> = {
  /**
   * T15.18: three cases, two reasons of the agent on one, whose dossier has a cited source without notes (`s2`,
   * `evidence_not_admissible`: the first source in `findings`, opened at once); another to validate « elsewhere ».
   */
  'review-cases': async (db) => {
    const tokenId = await token(db);
    const sam = await person(db, 'rv-sam', { name: 'Sam Rivera' }, 1);
    const old = await person(db, 'rv-old', { name: 'Olga Berg' }, 2);
    const third = await person(db, 'rv-ted', { name: 'Ted Third' }, 3);
    const prefix = `rv-sam-${TAG}`;
    const base = makePayload();
    await enrich(db, tokenId, sam.id, {
      reviewState: 'to_review',
      payload: makePayload({
        confidence: 'low',
        flags: ['identity_uncertain'],
        facts: { ...base.facts, seniority: { value: 'senior', source: 's2' } },
      }),
      crawlDossier: makeCrawlDossier({
        pages_attempted: [`https://${prefix}.example/about`, `https://${prefix}.example/team`],
        pages_visited: [`https://${prefix}.example/about`, `https://${prefix}.example/team`],
        sources: [
          { source_id: 's1', url: `https://${prefix}.example/about`, kind: 'page', notes: 'Backend engineer at Acme.' },
          { source_id: 's2', url: `https://${prefix}.example/team`, kind: 'page', notes: '' },
        ],
      }),
      agentReview: 'low_confidence,flag:identity_uncertain',
      serverReview: 'evidence_not_admissible',
      at: new Date(NOW.getTime() - 3 * HOUR),
    });
    const oldCase = await enrich(db, tokenId, old.id, { ...toReview(), at: new Date(NOW.getTime() - HOUR) });
    await enrich(db, tokenId, third.id, { ...toReview(), at: new Date(NOW.getTime() - 2 * HOUR) });
    return { sam: sam.login, samPrefix: prefix, old: old.login, oldCase, ted: third.login };
  },
  /**
   * T15.18, `?case=`: a case older than 50 others (out of the first page), a validated case, and a case of another
   * project.
   */
  'review-many': async (db) => {
    const tokenId = await token(db);
    const far = await person(db, 'rv-far', { name: 'Fara Far' }, 400);
    const farCase = await enrich(db, tokenId, far.id, { ...toReview(), at: new Date(NOW.getTime() - 300 * HOUR) });
    for (let index = 0; index < 51; index += 1) {
      const one = await person(db, `rv-many-${index}`, { name: `Many ${index}` }, 10 + index);
      await enrich(db, tokenId, one.id, { ...toReview(), at: new Date(NOW.getTime() - (index + 1) * 60_000) });
    }
    const done = await person(db, 'rv-done', { name: 'Dora Done' }, 5);
    const doneCase = await enrich(db, tokenId, done.id, { reviewState: 'ok', at: new Date(NOW.getTime() - HOUR) });
    const other = await makeProject(db, {
      slug: `rv-other-${TAG}`,
      repoFullName: `acme/rv-other-${TAG}`,
      repoGithubId: next(),
      mcpServerName: `ga-rv-other-${TAG}`,
      onboardingStep: ONBOARDING_DONE,
    });
    await ensureProjectPublished(db, other.id);
    const otherToken = await token(db, other.id);
    const stranger = await person(db, 'rv-stranger', { projectId: other.id, name: 'Stan Stranger' });
    const otherCase = await enrich(db, otherToken, stranger.id, toReview());
    return { far: far.login, farCase, doneCase, otherCase };
  },
  /** T15.16: a case whose dossier has an image and an image set aside. */
  'review-image': async (db) => {
    const tokenId = await token(db);
    const img = await person(db, 'rv-img', { name: 'Ines Mora' });
    const imgCase = await enrich(db, tokenId, img.id, {
      reviewState: 'to_review',
      crawlDossier: imageDossier(`rv-img-${TAG}`),
      serverReview: 'sampled',
    });
    return { login: img.login, imgCase, prefix: `rv-img-${TAG}` };
  },
  /** T15.18, view of a member: one case. */
  'review-member': async (db) => {
    const tokenId = await token(db);
    const one = await person(db, 'rv-mem', { name: 'Mia Member' });
    await enrich(db, tokenId, one.id, toReview());
    return { login: one.login };
  },
  /** T19.20, label filter: three people. */
  'list-labels': async (db) => {
    const first = await person(db, 'ls-alpha', { name: `Alma Alpha ${TAG}`, countryCode: 'DE' }, 10);
    const second = await person(db, 'ls-beta', { name: `Bruno Beta ${TAG}`, countryCode: 'DE' }, 11);
    const third = await person(db, 'ls-gamma', { name: `Gina Gamma ${TAG}`, countryCode: 'DE' }, 12);
    return { alpha: first.id, beta: second.id, gamma: third.id, tag: TAG };
  },
  /**
   * T19.20, empty state and pages: 60 people of France, pending, found by their search term, which also finds 6
   * people of Germany and 6 of France already enriched: each of the two filters takes some away.
   */
  'list-pages': async (db) => {
    const tokenId = await token(db);
    for (let index = 0; index < 60; index += 1) {
      await person(db, `pg${String(index).padStart(2, '0')}`, { countryCode: 'FR' }, 20 + index);
    }
    for (let index = 0; index < 6; index += 1) await person(db, `pgde${index}`, { countryCode: 'DE' }, 80 + index);
    for (let index = 0; index < 6; index += 1) {
      const done = await person(db, `pgdone${index}`, { countryCode: 'FR' }, 86 + index);
      await enrich(db, tokenId, done.id);
    }
    return { search: TAG };
  },
  /** « Aucun de » before the first repository: a comparison repository on the project, one person who starred it, one who did not. */
  'list-repos': async (db) => {
    const projectId = await ensureDefaultProjectId(db);
    const catalog = await makeGithubRepo(db, { fullName: `acme/none-${TAG}`, githubId: next() });
    const repo = await makeCompareRepo(db, {
      projectId,
      fullName: catalog.fullName,
      githubId: catalog.githubId,
      githubRepoId: catalog.id,
    });
    const starred = await person(db, 'rp-star', { projectId, name: `Rita Starred ${TAG}` });
    const other = await person(db, 'rp-none', { projectId, name: `Nora None ${TAG}` });
    await makeStarredRead(db, { projectId, personId: starred.id, state: 'complete' });
    await makeStarredRead(db, { projectId, personId: other.id, state: 'complete' });
    await makeAudienceStar(db, { projectId, personId: starred.id, repoId: catalog.id, starredAt: NOW });
    return { repo: repo.fullName, starred: `Rita Starred ${TAG}`, other: `Nora None ${TAG}`, search: TAG };
  },
  /** T19.20, a removed option: a student. */
  'list-removed': async (db) => {
    const tokenId = await token(db);
    const student = await person(db, 'ls-student', { name: `Stella Student ${TAG}`, countryCode: 'PT' }, 13);
    await enrich(db, tokenId, student.id, {
      payload: makePayload({
        facts: { ...makePayload().facts, roles: { values: [{ key: 'student', source: 's1' }] } },
      }),
    });
    return { student: student.id, name: `Stella Student ${TAG}`, tag: TAG };
  },
  /** T19.20, action in bulk: 60 people found by their search term. */
  'list-bulk': async (db) => {
    for (let index = 0; index < 60; index += 1) await person(db, `bk${String(index).padStart(2, '0')}`, {}, 90 + index);
    return { search: TAG };
  },
  /** T20.8: with organizations, without. */
  'person-orgs': async (db) => {
    const withOrgs = await person(db, 'pf-orgs', { name: 'Oscar Orgs', orgs: ['acme-labs', 'gophers-paris'] });
    const noOrgs = await person(db, 'pf-noorgs', { name: 'Nina Noorgs', location: 'Berlin, Germany' });
    return { withOrgs: withOrgs.id, noOrgs: noOrgs.id };
  },
  /** T20.16, the member view and E21: a person enriched with images, an address, the address written in a note. */
  'person-image': async (db) => {
    const tokenId = await token(db);
    const one = await person(db, 'pf-img', {
      name: 'Iris Image',
      location: 'Paris, France',
      countryCode: 'FR',
      publicRepos: 37,
      githubCreatedAt: new Date('2014-03-02T00:00:00.000Z'),
    });
    const email = `iris-${TAG}@acme-labs.example`;
    await makePersonEmail(db, { personId: one.id, emailNorm: email, fromGithub: true });
    const dossier = imageDossier(`pf-img-${TAG}`);
    const enrichmentId = await enrich(db, tokenId, one.id, {
      crawlDossier: {
        ...dossier,
        sources: dossier.sources.map((source) =>
          source.source_id === 's2' ? { ...source, notes: `The team page of Acme; contact: ${email}.` } : source,
        ),
      },
    });
    return { id: one.id, email, prefix: `pf-img-${TAG}`, enrichmentId };
  },
  /** T20.18: a current enrichment and a newer one to review. */
  'person-review': async (db) => {
    const tokenId = await token(db);
    const one = await person(db, 'pf-review', { name: 'Ruth Review' });
    await enrich(db, tokenId, one.id, { at: new Date(NOW.getTime() - 5 * HOUR) });
    // A new enrichment to review needs the person pending again (E14, then E7): the current one stays.
    await relaunch(db, one.id, new Date(NOW.getTime() - 2 * HOUR));
    const reviewCase = await enrich(db, tokenId, one.id, { ...toReview(), at: new Date(NOW.getTime() - HOUR) });
    return { id: one.id, reviewCase };
  },
  /** T20.18 and the note: a person pending, without any enrichment. */
  'person-plain': async (db) => {
    const one = await person(db, 'pf-plain', { name: 'Paul Plain' });
    return { id: one.id, login: one.login };
  },
  /**
   * T20.20: a primary address that may have a Gravatar (not a reserved domain). The browser never resolves the
   * avatar hosts (playwright.config.ts): the test answers them itself.
   */
  'person-avatar': async (db) => {
    const one = await person(db, 'pf-avatar', { name: 'Ava Avatar' });
    await makePersonEmail(db, { personId: one.id, emailNorm: `ava-${TAG}@avatar-e2e.io`, fromGithub: true });
    return { id: one.id };
  },
};

await runSeed(scenarios);
