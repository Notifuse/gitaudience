import { Module } from '@nestjs/common';
import { GithubController } from './github.controller.js';
import { GithubService } from './github.service.js';

/**
 * GithubModule in the api (fiche 01, fiche 11): the App by manifest, the
 * returns of GitHub, the followed repositories. It never loads the GitHub
 * client: the api only sends jobs and uses a derived manifest signing key. Its job part is
 * GithubJobsModule (github-jobs.module.ts), loaded by the worker.
 */
@Module({ controllers: [GithubController], providers: [GithubService], exports: [GithubService] })
export class GithubModule {}
