import {
  type AgentClient,
  agentClientSchema,
  type ConfigExport,
  configExportSchema,
  DEFAULT_AGENT_CLIENT,
  type PublishedFact,
  publishedFactSchema,
  type StoredConfig,
  type StoredConfigDraft,
  storedConfigDraftSchema,
  storedConfigSchema,
  storedConfigSchemaFor,
  storedFocusRefSchema,
} from '@gitaudience/shared';
import { and, asc, desc, eq, isNotNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Executor } from '../client.js';
import { parseHighlightedReports } from '../projects/read.js';
import {
  compareRepos,
  configVersions,
  enrichments,
  members,
  people,
  projects,
  targetProfiles,
  targetProfileVersions,
} from '../schema/index.js';

/**
 * Reads of ConfigModule (fiche 16, model §2.1, §2.7, §4.8): the published
 * configuration of a project, its versions, the draft and its revision, the
 * keys of the facts ever published, and the target profiles with their current
 * version. Readable by every module (model §2.6).
 */

/** The configuration columns of `projects` (defaults when the row is missing). */
export interface ConfigSettingsRow {
  /** The published version, null before the first publication. */
  configVersion: number | null;
  /** The draft as stored (JSON, null without one). */
  draft: unknown;
  draftRevision: number;
  profilesRevision: number;
}

export async function readConfigSettings(db: Executor, projectId: number): Promise<ConfigSettingsRow> {
  const [row] = await db
    .select({
      configVersion: projects.configVersion,
      draft: projects.configDraft,
      draftRevision: projects.configDraftRevision,
      profilesRevision: projects.profilesRevision,
    })
    .from(projects)
    .where(eq(projects.id, projectId));
  return row ?? { configVersion: null, draft: null, draftRevision: 0, profilesRevision: 0 };
}

/**
 * The published version read under `projects FOR SHARE`: a publication or a
 * write of a target profile (both under `FOR UPDATE` of the project row) waits
 * for the end of the reader, and the reader for theirs; what the reader reads
 * next (configuration, profiles) is stable until its commit. Taken after the
 * rows of the people (model §2.3). Null before the first publication, or when
 * the project does not exist.
 */
export async function shareConfigVersion(db: Executor, projectId: number): Promise<number | null> {
  const [row] = await db
    .select({ configVersion: projects.configVersion })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for('share');
  return row?.configVersion ?? null;
}

/** A stored version or draft, read with the stored schema (model §4.8): a tighter schema never prevents reading it. */
export function parseStoredConfig(value: unknown): StoredConfig {
  return storedConfigSchema.parse(value);
}

export function parseStoredDraft(value: unknown): StoredConfigDraft | null {
  return value === null || value === undefined ? null : storedConfigDraftSchema.parse(value);
}

/** The member who published, as the screens show it. */
export interface MemberRef {
  id: number;
  email: string;
}

export interface ConfigVersionSummary {
  version: number;
  publishedAt: Date;
  publishedBy: MemberRef;
}

export interface ConfigVersionRow extends ConfigVersionSummary {
  config: StoredConfig;
}

/** The published versions of a project, the latest first (panel « Versions précédentes »). */
export async function listConfigVersions(db: Executor, projectId: number): Promise<ConfigVersionSummary[]> {
  const rows = await db
    .select({
      version: configVersions.version,
      publishedAt: configVersions.publishedAt,
      memberId: members.id,
      email: members.email,
    })
    .from(configVersions)
    .innerJoin(members, eq(members.id, configVersions.publishedBy))
    .where(eq(configVersions.projectId, projectId))
    .orderBy(desc(configVersions.version));
  return rows.map((row) => ({
    version: row.version,
    publishedAt: row.publishedAt,
    publishedBy: { id: row.memberId, email: row.email },
  }));
}

/** One published version of a project and its configuration, or null. */
export async function readConfigVersion(
  db: Executor,
  projectId: number,
  version: number,
): Promise<ConfigVersionRow | null> {
  const [row] = await db
    .select({
      version: configVersions.version,
      config: configVersions.config,
      publishedAt: configVersions.publishedAt,
      memberId: members.id,
      email: members.email,
    })
    .from(configVersions)
    .innerJoin(members, eq(members.id, configVersions.publishedBy))
    .where(and(eq(configVersions.projectId, projectId), eq(configVersions.version, version)));
  if (row === undefined) return null;
  return {
    version: row.version,
    config: parseStoredConfig(row.config),
    publishedAt: row.publishedAt,
    publishedBy: { id: row.memberId, email: row.email },
  };
}

/** The published configuration of a project (`projects.config_version`), or null before the first publication. */
export async function readPublishedConfig(db: Executor, projectId: number): Promise<ConfigVersionRow | null> {
  const { configVersion } = await readConfigSettings(db, projectId);
  return configVersion === null ? null : readConfigVersion(db, projectId, configVersion);
}

/**
 * The keys of the facts of every published version of a project, removed since
 * included, with their type and scope (fiche 16, #106): one entry per key,
 * sorted by key. One query over `config_versions`; `[]` before the first publication.
 */
export async function listPublishedFacts(db: Executor, projectId: number): Promise<PublishedFact[]> {
  const result = await db.execute<{ key: string; type: string; scope: string }>(sql`
    SELECT DISTINCT ON (fact->>'key' COLLATE "C") fact->>'key' AS key, fact->>'type' AS type, fact->>'scope' AS scope
    FROM ${configVersions}, jsonb_array_elements(${configVersions.config}->'facts') AS fact
    WHERE ${configVersions.projectId} = ${projectId}
    ORDER BY fact->>'key' COLLATE "C", ${configVersions.version} DESC
  `);
  return z.array(publishedFactSchema).parse(result.rows);
}

/** A fact removed since: its key and the label of the last published version holding it (fiche 16). */
export interface RemovedFact {
  key: string;
  label: string;
}

/** An option of a `choice` or a `multi` removed since, under its fact, with its last published label (fiche 16). */
export interface RemovedOption {
  factKey: string;
  key: string;
  label: string;
}

/**
 * The facts and the options of the published versions of a project that the
 * published version `published` no longer holds (fiche 16), each with the
 * label of the latest version holding it (model §6), in binary order.
 */
export async function listRemovedFactsAndOptions(
  db: Executor,
  projectId: number,
  published: number,
): Promise<{ facts: RemovedFact[]; options: RemovedOption[] }> {
  const facts = await db.execute<{ key: string; label: string }>(sql`
    SELECT DISTINCT ON (f.fact->>'key' COLLATE "C") f.fact->>'key' AS key, f.fact->>'label' AS label
    FROM ${configVersions} AS v, jsonb_array_elements(v.config->'facts') AS f(fact)
    WHERE v.project_id = ${projectId}
      AND NOT EXISTS (
        SELECT 1 FROM ${configVersions} AS p, jsonb_array_elements(p.config->'facts') AS q(fact)
        WHERE p.project_id = ${projectId} AND p.version = ${published} AND q.fact->>'key' = f.fact->>'key')
    ORDER BY f.fact->>'key' COLLATE "C", v.version DESC`);
  const options = await db.execute<{ fact_key: string; key: string; label: string }>(sql`
    SELECT DISTINCT ON (x.fact_key COLLATE "C", x.key COLLATE "C") x.fact_key, x.key, x.label
    FROM (
      SELECT f.fact->>'key' AS fact_key, o.option->>'key' AS key, o.option->>'label' AS label, v.version
      FROM ${configVersions} AS v, jsonb_array_elements(v.config->'facts') AS f(fact),
           jsonb_array_elements(coalesce(f.fact->'options', '[]'::jsonb)) AS o(option)
      WHERE v.project_id = ${projectId} AND f.fact->>'type' IN ('choice', 'multi')) AS x
    WHERE NOT EXISTS (
      SELECT 1 FROM ${configVersions} AS p, jsonb_array_elements(p.config->'facts') AS q(fact),
           jsonb_array_elements(coalesce(q.fact->'options', '[]'::jsonb)) AS r(option)
      WHERE p.project_id = ${projectId} AND p.version = ${published}
        AND q.fact->>'key' = x.fact_key AND r.option->>'key' = x.key)
    ORDER BY x.fact_key COLLATE "C", x.key COLLATE "C", x.version DESC`);
  return {
    facts: facts.rows.map((row) => ({ key: row.key, label: row.label })),
    options: options.rows.map((row) => ({ factKey: row.fact_key, key: row.key, label: row.label })),
  };
}

/** A target profile with its current version (model §2.7, fiche 16). */
export interface TargetProfileRow {
  id: number;
  version: number;
  name: string;
  description: string;
  focus: { fact_key: string; option_key?: string | undefined }[];
  displayOrder: number;
  archivedAt: Date | null;
  publishedAt: Date;
  /** Null once the member who published is deleted. */
  publishedBy: MemberRef | null;
}

const focusSchema = z.array(storedFocusRefSchema);

function profileQuery(db: Executor) {
  return db
    .select({
      id: targetProfiles.id,
      version: targetProfileVersions.version,
      name: targetProfileVersions.name,
      description: targetProfileVersions.description,
      focus: targetProfileVersions.focus,
      displayOrder: targetProfiles.displayOrder,
      archivedAt: targetProfiles.archivedAt,
      publishedAt: targetProfileVersions.publishedAt,
      memberId: members.id,
      email: members.email,
    })
    .from(targetProfiles)
    .innerJoin(
      targetProfileVersions,
      and(
        eq(targetProfileVersions.profileId, targetProfiles.id),
        eq(targetProfileVersions.version, targetProfiles.currentVersion),
      ),
    )
    .leftJoin(members, eq(members.id, targetProfileVersions.publishedBy));
}

type ProfileQueryRow = Awaited<ReturnType<ReturnType<typeof profileQuery>['execute']>>[number];

function toProfileRow(row: ProfileQueryRow): TargetProfileRow {
  return {
    id: row.id,
    version: row.version,
    name: row.name,
    description: row.description,
    focus: focusSchema.parse(row.focus),
    displayOrder: row.displayOrder,
    archivedAt: row.archivedAt,
    publishedAt: row.publishedAt,
    publishedBy: row.memberId === null || row.email === null ? null : { id: row.memberId, email: row.email },
  };
}

/** The target profiles of a project, active then archived, each group in creation order (`display_order`). */
export async function listTargetProfiles(db: Executor, projectId: number): Promise<TargetProfileRow[]> {
  const rows = await profileQuery(db)
    .where(eq(targetProfiles.projectId, projectId))
    .orderBy(sql`${targetProfiles.archivedAt} IS NOT NULL`, asc(targetProfiles.displayOrder), asc(targetProfiles.id));
  return rows.map(toProfileRow);
}

/** One target profile of a project with its current version, or null. */
export async function readTargetProfile(db: Executor, projectId: number, id: number): Promise<TargetProfileRow | null> {
  const [row] = await profileQuery(db).where(and(eq(targetProfiles.projectId, projectId), eq(targetProfiles.id, id)));
  return row === undefined ? null : toProfileRow(row);
}

/**
 * The current enrichments of a project made with a version earlier than
 * `version` (fiche 16, `enrichmentsBefore`): people whose current enrichment
 * was written under an older configuration.
 */
export async function countEnrichmentsBefore(db: Executor, projectId: number, version: number): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(people)
    .innerJoin(enrichments, eq(enrichments.id, people.currentEnrichmentId))
    .where(
      and(
        eq(people.projectId, projectId),
        isNotNull(people.currentEnrichmentId),
        lt(enrichments.configVersion, version),
      ),
    );
  return row?.count ?? 0;
}

/** The `full_name` of the compare repositories of a project, by id (#146: the state the pending parts are compared with). */
export async function listCompareRepoNames(db: Executor, projectId: number): Promise<string[]> {
  const rows = await db
    .select({ fullName: compareRepos.fullName })
    .from(compareRepos)
    .where(eq(compareRepos.projectId, projectId))
    .orderBy(asc(compareRepos.id));
  return rows.map((row) => row.fullName);
}

/** `projects.highlighted_reports` as read by the screens (null kept, retired cards dropped), and the client of the project (#146). */
export async function readProjectConfigParts(
  db: Executor,
  projectId: number,
): Promise<{ highlightedReports: string[] | null; agentClient: AgentClient; repoFullName: string }> {
  const [row] = await db
    .select({
      highlightedReports: projects.highlightedReports,
      agentClient: projects.agentClient,
      repoFullName: projects.repoFullName,
    })
    .from(projects)
    .where(eq(projects.id, projectId));
  const client = agentClientSchema.safeParse(row?.agentClient);
  return {
    highlightedReports: parseHighlightedReports(row?.highlightedReports ?? null),
    agentClient: client.success ? client.data : DEFAULT_AGENT_CLIENT,
    repoFullName: row?.repoFullName ?? '',
  };
}

/** Everything `GET /api/projects/:slug/config` gives (fiche 16), read in one snapshot. */
export interface ConfigStateRows {
  settings: ConfigSettingsRow;
  published: ConfigVersionRow | null;
  versions: ConfigVersionSummary[];
  publishedFacts: PublishedFact[];
  removedFacts: RemovedFact[];
  removedOptions: RemovedOption[];
  profiles: TargetProfileRow[];
  compareRepos: string[];
  highlightedReports: string[] | null;
}

/**
 * The configuration, its versions, the keys published, the target profiles
 * and `profiles_revision` of a project, read in one `REPEATABLE READ`
 * read-only transaction.
 */
export async function readConfigState(db: Executor, projectId: number): Promise<ConfigStateRows> {
  return db.transaction(
    async (tx) => {
      const settings = await readConfigSettings(tx, projectId);
      const published =
        settings.configVersion === null ? null : await readConfigVersion(tx, projectId, settings.configVersion);
      const versions = await listConfigVersions(tx, projectId);
      const publishedFacts = await listPublishedFacts(tx, projectId);
      const removed =
        settings.configVersion === null
          ? { facts: [], options: [] }
          : await listRemovedFactsAndOptions(tx, projectId, settings.configVersion);
      const profiles = await listTargetProfiles(tx, projectId);
      const compare = await listCompareRepoNames(tx, projectId);
      const parts = await readProjectConfigParts(tx, projectId);
      return {
        settings,
        published,
        versions,
        publishedFacts,
        removedFacts: removed.facts,
        removedOptions: removed.options,
        profiles,
        compareRepos: compare,
        highlightedReports: parts.highlightedReports,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

/**
 * « Download the config » (`GET /api/projects/:slug/config/export`, fiche 16,
 * #146), read in one `REPEATABLE READ` read-only transaction: the published
 * version (a retired light model brought back to the default of its role for
 * the client of the project, R4), the active profiles at their current version
 * in `display_order` with their id, the compare repositories by id, the
 * highlighted reports (null as `[]`) and the client. Null before the first
 * publication. Never a member, a date, a token nor `mcp_server_name`.
 */
export async function readConfigExport(db: Executor, projectId: number): Promise<ConfigExport | null> {
  return db.transaction(
    async (tx) => {
      const { configVersion } = await readConfigSettings(tx, projectId);
      if (configVersion === null) return null;
      const [version] = await tx
        .select({ config: configVersions.config })
        .from(configVersions)
        .where(and(eq(configVersions.projectId, projectId), eq(configVersions.version, configVersion)));
      if (version === undefined) return null;
      const parts = await readProjectConfigParts(tx, projectId);
      const config = storedConfigSchemaFor(parts.agentClient).parse(version.config);
      const profiles = (await listTargetProfiles(tx, projectId)).filter((profile) => profile.archivedAt === null);
      return configExportSchema.parse({
        project: { summary: config.project.summary },
        alternatives: [...config.alternatives],
        facts: config.facts,
        instructions: config.instructions,
        agent_client: parts.agentClient,
        subagents: config.subagents,
        profiles: profiles.map((profile) => ({
          id: profile.id,
          name: profile.name,
          description: profile.description,
          focus: profile.focus.map((ref) =>
            ref.option_key === undefined
              ? { fact_key: ref.fact_key }
              : { fact_key: ref.fact_key, option_key: ref.option_key },
          ),
        })),
        compare_repos: await listCompareRepoNames(tx, projectId),
        highlighted_reports: parts.highlightedReports ?? [],
      });
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
