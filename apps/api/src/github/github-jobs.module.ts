import { Module } from '@nestjs/common';
import { GithubClientModule } from '../github-client/github-client.module.js';
import { ProjectsCoreModule } from '../projects/projects-core.module.js';
import { GithubJobs } from './github.jobs.js';

/**
 * The job part of GithubModule, loaded by the worker only (fiche 01:
 * `github.*` in GithubModule, run by the worker). Imports ProjectsCoreModule
 * so `github.repo_lookup` (`kind: 'project'`) updates project metadata through
 * ProjectsService without importing `projects/write.ts` directly.
 */
@Module({ imports: [GithubClientModule, ProjectsCoreModule], providers: [GithubJobs] })
export class GithubJobsModule {}
