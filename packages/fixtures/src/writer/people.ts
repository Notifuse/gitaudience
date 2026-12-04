import { listTargetProfiles } from '@gitaudience/db/config/read';
import { readPersonIdsByGithubId } from '@gitaudience/db/people/read';
import { addPersonLabels, createSavedFilter } from '@gitaudience/db/people/write';
import type { PeopleFilter } from '@gitaudience/shared';
import { worldProfiles } from '../world/config.js';
import { specialCases } from '../world/plan.js';
import type { World } from '../world/types.js';
import { rootMemberId } from './instance.js';
import { requirePrimaryProjectId } from './repos.js';
import { runTx, type WriterStep } from './step.js';

const NEWSLETTER_EVERY = 37;
const SLICE = 1000;

function worldLabels(world: World): Map<string, number[]> {
  const labels = new Map<string, number[]>([
    ['champion', []],
    ['follow-up', []],
    ['newsletter', []],
  ]);
  const primary = world.projects.find((project) => project.primary) ?? world.projects[0];
  if (primary === undefined) return labels;
  const special = Math.min(primary.personCount, specialCases.length);
  for (let local = 0; local < special; local += 1) {
    const person = world.person(primary.personOffset + local);
    if (person.intent.special !== 'notes_labels') continue;
    labels.get('champion')?.push(person.githubId);
    labels.get('follow-up')?.push(person.githubId);
  }
  for (let local = 1; local < primary.personCount; local += NEWSLETTER_EVERY) {
    labels.get('newsletter')?.push(world.person(primary.personOffset + local).githubId);
  }
  return labels;
}

export const labelsAndFiltersStep: WriterStep = {
  step: 8,
  fiche: '19',
  name: 'labels and saved filters',
  async run(ctx) {
    const { db, world } = ctx;
    const tx = runTx(ctx);
    const projectId = await requirePrimaryProjectId(db, world);
    let order = 0;
    for (const [label, githubIds] of worldLabels(world)) {
      order += 1;
      const labelId = `00000000-0000-4000-e000-${order.toString(16).padStart(12, '0')}`;
      for (let start = 0; start < githubIds.length; start += SLICE) {
        const ids = await readPersonIdsByGithubId(db, projectId, githubIds.slice(start, start + SLICE));
        await tx((t) => addPersonLabels(t, projectId, [...ids.values()], label, labelId));
      }
    }
    const owner = await rootMemberId(db, world);
    const profiles = await listTargetProfiles(db, projectId);
    const profileId = (name: string) => {
      const profile = profiles.find((item) => item.name === name);
      if (profile === undefined) throw new Error(`no target profile ${name} in the base`);
      return String(profile.id);
    };
    const filters: Array<[string, PeopleFilter]> = [
      ['Newsletter', { labels: ['newsletter'] }],
      ['Senior and above', { facts: { seniority: { range: { from: 'senior' } } } }],
      ['Startups', { facts: { company_stage: { values: ['startup'] } } }],
      ['Automation: high', { profiles: { [profileId(worldProfiles.p1.name)]: { min: 'high' } } }],
      ['Founders: medium or better', { profiles: { [profileId(worldProfiles.p2.name)]: { min: 'medium' } } }],
      [
        'Security: low or better',
        { profiles: { [profileId(worldProfiles.p4.name)]: { min: 'low', fresh_only: true } } },
      ],
      ['Students', { facts: { roles: { values: ['student'] } } }],
      ['Agencies', { profiles: { [profileId(worldProfiles.p3.name)]: { min: 'low' } } }],
    ];
    for (const [name, filter] of filters) {
      await tx((t) => createSavedFilter(t, projectId, { name, filter, createdBy: owner }));
    }
  },
};
