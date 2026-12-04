import { findMemberByEmail } from '@gitaudience/db/auth/read';
import { listTargetProfiles } from '@gitaudience/db/config/read';
import { readToReviewPeople } from '@gitaudience/db/fixtures/read';
import { readProjectionEnrichment } from '@gitaudience/db/lifecycle/read';
import { applyPersonEvent, lockPerson, type PersonEventInput } from '@gitaudience/db/lifecycle/write';
import {
  countRequalifyTargets,
  readPersonIdsByGithubId,
  readPersonLogin,
  readRequalifySettings,
} from '@gitaudience/db/people/read';
import {
  excludePerson,
  removePersonEmail,
  savePersonNote,
  setSuspectOverride,
  writePersonOverrides,
} from '@gitaudience/db/people/write';
import { advanceRun, closeRun, lockBulkRun, openRun } from '@gitaudience/db/runs/write';
import {
  COMPANY_FACTS_OVERRIDE,
  EMPLOYER_OVERRIDE,
  effectiveEmployer,
  employerKey,
  enrichmentRules,
  FACT_OVERRIDE_PREFIX,
  type Overrides,
  overridesSchema,
  PROFILE_OVERRIDE_PREFIX,
} from '@gitaudience/shared';
import { worldProfiles } from '../world/config.js';
import { specialCases } from '../world/plan.js';
import { PERSON_ID_BASE } from '../world/pools.js';
import { type PeopleTeamAction, peopleTeamPlan } from '../world/team.js';
import type { World } from '../world/types.js';
import type { RecordingJobSink } from './jobs.js';
import { requirePrimaryProjectId } from './repos.js';
import { type RunTx, runTx, type WriterContext, type WriterStep } from './step.js';

async function memberIds(db: Parameters<typeof findMemberByEmail>[0], world: World): Promise<Map<string, number>> {
  const ids = new Map<string, number>();
  for (const member of world.members) {
    const row = await findMemberByEmail(db, member.email);
    if (row !== null) ids.set(member.key, row.id);
  }
  return ids;
}

export const peopleTeamStep: WriterStep = {
  step: 8,
  fiche: '20',
  name: 'team work on the people',
  async run(ctx) {
    const { db, world, jobs } = ctx;
    const tx = runTx(ctx);
    const plan = peopleTeamPlan(world);
    if (plan.length === 0) return;
    const projectId = await requirePrimaryProjectId(db, world);
    const people = await readPersonIdsByGithubId(db, projectId, [...new Set(plan.map((action) => action.githubId))]);
    const members = await memberIds(db, world);
    const profiles = await listTargetProfiles(db, projectId);
    const profileOf = (ref: 'p1' | 'p4') => {
      const profile = profiles.find((item) => item.name === worldProfiles[ref].name && item.archivedAt === null);
      if (profile === undefined) throw new Error(`no active target profile ${worldProfiles[ref].name} in the base`);
      return profile;
    };
    for (const action of plan) {
      const actor = members.get(action.by);
      if (action.kind === 'requalify') {
        if (actor !== undefined) await requalify({ db, tx, jobs }, projectId, action);
        continue;
      }
      const personId = people.get(action.githubId);
      if (personId === undefined || actor === undefined) continue;
      if (action.kind === 'validate' || action.kind === 'hide') {
        await decide(db, tx, jobs, projectId, personId, action.kind, actor, action.at);
        continue;
      }
      await tx(async (t) => {
        const now = action.at;
        if (action.kind === 'exclude') {
          const login = await readPersonLogin(t, projectId, personId);
          if (login === null) return;
          await excludePerson(t, { projectId, personId, confirmation: login, actor }, now);
          await applyPersonEvent(t, jobs, { projectId, personId, event: { type: 'excluded' }, now });
          return;
        }
        const person = await lockPerson(t, personId, projectId);
        const event = (input: PersonEventInput) =>
          applyPersonEvent(t, jobs, { projectId, personId, event: input, now });
        const overrides = overridesSchema.parse(person.overrides);
        const correct = async (field: string, next: Overrides, removed = false) => {
          await writePersonOverrides(t, projectId, personId, next);
          await event({ type: removed ? 'override_removed' : 'override_set', actor, field });
        };
        const at = now.toISOString();
        switch (action.kind) {
          case 'suspect':
            await setSuspectOverride(t, projectId, personId, action.value);
            await event({ type: 'suspect_changed', actor });
            return;
          case 'employer':
            await correct(EMPLOYER_OVERRIDE, { ...overrides, employer: { value: action.employer, by: actor, at } });
            return;
          case 'fact': {
            const field = `${FACT_OVERRIDE_PREFIX}${action.fact}` as const;
            const current =
              person.currentEnrichmentId === null
                ? null
                : await readProjectionEnrichment(t, person.currentEnrichmentId);
            const employer = effectiveEmployer(current, overrides);
            const company =
              action.fact === 'company_stage' && employer !== null
                ? {
                    employer: { name: employer.name, domain: employer.domain },
                    ...(employer.key === null ? {} : { employer_key: employer.key }),
                  }
                : {};
            await correct(field, { ...overrides, [field]: { value: action.value, by: actor, at, ...company } });
            return;
          }
          case 'fact_removed': {
            const field = `${FACT_OVERRIDE_PREFIX}${action.fact}` as const;
            const { [field]: _removed, ...rest } = overrides;
            await correct(field, rest, true);
            return;
          }
          case 'profile': {
            const profile = profileOf(action.profile);
            const field = `${PROFILE_OVERRIDE_PREFIX}${profile.id}` as const;
            const entry = {
              level: action.level,
              reason: action.reason,
              profile_version: profile.version,
              by: actor,
              at,
            };
            await correct(field, { ...overrides, [field]: entry });
            return;
          }
          case 'decision': {
            const current =
              person.currentEnrichmentId === null
                ? null
                : await readProjectionEnrichment(t, person.currentEnrichmentId);
            const to = effectiveEmployer(current, overrides);
            const fromKey = employerKey(action.from);
            if (fromKey === null) return;
            const entry = {
              decision: action.decision,
              from_employer_key: fromKey,
              from_employers: [action.from],
              to_employer_key: to?.key ?? null,
              to_employer: to === null ? null : { name: to.name, domain: to.domain },
              by: actor,
              at,
            };
            await correct(COMPANY_FACTS_OVERRIDE, {
              ...overrides,
              company_facts: [...(overrides.company_facts ?? []), entry],
            });
            return;
          }
          case 'email_removed':
            if ((await removePersonEmail(t, { personId, emailNorm: action.email, actor }, now)) === 'removed') {
              await event({ type: 'email_removed', actor });
            }
            return;
          case 'note':
            await savePersonNote(t, { personId, body: action.body, actor }, now);
            return;
          case 'relaunch':
            await event({ type: 'relaunched', actor });
            return;
        }
      });
    }
  },
};

async function decide(
  db: WriterContext['db'],
  tx: RunTx,
  jobs: RecordingJobSink,
  projectId: number,
  personId: number,
  kind: 'validate' | 'hide',
  actor: number,
  now: Date,
): Promise<void> {
  const [target] = await readToReviewPeople(db, projectId, [personId]);
  if (target === undefined) return;
  await tx((t) =>
    applyPersonEvent(t, jobs, {
      projectId,
      personId,
      event: {
        type: kind === 'validate' ? 'review_validated' : 'review_hidden',
        enrichmentId: target.enrichmentId,
        actor,
      },
      now,
    }),
  );
}

async function requalify(
  { db, tx, jobs }: { db: WriterContext['db']; tx: RunTx; jobs: RecordingJobSink },
  projectId: number,
  action: Extract<PeopleTeamAction, { kind: 'requalify' }>,
): Promise<void> {
  const now = action.at;
  const found = await readPersonIdsByGithubId(db, projectId, action.githubIds);
  const personIds = [...found.values()].sort((a, b) => a - b);
  if (personIds.length === 0) return;
  const slice = enrichmentRules.bulkSlice;
  const run = await tx(async (t) => {
    const settings = await readRequalifySettings(t, projectId);
    let expected = 0;
    if (settings.configVersion !== null) {
      const context = { publishedVersion: settings.configVersion, activeProfiles: settings.activeProfiles };
      if ((await countRequalifyTargets(t, projectId, context, personIds)) > 0) {
        expected = Math.ceil(personIds.length / slice);
      }
    }
    const opened = await openRun(t, { projectId, kind: 'bulk', expected, detail: { action: 'requalify' } }, now);
    if (settings.configVersion === null || expected === 0) {
      await closeRun(t, opened.id, 'complete', now);
      return null;
    }
    await jobs.send('people.bulk', {
      project_id: projectId,
      run_id: opened.id,
      action: 'requalify',
      person_ids: personIds,
      config_version: settings.configVersion,
      profiles_revision: settings.profilesRevision,
    });
    return opened.id;
  });
  if (run === null) return;
  for (;;) {
    const done = await tx(async (t) => {
      const locked = await lockBulkRun(t, run);
      if (locked === null || !locked.running) return true;
      const settings = await readRequalifySettings(t, locked.projectId);
      const ids = personIds.filter((id) => id > locked.cursor).slice(0, slice);
      for (const personId of ids) {
        await applyPersonEvent(t, jobs, {
          projectId: locked.projectId,
          personId,
          event: {
            type: 'requalified',
            publishedVersion: settings.configVersion,
            activeProfiles: settings.activeProfiles,
          },
          now,
        });
      }
      const last = ids.at(-1);
      if (last !== undefined) await advanceRun(t, run, 1, 0, { cursor: last });
      if (ids.length < slice) {
        await closeRun(t, run, 'complete', now);
        return true;
      }
      return false;
    });
    if (done) break;
  }
}

const VALIDATE_SHARE = 0.4;
const HIDE_SHARE = 0.2;
const REVIEW_FROM_DAYS = 9;

export const reviewDecisionsStep: WriterStep = {
  step: 8,
  fiche: '15',
  name: 'review decisions',
  async run(ctx) {
    const { db, world, jobs } = ctx;
    const tx = runTx(ctx);
    const primary = world.projects.find((project) => project.primary) ?? world.projects[0];
    if (primary === undefined) return;
    const projectId = await requirePrimaryProjectId(db, world);
    const members = await memberIds(db, world);
    const owner = world.members.find((member) => member.isRoot);
    const actor = owner === undefined ? undefined : members.get(owner.key);
    if (actor === undefined) return;
    let minute = 0;
    for (const target of await readToReviewPeople(db, projectId)) {
      const index = target.githubId - PERSON_ID_BASE;
      const local = index - primary.personOffset;
      if (primary.personCount >= specialCases.length && local >= 0 && local < specialCases.length) continue;
      const draw = world.stream('review_decision', index, 'decision').next();
      const kind = draw < VALIDATE_SHARE ? 'validate' : draw < VALIDATE_SHARE + HIDE_SHARE ? 'hide' : null;
      if (kind === null) continue;
      const at = new Date(world.meta.now.getTime() - REVIEW_FROM_DAYS * 86_400_000 + minute * 60_000);
      minute += 1;
      await decide(db, tx, jobs, projectId, target.personId, kind, actor, at);
    }
  },
};
