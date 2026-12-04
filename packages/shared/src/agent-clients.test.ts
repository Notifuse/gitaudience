import { describe, expect, it } from 'vitest';
import {
  AGENT_CLIENT_CATALOG,
  agentClientSchema,
  agentClients,
  DEFAULT_AGENT_CLIENT,
  defaultSubagentsFor,
  replaceRetiredModels,
  retiredModelClient,
} from './agent-clients.js';
import {
  DEFAULT_SUBAGENTS,
  importSchema,
  storedConfigDraftSchema,
  storedConfigSchema,
  subagentsSchema,
  subagentsSchemaFor,
} from './config.js';
import { applyImport } from './config-import.js';
import { projectAgentClientChangeSchema } from './projects.js';

describe('T16.29 MCP client catalog and subagent defaults (model §2.1, §4.7, §4.8, #125)', () => {
  it('T16.29 exposes verified models, efforts, isolation flags and defaults for claude, codex and agy', () => {
    expect(agentClients).toEqual(['claude', 'codex', 'agy']);
    expect(DEFAULT_AGENT_CLIENT).toBe('claude');

    expect(AGENT_CLIENT_CATALOG.claude.isolated).toBe(true);
    expect(AGENT_CLIENT_CATALOG.codex.isolated).toBe(false);
    expect(AGENT_CLIENT_CATALOG.agy.isolated).toBe(false);

    expect(AGENT_CLIENT_CATALOG.claude.supportsSubagentEffort).toBe(true);
    expect(AGENT_CLIENT_CATALOG.codex.supportsSubagentEffort).toBe(true);
    expect(AGENT_CLIENT_CATALOG.agy.supportsSubagentEffort).toBe(false);
    expect(AGENT_CLIENT_CATALOG.agy.efforts).toEqual([]);

    expect(defaultSubagentsFor('claude')).toEqual(DEFAULT_SUBAGENTS);
    expect(defaultSubagentsFor('claude')).toEqual({
      crawl: { model: 'opus', effort: 'medium' },
      decision: { model: 'opus', effort: 'medium' },
      parallel: 5,
      web_search: false,
    });
    expect(defaultSubagentsFor('codex', 3)).toEqual({
      crawl: { model: 'gpt-6.2-astra', effort: 'medium' },
      decision: { model: 'gpt-6.2-astra', effort: 'medium' },
      parallel: 3,
      web_search: false,
    });
    expect(defaultSubagentsFor('agy', 4)).toEqual({
      crawl: { model: 'pro' },
      decision: { model: 'pro' },
      parallel: 4,
      web_search: false,
    });
  });

  it('T16.29 the catalog offers no light model for any role: neither the light tier of Claude Code, nor gpt-6-luna, nor flash (#142)', () => {
    const ids = (client: (typeof agentClients)[number]) => AGENT_CLIENT_CATALOG[client].models.map((model) => model.id);
    expect(ids('claude')).toEqual(['sonnet', 'opus', 'fable', 'inherit']);
    expect(ids('codex')).toEqual([
      'gpt-6.2-sol',
      'gpt-6.2-astra',
      'gpt-6.1-terra',
      'gpt-6.1-sol',
      'gpt-6-sol',
      'gpt-6-astra',
    ]);
    expect(ids('agy')).toEqual(['pro', 'inherit']);
    for (const client of agentClients) {
      for (const model of AGENT_CLIENT_CATALOG[client].models) {
        expect(retiredModelClient(model.id), `${client}:${model.id}`).toBeNull();
      }
      const defaults = defaultSubagentsFor(client);
      expect(retiredModelClient(defaults.crawl.model), client).toBeNull();
      expect(retiredModelClient(defaults.decision.model), client).toBeNull();
    }
  });

  it('T16.29 a stored or entered setting that names a retired light model is read back as the default of its role, without a validation error (#142)', () => {
    expect(retiredModelClient('haiku')).toBe('claude');
    expect(retiredModelClient(' Haiku ')).toBe('claude');
    expect(retiredModelClient('claude-haiku-4-5')).toBe('claude');
    expect(retiredModelClient('gpt-6-luna')).toBe('codex');
    expect(retiredModelClient('gpt-5.6-luna')).toBe('codex');
    expect(retiredModelClient('flash')).toBe('agy');
    expect(retiredModelClient('FLASH')).toBe('agy');
    for (const kept of ['sonnet', 'opus', 'inherit', 'pro', 'gpt-6.2-sol', 'lunar-model', 'flashy', 'my-model']) {
      expect(retiredModelClient(kept), kept).toBeNull();
    }

    const stored = {
      crawl: { model: 'haiku', effort: 'low' },
      decision: { model: 'gpt-6-luna', effort: 'high' },
      parallel: 3,
      web_search: false,
    };
    const expected = {
      crawl: { model: 'opus', effort: 'medium' },
      decision: { model: 'gpt-6.2-astra', effort: 'medium' },
      parallel: 3,
      web_search: false,
    };
    expect(replaceRetiredModels(stored)).toEqual(expected);
    expect(replaceRetiredModels({ ...stored, crawl: { model: 'flash' }, decision: { model: 'opus' } })).toEqual({
      ...stored,
      crawl: { model: 'pro' },
      decision: { model: 'opus' },
    });
    const priorClaude = { ...defaultSubagentsFor('claude', 2), crawl: { model: 'sonnet', effort: 'medium' } };
    expect(replaceRetiredModels(priorClaude, 'claude')).toBe(priorClaude);
    const priorCodex = { ...defaultSubagentsFor('codex', 2), crawl: { model: 'gpt-6.2-sol', effort: 'medium' } };
    expect(replaceRetiredModels(priorCodex, 'codex')).toBe(priorCodex);

    const config = {
      project: { summary: 'Open source tool.' },
      alternatives: [],
      facts: [],
      instructions: 'Mine.',
      subagents: stored,
    };
    // A published version and a draft read back from the base.
    expect(storedConfigSchema.parse(config).subagents).toEqual(expected);
    expect(storedConfigDraftSchema.parse({ ...config, draft_profiles: [] }).subagents).toEqual(expected);
    // A setting sent by the console or kept in a draft before publication: accepted, brought back.
    const entered = subagentsSchema.safeParse(stored);
    expect(entered.success).toBe(true);
    expect(entered.data).toEqual(expected);
    // The import by AI keeps the sub-agents of the draft, brought back too.
    const data = importSchema.parse({
      project: { summary: 'Open source tool.' },
      alternatives: [],
      facts: [],
    });
    const imported = applyImport(data, { instructions: 'Mine.', subagents: stored }, { published: null, locale: 'en' });
    expect(imported.subagents).toEqual(expected);
  });

  it('T16.29 a retired light model is replaced by the default of its role for the client of the project when it is known, else for the client of the model (#142, R5)', () => {
    const stored = {
      crawl: { model: 'haiku', effort: 'low' },
      decision: { model: 'gpt-6-luna', effort: 'high' },
      parallel: 3,
      web_search: false,
    };
    expect(replaceRetiredModels(stored, 'codex')).toEqual({
      ...stored,
      crawl: { model: 'gpt-6.2-astra', effort: 'medium' },
      decision: { model: 'gpt-6.2-astra', effort: 'medium' },
    });
    expect(replaceRetiredModels(stored, 'agy')).toEqual({
      ...stored,
      crawl: { model: 'pro' },
      decision: { model: 'pro' },
    });
    expect(replaceRetiredModels(stored, 'claude')).toEqual({
      ...stored,
      crawl: { model: 'opus', effort: 'medium' },
      decision: { model: 'opus', effort: 'medium' },
    });
    // The schema of a project validates first, then replaces for its client.
    expect(subagentsSchemaFor('agy').parse({ ...stored, crawl: { model: 'flash' } }).crawl).toEqual({ model: 'pro' });
    expect(subagentsSchemaFor('claude').parse({ ...stored, crawl: { model: 'flash' } }).crawl).toEqual({
      model: 'opus',
      effort: 'medium',
    });
    expect(subagentsSchemaFor('claude').safeParse({ ...stored, crawl: { model: 'haiku\ntools: Bash' } }).success).toBe(
      false,
    );
    expect(
      subagentsSchemaFor('codex').safeParse({ ...stored, crawl: { model: 'haiku', effort: 'low\ntools: Bash' } })
        .success,
    ).toBe(false);
    // applyImport replaces the kept sub-agents for the client of the project.
    const data = importSchema.parse({
      project: { summary: 'Open source tool.' },
      alternatives: [],
      facts: [],
    });
    const imported = applyImport(
      data,
      { instructions: 'Mine.', subagents: stored },
      { published: null, locale: 'en', agentClient: 'agy' },
    );
    expect(imported.subagents).toEqual({ ...stored, crawl: { model: 'pro' }, decision: { model: 'pro' } });
  });

  it('T16.29 subagentsSchema accepts every catalog model and effort combination for claude, codex and agy', () => {
    for (const client of agentClients) {
      const spec = AGENT_CLIENT_CATALOG[client];
      expect(subagentsSchema.safeParse(defaultSubagentsFor(client)).success, `${client}:default`).toBe(true);
      for (const model of spec.models) {
        const efforts = spec.supportsSubagentEffort ? [undefined, ...spec.efforts] : [undefined];
        for (const effort of efforts) {
          const entry = effort === undefined ? { model: model.id } : { model: model.id, effort };
          const parsed = subagentsSchema.safeParse({
            crawl: entry,
            decision: entry,
            parallel: 5,
            web_search: false,
          });
          expect(parsed.success, `${client}:${model.id}:${String(effort)}`).toBe(true);
        }
      }
    }
  });

  it('T16.29 applyImport initializes subagents from agentClient when no draft/published config exists and preserves existing subagents otherwise', () => {
    const data = importSchema.parse({
      project: { summary: 'Open source tool.' },
      alternatives: [],
      facts: [],
    });

    for (const client of agentClients) {
      const fresh = applyImport(data, null, {
        published: null,
        locale: 'en',
        goals: ['customers'],
        agentClient: client,
      });
      expect(fresh.subagents, client).toEqual(defaultSubagentsFor(client));
    }

    const custom = {
      instructions: 'Custom instructions.',
      subagents: defaultSubagentsFor('codex', 2),
    };
    const updated = applyImport(data, custom, {
      published: null,
      locale: 'en',
      goals: ['customers'],
      agentClient: 'claude',
    });
    expect(updated.subagents).toEqual(custom.subagents);
  });

  it('T16.29 agentClientSchema and projectAgentClientChangeSchema accept only claude, codex and agy', () => {
    for (const client of agentClients) {
      expect(agentClientSchema.safeParse(client).success).toBe(true);
      expect(projectAgentClientChangeSchema.safeParse({ agent_client: client }).success).toBe(true);
    }
    for (const bad of ['', 'cursor', 'Claude', 'antigravity', 'codex-cli']) {
      expect(agentClientSchema.safeParse(bad).success, bad).toBe(false);
      expect(projectAgentClientChangeSchema.safeParse({ agent_client: bad }).success, bad).toBe(false);
    }
    expect(projectAgentClientChangeSchema.safeParse({ agent_client: 'codex', extra: 1 }).success).toBe(false);
  });
});
