import {
  crawlDossierSchema,
  type DeciderContext,
  deciderView,
  type GetDossierContextOutput,
  type GetDossierOutput,
  type GetInstructionsOutput,
  type GetPersonOutput,
  getDossierContextOutputSchema,
  getDossierFullOutputSchema,
  getInstructionsOutputSchema,
  getPersonOutputSchema,
  type NextPeopleOutput,
  nextPeopleOutputSchema,
  type ServedLock,
} from '@gitaudience/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

/**
 * The scripted fake agent (AGENTS.md §7, fiche 14, v16 #108): a client of
 * the MCP SDK that plays the main agent and its two sub-agents against
 * /mcp, with no model behind it. It calls `get_instructions`, takes people
 * by `next_people` and, for each lock: the crawler (`get_person` with the
 * `crawl_capability`, then `save_dossier` with the dossier its script
 * gives), the decider (`get_dossier` with the `decide_capability`), then
 * the main agent's `save_enrichment` with the payload of the script (or
 * `skip_person`), until the queue is empty. Each sub-agent reads its
 * instructions in the answer of its tool (#133): the payload of the script
 * is built from the `decider_context` of `get_dossier`, and
 * `save_enrichment` sends back the `profile_versions` of `next_people`. In
 * the fallback, the main agent calls `get_person` itself, reads the
 * instructions of the decider by `get_dossier` with `context_only` and
 * sends the dossier as `crawl_dossier`. Used by the integration tests, the e2e journey (T14.15)
 * and the comparison of the two paths of the fictitious data (T23.8).
 */

export interface ToolAnswer {
  isError: boolean;
  /** The structured content: the result, or `{code, message, details?}` of an error. */
  value: Record<string, unknown>;
  /** The text of the answer, as the agent reads it. */
  text: string;
}

/** What the crawler of the script deposits, and what the decider of the script answers. */
export type ScriptAnswer =
  | {
      dossier: Record<string, unknown>;
      payload: (view: DecidedView, context: DeciderContext) => Record<string, unknown>;
      model?: string;
      /** Calls of `save_enrichment` while it refuses the payload (`validation`): 1 by default, 3 closes the lock (E5). */
      attempts?: number;
    }
  | { skip: string };

/** What the decider reads: `get_dossier`, or in the fallback the same view built by the main agent. */
export type DecidedView = Pick<GetDossierOutput, 'github_profile' | 'computed' | 'crawl_dossier'>;

/** The instructions of the main agent and the `decider_context` of a lock (#133). */
export type LockInstructions = GetInstructionsOutput & { decider_context: DeciderContext };

/** What a payload is built from: the `decider_context` of a lock, alone or in an answer of `get_dossier`. */
export type ContextSource = Pick<DeciderContext, 'facts' | 'profiles'> | { decider_context: DeciderContext };

function deciderContextOf(source: ContextSource): Pick<DeciderContext, 'facts' | 'profiles'> {
  return 'decider_context' in source ? source.decider_context : source;
}

export type Script = (
  person: GetPersonOutput,
  instructions: GetInstructionsOutput,
) => ScriptAnswer | Promise<ScriptAnswer>;

export interface RunSummary {
  saved: Array<{ login: string; lockId: string; enrichmentId: number; reviewState: string }>;
  skipped: Array<{ login: string; reason: string }>;
  refused: Array<{ login: string; code: string }>;
}

export class FakeAgent {
  private constructor(private readonly client: Client) {}

  static async connect(url: string, token: string): Promise<FakeAgent> {
    const client = new Client({ name: 'gitaudience-fake-agent', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    return new FakeAgent(client);
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  async listTools(): Promise<string[]> {
    return (await this.client.listTools()).tools.map((tool) => tool.name);
  }

  /** The tools with their `_meta` (#135), as the MCP client of the SDK receives them. */
  async listToolsWithMeta(): Promise<Array<{ name: string; _meta?: Record<string, unknown> }>> {
    return (await this.client.listTools()).tools.map(({ name, _meta }) =>
      _meta === undefined ? { name } : { name, _meta },
    );
  }

  /** The `inputSchema` of a tool as `tools/list` publishes it (#147), or undefined. */
  async toolInputSchema(name: string): Promise<Record<string, unknown> | undefined> {
    const tool = (await this.client.listTools()).tools.find((listed) => listed.name === name);
    return tool === undefined ? undefined : { ...tool.inputSchema };
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> {
    const result = await this.client.callTool({ name, arguments: args });
    const content = Array.isArray(result.content) ? result.content : [];
    const text = content.map((block) => (block.type === 'text' ? block.text : '')).join('');
    const structured = result.structuredContent;
    return {
      isError: result.isError === true,
      value: typeof structured === 'object' && structured !== null ? { ...structured } : {},
      text,
    };
  }

  /** Calls a tool that must succeed; throws with its answer otherwise. */
  async ok(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const answer = await this.call(name, args);
    if (answer.isError) throw new Error(`${name} failed: ${answer.text}`);
    return answer.value;
  }

  async instructions(): Promise<GetInstructionsOutput> {
    return getInstructionsOutputSchema.parse(await this.ok('get_instructions'));
  }

  /** `next_people` returning the full output (including `limit_reached` and `limit`, model §4.1). */
  async nextOutput(n: number, instructions: GetInstructionsOutput): Promise<NextPeopleOutput> {
    const answer = await this.ok('next_people', {
      n,
      config_version: instructions.config_version,
      profiles_revision: instructions.profiles_revision,
      mcp_server_name: instructions.mcp_server_name,
    });
    return nextPeopleOutputSchema.parse(answer);
  }

  /** `next_people` with the three values of the instructions. */
  async next(n: number, instructions: GetInstructionsOutput): Promise<ServedLock[]> {
    return (await this.nextOutput(n, instructions)).people;
  }

  /** The main agent's `skip_person`. */
  async skip(lock: Pick<ServedLock, 'lock_id'>, reason: string): Promise<ToolAnswer> {
    return this.call('skip_person', { lock_id: lock.lock_id, reason });
  }

  /** The crawler's (or, in the fallback, the main agent's) `get_person`. */
  async person(lock: Pick<ServedLock, 'lock_id' | 'crawl_capability'>): Promise<GetPersonOutput> {
    const answer = await this.ok('get_person', { lock_id: lock.lock_id, crawl_capability: lock.crawl_capability });
    return getPersonOutputSchema.parse(answer);
  }

  async saveDossier(
    lock: Pick<ServedLock, 'lock_id' | 'crawl_capability'>,
    dossier: Record<string, unknown>,
  ): Promise<ToolAnswer> {
    return this.call('save_dossier', {
      lock_id: lock.lock_id,
      crawl_capability: lock.crawl_capability,
      crawl_dossier: dossier,
    });
  }

  async dossier(lock: Pick<ServedLock, 'lock_id' | 'decide_capability'>): Promise<GetDossierOutput> {
    const answer = await this.ok('get_dossier', { lock_id: lock.lock_id, decide_capability: lock.decide_capability });
    return getDossierFullOutputSchema.parse(answer);
  }

  /** `get_dossier` with `context_only` (the main agent of the fallback, #133): the instructions of the decider only. */
  async context(lock: Pick<ServedLock, 'lock_id' | 'decide_capability'>): Promise<GetDossierContextOutput> {
    const answer = await this.ok('get_dossier', {
      lock_id: lock.lock_id,
      decide_capability: lock.decide_capability,
      context_only: true,
    });
    return getDossierContextOutputSchema.parse(answer);
  }

  /**
   * The instructions of the main agent with the `decider_context` of a lock
   * (read by `get_dossier` with `context_only`, #133): what a test builds
   * its payloads from. Sets no bit of `locks.tools_seen`.
   */
  async withContext(
    instructions: GetInstructionsOutput,
    lock: Pick<ServedLock, 'lock_id' | 'decide_capability'>,
  ): Promise<LockInstructions> {
    return { ...instructions, decider_context: (await this.context(lock)).decider_context };
  }

  /**
   * The main agent's `save_enrichment`: the `config_version` of
   * `get_instructions` and the `profile_versions` that `next_people` gave
   * for this lock (#133).
   */
  async save(
    lock: Pick<ServedLock, 'lock_id' | 'profile_versions'>,
    instructions: Pick<GetInstructionsOutput, 'config_version'>,
    payload: unknown,
    extra: Record<string, unknown> = {},
  ): Promise<ToolAnswer> {
    return this.call('save_enrichment', {
      lock_id: lock.lock_id,
      config_version: instructions.config_version,
      profile_versions: lock.profile_versions,
      payload,
      ...extra,
    });
  }

  /**
   * The loop of the orchestration (agent/INSTRUCTIONS.md): until
   * `next_people` gives nobody, or `limit` people. `fallback`: the
   * sub-agents have no MCP tool; the main agent reads the profile, gives the
   * decider the view of `get_dossier` and sends the dossier itself.
   * `noDossier`: a research agent without its MCP tools that the main
   * agent does not stand in for: no `save_dossier`, and `save_enrichment`
   * without `crawl_dossier` (`dossier_missing`, fiche 22, T22.15).
   * `beforeNext`: called before each `next_people` (a test that moves its
   * clock per person puts it back there, before the locks are taken).
   */
  async run(
    script: Script,
    options: {
      parallel?: number;
      limit?: number;
      fallback?: boolean;
      noDossier?: boolean;
      beforeNext?: () => void;
    } = {},
  ): Promise<RunSummary> {
    const summary: RunSummary = { saved: [], skipped: [], refused: [] };
    let instructions = await this.instructions();
    let count = 0;
    for (;;) {
      const room = options.limit === undefined ? Number.POSITIVE_INFINITY : options.limit - count;
      if (room <= 0) break;
      options.beforeNext?.();
      const people = await this.next(
        Math.min(options.parallel ?? instructions.subagents.parallel, 10, room),
        instructions,
      );
      if (people.length === 0) break;
      for (const served of people) {
        count += 1;
        const person = await this.person(served);
        const answer = await script(person, instructions);
        if ('skip' in answer) {
          await this.ok('skip_person', { lock_id: served.lock_id, reason: answer.skip });
          summary.skipped.push({ login: served.login, reason: answer.skip });
          continue;
        }
        let view: DecidedView;
        let context: DeciderContext;
        if (options.fallback === true || options.noDossier === true) {
          view = fallbackView(person, answer.dossier);
          context = (await this.context(served)).decider_context;
        } else {
          const deposited = await this.saveDossier(served, answer.dossier);
          if (deposited.isError) {
            summary.refused.push({ login: served.login, code: String(deposited.value.code) });
            continue;
          }
          const read = await this.dossier(served);
          view = read;
          context = read.decider_context;
        }
        const extra = {
          ...(answer.model === undefined ? {} : { model: answer.model }),
          ...(options.fallback === true ? { crawl_dossier: answer.dossier } : {}),
        };
        let saved = await this.save(served, instructions, answer.payload(view, context), extra);
        for (
          let attempt = 1;
          attempt < (answer.attempts ?? 1) && saved.isError && saved.value.code === 'validation';
          attempt += 1
        ) {
          saved = await this.save(served, instructions, answer.payload(view, context), extra);
        }
        if (saved.isError && saved.value.code === 'config_outdated') {
          // The lock is closed: the next ones are taken with the new instructions.
          instructions = await this.instructions();
        }
        if (saved.isError) {
          summary.refused.push({ login: served.login, code: String(saved.value.code) });
          continue;
        }
        summary.saved.push({
          login: served.login,
          lockId: served.lock_id,
          enrichmentId: Number(saved.value.enrichment_id),
          reviewState: String(saved.value.review_state),
        });
      }
    }
    return summary;
  }
}

/** `{ id: version }` of the profiles of a `decider_context`: the snapshot of its lock (model §4.1). */
export function profileVersionsOf(source: ContextSource): Record<string, number> {
  return Object.fromEntries(deciderContextOf(source).profiles.map((profile) => [String(profile.id), profile.version]));
}

/**
 * The view the main agent gives the decider in the fallback (fiche 14,
 * agent/INSTRUCTIONS.md): exactly the answer of `get_dossier` for the same
 * dossier, built by the same function of packages/shared (`deciderView`):
 * the dossier as `save_dossier` would keep it (an invalid image removed),
 * without emails, `image_url` nor `image_rejected`, every text masked of
 * its addresses.
 */
export function fallbackView(person: GetPersonOutput, dossier: Record<string, unknown>): DecidedView {
  return deciderView(person, crawlDossierSchema.parse(dossier));
}

/**
 * A dossier of one source (model §4.4): the GitHub profile of the person,
 * with notes; no page, no address unless given.
 */
export function minimalDossier(person: GetPersonOutput, overrides: Record<string, unknown> = {}) {
  return {
    pages_attempted: [],
    pages_visited: [],
    sources: [
      { source_id: 's1', url: person.person.github_url, kind: 'github_profile', notes: 'Public GitHub profile.' },
    ],
    emails: [],
    emails_truncated: false,
    public_accounts: [],
    searches: [],
    ...overrides,
  };
}

/**
 * A valid payload for the `decider_context` of a lock (model §4.4): no
 * employer, every fact `unknown`, every profile scored `unknown`, a factual
 * summary; nothing cited, so nothing to review.
 */
export function minimalPayload(
  source: ContextSource,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const context = deciderContextOf(source);
  return {
    employer: 'unknown',
    facts: Object.fromEntries(context.facts.map((fact) => [fact.key, { value: 'unknown' }])),
    profile_scores: Object.fromEntries(context.profiles.map((profile) => [String(profile.id), { level: 'unknown' }])),
    summary: 'A developer on GitHub.',
    flags: [],
    confidence: 'high',
    ...overrides,
  };
}

/** The script of the minimal dossier and payload, for every person served. */
export function minimalScript(overrides: Record<string, unknown> = {}): Script {
  return (person) => ({
    dossier: minimalDossier(person),
    payload: (_view, context) => minimalPayload(context, overrides),
  });
}
