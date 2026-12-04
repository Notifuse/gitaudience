import { schema } from '@gitaudience/db';
import { raiseAlert } from '@gitaudience/db/alerts/write';
import { recomputeCompanies } from '@gitaudience/db/companies/write';
import { companyNameKey } from '@gitaudience/shared';
import { eq } from 'drizzle-orm';
import {
  ensureDefaultProjectId,
  makeGithubApp,
  makePayload,
  makePersonEmail,
  makePersonInState,
  makeStar,
  makeSyncRun,
} from '../factories/index.js';
import { RecordingJobSink } from '../support/jobs.js';
import { draft, enrich, NOW, next, person, runSeed, type Scenario, TAG, token } from './seed-kit.js';

/**
 * The data of the journeys of the dashboard (fiche 18, console v16 lot 3),
 * written by the factories and the planned writes (`seed-kit.ts`), never by
 * SQL. `draft-new-fact` prints the configuration « Trouver des clients »
 * with one fact more, never searched for anyone (T18.19).
 */

const scenarios: Record<string, Scenario> = {
  /** T18.19: one open alert of each of the six kinds (`raiseAlert`, as the sync and the jobs of GitHub raise them). */
  alerts: async (db) => {
    const jobs = new RecordingJobSink();
    const projectId = await ensureDefaultProjectId(db);
    const [proj] = await db
      .select({ ownerId: schema.projects.repoOwnerGithubId, ownerLogin: schema.projects.repoOwnerLogin })
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId))
      .limit(1);
    if (proj === undefined) throw new Error('default project missing');
    const existingApp = await db
      .select({ id: schema.githubApps.id })
      .from(schema.githubApps)
      .where(eq(schema.githubApps.ownerGithubId, proj.ownerId))
      .limit(1);
    const app =
      existingApp[0] ??
      (await makeGithubApp(db, { ownerGithubId: proj.ownerId, ownerLogin: proj.ownerLogin, appId: next() }));
    const repo = `acme/alerts-${TAG}`;
    const account = `acme-${TAG}`;
    await raiseAlert(
      db,
      jobs,
      { scope: { projectId }, kind: 'sync_incomplete', key: repo, detail: { full_name: repo, read: 41, expected: 44 } },
      NOW,
    );
    await raiseAlert(
      db,
      jobs,
      { scope: { projectId }, kind: 'repo_inaccessible', key: `${repo}-gone`, detail: { full_name: `${repo}-gone` } },
      NOW,
    );
    await raiseAlert(
      db,
      jobs,
      { scope: { githubAppId: app.id }, kind: 'installation_not_selected', key: account, detail: { account } },
      NOW,
    );
    await raiseAlert(
      db,
      jobs,
      { scope: { githubAppId: app.id }, kind: 'installation_suspended', key: account, detail: { account } },
      NOW,
    );
    await raiseAlert(
      db,
      jobs,
      { scope: { githubAppId: app.id }, kind: 'manifest_failed', key: `manifest-${TAG}` },
      NOW,
    );
    await raiseAlert(
      db,
      jobs,
      {
        scope: { projectId },
        kind: 'repo_lookup_failed',
        key: `${repo}-missing`,
        detail: { full_name: `${repo}-missing` },
      },
      NOW,
    );
    return { repo };
  },
  /** T18.19: a person enriched and a person in error (E5), counted by the KPI « Enrichis ». */
  'enriched-and-error': async (db) => {
    const tokenId = await token(db);
    const done = await person(db, 'db-done', { name: `Dana Done ${TAG}` });
    await enrich(db, tokenId, done.id);
    const failed = await makePersonInState(
      db,
      'error',
      { githubId: next(), login: `db-error-${TAG}`, name: `Errol Error ${TAG}` },
      { now: NOW },
    );
    return { done: done.id, error: failed.id };
  },
  /**
   * E21 (revue du lot 3): a person of the audience whose address is written in the name of its employer, enriched,
   * its company computed: the dashboard (« Derniers stargazers ») and Entreprises show the address until it is removed.
   */
  'address-employer': async (db) => {
    const tokenId = await token(db);
    const email = `erin-${TAG}@initech.example`;
    const one = await person(db, 'e21-erin', { name: `Erin Address ${TAG}` });
    await makePersonEmail(db, { projectId: one.projectId, personId: one.id, emailNorm: email, fromGithub: true });
    await enrich(db, tokenId, one.id, {
      payload: makePayload({
        employer: { name: `Initech ${TAG} ${email}`, domain: `initech-${TAG}.example`, source: 's1' },
      }),
    });
    await db.transaction((tx) => recomputeCompanies(tx, one.projectId, NOW));
    return { id: one.id, email, name: `Erin Address ${TAG}`, tag: TAG };
  },
  /**
   * T18.18: the sync of « Mise en route » done (fiche 18): the active project's
   * `own_repo` and `starred_new` passes closed `complete`.
   */
  'sync-done': async (db) => {
    const projectId = await ensureDefaultProjectId(db);
    await makeSyncRun(db, {
      projectId,
      kind: 'own_repo',
      status: 'complete',
      startedAt: NOW,
      finishedAt: NOW,
    });
    await makeSyncRun(db, {
      projectId,
      kind: 'starred_new',
      status: 'complete',
      startedAt: NOW,
      finishedAt: NOW,
    });
    return { repo: projectId };
  },
  /** T18.18: people of the audience who declare a company on GitHub (`people.company_key`), none enriched. */
  'declared-companies': async (db) => {
    const companies = [`Initech ${TAG}`, `Initech ${TAG} Inc`, `Globex ${TAG}`];
    for (const [index, company] of companies.entries()) {
      const created = await person(db, `d1-${index}`, {
        name: `Day One ${index} ${TAG}`,
        company,
        companyKey: companyNameKey(company),
      });
      await makeStar(db, { projectId: created.projectId, personId: created.id, starredAt: NOW });
    }
    return { people: companies.length };
  },
};

if (process.argv[2] === 'draft-new-fact') {
  const config = draft('draft-full');
  const talks = {
    key: 'talks',
    label: 'Blog or talks',
    description: 'The person writes a blog or gives talks.',
    type: 'bool',
    scope: 'person',
  };
  process.stdout.write(`${JSON.stringify({ ...config, facts: [...config.facts, talks] })}\n`);
} else {
  await runSeed(scenarios);
}
