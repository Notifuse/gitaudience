import type { Executor } from '@gitaudience/db';
import { readCompanyRecomputation, readCompanyRows } from '@gitaudience/db/companies/read';
import { listTargetProfiles, readConfigVersion, readPublishedConfig } from '@gitaudience/db/config/read';
import {
  readCrossProjectMismatches,
  readDurableCounterChecks,
  readEmailRemovals,
  readEnrichmentChecks,
  readEnrichmentsOf,
  readFixtureActiveStars,
  readFixtureExclusions,
  readFixturePeople,
  readOrphanLockDossiers,
  readProjectRepoMismatches,
  readSeedGuard,
  readStoredProfileScores,
} from '@gitaudience/db/fixtures/read';
import {
  type PersonStateRow,
  readLastCompareStarChecks,
  readPersonEmails,
  readPersonStates,
  readProjectionEnrichments,
  readPublishedFacts,
  readStoredFactValues,
} from '@gitaudience/db/lifecycle/read';
import { readProjects } from '@gitaudience/db/projects/read';
import {
  readClosedStarredPassFacts,
  readOwnRepoPassFacts,
  readPeopleWithOwnStar,
  readRepoCountsState,
} from '@gitaudience/db/sync/read';
import {
  countIsComplete,
  dossierEmails,
  enrichStates,
  type FixtureSample,
  focusIssues,
  labelForm,
  overridesSchema,
  type ProfileLeads,
  type ProjectionFact,
  profileLeadsOf,
  projectPerson,
  type ReviewFact,
  readOwnRepoRunDetail,
  reviewPayload,
  type StoredCrawlDossier,
  storedCrawlDossierSchema,
  storedPayloadSchema,
  suspectOf,
} from '@gitaudience/shared';
import { projectFixtureStars } from './star-projection.js';
import type { World } from './world/types.js';
import { launchOf, personOfGithubId } from './writer/enrichment.js';

/**
 * `checkInvariants` (v17, fiche 23, T23.25): the checker of a generated or
 * live database through the `read.ts` files of `packages/db`.
 *
 * Covers:
 * - zero `github_apps` rows when `instance_settings.fixture` is set;
 * - `projects` ↔ `github_repos` coherence and zero cross-project `project_id`
 *   references across every intra-project table;
 * - per-person `person_facts` alignment, `in_audience` vs active stars,
 *   `suspect_auto`, `pending_reason`, `skip_reason`;
 * - durable 500-limit counter coherence (#118): `people.enrichment_counted`,
 *   `people.processed`, `person_facts.shown`, `excluded_people.counted` &
 *   `window_starred_at`;
 * - `person_emails`, `person_facts.last_compare_starred_at`, `projectPerson`
 *   projections (`facts`, `employer_key`, `company_facts_pending`,
 *   `person_fact_values`, `person_profile_scores`);
 * - enrichments & locks (`crawl_dossier`, snapshot, token, `reviewPayload`,
 *   orphan `lock_dossiers`);
 * - target profiles per project; `companies` full recomputation per project;
 * - `own_repo` passes, exact stars & exclusions per project, starred passes,
 *   and `audience_repo_counts` refresh state.
 */

export type InvariantContext =
  | { kind: 'generated'; world: World; throughStep?: number; deferRepoCountsRefresh?: boolean }
  | { kind: 'database'; sample?: FixtureSample | null; deferRepoCountsRefresh?: boolean };

export const INVARIANT_SLICE = 1000;

export class InvariantsError extends Error {
  readonly violations: readonly string[];

  constructor(violations: readonly string[]) {
    const shown = violations.slice(0, 20).join('\n- ');
    const more = violations.length > 20 ? `\n… and ${violations.length - 20} more` : '';
    super(`checkInvariants: ${violations.length} gap(s)\n- ${shown}${more}`);
    this.name = 'InvariantsError';
    this.violations = violations;
  }
}

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

function checkPerson(row: PersonStateRow, out: string[]): void {
  const { person, facts } = row;
  const who = `person ${person.id} (${person.login})`;
  const state = enrichStates.find((candidate) => candidate === person.enrichState);
  if (state === undefined) {
    out.push(`${who}: unknown enrich_state ${person.enrichState}`);
    return;
  }
  if ((state === 'pending') !== (person.pendingReason !== null)) {
    out.push(`${who}: pending_reason ${person.pendingReason} with the state ${state}`);
  }
  if ((state === 'skipped') !== (person.skipReason !== null)) {
    out.push(`${who}: skip_reason ${person.skipReason} with the state ${state}`);
  }
  if (facts === null) {
    out.push(`${who}: no person_facts row`);
    return;
  }
  const expected = {
    inAudience: person.inAudience,
    suspectEffective: person.suspectEffective,
    gone: person.goneAt !== null,
    firstStarredAt: iso(person.firstStarredAt),
    countryCode: person.countryCode,
    enrichState: state,
  };
  const stored = {
    inAudience: facts.inAudience,
    suspectEffective: facts.suspectEffective,
    gone: facts.gone,
    firstStarredAt: iso(facts.firstStarredAt),
    countryCode: facts.countryCode,
    enrichState: facts.enrichState,
  };
  for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
    if (stored[key] !== expected[key]) {
      out.push(`${who}: person_facts.${key} is ${String(stored[key])}, people gives ${String(expected[key])}`);
    }
  }
}

/** Every gap of the invariants (an empty list when the base is coherent); people read by slices of `slice`. */
export async function findInvariantViolations(
  db: Executor,
  context: InvariantContext,
  slice: number = INVARIANT_SLICE,
): Promise<string[]> {
  const projectRows = await readProjects(db);
  const projectIds = projectRows.map((row) => row.id);
  const slugByProjectId = new Map(projectRows.map((row) => [row.id, row.slug]));
  const projectIdBySlug = new Map(projectRows.map((row) => [row.slug, row.id]));

  const violations: string[] = [
    ...(await fixtureAppViolations(db, context)),
    ...(await projectIsolationViolations(db)),
    ...(await passViolations(db, context, slugByProjectId, projectIdBySlug)),
    ...(await starredPassViolations(db, context.deferRepoCountsRefresh === true)),
    ...(await profileViolations(db, projectIds)),
    ...(await companyViolations(db, projectIds)),
    ...(await enrichmentViolations(db, slice, context.kind === 'generated' ? context.world : null)),
    ...(await lockDossierViolations(db)),
  ];

  for (const projectId of projectIds) {
    const publishedFacts = await readPublishedFacts(db, projectId);
    let after = 0;
    for (;;) {
      const rows = await readPersonStates(db, after, slice, projectId);
      if (rows.length === 0) break;
      for (const row of rows) checkPerson(row, violations);

      const ids = rows.map((row) => row.person.id);
      const starred = await readPeopleWithOwnStar(db, projectId, ids);
      for (const row of rows) {
        const { person } = row;
        if (person.inAudience !== starred.has(person.id)) {
          out(
            violations,
            row,
            `in_audience is ${person.inAudience} with ${starred.has(person.id) ? 'an' : 'no'} active star`,
          );
        }
        const rule = suspectOf(person).suspect;
        if (person.suspectAuto !== rule)
          out(violations, row, `suspect_auto is ${person.suspectAuto}, the rule gives ${rule}`);
      }

      for (const counter of await readDurableCounterChecks(db, projectId, ids)) {
        const who = `project ${projectId} person ${counter.personId} (${counter.login})`;
        if (counter.enrichmentCounted !== counter.expectedEnrichmentCounted) {
          violations.push(
            `${who}: people: enrichment_counted is ${counter.enrichmentCounted}, expected ${counter.expectedEnrichmentCounted}`,
          );
        }
        if (counter.processed !== counter.expectedProcessed) {
          violations.push(`${who}: people: processed is ${counter.processed}, expected ${counter.expectedProcessed}`);
        }
        if (counter.hasFacts && counter.shown !== counter.expectedShown) {
          violations.push(`${who}: person_facts: shown is ${counter.shown}, expected ${counter.expectedShown}`);
        }
      }

      const emails = await readPersonEmails(db, ids);
      for (const row of rows) {
        const own = emails.filter((email) => email.personId === row.person.id);
        const github = row.person.email?.toLowerCase() ?? null;
        const marked = own.filter((email) => email.fromGithub);
        if (marked.length !== (github === null ? 0 : 1) || (github !== null && marked[0]?.emailNorm !== github)) {
          out(
            violations,
            row,
            `person_emails: ${marked.length} row(s) from_github, people.email gives ${github === null ? 0 : 1}`,
          );
        }
        const orphans = own.filter(
          (email) => !email.fromGithub && email.crawlSourceUrl === null && email.removedAt === null,
        );
        if (orphans.length > 0) out(violations, row, `person_emails: ${orphans.length} row(s) without a provenance`);
      }
      violations.push(...(await projectionViolations(db, rows, publishedFacts, emails)));
      violations.push(...removalViolations(await readEmailRemovals(db, ids), context));
      for (const check of await readLastCompareStarChecks(db, projectId, ids)) {
        if (iso(check.stored) !== iso(check.expected)) {
          violations.push(
            `person ${check.personId}: last_compare_starred_at is ${iso(check.stored)}, the stars give ${iso(check.expected)}`,
          );
        }
      }
      const last = rows.at(-1);
      if (last === undefined || rows.length < slice) break;
      after = last.person.id;
    }
  }
  return violations;
}

/** Zero `github_apps` row on a marked or generated fictitious database (v17, fiche 23, T23.25). */
async function fixtureAppViolations(db: Executor, context: InvariantContext): Promise<string[]> {
  const guard = await readSeedGuard(db);
  if ((context.kind === 'generated' || guard.fixture !== null) && guard.githubApp) {
    return ['github_apps: a GitHub App row is present on a fictitious database'];
  }
  return [];
}

/** `projects` ↔ `github_repos` coherence and zero cross-project references (v17, fiche 23, T23.25). */
async function projectIsolationViolations(db: Executor): Promise<string[]> {
  const violations: string[] = [];
  for (const row of await readProjectRepoMismatches(db)) {
    violations.push(
      `project ${row.projectId} (${row.slug}): projects: repo_full_name ${row.projectFullName} differs from github_repos ${row.catalogFullName}`,
    );
  }
  for (const row of await readCrossProjectMismatches(db)) {
    violations.push(
      `project ${row.projectId} ref ${row.refId}: ${row.table}: references a row of project ${row.parentProjectId}`,
    );
  }
  return violations;
}

type EmailRemovals = Awaited<ReturnType<typeof readEmailRemovals>>;

function removalViolations({ removals, events }: EmailRemovals, context: InvariantContext): string[] {
  const out: string[] = [];
  const worldRole = (email: string | null) =>
    context.kind === 'generated'
      ? (context.world.members.find((member) => member.email === email)?.role ?? null)
      : null;
  const people = [...new Set([...removals.map((row) => row.personId), ...events.map((row) => row.personId)])];
  for (const personId of people.sort((a, b) => a - b)) {
    const own = removals.filter((row) => row.personId === personId);
    const anonymous = own.filter((row) => row.by === null);
    if (anonymous.length > 0)
      out.push(`person ${personId}: person_emails: ${anonymous.length} removal(s) without their author`);
    if (context.kind === 'generated') {
      const notOwner = own.filter((row) => row.by !== null && worldRole(row.authorEmail) !== 'owner');
      if (notOwner.length > 0) {
        out.push(`person ${personId}: person_emails: ${notOwner.length} removal(s) by a member who is not an owner`);
      }
    }
    const left = events.filter((row) => row.personId === personId).map((row) => `${row.actor}|${row.at.toISOString()}`);
    let unpaired = 0;
    for (const removal of own) {
      const index = left.indexOf(`${removal.by}|${removal.at.toISOString()}`);
      if (index < 0) unpaired += 1;
      else left.splice(index, 1);
    }
    if (unpaired > 0)
      out.push(`person ${personId}: person_emails: ${unpaired} removal(s) without their event email_removed`);
    if (left.length > 0)
      out.push(`person ${personId}: person_events: ${left.length} event(s) email_removed without their removal`);
  }
  return out;
}

/**
 * `companies` equals its full recomputation, `facts` and `profile_scores`
 * included (fiche 23, fiche 17): a missing, unexpected or different row is
 * a gap, named by its key.
 */
async function companyViolations(db: Executor, projectIds: readonly number[]): Promise<string[]> {
  const violations: string[] = [];
  for (const projectId of projectIds) {
    const stored = new Map((await readCompanyRows(db, projectId)).map((row) => [row.key, JSON.stringify(row)]));
    for (const row of await readCompanyRecomputation(db, projectId)) {
      const found = stored.get(row.key);
      if (found === undefined)
        violations.push(`project ${projectId} company ${row.key}: companies: missing, its recomputation has it`);
      else if (found !== JSON.stringify(row))
        violations.push(`project ${projectId} company ${row.key}: companies: differs from its recomputation`);
      stored.delete(row.key);
    }
    for (const key of stored.keys())
      violations.push(`project ${projectId} company ${key}: companies: unexpected, its recomputation has none`);
  }
  return violations;
}

function out(violations: string[], row: PersonStateRow, message: string): void {
  violations.push(`person ${row.person.id} (${row.person.login}): ${message}`);
}

/** The invariants of the passes of each project's repository (fiche 23, #90 (11)). */
async function passViolations(
  db: Executor,
  context: InvariantContext,
  slugByProjectId: ReadonlyMap<number, string>,
  projectIdBySlug: ReadonlyMap<string, number>,
): Promise<string[]> {
  const sample = context.kind === 'generated' ? context.world.meta.sample : (context.sample ?? null);
  const projection = context.kind === 'generated' ? projectFixtureStars(context.world, context.throughStep) : null;
  const violations: string[] = [];
  const actual = await readFixtureExclusions(db);

  for (const row of actual) {
    if (row.windowStarredAt !== null && row.windowStarredAt.getTime() > row.at.getTime()) {
      violations.push(
        `project ${row.projectId} exclusion ${row.githubId}: excluded_people: window_starred_at after excluded_at`,
      );
    }
  }

  if (projection !== null && context.kind === 'generated') {
    const expected = new Map(projection.exclusions.map((row) => [`${row.projectSlug}/${row.githubId}`, row]));
    for (const row of actual) {
      const slug = slugByProjectId.get(row.projectId) ?? String(row.projectId);
      const key = `${slug}/${row.githubId}`;
      const wanted = expected.get(key);
      const author = context.world.members.find((member) => member.key === wanted?.by);
      if (wanted === undefined || row.at.getTime() !== wanted.at.getTime() || row.authorEmail !== author?.email) {
        violations.push(`project ${slug} exclusion ${row.githubId}: unexpected identity, author or date`);
      } else {
        const person = personOfGithubId(context.world, row.githubId);
        if (person !== undefined) {
          const ownStar = person.ownStars[0];
          const activeAtExclusion =
            ownStar !== undefined &&
            ownStar.removedAt === null &&
            person.goneAt === null &&
            !suspectOf({
              followers: person.profile.followers,
              publicRepos: person.profile.publicRepos,
              githubCreatedAt: person.profile.githubCreatedAt,
              firstStarredAt: ownStar.starredAt,
            }).suspect;
          const expectedWindow = activeAtExclusion ? ownStar.starredAt.toISOString() : null;
          if (iso(row.windowStarredAt) !== expectedWindow) {
            violations.push(
              `project ${slug} exclusion ${row.githubId}: excluded_people: window_starred_at is ${iso(row.windowStarredAt)}, expected ${expectedWindow}`,
            );
          }
        }
      }
      expected.delete(key);
    }
    for (const key of expected.keys()) violations.push(`exclusion ${key}: missing`);

    for (const project of context.world.projects) {
      const projectId = projectIdBySlug.get(project.slug);
      if (projectId === undefined) {
        violations.push(`project ${project.slug}: missing project row`);
        continue;
      }
      const present = new Set(projection.presentBeforeExclusionsByProject.get(project.slug) ?? []);
      for (const exclusion of projection.exclusions) {
        if (exclusion.projectSlug === project.slug) present.delete(exclusion.githubId);
      }
      for (const githubId of await readFixturePeople(db, projectId)) {
        if (!present.delete(githubId))
          violations.push(`project ${project.slug} person ${githubId}: unexpected after the generated exclusions`);
      }
      for (const githubId of present)
        violations.push(`project ${project.slug} person ${githubId}: missing after the generated exclusions`);
    }

    const stars = await readFixtureActiveStars(db);
    const wanted = new Map<string, string>(
      projection.repos.flatMap((repo) =>
        [...repo.active].map(([id, date]): [string, string] => [
          `${repo.githubId}/${id}/${date.toISOString()}`,
          repo.fullName,
        ]),
      ),
    );
    for (const star of stars) {
      const key = `${star.repoGithubId}/${star.githubId}/${star.starredAt.toISOString()}`;
      if (!wanted.delete(key))
        violations.push(`repository ${star.repoGithubId}: unexpected active star ${star.githubId}`);
    }
    for (const [key, name] of wanted) violations.push(`repository ${name}: missing active star ${key}`);
  }

  const facts = await readOwnRepoPassFacts(db);
  for (const repo of projection?.repos ?? []) {
    if (!facts.some((row) => row.fullName === repo.fullName))
      violations.push(`repository ${repo.fullName}: missing own repository`);
  }
  for (const repo of facts) {
    for (const raw of repo.completeDetails) {
      const detail = readOwnRepoRunDetail(raw);
      if (
        detail.read === undefined ||
        detail.expected === undefined ||
        !countIsComplete(detail.read, detail.expected)
      ) {
        violations.push(
          `repository ${repo.fullName}: a complete pass read ${detail.read ?? '?'} for ${detail.expected ?? '?'} expected`,
        );
      }
    }
    const projected = projection?.repos.find((candidate) => candidate.fullName === repo.fullName);
    if (projection !== null && projected === undefined)
      violations.push(`repository ${repo.fullName}: unexpected own repository`);
    if (projected !== undefined && repo.stargazerCountApi !== projected.publicCount)
      violations.push(`repository ${repo.fullName}: public count differs from the historical lookup`);
    if (projected !== undefined && repo.lastStatus !== projected.lastStatus)
      violations.push(`repository ${repo.fullName}: last pass status differs from the world`);
    if (sample !== null && repo.stargazerCountApi !== sample.total) {
      violations.push(
        `repository ${repo.fullName}: stargazer_count_api ${repo.stargazerCountApi} is not the public total`,
      );
    }
    const projectExclusions = actual.filter((row) => row.projectId === repo.projectId);
    if ((context.kind === 'database' && projectExclusions.length > 0) || repo.lastStatus !== 'complete') continue;
    const expectedCount = sample === null ? (repo.stargazerCountApi ?? 0) : sample.size;
    const active = projected?.beforeExclusions.size ?? repo.activeStars;
    if (!countIsComplete(active, expectedCount)) {
      violations.push(
        `repository ${repo.fullName}: ${active} active stars${projected === undefined ? '' : ' before exclusions'} for ${expectedCount} expected`,
      );
    }
  }
  return violations;
}

/**
 * The invariants of the passes of the starred lists (fiche 23, fiche 13):
 * a closed pass has `done = expected`, and a pass `incomplete` has a failed
 * lot.
 */
async function starredPassViolations(db: Executor, deferRepoCountsRefresh: boolean): Promise<string[]> {
  const violations: string[] = [];
  if (!deferRepoCountsRefresh) {
    const counts = await readRepoCountsState(db);
    if (counts.rows && counts.refreshedAt === null) {
      violations.push('audience_repo_counts is not empty, and repo_counts_refreshed_at is null');
    }
  }
  for (const pass of await readClosedStarredPassFacts(db)) {
    if (pass.done !== (pass.expected ?? 0)) {
      violations.push(
        `pass ${pass.runId} (${pass.kind}) closed ${pass.status} with ${pass.done} of ${pass.expected} lots`,
      );
    }
    if (pass.status === 'incomplete' && pass.failedLots === 0) {
      violations.push(`pass ${pass.runId} (${pass.kind}) closed incomplete without a failed lot`);
    }
  }
  return violations;
}

/** The invariant of the target profiles (model §2.7, fiche 23). */
async function profileViolations(db: Executor, projectIds: readonly number[]): Promise<string[]> {
  const violations: string[] = [];
  for (const projectId of projectIds) {
    const active = (await listTargetProfiles(db, projectId)).filter((profile) => profile.archivedAt === null);
    if (active.length > 5) violations.push(`project ${projectId}: ${active.length} active target profiles, 5 at most`);
    const names = new Set(active.map((profile) => labelForm(profile.name)));
    if (names.size !== active.length)
      violations.push(`project ${projectId}: two active target profiles have the same name`);
    const published = await readPublishedConfig(db, projectId);
    for (const profile of active) {
      const issues =
        published === null
          ? [{ rule: 'no published configuration' }]
          : focusIssues(profile.focus, published.config.facts);
      if (profile.focus.length === 0 || issues.length > 0) {
        violations.push(
          `project ${projectId} target profile ${profile.id}: a reference absent from the published configuration, or none`,
        );
      }
    }
  }
  return violations;
}

/** Fails with every gap in the explicitly requested generated or database-only scope. */
export async function checkInvariants(db: Executor, context: InvariantContext): Promise<void> {
  const violations = await findInvariantViolations(db, context);
  if (violations.length > 0) throw new InvariantsError(violations);
}

/** A JSON value with its object keys sorted (a `jsonb` comes back in its own order). */
function sortedJson(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>; // a plain JSON object
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${sortedJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

type StoredEmail = Awaited<ReturnType<typeof readPersonEmails>>[number];

async function projectionViolations(
  db: Executor,
  rows: readonly PersonStateRow[],
  publishedFacts: readonly ProjectionFact[],
  emails: readonly StoredEmail[],
): Promise<string[]> {
  const violations: string[] = [];
  const ids = rows.map((row) => row.person.id);
  const currentIds = rows.flatMap((row) =>
    row.person.currentEnrichmentId === null ? [] : [row.person.currentEnrichmentId],
  );
  const currents = await readProjectionEnrichments(db, currentIds);
  const values = await readStoredFactValues(db, ids);
  const scores = await readStoredProfileScores(db, ids);
  const dossiers = await readEnrichmentsOf(db, [
    ...currentIds,
    ...emails.flatMap((email) => (email.enrichmentId === null ? [] : [email.enrichmentId])),
  ]);
  const dossierOf = (id: number | null): StoredCrawlDossier | null => {
    const raw = id === null ? undefined : dossiers.get(id)?.crawlDossier;
    const parsed = storedCrawlDossierSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  };
  for (const row of rows) {
    const { person, facts } = row;
    const gap = (table: string, message: string) => out(violations, row, `${table}: ${message}`);
    const current = person.currentEnrichmentId === null ? null : (currents.get(person.currentEnrichmentId) ?? null);
    if (person.currentEnrichmentId !== null && current === null) {
      gap('people', 'current_enrichment_id names no enrichment');
      continue;
    }
    const projection = projectPerson({ current, publishedFacts, overrides: overridesSchema.parse(person.overrides) });
    if (facts !== null) {
      if (sortedJson(facts.facts) !== sortedJson(projection.facts))
        gap('person_facts', 'facts differ from their recomputation');
      if (facts.companyFactsPending !== projection.companyFactsPending)
        gap(
          'person_facts',
          `company_facts_pending is ${facts.companyFactsPending}, its definition gives ${projection.companyFactsPending}`,
        );
      if (facts.employerKey !== (projection.employer?.key ?? null))
        gap('person_facts', 'employer_key differs from the effective employer');
      if (facts.employerName !== (projection.employer?.name ?? null))
        gap('person_facts', 'employer_name differs from the effective employer');
      const version =
        person.currentEnrichmentId === null ? null : (dossiers.get(person.currentEnrichmentId)?.configVersion ?? null);
      if (facts.configVersion !== version)
        gap('person_facts', 'config_version is not the version of the current enrichment');
      if ((facts.enrichedAt?.toISOString() ?? null) !== (current?.createdAt.toISOString() ?? null))
        gap('person_facts', 'enriched_at is not the date of the current enrichment');
    }
    const key = (value: { factKey: string; valueNorm: string }) => `${value.factKey}\u0000${value.valueNorm}`;
    const stored = new Map((values.get(person.id) ?? []).map((value) => [key(value), value]));
    for (const wanted of projection.factValues) {
      const found = stored.get(key(wanted));
      stored.delete(key(wanted));
      if (found === undefined) gap('person_fact_values', `a row of ${wanted.factKey} is missing`);
      else if (found.employerKey !== wanted.employerKey)
        gap('person_fact_values', `the employer_key of ${wanted.factKey} is wrong`);
      else if (
        found.factType !== wanted.factType ||
        found.scope !== wanted.scope ||
        found.valueDisplay !== wanted.valueDisplay ||
        found.position !== wanted.position
      )
        gap('person_fact_values', `a row of ${wanted.factKey} differs from its recomputation`);
    }
    for (const extra of stored.values()) {
      const beside =
        extra.valueNorm === 'unknown' && projection.factValues.some((value) => value.factKey === extra.factKey);
      gap(
        'person_fact_values',
        beside ? `an unknown row of ${extra.factKey} beside a value` : `a row of ${extra.factKey} too many`,
      );
    }
    const storedScores = new Map((scores.get(person.id) ?? []).map((score) => [score.profileId, score]));
    for (const wanted of projection.profileScores) {
      const found = storedScores.get(wanted.profileId);
      storedScores.delete(wanted.profileId);
      if (found === undefined) {
        gap('person_profile_scores', `the score of profile ${wanted.profileId} is missing`);
        continue;
      }
      const same =
        found.profileVersion === wanted.profileVersion &&
        found.enrichmentId === wanted.enrichmentId &&
        found.level === wanted.level &&
        found.effectiveLevel === wanted.effectiveLevel &&
        found.effectiveSource === wanted.effectiveSource &&
        found.reason === wanted.reason &&
        (found.scoredAt?.toISOString() ?? null) === (wanted.scoredAt?.toISOString() ?? null);
      if (!same)
        gap('person_profile_scores', `the score of profile ${wanted.profileId} differs from its recomputation`);
    }
    for (const profileId of storedScores.keys())
      gap('person_profile_scores', `a score of profile ${profileId} too many`);
    const own = emails.filter((email) => email.personId === person.id);
    for (const email of own) {
      if (email.crawlSourceUrl === null) continue;
      const dossier = dossierOf(email.enrichmentId);
      const seen = dossier === null ? [] : dossierEmails(dossier);
      if (!seen.some((item) => item.emailNorm === email.emailNorm && item.sourceUrl === email.crawlSourceUrl))
        gap('person_emails', 'a row of the crawl absent from the dossier of its enrichment at its page');
    }
    const currentDossier = dossierOf(person.currentEnrichmentId);
    if (currentDossier !== null) {
      const known = new Set(own.map((email) => email.emailNorm));
      const missing = dossierEmails(currentDossier).filter((item) => !known.has(item.emailNorm));
      if (missing.length > 0)
        gap('person_emails', `${missing.length} address(es) of the current dossier without a row`);
    }
  }
  return violations;
}

async function enrichmentViolations(db: Executor, slice: number, world: World | null): Promise<string[]> {
  const violations: string[] = [];
  const factsOf = new Map<string, ReviewFact[]>();
  let after = 0;
  for (;;) {
    const rows = await readEnrichmentChecks(db, after, slice);
    for (const row of rows) {
      const who = `enrichment ${row.id} (person ${row.personId}): enrichments`;
      const dossier = storedCrawlDossierSchema.safeParse(row.crawlDossier);
      if (!dossier.success) {
        violations.push(`${who}: no crawl_dossier`);
        continue;
      }
      if (row.lock !== null) {
        if (
          sortedJson(row.lock.profileVersions) !== sortedJson(row.profileVersions) ||
          row.lock.tokenId !== row.tokenId
        )
          violations.push(`${who}: its snapshot or its token differ from its lock`);
      }
      if (row.events !== 1) violations.push(`${who}: ${row.events} event(s) enriched, exactly one expected`);
      const cacheKey = `${row.projectId}:${row.configVersion}`;
      let facts = factsOf.get(cacheKey);
      if (facts === undefined) {
        facts = (await readConfigVersion(db, row.projectId, row.configVersion))?.config.facts ?? [];
        factsOf.set(cacheKey, facts);
      }
      const payload = storedPayloadSchema.safeParse(row.payload);
      if (!payload.success) {
        violations.push(`${who}: a payload unreadable`);
        continue;
      }
      const phase = world === null ? null : phaseAt(world, row.createdAt);
      const phases = phase === null ? (['open', 'calibration'] as const) : [phase];
      // The leads of the profile (#144, #145) when the enrichment was saved: exact from the world, whether a page is
      // read or not. From a base alone (no snapshot of the profile is kept), each class that changes the result is
      // admitted: without any page read, a profile without any lead, a profile that is not empty without a lead of
      // insufficient_research, a profile with a lead; with a page read (insufficient_research cannot fire), the first
      // two only.
      const leadsAt = world === null ? null : worldProfileLeads(world, row.githubId, row.createdAt);
      const leads: ProfileLeads[] =
        leadsAt !== null
          ? [leadsAt]
          : dossier.data.pages_visited.length > 0
            ? [EMPTY_LEADS, NOT_EMPTY_LEADS]
            : [EMPTY_LEADS, NOT_EMPTY_LEADS, { ...NOT_EMPTY_LEADS, company: true }];
      const results = phases.flatMap((candidate) =>
        leads.map((profileLeads) =>
          reviewPayload(payload.data, dossier.data, {
            lockId: row.lockId,
            phase: candidate,
            facts: facts ?? [],
            profileLeads,
          }),
        ),
      );
      const result = results.find(
        (candidate) => candidate.serverReview === row.serverReview && candidate.agentReview === row.agentReview,
      );
      if (result === undefined)
        violations.push(`${who}: reviewPayload does not give its server_review and agent_review`);
      else if (row.eventReviewState !== result.reviewState)
        violations.push(`${who}: the review_state of its event enriched differs from reviewPayload`);
    }
    const last = rows.at(-1);
    if (last === undefined || rows.length < slice) break;
    after = last.id;
  }
  return violations;
}

/** A profile without any lead (#145): nothing to read, its repositories known, no bio, no organisation. */
const EMPTY_LEADS: ProfileLeads = {
  website: false,
  company: false,
  ownRepos: false,
  reposKnown: true,
  bio: false,
  orgs: false,
};
/** A profile without any lead of `insufficient_research` that is not empty (a bio, say). */
const NOT_EMPTY_LEADS: ProfileLeads = { ...EMPTY_LEADS, bio: true };

/**
 * The leads of a person of the world at an instant (#144, #145): its profile then; the generator writes no
 * repository (known only when the account has none, `public_repos = 0`) and reads the organisations of the audience
 * after each pass, before any lock (`orgs_read_at` set for every person served).
 */
function worldProfileLeads(world: World, githubId: number, at: Date): ProfileLeads | null {
  const person = personOfGithubId(world, githubId);
  if (person === undefined) return null;
  const change = person.profileChange;
  const profile = change !== null && change.at.getTime() <= at.getTime() ? change.after : person.profile;
  return profileLeadsOf({
    login: person.login,
    blog: profile.blog,
    company: profile.company,
    bio: profile.bio,
    orgs: profile.orgs,
    orgsReadAt: at,
    publicRepos: profile.publicRepos,
    repos: [],
    reposReadAt: null,
  });
}

function phaseAt(world: World, at: Date): 'open' | 'calibration' {
  const launch = launchOf(world);
  return launch !== null && at.getTime() >= launch.getTime() ? 'open' : 'calibration';
}

async function lockDossierViolations(db: Executor): Promise<string[]> {
  return (await readOrphanLockDossiers(db)).map(
    (personId) => `person ${personId}: lock_dossiers: a dossier without the active lock of its lock_id`,
  );
}
