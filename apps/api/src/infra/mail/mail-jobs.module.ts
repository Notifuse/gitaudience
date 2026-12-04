import type { WorkerEnv } from '@gitaudience/shared';
import { type DynamicModule, Module } from '@nestjs/common';
import { ENV } from '../tokens.js';
import { AlertMailJobs } from './alert-mail.js';
import { MAILER, type Mailer, smtpMailer } from './mail.module.js';

export interface MailJobsModuleOptions {
  /** Replaces the SMTP mailer (tests). */
  mailer?: Mailer;
}

/** The job part of MailModule (fiche 01: `mail.send` in MailModule), loaded by the worker only. */
@Module({})
export class MailJobsModule {
  static register(options: MailJobsModuleOptions = {}): DynamicModule {
    return {
      module: MailJobsModule,
      providers: [
        options.mailer === undefined
          ? { provide: MAILER, useFactory: (env: WorkerEnv) => smtpMailer(env), inject: [ENV] }
          : { provide: MAILER, useValue: options.mailer },
        AlertMailJobs,
      ],
    };
  }
}
