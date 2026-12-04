import {
  type Config,
  DEFAULT_SUBAGENTS,
  type Fact,
  type FactOption,
  type FocusRef,
  type HighlightedReport,
  startingInstructions,
  type TargetProfileInput,
} from '@gitaudience/shared';
import type { World } from './types.js';

/**
 * The configuration and the target profiles of the world (fiche 23, « Faits,
 * profils visés » and « Distributions », v16/v17, #106, #107, #111): a generic
 * target (a tool for teams that automate their internal workflows), no real
 * product, tool nor company. Pure: the same for every scenario and seed; the
 * writer publishes it at its dates.
 */

const ALTERNATIVE_COUNT = 3;

const WORLD_BASE_FACTS: readonly Fact[] = [
  {
    key: 'roles',
    label: 'Roles',
    description: "The person's jobs, from their profile and pages; one or more",
    type: 'multi',
    scope: 'person',
    options: [
      { key: 'founder', label: 'Founder / indie' },
      { key: 'cto', label: 'CTO / tech lead' },
      { key: 'backend', label: 'Backend developer' },
      { key: 'frontend', label: 'Frontend developer' },
      { key: 'fullstack', label: 'Full-stack' },
      { key: 'devops', label: 'DevOps / SRE' },
      { key: 'data', label: 'Data' },
      { key: 'product', label: 'Product / PM' },
      { key: 'devrel', label: 'DevRel / community' },
      { key: 'marketing', label: 'Marketing / growth' },
      { key: 'agency', label: 'Agency' },
      { key: 'freelance', label: 'Freelance' },
      { key: 'student', label: 'Student' },
    ],
  },
  {
    key: 'seniority',
    label: 'Seniority',
    description: 'Level of experience, from their career',
    type: 'choice',
    scope: 'person',
    ordered: true,
    options: [
      { key: 'junior', label: 'Junior' },
      { key: 'mid', label: 'Mid-level' },
      { key: 'senior', label: 'Senior' },
      { key: 'lead', label: 'Lead' },
      { key: 'executive', label: 'Executive' },
    ],
  },
  {
    key: 'employment',
    label: 'Employment',
    description: 'Employee, founder, freelance or student',
    type: 'choice',
    scope: 'person',
    options: [
      { key: 'employee', label: 'Employee' },
      { key: 'founder', label: 'Founder' },
      { key: 'freelance', label: 'Freelance' },
      { key: 'student', label: 'Student' },
    ],
  },
  {
    key: 'decision_maker',
    label: 'Decision maker',
    description: 'Founder, CTO, VP engineering, head of growth',
    type: 'bool',
    scope: 'person',
  },
  {
    key: 'expressed_need',
    label: 'Expressed need',
    description:
      'Wrote publicly about looking for, comparing or wanting to leave one of the listed alternatives, or an equivalent tool',
    type: 'bool',
    scope: 'person',
  },
  {
    key: 'blog_or_talks',
    label: 'Blog or talks',
    description: 'Publishes or speaks on technical topics',
    type: 'bool',
    scope: 'person',
  },
  {
    key: 'active_oss_contributor',
    label: 'Active OSS contributor',
    description: 'Visibly maintains or contributes to public open source projects',
    type: 'bool',
    scope: 'person',
  },
  {
    key: 'headline',
    label: 'Headline',
    description: "Short public tagline or main technical focus read on the person's profile or personal site",
    type: 'text',
    scope: 'person',
  },
  {
    key: 'company_size',
    label: 'Company size',
    description: 'Headcount range, read on a page of the company',
    type: 'choice',
    scope: 'company',
    ordered: true,
    options: [
      { key: '1', label: '1' },
      { key: '2-10', label: '2–10' },
      { key: '11-50', label: '11–50' },
      { key: '51-200', label: '51–200' },
      { key: '201-1000', label: '201–1,000' },
      { key: '1001-5000', label: '1,001–5,000' },
      { key: '5000+', label: '5,000+' },
    ],
  },
  {
    key: 'industry',
    label: 'Industry',
    description: 'Industry of the company',
    type: 'choice',
    scope: 'company',
    options: [
      { key: 'saas', label: 'SaaS' },
      { key: 'ecommerce', label: 'E-commerce' },
      { key: 'agency', label: 'Agency' },
      { key: 'media', label: 'Media' },
      { key: 'fintech', label: 'Fintech' },
      { key: 'devtools', label: 'Developer tools' },
      { key: 'ai', label: 'AI' },
      { key: 'health', label: 'Health' },
      { key: 'education', label: 'Education' },
      { key: 'gaming', label: 'Gaming' },
      { key: 'marketing', label: 'Marketing' },
      { key: 'consulting', label: 'Consulting' },
      { key: 'nonprofit', label: 'Non-profit' },
      { key: 'public', label: 'Public sector' },
      { key: 'telecom', label: 'Telecom' },
      { key: 'travel', label: 'Travel' },
      { key: 'real_estate', label: 'Real estate' },
      { key: 'logistics', label: 'Logistics' },
      { key: 'hardware', label: 'Hardware' },
      { key: 'other', label: 'Other' },
    ],
  },
  {
    key: 'competitor_tool',
    label: 'Competing tool used',
    description: 'Listed alternatives (or equivalent tools) that the company uses, according to its pages',
    type: 'list',
    scope: 'company',
  },
];

function starting(key: string): Fact {
  const fact = WORLD_BASE_FACTS.find((item) => item.key === key);
  if (fact === undefined) throw new Error(`no starting fact ${key}`);
  return fact;
}

function optionsOf(fact: Fact, keys: readonly string[], extra: readonly FactOption[] = []): FactOption[] {
  const byKey = new Map([...(fact.options ?? []), ...extra].map((option) => [option.key, option]));
  return keys.map((key) => {
    const option = byKey.get(key);
    if (option === undefined) throw new Error(`no option ${key} for ${fact.key}`);
    return option;
  });
}

const ownRoles: readonly FactOption[] = [
  { key: 'automation', label: 'Automation' },
  { key: 'growth', label: 'Growth' },
  { key: 'security', label: 'Security' },
];

/** `roles` of the world: the starting roles it keeps, then its own two (v1); v2 removes `student` and adds `security`. */
function roles(version: 1 | 2): Fact {
  const base = ['founder', 'cto', 'backend', 'fullstack', 'devops', 'data', 'marketing', 'agency'];
  const keys =
    version === 1 ? [...base, 'student', 'automation', 'growth'] : [...base, 'automation', 'growth', 'security'];
  const fact = starting('roles');
  return { ...fact, options: optionsOf(fact, keys, ownRoles) };
}

const companyFacts: Record<'company_stage' | 'self_hosted' | 'main_product' | 'has_public_api', Fact> = {
  company_stage: {
    key: 'company_stage',
    label: 'Company stage',
    description:
      'Stage of the company, read on its pages: a young startup, a growing scale-up or an established company.',
    type: 'choice',
    scope: 'company',
    options: [
      { key: 'startup', label: 'Startup' },
      { key: 'scaleup', label: 'Scale-up' },
      { key: 'established', label: 'Established' },
    ],
  },
  self_hosted: {
    key: 'self_hosted',
    label: 'Self-hosts its tools',
    description: 'The company runs its own tools on its own servers, according to its engineering pages.',
    type: 'bool',
    scope: 'company',
  },
  main_product: {
    key: 'main_product',
    label: 'Main product',
    description: 'The name of the main product the company sells, as written on its website.',
    type: 'text',
    scope: 'company',
  },
  has_public_api: {
    key: 'has_public_api',
    label: 'Offers a public API',
    description: 'The company documents a public API for its customers on its website.',
    type: 'bool',
    scope: 'company',
  },
};

function baseConfig(facts: Fact[]): Config {
  return {
    project: {
      summary:
        'A tool for teams that automate their internal workflows: it connects their apps and runs their routine tasks. A paid plan adds shared workspaces and support for growing companies.',
    },
    // The alternatives are the first tools of the world (`worldConfig`).
    alternatives: [],
    facts,
    instructions: startingInstructions(['customers'], 'en'),
    subagents: DEFAULT_SUBAGENTS,
  };
}

/** The configuration v1 of the world: 14 facts, 7 person and 7 company (fiche 23, #129). */
export const worldConfigV1: Config = baseConfig([
  roles(1),
  starting('seniority'),
  starting('employment'),
  starting('decision_maker'),
  starting('expressed_need'),
  starting('blog_or_talks'),
  starting('headline'),
  starting('company_size'),
  starting('industry'),
  starting('competitor_tool'),
  companyFacts.company_stage,
  companyFacts.self_hosted,
  companyFacts.main_product,
  companyFacts.has_public_api,
]);

/**
 * The configuration v2 (team work, step 8): 14 facts (8 person, 6 company):
 * `roles` without `student` and with `security`; `has_public_api` removed
 * (data exist: the publication reduces the focus of P3); `active_oss_contributor`
 * added (the enrichments v1 are `not_searched` for it); the label of
 * `blog_or_talks` changed; `headline` kept in v1 and v2 (#129).
 */
export const worldConfigV2: Config = baseConfig([
  roles(2),
  starting('seniority'),
  starting('employment'),
  starting('decision_maker'),
  starting('expressed_need'),
  { ...starting('blog_or_talks'), label: 'Blog, talks or videos' },
  starting('active_oss_contributor'),
  starting('headline'),
  starting('company_size'),
  starting('industry'),
  starting('competitor_tool'),
  companyFacts.company_stage,
  companyFacts.self_hosted,
  companyFacts.main_product,
]);

/**
 * The configuration v1 or v2 of a world (fiche 23): its facts, and as
 * alternatives the first 3 of the 6 fictitious tools of the world (values of
 * `competitor_tool`), drawn with its names (#82).
 */
export function worldConfig(world: Pick<World, 'tools'>, version: 1 | 2): Config {
  const config = version === 1 ? worldConfigV1 : worldConfigV2;
  return { ...config, alternatives: world.tools.slice(0, ALTERNATIVE_COUNT) };
}

/** The highlighted reports of the world, written by `instance` at the installation (#111, #128). */
export const worldHighlightedReports: readonly HighlightedReport[] = ['fact:roles', 'overlap', 'companies'];

function refs(...texts: string[]): FocusRef[] {
  return texts.map((text) => {
    const [fact, option] = text.split(': ');
    if (fact === undefined) throw new Error('an empty reference');
    return option === undefined ? { fact_key: fact } : { fact_key: fact, option_key: option };
  });
}

/** The target profiles of the world (fiche 23, #107): generic names and descriptions in English. */
export const worldProfiles = {
  p1: {
    name: 'Automation teams in growing companies',
    description:
      'People who automate the workflows of a growing company: automation or DevOps roles at companies of 11 to 1,000 people in SaaS, e-commerce or fintech.',
    focus: refs(
      'roles: automation',
      'roles: devops',
      'company_size: 11-50',
      'company_size: 51-200',
      'company_size: 201-1000',
      'industry: saas',
      'industry: ecommerce',
      'industry: fintech',
    ),
  },
  p2: {
    name: 'Founders and CTOs',
    description: 'Founders, CTOs and decision makers who could choose and pay for a tool for their team.',
    focus: refs('roles: founder', 'roles: cto', 'decision_maker', 'expressed_need'),
  },
  p3: {
    name: 'Agencies and API vendors',
    description: 'Agencies, freelancers and companies that sell an API, who build workflows for their clients.',
    focus: refs('roles: agency', 'employment: freelance', 'has_public_api'),
  },
  p4: {
    name: 'Security engineers',
    description: 'Security and DevOps engineers at companies that run their own tools.',
    focus: refs('roles: security', 'roles: devops', 'self_hosted'),
  },
} as const satisfies Record<string, TargetProfileInput>;

/** P1 v2 (step 8): its description edited; its notes v1 stay « à recalculer ». */
export const worldP1V2Description =
  'People who automate the workflows of a growing company: automation or DevOps roles at companies of 11 to 1,000 people, mostly in SaaS, e-commerce or fintech.';
