import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '../config/config.module.js';
import { GithubModule } from '../github/github.module.js';
import { ConfigPublicationController } from './config-publication.controller.js';
import { ConfigPublicationService } from './config-publication.service.js';
import { OnboardingController } from './onboarding.controller.js';
import { OnboardingService } from './onboarding.service.js';
import { ProjectAgentClientService } from './project-agent-client.service.js';
import { ProjectLimitGuard } from './project-limit.guard.js';
import { ProjectScopeGuard } from './project-scope.guard.js';
import { ProjectsController } from './projects.controller.js';
import { ProjectsCoreModule } from './projects-core.module.js';

/**
 * ProjectsModule in the api (fiche 01, fiche 21, fiche 24, fiche 25): owns
 * `projects/write.ts`, exposes `/api/projects/*` CRUD, onboarding routes and
 * `/entitlement/check`, the publication of Consignes (`ConfigPublicationService`,
 * #146), and registers `ProjectScopeGuard` followed by
 * `ProjectLimitGuard` after `SessionGuard` (AuthModule is imported before
 * ProjectsModule in AppModule).
 */
@Module({
  imports: [ProjectsCoreModule, ConfigModule, GithubModule],
  controllers: [ProjectsController, OnboardingController, ConfigPublicationController],
  providers: [
    OnboardingService,
    ConfigPublicationService,
    ProjectAgentClientService,
    { provide: APP_GUARD, useClass: ProjectScopeGuard },
    { provide: APP_GUARD, useClass: ProjectLimitGuard },
  ],
  exports: [ProjectsCoreModule, OnboardingService, ProjectAgentClientService],
})
export class ProjectsModule {}
