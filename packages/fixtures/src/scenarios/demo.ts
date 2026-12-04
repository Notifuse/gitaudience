import { DEMO_PROJECT_SLUG } from '@gitaudience/shared';
import { defaultParams } from './defaults.js';
import type { CompareRepoSpec, RealRepo, ScenarioParams, StarCurve } from './types.js';

/**
 * The `demo` scenario (v17, fiche 23, #67, #78): one single project (`n8n`)
 * tracking a real, well-known public repository (`demo.repo`), real comparison
 * repositories (`demo.compare`), and a fictitious sample of `demo.sample`
 * stargazers. Only the public metadata of the real repositories is copied,
 * with the date of the record.
 */

/** Date of the record of the public figures below (public GitHub API). */
export const DEMO_RECORDED_AT = '2026-11-17';

/** Real GitHub organization id of `n8n-io` (< 10¹²). */
export const DEMO_OWNER_GITHUB_ID = 45487711;

/** `demo.repo`, `n8n-io/n8n` by default (#67): values of fiche 23. */
export const demoRepo: RealRepo = {
  githubId: 193215554,
  fullName: 'n8n-io/n8n',
  description:
    'Fair-code workflow automation platform with native AI capabilities. Combine visual building with custom code, self-host or cloud, 400+ integrations.',
  topics: [
    'ai',
    'apis',
    'automation',
    'cli',
    'data-flow',
    'development',
    'integration-framework',
    'integrations',
    'ipaas',
    'low-code',
  ],
  language: 'TypeScript',
  createdAt: '2019-06-22',
  stargazerCount: 210727,
};

/**
 * The simulated star curve of `demo.repo` (fiche 23): slow start after the
 * creation, regular growth, then a strong acceleration from 2023 with the AI
 * features, and a few bursts (launches, articles). Shares of the sample.
 */
export const demoCurve: StarCurve = {
  segments: [
    { from: '2019-06-22', to: '2021-01-01', share: 0.05 },
    { from: '2019-10-07', to: '2019-10-21', share: 0.02 },
    { from: '2021-01-01', to: '2023-01-01', share: 0.17 },
    { from: '2022-03-01', to: '2022-03-15', share: 0.02 },
    { from: '2023-01-01', to: 'reference', share: 0.68 },
    { from: '2023-06-12', to: '2023-06-26', share: 0.03 },
    { from: '2025-02-03', to: '2025-02-17', share: 0.03 },
  ],
};

/** `demo.compare` (fiche 23): real neighbouring repositories, public metadata only, recorded on 2026-11-17. */
export const demoCompare: readonly CompareRepoSpec[] = [
  {
    repo: {
      githubId: 626805178,
      fullName: 'langgenius/dify',
      description:
        'Build Agentic workflows, RAG pipelines, with rich AI model and tool support on one collaborative workspace. Deploy on cloud, VPC, or self-hosted, so teams move from prototype to production without rebuilding the stack.',
      topics: ['agent', 'agentic-workflow', 'ai', 'automation', 'llm', 'low-code', 'no-code', 'workflow'],
      language: 'Python',
      createdAt: '2023-04-12',
      stargazerCount: 161348,
    },
    share: 0.22,
  },
  {
    repo: {
      githubId: 573661753,
      fullName: 'activepieces/activepieces',
      description:
        'AI Agents & MCPs & AI Workflow Automation • (~400 MCP servers for AI agents) • AI Automation / AI Agent with MCPs • AI Workflows & AI Agents • MCPs for AI Agents',
      topics: ['ai-agents', 'mcp', 'n8n-alternative', 'no-code-automation', 'workflow', 'workflow-automation'],
      language: 'TypeScript',
      createdAt: '2022-12-03',
      stargazerCount: 25581,
    },
    share: 0.09,
  },
  {
    repo: {
      githubId: 12618379,
      fullName: 'node-red/node-red',
      description: 'Low-code programming for event-driven applications',
      topics: ['flow-based-programming', 'javascript', 'low-code', 'node-red', 'visual-programming'],
      language: 'JavaScript',
      createdAt: '2013-09-05',
      stargazerCount: 23852,
    },
    share: 0.08,
  },
  {
    repo: {
      githubId: 488804911,
      fullName: 'windmill-labs/windmill',
      description:
        'Code-first platform for workflows, apps and AI agents, on the fastest self-hostable orchestrator (benchmarked against Airflow, Prefect and Temporal). Business teams build with AI, engineers control what ships. Open-source alternative to Lovable, Retool and n8n.',
      topics: ['ai-agents', 'internal-tools', 'open-source', 'orchestration', 'self-hosted', 'workflow-engine'],
      language: 'Rust',
      createdAt: '2022-05-05',
      stargazerCount: 18617,
    },
    share: 0.06,
  },
  {
    repo: {
      githubId: 412217739,
      fullName: 'automatisch/automatisch',
      description: 'The open source Zapier alternative. Build workflow automation without spending time and money.',
      topics: ['automation', 'low-code', 'no-code', 'open-source', 'self-hosted', 'workflow'],
      language: 'JavaScript',
      createdAt: '2021-09-30',
      stargazerCount: 14024,
    },
    share: 0.04,
  },
];

/** `demo.sample`: the size of the fictitious sample (5,000 by default). */
export const DEMO_SAMPLE = 5000;

/**
 * Computes the total number of people generated for `demo` so that active
 * stargazers on `demo.repo` equal `sample` exactly (T23.4), while keeping
 * ≈ 1.5 % out-of-audience, ≈ 0.5 % gone accounts, and the 3 historical
 * exclusions (`excluded_1..3`).
 */
export function demoLayout(sample: number): {
  totalPeople: number;
  activeCutoff: number;
  extraOutOfAudience: number;
  extraGone: number;
} {
  const hasSpecials = sample >= 54;
  // Special cases already include 5 inactive people (excluded_1..3, out_of_audience, gone).
  const activeCutoff = hasSpecials ? sample + 5 : sample;
  const extraOutOfAudience = Math.max(
    0,
    Math.round(sample * defaultParams.shares.outOfAudience) - (hasSpecials ? 1 : 0),
  );
  const extraGone = Math.max(0, Math.round(sample * defaultParams.shares.gone) - (hasSpecials ? 1 : 0));
  return {
    totalPeople: activeCutoff + extraOutOfAudience + extraGone,
    activeCutoff,
    extraOutOfAudience,
    extraGone,
  };
}

export function demoScenario(sample: number = DEMO_SAMPLE): ScenarioParams {
  const { totalPeople } = demoLayout(sample);
  return {
    ...defaultParams,
    name: 'demo',
    people: totalPeople,
    instanceName: 'GitAudience demo',
    projects: [
      {
        slug: DEMO_PROJECT_SLUG,
        primary: true,
        people: totalPeople,
        ownerGithubId: DEMO_OWNER_GITHUB_ID,
        ownRepo: { kind: 'real', repo: demoRepo, curve: demoCurve },
        compareRepos: demoCompare,
        syncIncident: false,
        specialCases: true,
      },
    ],
    catalog: { real: 'all', total: null },
    sample: { size: sample, total: demoRepo.stargazerCount },
  };
}

/** Names the free texts of every scenario must never contain (T23.3): owners and repositories of the demo. */
export function demoForbiddenNames(): string[] {
  const names = new Set<string>();
  for (const repo of [demoRepo, ...demoCompare.map((spec) => spec.repo)]) {
    if (!('fullName' in repo)) continue;
    const [owner, name] = repo.fullName.split('/');
    if (owner !== undefined) names.add(owner.toLowerCase());
    if (name !== undefined) names.add(name.toLowerCase());
  }
  return [...names].sort();
}
