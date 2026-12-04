import { DEFAULT_SUBAGENTS, defaultSubagentsFor } from '@gitaudience/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ClientAgentFileLink, ownAgentFileLinks, ownClientAgentFileLinks } from './agentFiles.js';

describe('project-scoped agent file download links', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps URLs valid across StrictMode replays and names files after projects.mcp_server_name', () => {
    const revoked = new Set<string>();
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      revoked.add(url);
    });
    const config = { subagents: DEFAULT_SUBAGENTS };
    let shown: { name: string; url: string }[] = [];
    const set = (links: { name: string; url: string }[]) => {
      shown = links;
    };
    const first = ownAgentFileLinks(config, 'gitaudience-orbit', set);
    first();
    const second = ownAgentFileLinks(config, 'gitaudience-orbit', set);
    expect(shown.map((link) => link.name)).toEqual(['gitaudience-orbit-crawler.md', 'gitaudience-orbit-decider.md']);
    for (const link of shown) expect(revoked.has(link.url)).toBe(false);
    second();
    for (const link of shown) expect(revoked.has(link.url)).toBe(true);
  });

  it('T14.48 generates client-specific files and install paths for claude, codex and agy with StrictMode-safe URL cleanup', () => {
    const revoked = new Set<string>();
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      revoked.add(url);
    });
    const params = { mcpServerName: 'ga-orbit', projectSlug: 'orbit' };

    for (const [client, expectedPaths] of [
      ['claude', ['~/.claude/agents/ga-orbit-crawler.md', '~/.claude/agents/ga-orbit-decider.md']],
      [
        'codex',
        [
          '~/.codex/agents/ga-orbit-crawler.toml',
          '~/.codex/agents/ga-orbit-decider.toml',
          '~/.agents/skills/ga-orbit/SKILL.md',
        ],
      ],
      [
        'agy',
        [
          '~/.gemini/config/agents/ga-orbit-crawler.md',
          '~/.gemini/config/agents/ga-orbit-decider.md',
          '~/.gemini/config/skills/ga-orbit/SKILL.md',
        ],
      ],
    ] as const) {
      let shown: ClientAgentFileLink[] = [];
      const dispose = ownClientAgentFileLinks(client, { subagents: defaultSubagentsFor(client) }, params, (links) => {
        shown = links;
      });
      expect(
        shown.map((l) => l.installPath),
        client,
      ).toEqual(expectedPaths);
      for (const link of shown) expect(revoked.has(link.url)).toBe(false);
      dispose();
      for (const link of shown) expect(revoked.has(link.url)).toBe(true);
    }
  });
});
