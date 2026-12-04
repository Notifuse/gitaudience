import { Module } from '@nestjs/common';
import { CompaniesController } from './companies.controller.js';
import { CompaniesService } from './companies.service.js';

/**
 * CompaniesModule (fiche 01, fiche 17), api part: the routes of the screen
 * Entreprises, reads only. It writes `companies` through its own
 * `write.ts`, in its job part (`companies.recompute`,
 * `CompaniesJobsModule`, worker).
 */
@Module({ controllers: [CompaniesController], providers: [CompaniesService] })
export class CompaniesModule {}
