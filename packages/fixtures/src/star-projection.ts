import { syncRules } from '@gitaudience/shared';
import { worldProjectPeople } from './world/build.js';
import { peopleTeamPlan } from './world/team.js';
import type { World } from './world/types.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

interface ProjectedStar {
  githubId: number;
  starredAt: Date;
  removedAt: Date | null;
  goneAt: Date | null;
  profileChangedAt: Date | null;
}

export interface ProjectedRepoStars {
  projectSlug: string;
  githubId: number;
  fullName: string;
  beforeExclusions: Map<number, Date>;
  active: Map<number, Date>;
  publicCount: number;
  lastStatus: 'complete' | 'incomplete' | null;
}

export interface FixtureStarProjection {
  repos: ProjectedRepoStars[];
  presentBeforeExclusions: Set<number>;
  presentBeforeExclusionsByProject: Map<string, Set<number>>;
  exclusions: { projectSlug: string; githubId: number; by: string; at: Date }[];
}

/**
 * Independent observation oracle, not a second writer: only own stars, physical
 * presence before E20, and executable exclusions per project. Dates select
 * GitHub snapshots; step order selects when team deletions happen. No writer
 * helpers or DB results.
 */
export function projectFixtureStars(world: World, throughStep: number = 9): FixtureStarProjection {
  const reached = Math.min(throughStep, world.meta.stage === 'day1' ? 5 : world.meta.stage === 'calibration' ? 6 : 9);
  const primary = world.projects.find((project) => project.primary) ?? world.projects[0];
  const actions: FixtureStarProjection['exclusions'] = [];
  if (reached >= 8 && primary !== undefined) {
    for (const action of peopleTeamPlan(world)) {
      if (action.kind === 'exclude') {
        actions.push({ projectSlug: primary.slug, githubId: action.githubId, by: action.by, at: action.at });
      }
    }
  }

  const presentBeforeExclusions = new Set<number>();
  const presentBeforeExclusionsByProject = new Map<string, Set<number>>();
  const repos: ProjectedRepoStars[] = [];

  for (const project of world.projects) {
    const repo = project.ownRepo;
    const projectPresent = new Set<number>();
    presentBeforeExclusionsByProject.set(project.slug, projectPresent);
    if (reached < 1) continue;

    const own: ProjectedStar[] = [];
    for (const person of worldProjectPeople(world, project)) {
      for (const star of person.ownStars) {
        if (star.repo !== repo.key) continue;
        own.push({
          ...star,
          githubId: person.githubId,
          goneAt: person.goneAt,
          profileChangedAt: person.profileChange?.at ?? null,
        });
      }
    }
    own.sort((a, b) => a.starredAt.getTime() - b.starredAt.getTime() || a.githubId - b.githubId);

    const times = new Set<number>(reached >= 3 ? [world.timeline.firstPass.getTime()] : []);
    if (reached >= 7) {
      const latest = world.meta.now.getTime() - HOUR;
      times.add(latest);
      if (world.meta.scenario !== 'perf') {
        for (const star of own) {
          for (const date of [star.starredAt, star.removedAt, star.goneAt, star.profileChangedAt]) {
            if (date === null || date <= world.timeline.firstPass) continue;
            const day = Math.floor(date.getTime() / DAY) * DAY;
            const next = day + HOUR > date.getTime() ? day + HOUR : day + DAY + HOUR;
            if (next < latest) times.add(next);
          }
        }
      }
    }
    const plans: { time: number; failedLot: number | null }[] = [...times]
      .sort((a, b) => a - b)
      .map((time) => ({ time, failedLot: null }));
    if (reached >= 7) {
      for (const incident of project.syncIncidents) {
        if (incident.repo === repo.key) plans.push({ time: world.meta.now.getTime(), failedLot: incident.failedLot });
      }
    }
    let active = new Map<number, Date>();
    let publicCount =
      repo.stargazerCountApi ??
      own.filter((star) => star.starredAt <= repo.addedAt && (star.removedAt === null || star.removedAt > repo.addedAt))
        .length;
    let lastStatus: ProjectedRepoStars['lastStatus'] = null;
    for (const plan of plans) {
      const visible = own.filter(
        (star) =>
          star.starredAt.getTime() <= plan.time &&
          (star.removedAt === null || star.removedAt.getTime() > plan.time) &&
          (star.goneAt === null || star.goneAt.getTime() > plan.time),
      );
      const limit =
        plan.failedLot === null
          ? visible.length
          : Math.max(0, plan.failedLot - 1) * syncRules.pageSize * syncRules.pagesPerLot;
      const seen = visible.slice(0, limit);
      const complete =
        plan.failedLot === null &&
        (world.meta.sample !== null || publicCount === 0 || visible.length >= publicCount * syncRules.publicCountFloor);
      if (complete) active = new Map();
      for (const star of seen) {
        active.set(star.githubId, star.starredAt);
        presentBeforeExclusions.add(star.githubId);
        projectPresent.add(star.githubId);
      }
      lastStatus = complete ? 'complete' : 'incomplete';
      publicCount = repo.real && repo.stargazerCountApi !== null ? repo.stargazerCountApi : visible.length;
    }
    repos.push({
      projectSlug: project.slug,
      githubId: repo.githubId,
      fullName: repo.fullName,
      beforeExclusions: active,
      active: new Map(active),
      publicCount,
      lastStatus,
    });
  }

  actions.sort((a, b) => a.at.getTime() - b.at.getTime() || a.githubId - b.githubId);
  const excludedByProject = new Map<string, Set<number>>();
  const exclusions = actions.filter((action) => {
    const present = presentBeforeExclusionsByProject.get(action.projectSlug);
    const seen = excludedByProject.get(action.projectSlug) ?? new Set<number>();
    if (present === undefined || !present.has(action.githubId) || seen.has(action.githubId)) return false;
    seen.add(action.githubId);
    excludedByProject.set(action.projectSlug, seen);
    return true;
  });
  for (const repo of repos) {
    const excluded = excludedByProject.get(repo.projectSlug);
    if (excluded !== undefined) for (const githubId of excluded) repo.active.delete(githubId);
  }
  return { repos, presentBeforeExclusions, presentBeforeExclusionsByProject, exclusions };
}
