import type { Executor } from '@gitaudience/db';
import { readInstanceSettings } from '@gitaudience/db/instance/read';
import {
  type ApiEnv,
  type DemoApiEnv,
  type MemberRole,
  type SettingsAboutView,
  settingsAboutViewSchema,
} from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import type { McpServerInfo, McpServerInfoSource } from '../infra/mcp/mcp-tool.js';
import { DB, DEMO_MODE, ENV } from '../infra/tokens.js';
import { installedVersion } from './version.js';

/**
 * InstanceModule (fiche 01, fiche 22, v17, #131, #153): installed version,
 * browser update-check gate (`RELEASE_CHECK_ENABLED`, owner only, never in
 * `DEMO_MODE`) and fixture marker. Writes only `instance_settings`
 * (`instance/write.ts`).
 */
@Injectable()
export class InstanceService implements McpServerInfoSource {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(DEMO_MODE) private readonly demoMode: boolean,
    @Inject(ENV) private readonly env: Pick<ApiEnv, 'RELEASE_CHECK_ENABLED'> | DemoApiEnv,
  ) {}

  async about(role: MemberRole): Promise<SettingsAboutView> {
    const settings = await readInstanceSettings(this.db);
    const releaseCheckEnabled =
      !this.demoMode && 'RELEASE_CHECK_ENABLED' in this.env && this.env.RELEASE_CHECK_ENABLED === true;
    const checkForUpdates = releaseCheckEnabled && role === 'owner';
    return settingsAboutViewSchema.parse({
      version: installedVersion(),
      checkForUpdates,
      fixture: settings.fixture,
    });
  }

  /** `serverInfo` of `/mcp` (model §4.1): the installed version. */
  async serverInfo(): Promise<McpServerInfo> {
    return { version: installedVersion() };
  }
}
