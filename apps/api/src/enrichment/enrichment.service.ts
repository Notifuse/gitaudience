import { createHash } from 'node:crypto';
import type { Executor } from '@gitaudience/db';
import { readConfigVersion } from '@gitaudience/db/config/read';
import {
  type AgentPerson,
  countInflightUncountedLocks,
  hasEligibleUncountedPending,
  type LockRow,
  readActiveProfileVersions,
  readAgentPerson,
  readDecideToolLock,
  readEnrichmentByLockId,
  readEnrichmentPhase,
  readInstructionsSnapshot,
  readLockByLockId,
  readLockDossier,
  readProfileLeads,
  readSkipReasonOfLock,
  readSnapshotProfiles,
  type SavedEnrichment,
  type SnapshotProfile,
} from '@gitaudience/db/enrichment/read';
import {
  closeLock,
  deleteLockDossier,
  markDossierRead,
  markDossierSaved,
  markPersonRead,
  recordAcceptedEnrichment,
  recordFallbackMode,
  recordSchemaRefusal,
  recordToolsMissing,
  recordToolsProof,
  saveLockDossier,
  shareProject,
  takeLocks,
  takeLocksFree,
} from '@gitaudience/db/enrichment/write';
import { applyPersonEvent, lockPerson } from '@gitaudience/db/lifecycle/write';
import {
  countProcessedCapped,
  countProcessedExact,
  isPersonCounted,
  lockProjectQuota,
  readProjectById,
} from '@gitaudience/db/projects/read';
import {
  type AgentSkipReason,
  ALL_TOOLS_SEEN,
  type CrawlDossier,
  type CrawlerContext,
  checkCrawlDossier,
  checkPayload,
  crawlDossierContextIssues,
  crawlerContext,
  type DeciderContext,
  DomainError,
  deciderContext,
  deciderView,
  dossierAck,
  type ErrorCode,
  enrichmentRules,
  FREE_TIER_LIMIT,
  type GetDossierContextOutput,
  type GetDossierInput,
  type GetDossierOutput,
  type GetInstructionsOutput,
  type GetPersonInput,
  type GetPersonOutput,
  githubUrlOf,
  ISSUES_MAX,
  type NextPeopleInput,
  type NextPeopleOutput,
  type PayloadProfile,
  payloadSchemaFor,
  profileLinks,
  profileReadmeUrl,
  renderAgentInstructions,
  requiredTools,
  reviewPayload,
  type SaveDossierInput,
  type SaveDossierOutput,
  type SaveEnrichmentInput,
  type SaveEnrichmentOutput,
  type StoredConfig,
  type StoredCrawlDossier,
  storedCrawlDossierSchema,
} from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { ID_GENERATOR, type IdGenerator } from '../infra/ids.js';
import type { McpCaller } from '../infra/mcp/mcp-tool.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { EntitlementService } from '../projects/entitlement.service.js';

const DAY_MS = 86_400_000;

export function capabilityHash(capability: string): Buffer {
  return createHash('sha256').update(capability, 'utf8').digest();
}

const storedVersionsSchema = z.record(z.string(), z.number().int());

function snapshotKey(snapshot: Readonly<Record<string, number>>): string {
  return JSON.stringify(Object.entries(snapshot).sort(([a], [b]) => Number(a) - Number(b)));
}

function sameVersions(a: Readonly<Record<string, number>>, b: Readonly<Record<string, number>>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && b[key] === a[key]);
}

/** Control 5 bis: the keys of `payload.profile_scores` are exactly the profiles of the lock (those control 6 checks). */
function scoreKeysDiffer(payload: unknown, profiles: readonly SnapshotProfile[]): boolean {
  if (typeof payload !== 'object' || payload === null || !Object.hasOwn(payload, 'profile_scores')) return false;
  const scores: unknown = (payload as { profile_scores: unknown }).profile_scores; // own key checked above
  if (typeof scores !== 'object' || scores === null || Array.isArray(scores)) return false;
  const keys = Object.keys(scores).sort();
  const expected = profiles.map((profile) => String(profile.id)).sort();
  return keys.length !== expected.length || keys.some((key, index) => key !== expected[index]);
}

/** The reads of the instructions of a lock and of its person: one snapshot of the base (#133). */
const LOCK_READS = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

/**
 * The profiles of the snapshot of a lock, each at its version (#133), or null
 * when one of them is no longer readable (the project deleted since, or a
 * snapshot that names an id that is not one of its profiles): the caller
 * answers `lock_not_found`, never instructions or a schema without it.
 */
async function lockProfiles(
  db: Executor,
  projectId: number,
  snapshot: Readonly<Record<string, number>>,
): Promise<SnapshotProfile[] | null> {
  const profiles = await readSnapshotProfiles(db, projectId, snapshot);
  return profiles.length === Object.keys(snapshot).length ? profiles : null;
}

function firstResult(saved: SavedEnrichment): SaveEnrichmentOutput {
  const flagged = saved.agentReview !== null || saved.serverReview !== null;
  return { enrichment_id: saved.id, review_state: flagged ? 'to_review' : 'ok' };
}

function iso(date: Date | null): string | null {
  return date === null ? null : date.toISOString();
}

function computedOf(person: AgentPerson, now: Date): GetPersonOutput['computed'] {
  const last = person.lastAlternativeStarAt;
  return {
    country_code: person.countryCode,
    last_alternative_star_at: iso(last),
    recent_alternative_star:
      last !== null && last.getTime() >= now.getTime() - enrichmentRules.recentAlternativeStarDays * DAY_MS,
  };
}

function comparisonStars(person: AgentPerson): GetPersonOutput['person']['comparison_stars'] {
  return person.comparisonStars.map((star) => ({ repo: star.repo, starred_at: star.starredAt.toISOString() }));
}

type PersonData = Omit<GetPersonOutput, 'lock_id' | 'crawler_context'>;

function personData(person: AgentPerson, now: Date): PersonData {
  return {
    person: {
      login: person.login,
      name: person.name,
      bio: person.bio,
      company: person.company,
      blog: person.blog,
      location: person.location,
      twitter: person.twitter,
      followers: person.followers,
      public_repos: person.publicRepos,
      github_created_at: iso(person.githubCreatedAt),
      orgs: person.orgs,
      repos: person.reposReadAt === null ? null : person.repos,
      links: profileLinks(person),
      readme_url: profileReadmeUrl(person.login),
      github_url: githubUrlOf(person.login),
      comparison_stars: comparisonStars(person),
    },
    computed: computedOf(person, now),
  };
}

/**
 * The instructions of a lock (model §4.1 « Consignes du verrou », #133),
 * built from its snapshot only: the configuration of `locks.config_version`
 * and the profiles of `locks.profile_versions`, never the last publication.
 */
interface LockInstructions {
  crawlerContext: CrawlerContext;
  deciderContext: DeciderContext;
  payloadJsonSchema: () => string;
}

type SaveOutcome = { result: SaveEnrichmentOutput } | { error: ErrorCode; details?: Record<string, unknown> };

type NextPeopleOutcome = { kind: 'outdated' } | { kind: 'limit_exceeded' } | { kind: 'ok'; output: NextPeopleOutput };

type SkipOutcome = { result: { lock_id: string; reason: AgentSkipReason } } | { error: ErrorCode };

@Injectable()
export class EnrichmentService {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ID_GENERATOR) private readonly ids: IdGenerator,
    @Inject(EntitlementService) private readonly entitlement: EntitlementService,
  ) {}

  async instructions(caller: McpCaller): Promise<GetInstructionsOutput> {
    const [snapshot, entitlement, used] = await Promise.all([
      readInstructionsSnapshot(this.db, caller.projectId),
      this.entitlement.evaluate(caller.projectId, 'lazy'),
      countProcessedExact(this.db, caller.projectId),
    ]);
    if (snapshot === 'no_project') throw new DomainError('not_found');
    if (snapshot === null) throw new DomainError('no_published_config');
    const { config } = snapshot;
    // No instructions of a sub-agent here (#133): each reads its own in the answer of its tool.
    return {
      project_slug: snapshot.projectSlug,
      repo_full_name: snapshot.repoFullName,
      config_version: snapshot.configVersion,
      profiles_revision: snapshot.profilesRevision,
      subagents: config.subagents,
      mcp_server_name: snapshot.mcpServerName,
      required_tools: requiredTools(snapshot.mcpServerName),
      orchestration_instructions: renderAgentInstructions({
        mcpServerName: snapshot.mcpServerName,
        projectSlug: snapshot.projectSlug,
      }),
      limit: {
        state: entitlement.state,
        used,
        max: entitlement.state === 'unlimited' ? null : FREE_TIER_LIMIT,
      },
    };
  }

  async nextPeople(caller: McpCaller, input: NextPeopleInput): Promise<NextPeopleOutput> {
    const entitlement = await this.entitlement.evaluate(caller.projectId, 'lazy');
    const now = this.clock.now();
    const outcome = await this.uow.run<NextPeopleOutcome>(async ({ tx }) => {
      const settings = await shareProject(tx, caller.projectId);
      if (
        settings === null ||
        settings.configVersion === null ||
        settings.configVersion !== input.config_version ||
        settings.profilesRevision !== input.profiles_revision ||
        settings.mcpServerName !== input.mcp_server_name
      ) {
        return { kind: 'outdated' };
      }
      const generated = Array.from({ length: input.n }, () => ({
        lockId: this.ids.lockId(),
        crawl: this.ids.capability(),
        decide: this.ids.capability(),
      }));
      const takeInput = {
        projectId: caller.projectId,
        tokenId: caller.tokenId,
        n: input.n,
        locks: generated.map((lock) => ({
          lockId: lock.lockId,
          crawlCapabilityHash: capabilityHash(lock.crawl),
          decideCapabilityHash: capabilityHash(lock.decide),
        })),
        calibrationOnly: settings.phase === 'calibration',
        configVersion: settings.configVersion,
        profileVersions: await readActiveProfileVersions(tx, caller.projectId),
        mcpServerNameRevision: settings.mcpServerNameRevision,
        lockMinutes: enrichmentRules.lockMinutes,
      };
      const mapTaken = (taken: Awaited<ReturnType<typeof takeLocks>>) => {
        const byLockId = new Map(generated.map((lock) => [lock.lockId, lock]));
        return taken.flatMap((lock) => {
          const capabilities = byLockId.get(lock.lockId);
          return capabilities === undefined
            ? []
            : [
                {
                  lock_id: lock.lockId,
                  login: lock.login,
                  crawl_capability: capabilities.crawl,
                  decide_capability: capabilities.decide,
                  profile_versions: takeInput.profileVersions,
                },
              ];
        });
      };

      if (entitlement.state === 'unlimited') {
        return { kind: 'ok', output: { people: mapTaken(await takeLocks(tx, takeInput, now)) } };
      }

      // Free / unknown: serialize quota under `project_quota`, serve Branch A (already counted) + Branch B (`free_window`).
      await lockProjectQuota(tx, caller.projectId);
      const used = await countProcessedCapped(tx, caller.projectId, FREE_TIER_LIMIT + 1);
      if (used > FREE_TIER_LIMIT) return { kind: 'limit_exceeded' };

      const inflight = await countInflightUncountedLocks(tx, caller.projectId, now);
      const remaining = Math.max(0, FREE_TIER_LIMIT - used - inflight);
      const taken = await takeLocksFree(tx, takeInput, remaining, now);
      const people = mapTaken(taken);
      if (
        people.length === 0 &&
        remaining === 0 &&
        (await hasEligibleUncountedPending(tx, caller.projectId, takeInput.calibrationOnly, now))
      ) {
        return {
          kind: 'ok',
          output: {
            people: [],
            limit_reached: true,
            limit: { state: entitlement.state, used, max: FREE_TIER_LIMIT },
          },
        };
      }
      return { kind: 'ok', output: { people } };
    });

    if (outcome.kind === 'outdated') throw new DomainError('instructions_outdated');
    if (outcome.kind === 'limit_exceeded') throw new DomainError('project_limit_exceeded');
    return outcome.output;
  }

  async person(caller: McpCaller, input: GetPersonInput): Promise<GetPersonOutput> {
    const now = this.clock.now();
    const call = {
      projectId: caller.projectId,
      lockId: input.lock_id,
      tokenId: caller.tokenId,
      capabilityHash: capabilityHash(input.crawl_capability),
    };
    let accepted = await markPersonRead(this.db, call, now);
    if (accepted === null) {
      await this.refuseToolCall(caller, input.lock_id, 'crawl', call.capabilityHash, now);
      accepted = await markPersonRead(this.db, call, now);
      if (accepted === null) throw new DomainError('lock_not_found');
    }
    const { instructions, person } = await this.db.transaction(
      async (tx) => ({
        instructions: await this.lockInstructions(tx, caller.projectId, accepted),
        person: await readAgentPerson(tx, caller.projectId, accepted.personId),
      }),
      LOCK_READS,
    );
    if (person === null) throw new DomainError('lock_not_found');
    // The instructions first, then the data (#133).
    return { lock_id: input.lock_id, crawler_context: instructions.crawlerContext, ...personData(person, now) };
  }

  async saveDossier(caller: McpCaller, input: SaveDossierInput): Promise<SaveDossierOutput> {
    const now = this.clock.now();
    const hash = capabilityHash(input.crawl_capability);
    const found = await readLockByLockId(this.db, input.lock_id, caller.projectId);
    if (found === null || found.tokenId !== caller.tokenId) throw new DomainError('lock_not_found');
    return this.uow.run(async ({ tx }) => {
      await lockPersonOrLost(tx, found.personId, caller.projectId);
      const lock = await readLockByLockId(tx, input.lock_id, caller.projectId);
      checkToolLock(lock, found.personId, caller, 'crawl', hash, now);
      const person = await readAgentPerson(tx, caller.projectId, found.personId);
      if (person === null) throw new DomainError('lock_not_found');
      const config = await this.lockConfig(tx, caller.projectId, lock);
      const issues = crawlDossierContextIssues(input.crawl_dossier, {
        githubUrl: githubUrlOf(person.login),
        webSearch: config?.subagents.web_search ?? false,
        // #145: a declared query never holds the lock_id nor the capability received in this call.
        lockId: input.lock_id,
        capability: input.crawl_capability,
      });
      // 20 issues at most, as every refusal validation of /mcp (model §4.9).
      if (issues.length > 0) {
        throw new DomainError('validation', { issues: prefixed('crawl_dossier', issues).slice(0, ISSUES_MAX) });
      }
      const dossier = storedCrawlDossierSchema.parse(input.crawl_dossier);
      const saved = await saveLockDossier(
        tx,
        { personId: found.personId, lockId: input.lock_id, crawlDossier: dossier },
        now,
      );
      if (saved === 'different') throw new DomainError('dossier_already_saved');
      await markDossierSaved(tx, input.lock_id);
      return { lock_id: input.lock_id, ...dossierAck(dossier) };
    });
  }

  async dossier(caller: McpCaller, input: GetDossierInput): Promise<GetDossierOutput | GetDossierContextOutput> {
    const now = this.clock.now();
    const call = {
      projectId: caller.projectId,
      lockId: input.lock_id,
      tokenId: caller.tokenId,
      capabilityHash: capabilityHash(input.decide_capability),
    };
    if (input.context_only === true) {
      // The fallback (#133): the instructions of the decider alone, no dossier needed, no bit of tools_seen.
      const lock = await readDecideToolLock(this.db, call, now);
      if (lock === null) {
        await this.refuseToolCall(caller, input.lock_id, 'decide', call.capabilityHash, now);
        throw new DomainError('lock_not_found');
      }
      const instructions = await this.db.transaction(
        (tx) => this.lockInstructions(tx, caller.projectId, lock),
        LOCK_READS,
      );
      return {
        lock_id: input.lock_id,
        decider_context: instructions.deciderContext,
        payload_json_schema: instructions.payloadJsonSchema(),
      };
    }
    const opened = await markDossierRead(this.db, call, now);
    if (opened === null) {
      await this.refuseToolCall(caller, input.lock_id, 'decide', call.capabilityHash, now);
      throw new DomainError('dossier_missing');
    }
    const { instructions, person } = await this.db.transaction(
      async (tx) => ({
        instructions: await this.lockInstructions(tx, caller.projectId, opened),
        person: await readAgentPerson(tx, caller.projectId, opened.personId),
      }),
      LOCK_READS,
    );
    if (person === null) throw new DomainError('lock_not_found');
    const view = deciderView(personData(person, now), storedCrawlDossierSchema.parse(opened.crawlDossier));
    // The instructions first, then the data (#133).
    return {
      lock_id: input.lock_id,
      decider_context: instructions.deciderContext,
      payload_json_schema: instructions.payloadJsonSchema(),
      ...view,
    };
  }

  async save(caller: McpCaller, input: SaveEnrichmentInput): Promise<SaveEnrichmentOutput> {
    const saved = await readEnrichmentByLockId(this.db, input.lock_id);
    const personId =
      saved !== null && saved.projectId === caller.projectId
        ? saved.personId
        : (await readLockByLockId(this.db, input.lock_id, caller.projectId))?.personId;
    if (personId === undefined) throw new DomainError('lock_not_found');
    const entitlement = await this.entitlement.evaluate(caller.projectId, 'lazy');
    const outcome = await this.uow.run<SaveOutcome>(async ({ tx, jobs }) => {
      try {
        await lockPerson(tx, personId, caller.projectId);
      } catch {
        return { error: 'lock_not_found' };
      }
      const now = this.clock.now();
      const replay = await readEnrichmentByLockId(tx, input.lock_id);
      if (replay !== null && replay.projectId === caller.projectId && replay.tokenId === caller.tokenId) {
        return { result: firstResult(replay) };
      }
      const lock = await readLockByLockId(tx, input.lock_id, caller.projectId);
      if (lock === null || lock.personId !== personId || lock.tokenId !== caller.tokenId) {
        return { error: 'lock_not_found' };
      }
      if (lock.status !== 'active') return { error: 'lock_closed' };
      if (lock.expiresAt.getTime() <= now.getTime()) return { error: 'lock_expired' };
      const deposited = await readLockDossier(tx, lock.lockId);
      const fallback = input.crawl_dossier !== undefined;
      const tools = await readProjectById(tx, caller.projectId);
      if (tools === null) return { error: 'lock_not_found' };
      const mayWrite = fallback
        ? tools.subagentMode === null
        : deposited === null
          ? tools.subagentToolsMissingAt === null
          : tools.subagentToolsCheckedAt === null;
      const published =
        (await shareProject(tx, caller.projectId, mayWrite ? 'no key update' : 'share'))?.configVersion ?? null;
      // Control 4 bis (model §4.1, fiche 25, T14.43): lock hierarchy `people -> projects -> project_quota`.
      if (entitlement.state !== 'unlimited' && !(await isPersonCounted(tx, caller.projectId, personId))) {
        await lockProjectQuota(tx, caller.projectId);
        const used = await countProcessedCapped(tx, caller.projectId, FREE_TIER_LIMIT + 1);
        if (used >= FREE_TIER_LIMIT) {
          await closeLock(tx, lock.lockId, 'failed');
          await deleteLockDossier(tx, lock.lockId);
          return { error: 'project_limit_exceeded' };
        }
      }
      if (
        lock.configVersion === null ||
        input.config_version !== lock.configVersion ||
        input.config_version !== published
      ) {
        await closeLock(tx, lock.lockId, 'failed');
        await deleteLockDossier(tx, lock.lockId);
        return { error: 'config_outdated' };
      }
      const config = await this.lockConfig(tx, caller.projectId, lock);
      if (config === null) throw new Error('the configuration version of a lock has no row');
      const refuse = (issues: Array<{ path: string; message: string }>) => this.refuse(tx, jobs, lock, issues, now);
      const snapshot = storedVersionsSchema.parse(lock.profileVersions);
      // The profiles of the snapshot, read once: controls 5 bis and 6 both stand on them (no refusal counted when
      // one is no longer readable: the lock cannot be saved, whatever the payload).
      const profiles = await lockProfiles(tx, caller.projectId, snapshot);
      if (profiles === null) return { error: 'lock_not_found' };
      if (!sameVersions(input.profile_versions, snapshot)) {
        return refuse([
          { path: 'profile_versions', message: 'the profile_versions that next_people gave for this lock' },
        ]);
      }
      if (scoreKeysDiffer(input.payload, profiles)) {
        return refuse([
          {
            path: 'payload.profile_scores',
            message: 'exactly the profiles of the lock (decider_context of get_dossier)',
          },
        ]);
      }
      let dossier: StoredCrawlDossier | CrawlDossier;
      if (fallback) {
        if (deposited !== null) return { error: 'dossier_already_saved' };
        const person = await readAgentPerson(tx, caller.projectId, personId);
        if (person === null) return { error: 'lock_not_found' };
        const checked = checkCrawlDossier(input.crawl_dossier, {
          githubUrl: githubUrlOf(person.login),
          webSearch: config.subagents.web_search,
          // #145: the fallback does not receive the capability (only its hash is kept): the lock_id only.
          lockId: lock.lockId,
        });
        if (!checked.success) return refuse(prefixed('crawl_dossier', checked.issues));
        dossier = checked.data;
      } else if (deposited === null) {
        if (mayWrite) await recordToolsMissing(tx, caller.projectId, lock.mcpServerNameRevision, now);
        return { error: 'dossier_missing' };
      } else {
        dossier = storedCrawlDossierSchema.parse(deposited);
      }
      const schema = payloadSchemaFor(
        { projectId: caller.projectId, configVersion: lock.configVersion, profilesRevision: snapshotKey(snapshot) },
        config,
        payloadProfiles(profiles),
      ).schema;
      const payload = checkPayload(input.payload, schema, dossier);
      if (!payload.success)
        return refuse(payload.issues.map((issue) => ({ ...issue, path: joinPath('payload', issue.path) })));
      // The leads of the profile (#144), from the row `people` locked above.
      const profileLeads = await readProfileLeads(tx, caller.projectId, personId);
      if (profileLeads === null) return { error: 'lock_not_found' };
      const review = reviewPayload(payload.data, dossier, {
        lockId: lock.lockId,
        phase: await readEnrichmentPhase(tx, caller.projectId),
        facts: config.facts,
        profileLeads,
      });
      const recorded = await recordAcceptedEnrichment(
        tx,
        jobs,
        {
          projectId: caller.projectId,
          personId,
          lockId: lock.lockId,
          tokenId: caller.tokenId,
          configVersion: lock.configVersion,
          profileVersions: snapshot,
          modelDeclared: input.model ?? null,
          payload: payload.data,
          crawlDossier: dossier,
          review,
        },
        now,
      );
      if (recorded === null) return { error: 'lock_closed' };
      const { enrichmentId: id, closed } = recorded;
      if (mayWrite && fallback) await recordFallbackMode(tx, caller.projectId, closed.mcpServerNameRevision);
      else if (mayWrite && closed.toolsSeen === ALL_TOOLS_SEEN)
        await recordToolsProof(tx, caller.projectId, closed.mcpServerNameRevision, now);
      return { result: { enrichment_id: id, review_state: review.reviewState } };
    });
    if ('error' in outcome) throw new DomainError(outcome.error, outcome.details);
    return outcome.result;
  }

  async skip(
    caller: McpCaller,
    input: { lock_id: string; reason: AgentSkipReason },
  ): Promise<{ lock_id: string; reason: AgentSkipReason }> {
    const found = await readLockByLockId(this.db, input.lock_id, caller.projectId);
    if (found === null || found.tokenId !== caller.tokenId) throw new DomainError('lock_not_found');
    const entitlement = await this.entitlement.evaluate(caller.projectId, 'lazy');
    const now = this.clock.now();
    const outcome = await this.uow.run<SkipOutcome>(async ({ tx, jobs }) => {
      try {
        await lockPerson(tx, found.personId, caller.projectId);
      } catch {
        return { error: 'lock_not_found' };
      }
      const lock = await readLockByLockId(tx, input.lock_id, caller.projectId);
      if (lock === null || lock.personId !== found.personId || lock.tokenId !== caller.tokenId) {
        return { error: 'lock_not_found' };
      }
      if (lock.status === 'skipped') {
        const first = skipReasonSchema.safeParse(await readSkipReasonOfLock(tx, lock.personId, lock.lockId));
        return { result: { lock_id: input.lock_id, reason: first.success ? first.data : input.reason } };
      }
      if (lock.status !== 'active') return { error: 'lock_closed' };
      if (lock.expiresAt.getTime() <= now.getTime()) return { error: 'lock_expired' };
      // Control 4 bis (model §4.1, fiche 25, T14.43): lock hierarchy `people -> projects -> project_quota`.
      if (entitlement.state !== 'unlimited' && !(await isPersonCounted(tx, caller.projectId, lock.personId))) {
        await shareProject(tx, caller.projectId, 'share');
        await lockProjectQuota(tx, caller.projectId);
        const used = await countProcessedCapped(tx, caller.projectId, FREE_TIER_LIMIT + 1);
        if (used >= FREE_TIER_LIMIT) {
          await closeLock(tx, lock.lockId, 'failed');
          await deleteLockDossier(tx, lock.lockId);
          return { error: 'project_limit_exceeded' };
        }
      }
      await closeLock(tx, lock.lockId, 'skipped');
      await deleteLockDossier(tx, lock.lockId);
      await applyPersonEvent(tx, jobs, {
        projectId: caller.projectId,
        personId: lock.personId,
        event: { type: 'skipped', reason: input.reason, lockId: lock.lockId },
        now,
      });
      return { result: { lock_id: input.lock_id, reason: input.reason } };
    });
    if ('error' in outcome) throw new DomainError(outcome.error);
    return outcome.result;
  }

  private async refuse(
    tx: Executor,
    jobs: Parameters<typeof applyPersonEvent>[1],
    lock: LockRow,
    issues: Array<{ path: string; message: string }>,
    now: Date,
  ): Promise<SaveOutcome> {
    const refusals = await recordSchemaRefusal(tx, jobs, lock, now);
    return { error: 'validation', details: { issues: issues.slice(0, 20), refusals } };
  }

  /**
   * The instructions of a lock (#133), from the snapshot read in the statement
   * that accepted the call: the configuration of its version and its profiles,
   * keyed in the cache of the payload schemas as `save_enrichment` keys them.
   * A configuration or a profile of the snapshot no longer readable (the
   * project deleted since the call was accepted) gives `lock_not_found`,
   * never an internal error nor instructions without it. The caller reads in
   * one transaction (`LOCK_READS`).
   */
  private async lockInstructions(
    db: Executor,
    projectId: number,
    lock: { configVersion: number; profileVersions: Readonly<Record<string, number>> },
  ): Promise<LockInstructions> {
    const version = await readConfigVersion(db, projectId, lock.configVersion);
    if (version === null) throw new DomainError('lock_not_found');
    const snapshot = storedVersionsSchema.parse(lock.profileVersions);
    const profiles = await lockProfiles(db, projectId, snapshot);
    if (profiles === null) throw new DomainError('lock_not_found');
    const payload = payloadSchemaFor(
      { projectId, configVersion: lock.configVersion, profilesRevision: snapshotKey(snapshot) },
      version.config,
      payloadProfiles(profiles),
    );
    return {
      crawlerContext: crawlerContext(version.config),
      deciderContext: deciderContext(version.config, profiles),
      payloadJsonSchema: payload.jsonSchema,
    };
  }

  private async lockConfig(tx: Executor, projectId: number, lock: LockRow): Promise<StoredConfig | null> {
    if (lock.configVersion === null) return null;
    return (await readConfigVersion(tx, projectId, lock.configVersion))?.config ?? null;
  }

  private async refuseToolCall(
    caller: McpCaller,
    lockId: string,
    role: 'crawl' | 'decide',
    hash: Buffer,
    now: Date,
  ): Promise<void> {
    const lock = await readLockByLockId(this.db, lockId, caller.projectId);
    checkToolLock(lock, lock?.personId ?? null, caller, role, hash, now);
  }
}

const skipReasonSchema = z.enum(['no_public_info', 'not_a_person', 'unreachable']);

async function lockPersonOrLost(tx: Executor, personId: number, projectId: number): Promise<void> {
  try {
    await lockPerson(tx, personId, projectId);
  } catch {
    throw new DomainError('lock_not_found');
  }
}

function checkToolLock(
  lock: LockRow | null,
  personId: number | null,
  caller: McpCaller,
  role: 'crawl' | 'decide',
  hash: Buffer,
  now: Date,
): asserts lock is LockRow {
  if (lock === null || lock.personId !== personId || lock.tokenId !== caller.tokenId) {
    throw new DomainError('lock_not_found');
  }
  if (lock.status !== 'active') throw new DomainError('lock_closed');
  if (lock.expiresAt.getTime() <= now.getTime()) throw new DomainError('lock_expired');
  const expected = role === 'crawl' ? lock.crawlCapabilityHash : lock.decideCapabilityHash;
  if (!expected.equals(hash)) throw new DomainError('capability_invalid');
  // A lock without a snapshot has no instructions (#133): never accepted, the lock left open.
  if (lock.configVersion === null) throw new DomainError('config_outdated');
}

function payloadProfiles(profiles: readonly SnapshotProfile[]): PayloadProfile[] {
  return profiles.map((profile) => ({ id: profile.id, description: profile.description, focus: profile.focus }));
}

function joinPath(prefix: string, path: string): string {
  return path === '' ? prefix : `${prefix}.${path}`;
}

function prefixed(prefix: string, issues: Array<{ path: string; message: string }>) {
  return issues.map((issue) => ({ ...issue, path: joinPath(prefix, issue.path) }));
}
