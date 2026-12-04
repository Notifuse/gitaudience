import { Module } from '@nestjs/common';
import { GithubClientModule } from '../github-client/github-client.module.js';
import { GithubBudget } from './budget.js';
import { CompareStarJobs } from './compare-star.jobs.js';
import { PeopleOrgsJobs } from './people-orgs.jobs.js';
import { PeopleReposJobs } from './people-repos.jobs.js';
import { StarredJobs } from './starred.jobs.js';
import { SyncJobs } from './sync.jobs.js';

/**
 * Sync of the stargazers and starred lists, worker only (fiche 01): the
 * handlers of `sync.own_repo` and `sync.repo_removed` (fiche 12, fiche 22),
 * `sync.starred_plan` and `sync.starred_lot` (fiche 13), and the budget of
 * GitHub they share (fiche 03); (v16) `sync.compare_star_recompute`
 * (model §4.6, T03.10); `people.orgs` (#101) and `people.repos` (#144).
 * It needs the GitHub client, which the api never
 * loads (T01.4).
 */
@Module({
  imports: [GithubClientModule],
  providers: [GithubBudget, SyncJobs, StarredJobs, PeopleOrgsJobs, PeopleReposJobs, CompareStarJobs],
})
export class SyncModule {}
