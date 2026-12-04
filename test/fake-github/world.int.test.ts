import { buildWorld, githubView, worldPeople } from '@gitaudience/fixtures';
import { afterEach, describe, expect, it } from 'vitest';
import { type FakeGithub, startFakeGithub } from './server.js';
import { fakeGithubWorldSchema } from './world.js';

let fake: FakeGithub | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

const now = new Date('2026-11-18T00:00:00.000Z');

describe('fake GitHub loaded with the world of the fictitious data (fiche 23)', () => {
  it('the GitHub view of the dev world is a valid state, with as many users, stars, organisations and lists as the world', async () => {
    const world = buildWorld({ scenario: 'dev', seed: 1, now });
    const view = fakeGithubWorldSchema.parse(githubView(world));
    const people = [...worldPeople(world)];
    const present = people.filter((person) => person.goneAt === null);

    fake = await startFakeGithub({ world: view });
    const summary = await (await fetch(`${fake.url}/__fake/world`)).json();
    const activeStars = (key: string) =>
      present.filter((person) => person.ownStars.some((star) => star.repo === key && star.removedAt === null)).length;
    expect(summary).toEqual({
      repositories: view.repositories.length,
      users: present.length,
      organizations: world.orgs.length,
      stargazers: Object.fromEntries(
        world.repos.filter((repo) => repo.mode === 'own').map((repo) => [repo.fullName, activeStars(repo.key)]),
      ),
      starredLists: present.filter((person) => person.starredList.state !== 'hidden').length,
      hiddenLists: present.filter((person) => person.starredList.state === 'hidden').length,
      listedStars: present.reduce((sum, person) => sum + person.starredList.stars.length, 0),
    });
  });

  it('answers the public REST reads of a repository and of a user from the world', async () => {
    const world = buildWorld({ scenario: 'dev', seed: 1, now, people: 60 });
    fake = await startFakeGithub({ world: githubView(world) });
    const own = world.repos[0];
    const person = world.person(50);

    const repo = await fetch(`${fake.url}/repos/${own?.fullName}`);
    expect(repo.status).toBe(200);
    expect(await repo.json()).toMatchObject({ id: own?.githubId, full_name: own?.fullName });

    const user = await fetch(`${fake.url}/users/${person.login}`);
    expect(await user.json()).toMatchObject({ id: person.githubId, login: person.login });

    expect((await fetch(`${fake.url}/users/nobody-here`)).status).toBe(404);
  });

  it('T23.19 a world loaded alone (make seed-github) answers the stargazers in GraphQL, and its App installation grants its "own" repositories with their public count', async () => {
    const world = buildWorld({ scenario: 'dev', seed: 1, now, people: 60 });
    const view = githubView(world);
    fake = await startFakeGithub({ world: view });
    const own = view.repositories.find((repo) => repo.stargazers !== undefined);
    if (own === undefined) throw new Error('no own repository');
    const [owner, name] = own.nameWithOwner.split('/');
    const page = await fetch(`${fake.url}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query:
          'query Stargazers($owner: String!, $name: String!, $first: Int!) { repository { stargazers { totalCount } } }',
        variables: { owner, name, first: 100 },
      }),
    });
    const body = (await page.json()) as {
      data: { repository: { stargazers: { totalCount: number; edges: unknown[] } } };
    };
    expect(body.data.repository.stargazers.totalCount).toBe(own.stargazers?.length);
    expect(body.data.repository.stargazers.edges).toHaveLength(Math.min(100, own.stargazers?.length ?? 0));
    // The installation page creates the installation of the owner of the "own" repositories.
    const install = await fetch(`${fake.url}/apps/gitaudience-acme/installations/new`);
    expect(install.status).toBe(200);
    const repo = await fetch(`${fake.url}/repos/${own.nameWithOwner}`);
    expect(await repo.json()).toMatchObject({ full_name: own.nameWithOwner, stargazers_count: own.stargazerCount });
  });

  it('refuses the organizations of the stargazers as GitHub does to an App: each one null, with a FORBIDDEN error (#101)', async () => {
    const world = buildWorld({ scenario: 'dev', seed: 1, now, people: 60 });
    const view = githubView(world);
    fake = await startFakeGithub({ world: view });
    const own = view.repositories.find((repo) => repo.stargazers !== undefined);
    if (own === undefined) throw new Error('no own repository');
    const [owner, name] = own.nameWithOwner.split('/');
    const page = await fetch(`${fake.url}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query:
          'query Stargazers($owner: String!, $name: String!, $first: Int!) { repository { stargazers { edges { node { login organizations(first: 10) { nodes { login } } } } } } }',
        variables: { owner, name, first: 5 },
      }),
    });
    const body = (await page.json()) as {
      data: { repository: { stargazers: { edges: unknown[] } } };
      errors: { type: string; path: (string | number)[] }[];
    };
    expect(body.data.repository.stargazers.edges).toEqual([null, null, null, null, null]);
    expect(body.errors.map((error) => error.type)).toEqual([
      'FORBIDDEN',
      'FORBIDDEN',
      'FORBIDDEN',
      'FORBIDDEN',
      'FORBIDDEN',
    ]);
    expect(body.errors[0]?.path).toEqual(['repository', 'stargazers', 'edges', 0, 'node', 'organizations']);
  });

  it('an account that disappeared is not on GitHub any more', () => {
    const world = buildWorld({ scenario: 'dev', seed: 1, now });
    const gone = [...worldPeople(world)].filter((person) => person.goneAt !== null).map((person) => person.login);
    expect(gone.length).toBeGreaterThan(0);
    const logins = new Set(githubView(world).users.map((user) => user.login));
    expect(gone.filter((login) => logins.has(login))).toEqual([]);
  });
});

describe('the public organisations of a user by REST (#101)', () => {
  it('answers GET /users/{login}/orgs from the world, first page of per_page, 404 for an unknown login, the REST quota counted down', async () => {
    const world = buildWorld({ scenario: 'dev', seed: 1, now, people: 60 });
    const view = githubView(world);
    fake = await startFakeGithub({ world: view, restRemaining: 10 });
    const member = view.users.find((user) => user.organizations.length >= 2);
    if (member === undefined) throw new Error('no user with two organisations');
    const page = await fetch(`${fake.url}/users/${member.login}/orgs?per_page=1`);
    expect(page.status).toBe(200);
    expect(page.headers.get('x-ratelimit-remaining')).toBe('9');
    expect(((await page.json()) as { login: string }[]).map((org) => org.login)).toEqual(
      member.organizations.slice(0, 1),
    );
    const unknown = await fetch(`${fake.url}/users/nobody-here-${Date.now()}/orgs`);
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get('x-ratelimit-remaining')).toBe('8');
  });
});
