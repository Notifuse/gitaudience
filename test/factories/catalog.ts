import { schema } from '@gitaudience/db';
import { defineFactory } from './factory.js';

const at = new Date('2026-11-17T09:00:00.000Z');

/** `github_repos`: a repository of the global catalog. */
export const githubRepoFactory = defineFactory(schema.githubRepos, (n) => ({
  githubId: 700_000 + n,
  fullName: `someone/repo-${n}`,
  description: null,
  topics: [],
  stargazerCount: 10 * n,
  metaUpdatedAt: at,
}));
export const makeGithubRepo = githubRepoFactory.make;
