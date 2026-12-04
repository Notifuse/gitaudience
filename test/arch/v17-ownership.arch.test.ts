import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findV17OwnershipWrites, productionFiles } from '../../scripts/state-writes.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const fixtures = fileURLToPath(new URL('./fixtures/v17-ownership/', import.meta.url));

async function found(root: string) {
  const writes = await findV17OwnershipWrites(root, await productionFiles(root));
  return writes.map(({ file, kind, table, column }) => `${file}: ${kind} ${table}.${column}`);
}

describe('writes of the v17 tables and columns (model §2.6, fiche 01)', () => {
  it('T01.10 lock_dossiers, labels, target_profiles, projects, instance_settings and locks are written by their own write.ts only', async () => {
    expect(await found(repoRoot)).toEqual([]);
  });

  it('T01.10 the search finds each kind of forbidden write and accepts the v17 owners and fixtures/write.ts deletes', async () => {
    expect((await found(fixtures)).sort()).toEqual(
      [
        'apps/api/src/config/service.ts: delete lock_dossiers.*',
        'apps/api/src/config/service.ts: insert labels.*',
        'apps/api/src/config/service.ts: update projects.?',
        'packages/db/src/config/write.ts: update projects.mcp_server_name',
        'packages/db/src/config/write.ts: update locks.tools_seen',
        'packages/db/src/enrichment/write.ts: update projects.mcp_server_name',
        'packages/db/src/enrichment/write.ts: insert target_profiles.*',
        'packages/db/src/github/write.ts: update projects.repo_full_name',
        'packages/db/src/instance/write.ts: update projects.onboarding_step',
        'packages/db/src/projects/write.ts: update projects.profiles_revision',
        'packages/db/src/projects/write.ts: update projects.enrichment_opened_at',
        'packages/db/src/projects/write.ts: update instance_settings.github_points_per_hour',
        'packages/db/src/sync/write.ts: insert locks.tools_seen',
        'packages/db/src/sync/write.ts: insert projects.highlighted_reports',
        'packages/db/src/sync/write.ts: conflict-update projects.highlighted_reports',
      ].sort(),
    );
  });
});

async function sources(dir: string): Promise<{ file: string; text: string }[]> {
  const found: { file: string; text: string }[] = [];
  for (const entry of await readdir(join(repoRoot, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await sources(path)));
    else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name))
      found.push({ file: path, text: await readFile(join(repoRoot, path), 'utf8') });
  }
  return found;
}

function functionBody(text: string, name: string): string {
  const start = text.search(new RegExp(`^(export )?(async )?function ${name}\\b`, 'm'));
  if (start < 0) throw new Error(`no function ${name}`);
  const rest = text.slice(start + 1);
  const next = rest.search(/^(export |async |function |const |interface |type )/m);
  return next < 0 ? text.slice(start) : text.slice(start, start + 1 + next);
}

describe('T01.10 publication, onboarding, project ownership and sub-agent tools (v17, model §2.6)', () => {
  it('T01.10 OnboardingService imports no write.ts and delegates to ConfigService, GithubService and ProjectsService', async () => {
    const text = await readFile(join(repoRoot, 'apps/api/src/projects/onboarding.service.ts'), 'utf8');
    expect(text).not.toMatch(/from '@gitaudience\/db\/[^']+\/write'/);
    expect(text).toMatch(/this\.config\.importDraft\(tx,/);
    expect(text).toMatch(/this\.github\.replaceCompareRepos\(tx,/);
    expect(text).toMatch(/this\.projects\.recordAiImport\(tx,/);
    expect(text).toMatch(/this\.config\.publishInitial\(tx,/);
    expect(text).toMatch(/this\.projects\.advanceOnboarding\(tx,/);

    const projectsModule = await readFile(join(repoRoot, 'apps/api/src/projects/projects.module.ts'), 'utf8');
    expect(projectsModule).toMatch(/ConfigModule/);
    expect(projectsModule).toMatch(/GithubModule/);

    const agentClient = await readFile(join(repoRoot, 'apps/api/src/projects/project-agent-client.service.ts'), 'utf8');
    expect(agentClient).not.toMatch(/from '@gitaudience\/db\/[^']+\/write'/);
    expect(agentClient).toMatch(/this\.projects\.setAgentClient\(tx,/);
    expect(agentClient).toMatch(/this\.config\.resetSubagentsForClient\(tx,/);
  });

  it('T01.10 ConfigPublicationService imports no write.ts and delegates to ConfigService, ProjectsService and GithubService with tx (#146)', async () => {
    const text = await readFile(join(repoRoot, 'apps/api/src/projects/config-publication.service.ts'), 'utf8');
    expect(text).not.toMatch(/from '@gitaudience\/db\/[^']+\/write'/);
    expect(text).toMatch(/this\.config\.lockDraftForPublication\(tx,/);
    expect(text).toMatch(/this\.projects\.setHighlightedReports\(tx,/);
    expect(text).toMatch(/this\.config\.publish\(tx,/);
    expect(text).toMatch(/this\.github\.syncCompareRepos\(tx,/);
    const config = await readFile(join(repoRoot, 'apps/api/src/config/config.controller.ts'), 'utf8');
    expect(config).not.toMatch(/@Post\('publish'\)/);
  });

  it('T01.10 ConfigModule never imports ProjectsModule or InstanceModule; GithubModule API never imports ProjectsModule', async () => {
    const config = await sources('apps/api/src/config');
    expect(config.filter(({ text }) => /from '\.\.\/(projects|instance)\//.test(text)).map(({ file }) => file)).toEqual(
      [],
    );
    for (const file of [
      'apps/api/src/github/github.module.ts',
      'apps/api/src/github/github.service.ts',
      'apps/api/src/github/github.controller.ts',
    ]) {
      const text = await readFile(join(repoRoot, file), 'utf8');
      expect([file, /from '\.\.\/projects\//.test(text)]).toEqual([file, false]);
    }
  });

  it('T01.10 packages/db/src/migrator imports no write.ts other than lifecycle', async () => {
    const migrator = await sources('packages/db/src/migrator');
    const forbidden = migrator.flatMap(({ file, text }) =>
      [...text.matchAll(/from '\.\.\/([^']+)\/write\.js'/g)]
        .map((match) => match[1])
        .filter((mod) => mod !== 'lifecycle')
        .map((mod) => `${file}: ${mod}/write`),
    );
    expect(forbidden).toEqual([]);
  });

  it('T01.10 SyncModule imports only updateProjectRepoMeta from projects/write', async () => {
    const syncSources = await sources('apps/api/src/sync');
    for (const { file, text } of syncSources) {
      for (const match of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*'@gitaudience\/db\/projects\/write'/g)) {
        const names = (match[1] ?? '')
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        expect([file, names]).toEqual([file, ['updateProjectRepoMeta']]);
      }
      expect([file, /import\s+\*\s+as\s+\w+\s+from\s*'@gitaudience\/db\/projects\/write'/.test(text)]).toEqual([
        file,
        false,
      ]);
    }
  });

  it('T01.10 the fact: keys leave projects.highlighted_reports in writePublication of config/write.ts only', async () => {
    const write = await readFile(join(repoRoot, 'packages/db/src/config/write.ts'), 'utf8');
    const writers = write
      .split('\n')
      .filter((line) => /highlightedReports:/.test(line) && !/projects\.highlightedReports|: unknown;/.test(line));
    expect(writers.map((line) => line.trim())).toEqual([
      'highlightedReports: highlightedReportsFor(settings.highlightedReports, config),',
    ]);
    expect(functionBody(write, 'writePublication')).toMatch(/highlightedReports: highlightedReportsFor\(/);
    for (const file of [
      'packages/db/src/projects/write.ts',
      'packages/db/src/instance/write.ts',
      'apps/api/src/instance/instance.service.ts',
      'apps/api/src/projects/projects.service.ts',
      'apps/api/src/projects/onboarding.service.ts',
      'apps/api/src/projects/config-publication.service.ts',
    ]) {
      const text = await readFile(join(repoRoot, file), 'utf8');
      expect([file, /['`]fact:/.test(text)]).toEqual([file, false]);
    }
  });

  it('T01.10 enrichment/write.ts never resets subagent tool columns; projects/write.ts resets them with mcp_server_name', async () => {
    const enrichment = await readFile(join(repoRoot, 'packages/db/src/enrichment/write.ts'), 'utf8');
    const resets =
      /(subagentToolsCheckedAt|subagentMode|subagentToolsMissingAt)\s*:\s*null|(subagent_tools_checked_at|subagent_mode|subagent_tools_missing_at)\s*=\s*NULL/i;
    expect(enrichment).not.toMatch(resets);
    const body = functionBody(
      await readFile(join(repoRoot, 'packages/db/src/projects/write.ts'), 'utf8'),
      'setProjectMcpServerName',
    );
    for (const column of [
      'subagentToolsCheckedAt: null',
      'subagentMode: null',
      'subagentToolsMissingAt: null',
      'mcpServerNameChangedAt: now',
    ]) {
      expect(body).toContain(column);
    }
  });

  it('T01.11 apps/api/src/cli.ts never passes checkEndpoint and check-endpoints.ts holds only the hardcoded prod endpoint without env reads', async () => {
    const cli = await readFile(join(repoRoot, 'apps/api/src/cli.ts'), 'utf8');
    expect(cli).not.toContain('checkEndpoint');
    expect(cli).not.toContain('fake-check');
    expect(cli).not.toContain('CHECK_SERVICE_URL');
    expect(cli).not.toContain('CHECK_TARGET');

    const endpoints = await readFile(join(repoRoot, 'apps/api/src/projects/check-endpoints.ts'), 'utf8');
    expect(endpoints).not.toContain('process.env');
    expect(endpoints).not.toContain('CHECK_SERVICE_URL');
    expect(endpoints).not.toContain('CHECK_TARGET');
    expect(endpoints).toContain('origin: CHECK_ORIGIN,');
    expect(endpoints).not.toMatch(/checkdev|CHECK_ORIGINS/);
    expect(endpoints.match(/BEGIN PUBLIC KEY/g)).toHaveLength(1);
  });
});
