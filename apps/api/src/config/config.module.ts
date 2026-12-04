import { Module } from '@nestjs/common';
import { ConfigController } from './config.controller.js';
import { ConfigService } from './config.service.js';

/**
 * ConfigModule (fiche 01, fiche 16): draft, publication, versions, target
 * profiles, import by AI, and `publishInitial` for the step 5 of the
 * onboarding. Writes through `packages/db/src/config/write.ts` only (model
 * §2.6). It never imports InstanceModule (InstanceModule imports it, fiche 01).
 */
@Module({
  controllers: [ConfigController],
  providers: [ConfigService],
  exports: [ConfigService],
})
export class ConfigModule {}
