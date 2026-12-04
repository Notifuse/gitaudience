import { Module } from '@nestjs/common';
import { GithubAppAccess } from './app-access.js';
import { GithubClient } from './github-client.js';

/**
 * GitHub client (Octokit), worker only (fiche 01, T01.4): the REST calls of
 * fiche 11, the JWT of the App and its installation tokens. It needs the
 * SecretBox of CryptoModule, loaded in the worker only.
 */
@Module({
  providers: [GithubClient, GithubAppAccess],
  exports: [GithubClient, GithubAppAccess],
})
export class GithubClientModule {}
