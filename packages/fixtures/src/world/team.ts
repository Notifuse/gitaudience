import type { EmployerRef } from '@gitaudience/shared';
import { specialCases } from './plan.js';
import { PERSON_ID_BASE } from './pools.js';
import type { World, WorldEmployer, WorldPerson } from './types.js';

/**
 * The work of the team on the people of the primary project (fiche 23, step 8
 * « Travail de l'équipe », fiche 20, v16/v17): a pure plan derived from the
 * world, replayed by the writer (`writer/team.ts`) and read by the oracle of
 * the stars for its exclusions (`star-projection.ts`).
 */

export type ProfileRef = 'p1' | 'p4';

interface Base {
  githubId: number;
  at: Date;
  /** The key of the member (`WorldMember.key`). */
  by: string;
}

export type PeopleTeamAction =
  | (Base & { kind: 'suspect'; value: boolean })
  | (Base & { kind: 'exclude' })
  | (Base & { kind: 'employer'; employer: EmployerRef })
  | (Base & { kind: 'fact'; fact: string; value: string })
  | (Base & { kind: 'fact_removed'; fact: string })
  | (Base & {
      kind: 'profile';
      profile: ProfileRef;
      level: 'high' | 'medium' | 'low' | 'unknown';
      reason: string | null;
    })
  | (Base & { kind: 'decision'; decision: 'confirm' | 'clear'; from: EmployerRef })
  | (Base & { kind: 'email_removed'; email: string })
  | (Base & { kind: 'note'; body: string })
  | (Base & { kind: 'validate' | 'hide' | 'relaunch' })
  /** A requalification of a selection (E11, by `people.bulk`); `githubId` is the first of the selection. */
  | (Base & { kind: 'requalify'; githubIds: number[] });

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
/** The team works on the people from 10 days before `now`: after the configuration v2 and P4 (fiche 23). */
const TEAM_DAYS_BEFORE = 10;
/** One person in this many (besides `requalified`) is in the selection of the requalification (fiche 23, « partielle »). */
export const REQUALIFY_EVERY = 33;

function employerRef(employer: WorldEmployer): EmployerRef {
  return { name: employer.name, domain: employer.domain };
}

/** The address the profile shows at the end of the daily passes. */
function finalEmail(person: WorldPerson): string | null {
  return (person.profileChange?.after.email ?? person.profile.email)?.toLowerCase() ?? null;
}

/** The plan of the team on the people of the primary project, in date order (one action a minute from 10 days before `now`). */
export function peopleTeamPlan(world: World): PeopleTeamAction[] {
  const owner = world.members.find((member) => member.isRoot)?.key;
  const member = world.members.find((item) => item.role === 'member')?.key ?? owner;
  const primary = world.projects.find((project) => project.primary) ?? world.projects[0];
  if (owner === undefined || member === undefined || primary === undefined) return [];
  let minute = 0;
  const at = () => new Date(world.meta.now.getTime() - TEAM_DAYS_BEFORE * DAY_MS + minute++ * MINUTE_MS);
  const actions: PeopleTeamAction[] = [];
  const specialCount = specialCases.length <= primary.personCount ? specialCases.length : 0;
  for (let local = 0; local < specialCount; local += 1) {
    const person = world.person(primary.personOffset + local);
    const githubId = person.githubId;
    switch (person.intent.special) {
      case 'suspect_auto_counts':
        actions.push({ kind: 'suspect', githubId, at: at(), by: owner, value: false });
        break;
      case 'suspect_marked_by_owner':
        actions.push({ kind: 'suspect', githubId, at: at(), by: owner, value: true });
        break;
      case 'excluded_1':
      case 'excluded_2':
      case 'excluded_3':
        actions.push({ kind: 'exclude', githubId, at: at(), by: owner });
        break;
      case 'override_role':
        actions.push({ kind: 'fact', githubId, at: at(), by: owner, fact: 'seniority', value: 'lead' });
        actions.push({ kind: 'profile', githubId, at: at(), by: owner, profile: 'p4', level: 'high', reason: null });
        break;
      case 'override_removed':
        actions.push({ kind: 'fact', githubId, at: at(), by: owner, fact: 'seniority', value: 'lead' });
        actions.push({ kind: 'fact_removed', githubId, at: at(), by: owner, fact: 'seniority' });
        break;
      case 'override_employer': {
        const { name, slug } = world.specialNames.overrideEmployer;
        actions.push({
          kind: 'employer',
          githubId,
          at: at(),
          by: owner,
          employer: { name, domain: `${slug}.example` },
        });
        actions.push({ kind: 'fact', githubId, at: at(), by: owner, fact: 'company_stage', value: 'scaleup' });
        actions.push({
          kind: 'profile',
          githubId,
          at: at(),
          by: owner,
          profile: 'p1',
          level: 'medium',
          reason: 'Corrected by the team.',
        });
        break;
      }
      case 'review_validated':
        actions.push({ kind: 'validate', githubId, at: at(), by: owner });
        break;
      case 'review_hidden_no_current':
      case 'review_hidden_with_current':
        actions.push({ kind: 'hide', githubId, at: at(), by: owner });
        break;
      case 'review_relaunched':
      case 'p4_high':
      case 'p4_medium':
      case 'p4_low':
      case 'p4_unknown':
        actions.push({ kind: 'relaunch', githubId, at: at(), by: owner });
        break;
      case 'email_removed': {
        const email = finalEmail(person);
        if (email !== null) actions.push({ kind: 'email_removed', githubId, at: at(), by: owner, email });
        actions.push({ kind: 'relaunch', githubId, at: at(), by: owner });
        break;
      }
      case 'employer_change_confirm':
      case 'employer_change_clear':
      case 'employer_change_pending': {
        const employer = person.intent.employer === null ? undefined : world.employers[person.intent.employer];
        const other =
          employer === undefined ? undefined : world.employers[(employer.index + 1) % world.employers.length];
        if (employer === undefined || other === undefined || other === employer) break;
        const from = employerRef(employer);
        actions.push({ kind: 'fact', githubId, at: at(), by: owner, fact: 'company_stage', value: 'startup' });
        actions.push({ kind: 'employer', githubId, at: at(), by: owner, employer: employerRef(other) });
        const decision =
          person.intent.special === 'employer_change_confirm'
            ? 'confirm'
            : person.intent.special === 'employer_change_clear'
              ? 'clear'
              : null;
        if (decision !== null) actions.push({ kind: 'decision', githubId, at: at(), by: owner, decision, from });
        break;
      }
      case 'notes_labels':
        actions.push({ kind: 'note', githubId, at: at(), by: owner, body: 'Met at a meetup; follow up next quarter.' });
        actions.push({
          kind: 'note',
          githubId,
          at: at(),
          by: member,
          body: 'Followed up: interested in the paid plan.',
        });
        break;
      default:
        break;
    }
  }

  // The partial requalification (E11): one request of the owner on a selection of the primary project.
  const selection: number[] = [];
  for (let local = 0; local < primary.personCount; local += 1) {
    const index = primary.personOffset + local;
    const special = local < specialCount ? world.person(index).intent.special : null;
    if (special === 'requalified' || (special === null && local % REQUALIFY_EVERY === REQUALIFY_EVERY - 1)) {
      selection.push(PERSON_ID_BASE + index);
    }
  }
  const [first] = selection;
  if (first !== undefined)
    actions.push({ kind: 'requalify', githubId: first, githubIds: selection, at: at(), by: owner });
  return actions;
}
