import { createDb, type Executor } from '@gitaudience/db';
import { type GetInstructionsOutput, PROJECT_ONBOARDING_DONE, type ServedLock } from '@gitaudience/shared';
import { EntitlementService } from '../../apps/api/src/projects/entitlement.service.js';
import { makePerson, makeProject, type PersonRow } from '../factories/index.js';
import { FakeAgent, minimalDossier, minimalPayload } from '../fake-agent/agent.js';
import { logIn, type StartOptions, startTestApi, TEST_NOW, TEST_ROOT_EMAIL, type TestApi } from './api.js';
import { DEFAULT_TEST_PROJECT_SLUG, publishV1, resetConfig } from './config.js';
import { SequenceIds } from './ids.js';
import { makeMcpToken } from './mcp.js';
import { createTestDatabase, type TestDatabase } from './postgres/database.js';

/**
 * The context of integration tests working on a project with published config
 * (fiches 14, 15, 17, 18, 19, 20, v17): a database, the api with deterministic
 * ids, the owner logged in, a default completed project (`slug = 'project-1'`),
 * MCP clients (`FakeAgent`), and a worker-role writer for factories.
 */
export interface EnrichmentTest {
  db: TestDatabase;
  api: TestApi;
  ids: SequenceIds;
  owner: string;
  /** Default project slug created by `reset()`. */
  slug: string;
  /** Default project id created by `reset()`. */
  projectId: number;
  /** The worker role, for the factories (the sync writes `people`). */
  writer: Executor;
  /** Connects a fake agent with this token; closed by `reset`. */
  agent(token: string): Promise<FakeAgent>;
  /** A new token of the scope for a project (default project when omitted). */
  token(scope?: 'agent' | 'read', projectId?: number): Promise<string>;
  /** Resets to one default completed project with version 1 published, phase `open`, nobody, no agent. */
  reset(options?: { publish?: boolean; phase?: 'calibration' | 'open' }): Promise<void>;
  /** People `pending` in the audience of the default project. */
  people(count: number, overrides?: (n: number) => Parameters<typeof makePerson>[1]): Promise<PersonRow[]>;
  close(): Promise<void>;
}

export async function startEnrichmentTest(options: Omit<StartOptions, 'ids'> = {}): Promise<EnrichmentTest> {
  const db = await createTestDatabase();
  const ids = new SequenceIds();
  const api = await startTestApi(db, { env: { LOG_LEVEL: 'error' }, ...options, ids });
  const owner = await logIn(api, TEST_ROOT_EMAIL);
  const superuser = db.pool('superuser');
  const writer = createDb(db.pool('worker'));
  const agents: FakeAgent[] = [];
  const state: EnrichmentTest = {
    db,
    api,
    ids,
    owner,
    slug: DEFAULT_TEST_PROJECT_SLUG,
    projectId: 1,
    writer,
    async agent(token) {
      const agent = await FakeAgent.connect(`${api.base}/mcp`, token);
      agents.push(agent);
      return agent;
    },
    token: (scope = 'agent', projectId) => makeMcpToken(db, scope, projectId ?? state.projectId),
    async reset(reset = {}) {
      for (const agent of agents.splice(0)) await agent.close();
      api.clock.reset(TEST_NOW);
      api.app.get(EntitlementService).clearCache();
      await superuser.query('INSERT INTO instance_settings (id) VALUES (true) ON CONFLICT DO NOTHING');
      await superuser.query('TRUNCATE projects, github_repos, stars, enrichments, people RESTART IDENTITY CASCADE');
      const project = await makeProject(writer, {
        slug: DEFAULT_TEST_PROJECT_SLUG,
        repoFullName: 'acme/app',
        mcpServerName: `gitaudience-${DEFAULT_TEST_PROJECT_SLUG}`,
        onboardingStep: PROJECT_ONBOARDING_DONE,
      });
      state.projectId = project.id;
      await resetConfig(superuser, PROJECT_ONBOARDING_DONE, project.id);
      await superuser.query(
        `UPDATE projects SET enrichment_phase = $1, enrichment_opened_at = NULL, calibration_seed = NULL,
           mcp_server_name_revision = 0, mcp_server_name_changed_at = NULL, subagent_tools_checked_at = NULL,
           subagent_mode = NULL, subagent_tools_missing_at = NULL WHERE id = $2`,
        [reset.phase ?? 'open', project.id],
      );
      await superuser.query(`DELETE FROM pgboss.job WHERE name LIKE 'companies.%' OR name LIKE 'enrichment.%'`);
      if (reset.publish !== false) await publishV1(api, owner, superuser, undefined, true, DEFAULT_TEST_PROJECT_SLUG);
    },
    async people(count, overrides = () => ({})) {
      const made: PersonRow[] = [];
      for (let n = 0; n < count; n += 1) {
        made.push(await makePerson(writer, { projectId: state.projectId, ...overrides(n) }, { now: api.clock.now() }));
      }
      return made;
    },
    async close() {
      for (const agent of agents.splice(0)) await agent.close();
      await api.close();
      await db.drop();
    },
  };
  return state;
}

/**
 * One whole lock by the tools of the sub-agents (fiche 14): `get_person`,
 * `save_dossier` with the minimal dossier (or the one given), `get_dossier`,
 * then `save_enrichment` with the minimal payload of its `decider_context`
 * (or the one given).
 */
export async function enrichOne(
  agent: FakeAgent,
  instructions: Pick<GetInstructionsOutput, 'config_version'>,
  lock: ServedLock,
  options: { dossier?: Record<string, unknown>; payload?: unknown } = {},
) {
  const person = await agent.person(lock);
  const deposited = await agent.saveDossier(lock, options.dossier ?? minimalDossier(person));
  if (deposited.isError) throw new Error(`save_dossier failed: ${deposited.text}`);
  const read = await agent.dossier(lock);
  return agent.save(lock, instructions, options.payload ?? minimalPayload(read));
}
