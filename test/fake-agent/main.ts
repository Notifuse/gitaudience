import { parseArgs } from 'node:util';
import { FakeAgent, minimalDossier, minimalPayload } from './agent.js';

/**
 * The fake agent as a command (the e2e journey, T14.15): it plays the main
 * agent and its two sub-agents against the /mcp of a running instance
 * (contract v16: capabilities, `save_dossier`, `get_dossier`), with a
 * minimal valid dossier and payload for each person served, until
 * `next_people` gives nobody, then prints its summary as JSON. Run with the
 * sources of the workspace: `pnpm exec tsx --conditions=gitaudience-source
 * test/fake-agent/main.ts --url http://localhost:3000/mcp --token ga_live_…`
 * (the token comes from the environment when `--token` is absent:
 * FAKE_AGENT_TOKEN). `--fallback` plays a client without MCP tools in its
 * sub-agents; `--no-dossier` a research agent without its MCP tools
 * (no dossier deposited: `dossier_missing`, T22.15); `--confidence low` sends payloads the agent flags (« à
 * revoir », fiche 15), `--summary` their summary, `--employer` (and
 * `--domain`) an employer cited by the GitHub profile.
 */
const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    token: { type: 'string' },
    limit: { type: 'string' },
    confidence: { type: 'string' },
    summary: { type: 'string' },
    fallback: { type: 'boolean' },
    'no-dossier': { type: 'boolean' },
    employer: { type: 'string' },
    domain: { type: 'string' },
  },
});
const url = values.url;
const token = values.token ?? process.env.FAKE_AGENT_TOKEN;
if (url === undefined || token === undefined) {
  process.stderr.write(
    'usage: main.ts --url <instance>/mcp [--token <agent token>] [--limit <n>] [--fallback] [--no-dossier] [--confidence <level>] [--summary <text>] [--employer <name> [--domain <domain>]]\n',
  );
  process.exit(2);
}
const overrides = {
  ...(values.confidence === undefined ? {} : { confidence: values.confidence }),
  ...(values.summary === undefined ? {} : { summary: values.summary }),
  // An employer cited by the GitHub profile (`s1` of the minimal dossier), for the KPI of the employers (T18.18).
  ...(values.employer === undefined
    ? {}
    : { employer: { name: values.employer, domain: values.domain ?? null, source: 's1' } }),
};
const agent = await FakeAgent.connect(url, token);
try {
  const summary = await agent.run(
    (person) => ({
      dossier: minimalDossier(person),
      payload: (_view, context) => minimalPayload(context, overrides),
    }),
    {
      ...(values.limit === undefined ? {} : { limit: Number(values.limit) }),
      ...(values.fallback === true ? { fallback: true } : {}),
      ...(values['no-dossier'] === true ? { noDossier: true } : {}),
    },
  );
  process.stdout.write(`${JSON.stringify(summary)}\n`);
} finally {
  await agent.close();
}
