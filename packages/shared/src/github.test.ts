import { describe, expect, it } from 'vitest';
import { apiEnvSchema, workerEnvSchema } from './env.js';
import {
  alertKinds,
  compareRepoAddInputSchema,
  githubAppManifestInputSchema,
  githubAppViewSchema,
  grantedRepoSchema,
  manifestFormViewSchema,
  parseRepoFullName,
  repoAddInputSchema,
} from './github.js';
import { jobDataSchemas, secretLikeFields } from './jobs.js';

describe('the name of a repository to follow (fiche 11, maquette « owner/nom ou URL GitHub »)', () => {
  it.each([
    ['acme/app', 'acme/app'],
    ['  Acme/App.js  ', 'Acme/App.js'],
    ['https://github.com/acme/app', 'acme/app'],
    ['https://www.github.com/acme/app/', 'acme/app'],
    ['http://github.com/acme/app.git', 'acme/app'],
    ['acme/my_repo-2', 'acme/my_repo-2'],
  ])('%s gives %s', (input, expected) => {
    expect(parseRepoFullName(input)).toBe(expected);
  });

  it.each([
    'acme',
    'acme/app/tree/main',
    'https://gitlab.com/acme/app',
    '-acme/app',
    'ac--me/app',
    'acme/..',
    'acme/.',
    'acme/a b',
    '',
  ])('%s is refused', (input) => {
    expect(parseRepoFullName(input)).toBeNull();
    expect(repoAddInputSchema.safeParse({ full_name: input, mode: 'compare' }).success).toBe(false);
  });
});

describe('the variables of GitHub (fiche 11)', () => {
  const api = {
    DATABASE_URL: 'postgres://x',
    PUBLIC_URL: 'https://audience.example',
    ROOT_EMAIL: 'owner@example.com',
    SECRET_KEY: btoa('a'.repeat(32)),
    SMTP_HOST: 'smtp.example',
    SMTP_PORT: '25',
    SMTP_FROM_EMAIL: 'noreply@example.com',
  };
  const worker = { ...api, SECRET_KEY: btoa('b'.repeat(32)) };

  it('GitHub by default; the fake GitHub in development, without a trailing slash; never another protocol', () => {
    expect(apiEnvSchema.parse(api).GITHUB_URL).toBe('https://github.com');
    expect(workerEnvSchema.parse(worker).GITHUB_API_URL).toBe('https://api.github.com');
    expect(apiEnvSchema.parse({ ...api, GITHUB_URL: 'http://localhost:55010/' }).GITHUB_URL).toBe(
      'http://localhost:55010',
    );
    expect(workerEnvSchema.safeParse({ ...worker, GITHUB_API_URL: 'file:///etc/passwd' }).success).toBe(false);
    // The api never keeps GITHUB_API_URL nor the worker GITHUB_URL: each process parses its own variables.
    expect('GITHUB_API_URL' in apiEnvSchema.parse({ ...api, GITHUB_API_URL: 'https://x.example' })).toBe(false);
  });
});

describe('the jobs of fiche 11 carry no secret (fiche 03, T03.6)', () => {
  it('T03.6 github.manifest_exchange carries its code (allowed) and exchange_started_at; the other jobs of fiche 11 carry ids only', () => {
    expect(secretLikeFields('github.manifest_exchange', jobDataSchemas['github.manifest_exchange'])).toEqual([
      'github.manifest_exchange.code',
    ]);
    for (const queue of ['github.installation_refresh', 'github.repo_lookup', 'sync.own_repo'] as const) {
      expect(secretLikeFields(queue, jobDataSchemas[queue])).toEqual([]);
    }
    expect(
      jobDataSchemas['github.manifest_exchange'].safeParse({
        github_app_id: 1,
        code: 'c',
        exchange_started_at: 'yesterday',
      }).success,
    ).toBe(false);
  });
});

describe('the addresses of GitHub the console follows (fiche 11, AGENTS.md §9)', () => {
  const ready = {
    status: 'ready',
    slug: 'gitaudience-acme',
    ownerLogin: 'acme',
    htmlUrl: 'https://github.com/apps/gitaudience-acme',
    installUrl: 'https://github.com/apps/gitaudience-acme/installations/new',
    permissions: {},
  };

  it('the action of the manifest and the links of the App are http or https only', () => {
    expect(
      manifestFormViewSchema.safeParse({ action: 'https://github.com/settings/apps/new', manifest: '{}' }).success,
    ).toBe(true);
    expect(
      manifestFormViewSchema.safeParse({ action: 'http://localhost:55010/settings/apps/new', manifest: '{}' }).success,
    ).toBe(true);
    for (const action of ['javascript:alert(1)', 'data:text/html,x', 'ftp://github.com/x']) {
      expect(manifestFormViewSchema.safeParse({ action, manifest: '{}' }).success, action).toBe(false);
    }
    expect(githubAppViewSchema.safeParse(ready).success).toBe(true);
    expect(githubAppViewSchema.safeParse({ ...ready, htmlUrl: 'javascript:alert(1)' }).success).toBe(false);
    expect(githubAppViewSchema.safeParse({ ...ready, installUrl: 'data:text/html,x' }).success).toBe(false);
  });
});

describe('v17 multi-App GitHub schemas (fiche 11, #116)', () => {
  it('grantedRepoSchema requires ownerId and isPrivate; alertKinds includes repo_private', () => {
    expect(alertKinds).toContain('repo_private');
    const valid = {
      githubId: 101,
      ownerId: 42,
      fullName: 'acme/orbit',
      description: 'Orbit repo',
      stargazerCount: 250,
      isPrivate: false,
    };
    expect(grantedRepoSchema.safeParse(valid).success).toBe(true);
    expect(grantedRepoSchema.safeParse({ ...valid, isPrivate: true }).success).toBe(true);
    expect(grantedRepoSchema.safeParse({ ...valid, ownerId: undefined }).success).toBe(false);
    expect(grantedRepoSchema.safeParse({ ...valid, isPrivate: undefined }).success).toBe(false);
    expect(grantedRepoSchema.safeParse({ ...valid, ownerId: 0 }).success).toBe(false);
  });

  it('githubAppManifestInputSchema restricts return_to to /projects/new or /settings/github', () => {
    expect(
      githubAppManifestInputSchema.safeParse({
        owner_login: 'acme',
        owner_type: 'organization',
        return_to: '/projects/new',
      }).success,
    ).toBe(true);
    expect(
      githubAppManifestInputSchema.safeParse({
        owner_login: 'octocat',
        owner_type: 'user',
        return_to: '/settings/github',
      }).success,
    ).toBe(true);
    for (const return_to of ['https://evil.example', '//evil.example', '/p/orbit', '/settings/members', '']) {
      expect(
        githubAppManifestInputSchema.safeParse({ owner_login: 'acme', owner_type: 'organization', return_to }).success,
        return_to,
      ).toBe(false);
    }
    expect(compareRepoAddInputSchema.parse({ full_name: 'https://github.com/acme/rival/' })).toEqual({
      full_name: 'acme/rival',
    });
  });
});
