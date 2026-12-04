import { describe, expect, it } from 'vitest';
import { projectFixtureStars } from './star-projection.js';
import { buildWorld } from './world/build.js';
import type { World, WorldPerson, WorldProject } from './world/types.js';

const now = new Date('2026-11-18T00:00:00Z');
const at = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

function example(stage: World['meta']['stage'] = 'full'): World {
  const base = buildWorld({ scenario: 'dev', seed: 1, now, people: 60, stage });
  const firstProject = base.projects[0];
  if (firstProject === undefined) throw new Error('missing project');
  const repo = firstProject.ownRepo;
  const people: WorldPerson[] = [0, 1, 2].map((index) => ({
    ...base.person(index),
    projectRank: 1,
    goneAt: null,
    profileChange: null,
    ownStars: [
      { repo: repo.key, starredAt: index === 1 ? at(30) : at(200_000), removedAt: index === 0 ? at(30) : null },
    ],
  }));
  const incident = { projectRank: 1, repo: repo.key, at: now, failedLot: 2 };
  const project: WorldProject = {
    ...firstProject,
    personOffset: 0,
    personCount: people.length,
    ownRepo: repo,
    syncIncidents: [incident],
  };
  return {
    ...base,
    projects: [project],
    repos: [repo],
    personCount: people.length,
    person: (i) => {
      const person = people[i];
      if (person === undefined) throw new Error('missing person');
      return person;
    },
    syncIncidents: [incident],
  };
}

describe('T23.6 exact fixture star oracle', () => {
  it('keeps unseen old stars on incomplete and adds seen stars; no exclusion when below specialCases count', () => {
    const world = example();
    const projection = projectFixtureStars(world);
    const repo = projection.repos[0];
    expect([...(repo?.beforeExclusions.keys() ?? [])]).toEqual([
      world.person(0).githubId,
      world.person(2).githubId,
      world.person(1).githubId,
    ]);
    expect([...(repo?.active.keys() ?? [])].sort()).toEqual([
      world.person(0).githubId,
      world.person(1).githubId,
      world.person(2).githubId,
    ]);
    expect(projection.exclusions).toEqual([]);
    expect(repo?.publicCount).toBe(2);
  });

  it('writes no lot when the incident fails at lot 1', () => {
    const base = example();
    const projects = base.projects.map((project) => ({
      ...project,
      syncIncidents: project.syncIncidents.map((incident) => ({ ...incident, failedLot: 1 })),
    }));
    const world: World = {
      ...base,
      projects,
      syncIncidents: projects.flatMap((project) => project.syncIncidents),
    };
    expect([...(projectFixtureStars(world).repos[0]?.active.keys() ?? [])]).toEqual([
      world.person(0).githubId,
      world.person(2).githubId,
    ]);
  });

  it.each(['day1', 'calibration'] as const)('%s stops before E20 and daily passes', (stage) => {
    const world = example(stage);
    const projection = projectFixtureStars(world);
    expect([...(projection.repos[0]?.active.keys() ?? [])]).toEqual([
      world.person(0).githubId,
      world.person(2).githubId,
    ]);
    expect(projection.exclusions).toEqual([]);
  });

  it('does not invent an exclusion for a person never inserted, or stars for a gone account', () => {
    const base = example();
    const world: World = { ...base, person: (i) => ({ ...base.person(i), goneAt: at(300_000) }) };
    expect(projectFixtureStars(world).exclusions).toEqual([]);
    expect(projectFixtureStars(world).repos[0]?.active.size).toBe(0);
  });

  it('keeps the stars of each project repository apart, a person without any active star included', () => {
    const base = example();
    const first = base.projects[0];
    if (first === undefined) throw new Error('missing project');
    const secondRepo = {
      ...first.ownRepo,
      key: 'own-2',
      githubId: 987,
      fullName: 'other/repo',
      mode: 'own' as const,
      real: false,
      createdAt: at(400_000),
      addedAt: at(300_000),
      description: null,
      topics: [],
      language: null,
      stargazerCountApi: null,
    };
    const extraPeople: WorldPerson[] = [
      {
        ...base.person(0),
        index: 3,
        projectRank: 2,
        githubId: 2_000_000_000_003,
        ownStars: [{ repo: secondRepo.key, starredAt: at(200_000), removedAt: null }],
      },
      {
        ...base.person(2),
        index: 4,
        projectRank: 2,
        githubId: 2_000_000_000_004,
        ownStars: [{ repo: secondRepo.key, starredAt: at(200_000), removedAt: null }],
      },
    ];
    const secondProject: WorldProject = {
      ...first,
      rank: 2,
      slug: 'other',
      primary: false,
      personOffset: 3,
      personCount: 1,
      ownRepo: secondRepo,
      syncIncidents: [],
    };
    const world: World = {
      ...base,
      projects: [first, secondProject],
      repos: [...base.repos, secondRepo],
      personCount: 4,
      person: (i) => (i < 3 ? base.person(i) : (extraPeople[i - 3] ?? base.person(0))),
    };
    const projection = projectFixtureStars(world);
    expect(projection.repos[1]?.beforeExclusions.size).toBe(1);
    expect(projection.repos[1]?.active.size).toBe(1);
    const twoPeople: World = {
      ...world,
      projects: [first, { ...secondProject, personCount: 2 }],
      personCount: 5,
    };
    expect(projectFixtureStars(twoPeople).repos[1]?.beforeExclusions.size).toBe(2);
    expect(projectFixtureStars(twoPeople).repos[1]?.active.size).toBe(2);
    const noActive: World = {
      ...base,
      projects: [{ ...first, syncIncidents: [] }],
      syncIncidents: [],
      person: (i) => ({
        ...base.person(i),
        ownStars: base.person(i).ownStars.map((star) => ({ ...star, removedAt: at(2_000) })),
      }),
    };
    expect(projectFixtureStars(noActive).exclusions).toEqual([]);
    expect(projectFixtureStars(noActive).repos[0]?.active.size).toBe(0);
  });

  it('preserves the public sample total', () => {
    const base = example();
    const projects = base.projects.map((project) => ({
      ...project,
      ownRepo: { ...project.ownRepo, real: true, stargazerCountApi: 10_000 },
    }));
    const world: World = {
      ...base,
      meta: { ...base.meta, sample: { size: 3, total: 10_000 } },
      projects,
      repos: projects.map((project) => project.ownRepo),
    };
    const repo = projectFixtureStars(world).repos[0];
    expect(repo?.publicCount).toBe(10_000);
    expect(repo?.active.size).toBe(3);
  });
});

describe('demo exclusion composition (sample contract, fiche 20 & 23)', () => {
  it('excludes historical people with no active sample star and preserves the sample contract', () => {
    const world = buildWorld({ scenario: 'demo', seed: 1, now, people: 200 });
    const projection = projectFixtureStars(world);
    expect(world.meta.sample).toEqual({ size: 200, total: 210727 });
    expect(projection.exclusions).toHaveLength(3);
    for (const excluded of projection.exclusions) {
      expect(excluded.by).toBe('owner');
      expect(excluded.projectSlug).toBe('n8n');
      expect(projection.presentBeforeExclusions.has(excluded.githubId)).toBe(true);
      for (const repo of projection.repos) expect(repo.beforeExclusions.has(excluded.githubId)).toBe(false);
    }
    expect(projection.repos[0]?.active).toEqual(projection.repos[0]?.beforeExclusions);
  });
});
