import {
  type Config,
  type ConfigDraft,
  configBounds,
  configDraftSavedViewSchema,
  configStateViewSchema,
  type DraftProfile,
  KEY_MAX,
  PROJECT_ONBOARDING_DONE,
} from '@gitaudience/shared';
import type pg from 'pg';
import type { TestApi } from './api.js';
import { sampleCustomersConfig, sampleCustomersProfiles } from './sample-config.js';

/**
 * Configuration helpers for integration tests (fiches 16 & 21, v17 scoped per
 * project): a valid draft from « Trouver des clients » and initial publication
 * of version 1 on a project.
 */

export const TEST_SUMMARY = 'An automation tool for teams, and a paid offer for companies.';
export const DEFAULT_TEST_PROJECT_SLUG = 'project-1';

/** Reference test configuration in English, with a product description: publishable as it is. */
export function testConfig(): Config {
  const config = sampleCustomersConfig();
  return { ...config, project: { summary: TEST_SUMMARY } };
}

/** Its two reference profiles, as `draft_profiles`. */
export function testDraftProfiles(): DraftProfile[] {
  return sampleCustomersProfiles();
}

/**
 * Brings the configuration back to a clean state: no version, no draft
 * (revision 0), no target profile, `profiles_revision` 0, `onboarding_step`
 * set to `step`, no highlighted report, no enrichment and no
 * `companies.recompute` waiting.
 */
export async function resetConfig(
  superuser: pg.Pool,
  step = PROJECT_ONBOARDING_DONE,
  projectId?: number,
): Promise<void> {
  await superuser.query('TRUNCATE enrichments, people RESTART IDENTITY CASCADE');
  if (projectId === undefined) {
    await superuser.query(
      `UPDATE projects SET config_version = NULL, config_draft = NULL, config_draft_revision = 0,
         profiles_revision = 0, onboarding_step = $1, highlighted_reports = NULL`,
      [step],
    );
    await superuser.query('DELETE FROM target_profiles');
    await superuser.query('DELETE FROM config_versions');
  } else {
    await superuser.query(
      `UPDATE projects SET config_version = NULL, config_draft = NULL, config_draft_revision = 0,
         profiles_revision = 0, onboarding_step = $1, highlighted_reports = NULL WHERE id = $2`,
      [step, projectId],
    );
    await superuser.query('DELETE FROM target_profiles WHERE project_id = $1', [projectId]);
    await superuser.query('DELETE FROM config_versions WHERE project_id = $1', [projectId]);
  }
  await superuser.query(`DELETE FROM pgboss.job WHERE name = 'companies.recompute'`);
}

export async function readState(api: TestApi, cookie: string, slug = DEFAULT_TEST_PROJECT_SLUG) {
  const response = await api.request('GET', `/api/projects/${slug}/config`, { cookie });
  if (response.status !== 200) throw new Error(`GET /api/projects/${slug}/config answered ${response.status}`);
  return configStateViewSchema.parse(await response.json());
}

/** `PUT /api/projects/:slug/config/draft` with the revision read: its new revision. */
export async function putDraft(
  api: TestApi,
  cookie: string,
  draft: ConfigDraft,
  slug = DEFAULT_TEST_PROJECT_SLUG,
): Promise<number> {
  const { draftRevision } = await readState(api, cookie, slug);
  const response = await api.request('PUT', `/api/projects/${slug}/config/draft`, {
    cookie,
    body: { ...draft, draft_revision: draftRevision },
  });
  if (response.status !== 200) {
    throw new Error(`PUT /api/projects/${slug}/config/draft answered ${response.status}: ${await response.text()}`);
  }
  return configDraftSavedViewSchema.parse(await response.json()).draftRevision;
}

/**
 * Publishes version 1 and its profiles for a project (`POST /api/projects/:slug/onboarding/publish`),
 * then marks onboarding done (`onboarding_step = 9`) unless `finish` is false.
 */
export async function publishV1(
  api: TestApi,
  cookie: string,
  superuser: pg.Pool,
  draft: ConfigDraft = { ...testConfig(), draft_profiles: testDraftProfiles() },
  finish = true,
  slug = DEFAULT_TEST_PROJECT_SLUG,
): Promise<void> {
  const { rows: projectRows } = await superuser.query<{ id: number }>('SELECT id FROM projects WHERE slug = $1', [
    slug,
  ]);
  const projectId = projectRows[0]?.id;
  if (projectId === undefined) throw new Error(`publishV1: project ${slug} not found`);
  await superuser.query('UPDATE projects SET onboarding_step = 6 WHERE id = $1', [projectId]);
  const draftRevision = await putDraft(api, cookie, draft, slug);
  const response = await api.request('POST', `/api/projects/${slug}/onboarding/publish`, {
    cookie,
    body: { draft_revision: draftRevision },
  });
  if (response.status !== 201) {
    throw new Error(
      `POST /api/projects/${slug}/onboarding/publish answered ${response.status}: ${await response.text()}`,
    );
  }
  if (finish) {
    await superuser.query('UPDATE projects SET onboarding_step = $1 WHERE id = $2', [
      PROJECT_ONBOARDING_DONE,
      projectId,
    ]);
  }
}

/** The jobs `companies.recompute` in pg-boss (created, retry or active). */
export async function recomputeJobs(superuser: pg.Pool): Promise<number> {
  const { rows } = await superuser.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'companies.recompute'`,
  );
  return rows[0]?.n ?? 0;
}

/**
 * The worst compact draft the schema accepts, as `PUT /api/projects/:slug/config/draft`
 * receives it from the console (`JSON.stringify`, fiche 16).
 */
export function worstCompactDraftInput(draftRevision = 2_147_483_647): Record<string, unknown> {
  const b = configBounds;
  const line = (index: number, length: number) =>
    `${String.fromCodePoint(0x1f600).repeat(length - 1)}${String.fromCodePoint(0x1f300 + index)}`;
  const free = (length: number) => '\u0001'.repeat(length);
  const key = (first: string, index: number) => {
    const tail = `${index}`.padStart(4, '0');
    return `${first}${'z'.repeat(KEY_MAX - 1 - tail.length)}${tail}`;
  };
  const facts = Array.from({ length: b.factsMax }, (_, f) => ({
    key: key('f', f),
    label: line(f, b.labelMax),
    description: free(b.descriptionMax),
    type: 'choice',
    scope: 'company',
    options: Array.from({ length: b.optionsMax }, (_, o) => ({ key: key('o', o), label: line(o, b.labelMax) })),
    ordered: false,
  }));
  const subagent = { model: line(0, b.subagentTextMax), effort: line(1, b.subagentTextMax) };
  return {
    project: { summary: free(b.summaryMax) },
    alternatives: Array.from({ length: b.alternativesMax }, (_, k) => line(k, b.alternativeMax)),
    facts,
    instructions: free(b.instructionsMax),
    subagents: { crawl: subagent, decision: subagent, parallel: b.parallelMax, web_search: false },
    draft_profiles: Array.from({ length: b.profilesMax }, (_, p) => ({
      name: line(p, b.profileNameMax),
      description: free(b.profileDescriptionMax),
      focus: Array.from({ length: b.focusMax }, (_, r) => ({
        fact_key: key('f', r),
        option_key: key('o', p),
      })),
    })),
    draft_revision: draftRevision,
  };
}
