import {
  type AgentClient,
  type AiGoal,
  agentClientSchema,
  applyImport,
  type Config,
  type ConfigDraft,
  type ConfigDraftStore,
  type CurrentProfile,
  configDraftSchema,
  configDraftStoreSchema,
  configPart,
  DEFAULT_AGENT_CLIENT,
  DomainError,
  defaultSubagentsFor,
  FACT_TYPE_CHANGED,
  type FocusRef,
  factTypeChanges,
  focusIssues,
  type HighlightedReport,
  hasPendingParts,
  type ImportData,
  importIntoDraft,
  importIssuesAgainst,
  type JobSink,
  labelForm,
  type MemberLocale,
  ONBOARDING_DONE,
  type PendingParts,
  planProfiles,
  publicationConfigSchema,
  reduceFocus,
  type StoredConfig,
  type StoredConfigDraft,
  sameConfigContent,
  storedConfigDraftSchema,
  type TargetProfileInput,
  targetProfileSchemaFor,
} from '@gitaudience/shared';
import { and, eq, inArray, isNull, max, sql } from 'drizzle-orm';
import type { Executor } from '../client.js';
import { parseHighlightedReports } from '../projects/read.js';
import { configVersions, projects, targetProfiles, targetProfileVersions } from '../schema/index.js';
import {
  listCompareRepoNames,
  listPublishedFacts,
  listTargetProfiles,
  readConfigVersion,
  type TargetProfileRow,
} from './read.js';

/**
 * Writes of ConfigModule (model §2.6, §2.7, fiche 16): `config_versions`;
 * `projects.config_version`, `config_draft`, `config_draft_revision`,
 * `profiles_revision`; `target_profiles` and `target_profile_versions`; and,
 * at a publication only, the removal of the `fact:<key>` keys of the facts
 * absent from the published version in `projects.highlighted_reports` (#111).
 *
 * Every write of the draft, every publication and every write of a target
 * profile is serialized under `SELECT … FROM projects WHERE id = $1 FOR UPDATE`
 * (fiche 16, #107). The jobs derived from a write go to `jobs`, inside the
 * caller's transaction (P10). Every function takes the executor first and `now`
 * as a parameter (model §1.10).
 */

/** The most active target profiles per project (model §2.7). */
export const ACTIVE_PROFILES_MAX = 5;

interface LockedProjectConfig {
  configVersion: number | null;
  draft: unknown;
  revision: number;
  onboardingStep: number;
  highlightedReports: unknown;
  agentClient: string;
  repoFullName: string;
}

/**
 * Locks the project row (`FOR NO KEY UPDATE`) until the end of the
 * transaction and reads its configuration columns; `not_found` when absent.
 * Called again in the same transaction, it reads what the transaction wrote
 * meanwhile (the highlighted reports of a publication, #146, R3).
 */
async function lockProjectConfig(tx: Executor, projectId: number): Promise<LockedProjectConfig> {
  const [row] = await tx
    .select({
      configVersion: projects.configVersion,
      draft: projects.configDraft,
      revision: projects.configDraftRevision,
      onboardingStep: projects.onboardingStep,
      highlightedReports: projects.highlightedReports,
      agentClient: projects.agentClient,
      repoFullName: projects.repoFullName,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for('no key update');
  if (row === undefined) throw new DomainError('not_found');
  return row;
}

/** The published configuration under the lock, or null before the first publication. */
async function publishedConfig(
  tx: Executor,
  projectId: number,
  settings: LockedProjectConfig,
): Promise<StoredConfig | null> {
  if (settings.configVersion === null) return null;
  const version = await readConfigVersion(tx, projectId, settings.configVersion);
  if (version === null)
    throw new Error(`config_versions has no version ${settings.configVersion} for project ${projectId}`);
  return version.config;
}

/** A fact key already published with another type or scope (#106): `validation`, check `fact_type_changed`. */
async function checkFactTypes(
  tx: Executor,
  projectId: number,
  config: { facts: readonly Config['facts'][number][] },
): Promise<void> {
  const keys = factTypeChanges(config, await listPublishedFacts(tx, projectId));
  if (keys.length > 0) throw new DomainError('validation', { check: FACT_TYPE_CHANGED, keys });
}

/**
 * The draft to store: after the first publication, without `draft_profiles`
 * (the published profiles are managed apart, fiche 16), and null when it
 * says the same as the published version (order of the alternatives ignored)
 * and has no pending part of an import (#146).
 */
function draftToStore(draft: ConfigDraftStore, published: StoredConfig | null): ConfigDraftStore | null {
  if (published === null) return draft;
  const { draft_profiles: _profiles, ...kept } = draft;
  return sameConfigContent(published, configPart(kept)) && !hasPendingParts(kept) ? null : kept;
}

/** The stored draft, read as stored; null without one or when it can no longer be read. */
function storedDraftOf(settings: LockedProjectConfig): StoredConfigDraft | null {
  if (settings.draft === null) return null;
  const stored = storedConfigDraftSchema.safeParse(settings.draft);
  return stored.success ? stored.data : null;
}

/** The pending parts of the stored draft (#146): kept by every write of the draft but the import and the cancellation. */
function storedPendingOf(settings: LockedProjectConfig): PendingParts {
  const stored = storedDraftOf(settings);
  if (stored === null) return {};
  const pending: PendingParts = {};
  if (stored.pending_profiles !== undefined) pending.pending_profiles = stored.pending_profiles;
  if (stored.pending_compare_repos !== undefined) pending.pending_compare_repos = stored.pending_compare_repos;
  if (stored.pending_highlighted_reports !== undefined) {
    pending.pending_highlighted_reports = stored.pending_highlighted_reports;
  }
  return pending;
}

/** A draft with its pending parts, checked by the schema the api writes with; `validation` when refused. */
function checkedStore(draft: unknown): ConfigDraftStore {
  const parsed = configDraftStoreSchema.safeParse(draft);
  if (!parsed.success) throw new DomainError('validation');
  return parsed.data;
}

function clientOf(settings: LockedProjectConfig): AgentClient {
  const client = agentClientSchema.safeParse(settings.agentClient);
  return client.success ? client.data : DEFAULT_AGENT_CLIENT;
}

function currentProfileOf(row: TargetProfileRow): CurrentProfile {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    focus: row.focus,
    archived: row.archivedAt !== null,
  };
}

async function storeDraft(tx: Executor, projectId: number, draft: ConfigDraftStore | null): Promise<number> {
  const [row] = await tx
    .update(projects)
    .set({ configDraft: draft, configDraftRevision: sql`${projects.configDraftRevision} + 1` })
    .where(eq(projects.id, projectId))
    .returning({ revision: projects.configDraftRevision });
  if (row === undefined) throw new DomainError('not_found');
  return row.revision;
}

/**
 * The revision of a write of the draft (fiche 16): during onboarding
 * (`onboarding_step < ONBOARDING_DONE`) it is required, without it
 * `validation`; at any time, a revision given that is no longer the current
 * one gets `draft_outdated`. Without a revision after onboarding, last writer
 * wins (autosave of Consignes).
 */
function checkDraftRevision(settings: LockedProjectConfig, draftRevision: number | undefined): void {
  if (draftRevision === undefined) {
    if (settings.onboardingStep >= ONBOARDING_DONE) return;
    throw new DomainError('validation', { check: 'draft_revision' });
  }
  if (draftRevision !== settings.revision) throw new DomainError('draft_outdated');
}

/**
 * Writes the draft of a project under the project lock (fiche 16, #84).
 * Returns the new revision.
 */
export async function saveConfigDraft(
  tx: Executor,
  projectId: number,
  input: { draft: ConfigDraft; draftRevision?: number | undefined },
  _now: Date,
): Promise<number> {
  const draft = configDraftSchema.parse(input.draft);
  const settings = await lockProjectConfig(tx, projectId);
  checkDraftRevision(settings, input.draftRevision);
  await checkFactTypes(tx, projectId, draft);
  const published = await publishedConfig(tx, projectId, settings);
  // The pending parts of an import are never sent by the autosave: kept from the stored draft (#146).
  const store = checkedStore(published === null ? draft : { ...draft, ...storedPendingOf(settings) });
  return storeDraft(tx, projectId, draftToStore(store, published));
}

/** Removes the draft of a project and raises its revision; false when there was none. */
export async function discardConfigDraft(tx: Executor, projectId: number, _now: Date): Promise<boolean> {
  const settings = await lockProjectConfig(tx, projectId);
  if (settings.draft === null) return false;
  await storeDraft(tx, projectId, null);
  return true;
}

/**
 * The import by AI in Consignes (fiche 16, #110, #146), under the project
 * lock, after the first publication only (`validation`, `onboarding_step`
 * before it): a revision that is no longer current gets `draft_outdated`.
 * Each part the JSON gives replaces that of the draft (else of the published
 * version), each part absent is kept; the profiles, the compare repositories
 * and the highlighted reports become pending parts when they change
 * something (`importIntoDraft`). The references of the profiles are checked
 * against the facts of the draft obtained (`details.issues`). Returns the new
 * revision.
 */
export async function importConfigDraft(
  tx: Executor,
  projectId: number,
  input: { data: ImportData; draftRevision: number; locale: MemberLocale },
  _now: Date,
): Promise<number> {
  const settings = await lockProjectConfig(tx, projectId);
  if (settings.configVersion === null) throw new DomainError('validation', { check: 'onboarding_step' });
  if (input.draftRevision !== settings.revision) throw new DomainError('draft_outdated');
  const published = await publishedConfig(tx, projectId, settings);
  if (published === null) throw new DomainError('validation', { check: 'onboarding_step' });
  const profiles = (await listTargetProfiles(tx, projectId)).map(currentProfileOf);
  const highlightedReports = parseHighlightedReports(settings.highlightedReports);
  const draft = importIntoDraft(input.data, {
    published,
    draft: storedDraftOf(settings),
    profiles,
    compareRepos: await listCompareRepoNames(tx, projectId),
    highlightedReports,
    repoFullName: settings.repoFullName,
    agentClient: clientOf(settings),
  });
  const store = checkedStore(draft);
  const issues = importIssuesAgainst(input.data, store.facts, input.locale);
  if (issues.length > 0) throw new DomainError('validation', { issues });
  await checkFactTypes(tx, projectId, store);
  return storeDraft(tx, projectId, draftToStore(store, published));
}

/**
 * Initial AI import during onboarding step 2 (`ConfigService.importDraft`,
 * fiche 16 & 21, #123), in the caller's transaction under the project lock:
 * builds a fresh draft from `data`, `locale` and `goals` (combined
 * `instructions`, `DEFAULT_SUBAGENTS`, `draft_profiles`), refuses once v1 is
 * published, and raises `config_draft_revision`.
 */
export async function importInitialConfigDraft(
  tx: Executor,
  projectId: number,
  input: { data: ImportData; locale: MemberLocale; goals: readonly AiGoal[]; agentClient?: AgentClient | undefined },
  _now: Date,
): Promise<number> {
  const settings = await lockProjectConfig(tx, projectId);
  if (settings.configVersion !== null) throw new DomainError('validation', { check: 'onboarding_step' });
  const draft = applyImport(input.data, null, {
    published: null,
    locale: input.locale,
    goals: input.goals,
    agentClient: input.agentClient,
  });
  const parsed = configDraftSchema.safeParse(draft);
  if (!parsed.success) throw new DomainError('validation');
  return storeDraft(tx, projectId, parsed.data);
}

/**
 * Recalibrates `subagents.crawl` and `subagents.decision` in `projects.config_draft`
 * to the defaults of `client` while preserving `parallel`, `web_search` and all
 * other configuration fields (model §2.6, §4.8, fiche 22, #125).
 * When neither a draft nor a published version exists yet (before onboarding
 * step 2), writes nothing and returns `null`. When a draft after publication
 * matches the published version again, collapses the draft back to `null`.
 */
export async function resetSubagentsForClient(
  tx: Executor,
  projectId: number,
  client: AgentClient,
  _now: Date,
): Promise<number | null> {
  const settings = await lockProjectConfig(tx, projectId);
  const published = await publishedConfig(tx, projectId, settings);
  const storedDraft = settings.draft === null ? null : storedConfigDraftSchema.safeParse(settings.draft);
  const base = storedDraft?.success === true ? storedDraft.data : published;
  if (base === null) return null;
  const updated = {
    ...base,
    subagents: defaultSubagentsFor(client, base.subagents.parallel),
  };
  // The pending parts of an import are kept, checked in form only: a fact they cite may be gone (#146, R2).
  return storeDraft(tx, projectId, draftToStore(checkedStore(updated), published));
}

/** The configuration of a draft as the publication reads it: `validation` when the schema refuses it. */
function publicationConfig(draft: ConfigDraftStore): Config {
  const config = publicationConfigSchema.safeParse(configPart(draft));
  if (!config.success) throw new DomainError('validation');
  return config.data;
}

/** The highlighted reports without the `fact:<key>` keys of the facts absent from `config` (#111); null stays null. */
function highlightedReportsFor(stored: unknown, config: Config): unknown {
  if (!Array.isArray(stored)) return stored;
  const keys = new Set(config.facts.map((fact) => fact.key));
  return stored.filter(
    (report) => typeof report !== 'string' || !report.startsWith('fact:') || keys.has(report.slice(5)),
  );
}

/**
 * The single function that publishes a configuration (fiche 16, #111), for
 * `publishConfigDraft` and `publishInitialConfig`: version v + 1,
 * `projects.config_version` pointing to it, draft removed and its revision
 * raised, and absent `fact:<key>` entries removed from
 * `projects.highlighted_reports`, under the project lock already taken.
 */
async function writePublication(
  tx: Executor,
  projectId: number,
  settings: LockedProjectConfig,
  config: Config,
  publishedBy: number,
  now: Date,
): Promise<number> {
  const [latest] = await tx
    .select({ version: max(configVersions.version) })
    .from(configVersions)
    .where(eq(configVersions.projectId, projectId));
  const version = (latest?.version ?? 0) + 1;
  await tx.insert(configVersions).values({ projectId, version, config, publishedAt: now, publishedBy });
  await tx
    .update(projects)
    .set({
      configVersion: version,
      configDraft: null,
      configDraftRevision: sql`${projects.configDraftRevision} + 1`,
      highlightedReports: highlightedReportsFor(settings.highlightedReports, config),
    })
    .where(eq(projects.id, projectId));
  return version;
}

/** The pending parts the publication of Consignes applies outside `config/write.ts` (#146, R3). */
export interface PendingForPublication {
  compareRepos?: string[];
  highlightedReports?: HighlightedReport[];
}

/** The checks of `POST …/config/publish` (fiche 16): a published version, the current revision, a draft. */
function checkPublication(settings: LockedProjectConfig, draftRevision: number): void {
  if (settings.configVersion === null) throw new DomainError('validation', { check: 'onboarding_step' });
  if (settings.revision !== draftRevision) throw new DomainError('draft_outdated');
  if (settings.draft === null) throw new DomainError('no_draft');
}

/**
 * First step of the publication of Consignes (`ConfigPublicationService`,
 * #146, R3): locks the project row, checks the publication and gives the
 * pending compare repositories and highlighted reports of the draft, which
 * `GithubService` and `ProjectsService` write in the same transaction.
 */
export async function lockDraftForPublication(
  tx: Executor,
  projectId: number,
  draftRevision: number,
): Promise<PendingForPublication> {
  const settings = await lockProjectConfig(tx, projectId);
  checkPublication(settings, draftRevision);
  const store = checkedStore(settings.draft);
  const pending: PendingForPublication = {};
  if (store.pending_compare_repos !== undefined) pending.compareRepos = store.pending_compare_repos;
  if (store.pending_highlighted_reports !== undefined) pending.highlightedReports = store.pending_highlighted_reports;
  return pending;
}

export interface ProfileRef {
  id: number;
  name: string;
}

export interface PublishConfigResult {
  /** The version published now, or the current one when only pending parts were applied. */
  version: number;
  publishedAt: Date;
  /** Whether a version of `config_versions` was written (#146: only when the versioned configuration changes). */
  configPublished: boolean;
  /** The profiles that received a version: reduced, changed, or reactivated and changed. */
  revisedProfiles: { id: number; version: number }[];
  createdProfiles: ProfileRef[];
  archivedProfiles: ProfileRef[];
  reactivatedProfiles: ProfileRef[];
}

interface PendingProfileValues {
  name: string;
  description: string;
  focus: FocusRef[];
}

/**
 * The profiles of the file reduced against the facts published now (#146,
 * R2): `reduceFocus` (fact or option absent, option on a fact without
 * options), then no issue may stay; a profile left without a reference
 * refuses the whole publication (`profile_without_facts`, its id null for a
 * creation).
 */
function reducedPending(
  pending: NonNullable<PendingParts['pending_profiles']>,
  current: readonly CurrentProfile[],
  config: Config,
) {
  const reduced = pending.map((profile) => ({ ...profile, focus: reduceFocus(profile.focus, config.facts) }));
  const plan = planProfiles(reduced, current);
  const emptied = plan.entries.filter((entry) => reduced[entry.index]?.focus.length === 0);
  if (emptied.length > 0) {
    throw new DomainError('profile_without_facts', {
      profiles: emptied.map((entry) => ({ id: entry.profile?.id ?? null, name: reduced[entry.index]?.name ?? '' })),
    });
  }
  if (reduced.some((profile) => focusIssues(profile.focus, config.facts).length > 0)) {
    throw new DomainError('validation', { check: 'focus' });
  }
  return { reduced, plan };
}

async function setArchivedAt(tx: Executor, projectId: number, ids: readonly number[], at: Date | null): Promise<void> {
  if (ids.length === 0) return;
  const sorted = [...new Set(ids)].sort((a, b) => a - b);
  await tx
    .update(targetProfiles)
    .set({ archivedAt: at })
    .where(and(eq(targetProfiles.projectId, projectId), inArray(targetProfiles.id, sorted)));
}

/**
 * Applies the pending profiles of an import (#146, R1): the index of the
 * active names (`target_profiles_active_name_key`) is not deferrable, so the
 * order is: the active profiles absent from the file archived; the active
 * profiles whose name changes withdrawn for the time of the transaction
 * (`archived_at`); the new versions and the reactivations (new
 * `current_name`, `archived_at` null again); the creations.
 */
async function applyPendingProfiles(
  tx: Executor,
  projectId: number,
  rows: readonly TargetProfileRow[],
  pending: { reduced: PendingProfileValues[]; plan: ReturnType<typeof planProfiles> },
  publishedBy: number,
  now: Date,
): Promise<Omit<PublishConfigResult, 'version' | 'publishedAt' | 'configPublished'>> {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const { reduced, plan } = pending;
  const result: Omit<PublishConfigResult, 'version' | 'publishedAt' | 'configPublished'> = {
    revisedProfiles: [],
    createdProfiles: [],
    archivedProfiles: plan.archive.map((profile) => ({ id: profile.id, name: profile.name })),
    reactivatedProfiles: [],
  };
  await setArchivedAt(
    tx,
    projectId,
    plan.archive.map((profile) => profile.id),
    now,
  );
  const renamed = plan.entries.flatMap((entry) =>
    entry.status === 'changed' &&
    entry.profile !== null &&
    labelForm(entry.profile.name) !== labelForm(reduced[entry.index]?.name ?? '')
      ? [entry.profile.id]
      : [],
  );
  await setArchivedAt(tx, projectId, renamed, now);
  for (const entry of plan.entries) {
    const values = reduced[entry.index];
    const row = entry.profile === null ? undefined : byId.get(entry.profile.id);
    if (values === undefined || row === undefined) continue;
    if (entry.changed) {
      const version = await writeProfileVersion(tx, row, values, publishedBy, now);
      result.revisedProfiles.push({ id: row.id, version });
    }
    if (entry.status === 'reactivated') result.reactivatedProfiles.push({ id: row.id, name: values.name });
  }
  await setArchivedAt(tx, projectId, [...renamed, ...plan.reactivate.map((item) => item.profile.id)], null);
  let displayOrder = Math.max(0, ...rows.map((row) => row.displayOrder));
  for (const entry of plan.entries) {
    const values = reduced[entry.index];
    if (entry.status !== 'created' || values === undefined) continue;
    displayOrder += 1;
    const id = await insertProfile(tx, projectId, values, displayOrder, publishedBy, now);
    result.createdProfiles.push({ id, name: values.name });
  }
  return result;
}

/**
 * Publishes the draft of a project (`POST /api/projects/:slug/config/publish`,
 * fiche 16, #146), in the transaction of `ConfigPublicationService`, under the
 * project lock taken again (it reads the highlighted reports written just
 * before, R3). A version N+1 by `writePublication` only when the versioned
 * configuration changes; otherwise the draft is removed and its revision
 * raised, nothing else. With pending profiles, they are reduced, then applied
 * (R1, R2); without them, the active profiles are reduced when the
 * configuration changes. `profiles_revision` + 1 and one
 * `companies.recompute` when a profile is written.
 */
export async function publishConfigDraft(
  tx: Executor,
  jobs: JobSink,
  projectId: number,
  input: { publishedBy: number; draftRevision: number },
  now: Date,
): Promise<PublishConfigResult> {
  const settings = await lockProjectConfig(tx, projectId);
  checkPublication(settings, input.draftRevision);
  const store = checkedStore(settings.draft);
  const config = publicationConfig(store);
  const published = await publishedConfig(tx, projectId, settings);
  const configPublished = published === null || !sameConfigContent(published, config);
  const rows = await listTargetProfiles(tx, projectId);

  const pending =
    store.pending_profiles === undefined
      ? null
      : reducedPending(store.pending_profiles, rows.map(currentProfileOf), config);
  const reduced =
    pending !== null || !configPublished
      ? []
      : rows
          .filter((profile) => profile.archivedAt === null)
          .flatMap((profile) => {
            const focus = reduceFocus(profile.focus, config.facts);
            return focus.length === profile.focus.length ? [] : [{ profile, focus }];
          });
  const emptied = reduced.filter((item) => item.focus.length === 0);
  if (emptied.length > 0) {
    throw new DomainError('profile_without_facts', {
      profiles: emptied.map(({ profile }) => ({ id: profile.id, name: profile.name })),
    });
  }

  let version = settings.configVersion ?? 0;
  if (configPublished) version = await writePublication(tx, projectId, settings, config, input.publishedBy, now);
  else await storeDraft(tx, projectId, null);
  const result: Omit<PublishConfigResult, 'version' | 'publishedAt' | 'configPublished'> =
    pending === null
      ? { revisedProfiles: [], createdProfiles: [], archivedProfiles: [], reactivatedProfiles: [] }
      : await applyPendingProfiles(tx, projectId, rows, pending, input.publishedBy, now);
  for (const { profile, focus } of reduced) {
    const next = await writeProfileVersion(
      tx,
      profile,
      { name: profile.name, description: profile.description, focus },
      input.publishedBy,
      now,
    );
    result.revisedProfiles.push({ id: profile.id, version: next });
  }
  const touched =
    result.revisedProfiles.length +
    result.createdProfiles.length +
    result.archivedProfiles.length +
    result.reactivatedProfiles.length;
  if (touched > 0) {
    await raiseProfilesRevision(tx, projectId);
    await jobs.send('companies.recompute', { project_id: projectId });
  }
  return { version, publishedAt: now, configPublished, ...result };
}

/**
 * The initial publication of onboarding (`ConfigService.publishInitial`,
 * fiche 21, #110), in the caller's transaction, under the project lock: writes
 * version 1 and one profile version 1 per draft profile in `display_order`,
 * through `writePublication`. Sends `companies.recompute { project_id }` when
 * a profile is published.
 */
export async function publishInitialConfig(
  tx: Executor,
  jobs: JobSink,
  projectId: number,
  input: { publishedBy: number; draftRevision: number },
  now: Date,
): Promise<{ version: number; profiles: number[] }> {
  const settings = await lockProjectConfig(tx, projectId);
  if (settings.configVersion !== null) throw new DomainError('validation', { check: 'onboarding_step' });
  if (settings.revision !== input.draftRevision) throw new DomainError('draft_outdated');
  if (settings.draft === null) throw new DomainError('no_draft');
  const draft = configDraftSchema.safeParse(settings.draft);
  if (!draft.success) throw new DomainError('validation');
  const config = publicationConfig(checkedStore(draft.data));
  const profiles = draft.data.draft_profiles ?? [];
  const emptied = profiles.flatMap((profile, index) =>
    profile.focus.length === 0 ? [{ index, name: profile.name }] : [],
  );
  if (emptied.length > 0) throw new DomainError('profile_without_facts', { profiles: emptied });

  const version = await writePublication(tx, projectId, settings, config, input.publishedBy, now);
  const ids: number[] = [];
  for (const [index, profile] of profiles.entries()) {
    ids.push(await insertProfile(tx, projectId, profile, index + 1, input.publishedBy, now));
  }
  if (ids.length > 0) {
    await raiseProfilesRevision(tx, projectId);
    await jobs.send('companies.recompute', { project_id: projectId });
  }
  return { version, profiles: ids };
}

/** The name kept in `current_name`: spaces reduced, so the unique index compares names case and spaces ignored. */
function currentName(name: string): string {
  return name.trim().replace(/\s+/g, ' ');
}

async function insertProfile(
  tx: Executor,
  projectId: number,
  profile: { name: string; description: string; focus: readonly FocusRef[] },
  displayOrder: number,
  publishedBy: number,
  now: Date,
): Promise<number> {
  // The key of the current version is checked at COMMIT (DEFERRABLE): the row and its version 1 are born together.
  const [row] = await tx
    .insert(targetProfiles)
    .values({
      projectId,
      currentVersion: 1,
      currentName: currentName(profile.name),
      displayOrder,
      createdAt: now,
    })
    .returning({ id: targetProfiles.id });
  if (row === undefined) throw new Error('insert into target_profiles returned no row');
  await tx.insert(targetProfileVersions).values({
    profileId: row.id,
    version: 1,
    name: profile.name,
    description: profile.description,
    focus: profile.focus,
    publishedBy,
    publishedAt: now,
  });
  return row.id;
}

/** A new version of a profile, made current, its name copied in `current_name`; returns its number. */
async function writeProfileVersion(
  tx: Executor,
  profile: TargetProfileRow,
  values: { name: string; description: string; focus: readonly FocusRef[] },
  publishedBy: number,
  now: Date,
): Promise<number> {
  const version = profile.version + 1;
  await tx.insert(targetProfileVersions).values({
    profileId: profile.id,
    version,
    name: values.name,
    description: values.description,
    focus: values.focus,
    publishedBy,
    publishedAt: now,
  });
  await tx
    .update(targetProfiles)
    .set({ currentVersion: version, currentName: currentName(values.name) })
    .where(eq(targetProfiles.id, profile.id));
  return version;
}

async function raiseProfilesRevision(tx: Executor, projectId: number): Promise<void> {
  await tx
    .update(projects)
    .set({ profilesRevision: sql`${projects.profilesRevision} + 1` })
    .where(eq(projects.id, projectId));
}

async function checkedProfileInput(
  tx: Executor,
  projectId: number,
  settings: LockedProjectConfig,
  input: TargetProfileInput,
): Promise<TargetProfileInput> {
  const published = await publishedConfig(tx, projectId, settings);
  if (published === null) throw new DomainError('validation', { check: 'no_published_config' });
  const parsed = targetProfileSchemaFor(published).safeParse(input);
  if (!parsed.success) throw new DomainError('validation', { check: 'focus' });
  return parsed.data;
}

function checkNameFree(profiles: readonly TargetProfileRow[], name: string, except: number | null): void {
  const form = labelForm(name);
  const taken = profiles.some(
    (profile) => profile.archivedAt === null && profile.id !== except && labelForm(profile.name) === form,
  );
  if (taken) throw new DomainError('validation', { check: 'profile_name_taken' });
}

function checkRoomForActive(profiles: readonly TargetProfileRow[]): void {
  const active = profiles.filter((profile) => profile.archivedAt === null).length;
  if (active >= ACTIVE_PROFILES_MAX) throw new DomainError('validation', { check: 'active_profiles_max' });
}

function profileOf(profiles: readonly TargetProfileRow[], id: number): TargetProfileRow {
  const profile = profiles.find((item) => item.id === id);
  if (profile === undefined) throw new DomainError('not_found');
  return profile;
}

/** Creates a target profile in a project, under the project lock. */
export async function createTargetProfile(
  tx: Executor,
  jobs: JobSink,
  projectId: number,
  input: { profile: TargetProfileInput; publishedBy: number },
  now: Date,
): Promise<number> {
  const settings = await lockProjectConfig(tx, projectId);
  const values = await checkedProfileInput(tx, projectId, settings, input.profile);
  const profiles = await listTargetProfiles(tx, projectId);
  checkRoomForActive(profiles);
  checkNameFree(profiles, values.name, null);
  const displayOrder = Math.max(0, ...profiles.map((profile) => profile.displayOrder)) + 1;
  const id = await insertProfile(tx, projectId, values, displayOrder, input.publishedBy, now);
  await raiseProfilesRevision(tx, projectId);
  await jobs.send('companies.recompute', { project_id: projectId });
  return id;
}

function sameProfile(profile: TargetProfileRow, values: TargetProfileInput): boolean {
  const focus = (refs: readonly FocusRef[]) =>
    JSON.stringify(refs.map((ref) => [ref.fact_key, ref.option_key ?? null]));
  return (
    profile.name === values.name &&
    profile.description === values.description &&
    focus(profile.focus) === focus(values.focus)
  );
}

/** Edits a target profile of a project, under the project lock. Returns whether a new version was written. */
export async function updateTargetProfile(
  tx: Executor,
  jobs: JobSink,
  projectId: number,
  input: { id: number; profile: TargetProfileInput; publishedBy: number },
  now: Date,
): Promise<boolean> {
  const settings = await lockProjectConfig(tx, projectId);
  const profiles = await listTargetProfiles(tx, projectId);
  const profile = profileOf(profiles, input.id);
  const values = await checkedProfileInput(tx, projectId, settings, input.profile);
  if (sameProfile(profile, values)) return false;
  if (profile.archivedAt === null) checkNameFree(profiles, values.name, profile.id);
  await writeProfileVersion(tx, profile, values, input.publishedBy, now);
  await raiseProfilesRevision(tx, projectId);
  await jobs.send('companies.recompute', { project_id: projectId });
  return true;
}

/** Archives a target profile of a project, under the project lock. */
export async function archiveTargetProfile(
  tx: Executor,
  jobs: JobSink,
  projectId: number,
  id: number,
  now: Date,
): Promise<boolean> {
  await lockProjectConfig(tx, projectId);
  const profile = profileOf(await listTargetProfiles(tx, projectId), id);
  if (profile.archivedAt !== null) return false;
  await tx
    .update(targetProfiles)
    .set({ archivedAt: now })
    .where(and(eq(targetProfiles.projectId, projectId), eq(targetProfiles.id, id), isNull(targetProfiles.archivedAt)));
  await raiseProfilesRevision(tx, projectId);
  await jobs.send('companies.recompute', { project_id: projectId });
  return true;
}

/** Reactivates an archived target profile of a project, under the project lock. */
export async function reactivateTargetProfile(
  tx: Executor,
  jobs: JobSink,
  projectId: number,
  id: number,
  _now: Date,
): Promise<boolean> {
  const settings = await lockProjectConfig(tx, projectId);
  const profiles = await listTargetProfiles(tx, projectId);
  const profile = profileOf(profiles, id);
  if (profile.archivedAt === null) return false;
  checkRoomForActive(profiles);
  checkNameFree(profiles, profile.name, profile.id);
  const published = await publishedConfig(tx, projectId, settings);
  const kept = reduceFocus(profile.focus, published?.facts ?? []);
  if (kept.length !== profile.focus.length) {
    const missing = profile.focus.filter((ref) => !kept.includes(ref));
    throw new DomainError('profile_focus_outdated', { missing });
  }
  await tx
    .update(targetProfiles)
    .set({ archivedAt: null })
    .where(and(eq(targetProfiles.projectId, projectId), eq(targetProfiles.id, id)));
  await raiseProfilesRevision(tx, projectId);
  await jobs.send('companies.recompute', { project_id: projectId });
  return true;
}
