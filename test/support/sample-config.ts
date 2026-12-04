import {
  type Config,
  DEFAULT_SUBAGENTS,
  type DraftProfile,
  type Fact,
  type FocusRef,
  startingInstructions,
} from '@gitaudience/shared';

/**
 * Shared test-only configuration fixture (never imported by production code,
 * `AGENTS.md` §5 step 5): provides a rich multi-type fact dictionary and two
 * target profiles for unit, integration and e2e tests after removal of the
 * v16 `configTemplates` production export.
 */

const SAMPLE_FACTS: readonly Fact[] = [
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

function focusRef(text: string): FocusRef {
  const at = text.indexOf(': ');
  return at < 0 ? { fact_key: text } : { fact_key: text.slice(0, at), option_key: text.slice(at + 2) };
}

const SAMPLE_PROFILES: readonly DraftProfile[] = [
  {
    name: 'Founders and CTOs of small companies',
    description: 'Founders, CTOs or decision makers at companies of 11 to 200 people who could pay for our offer.',
    focus: [
      'roles: founder',
      'roles: cto',
      'decision_maker',
      'expressed_need',
      'company_size: 11-50',
      'company_size: 51-200',
    ].map(focusRef),
  },
  {
    name: 'Agencies and freelancers',
    description: 'Agencies and freelancers who build for their clients and could recommend our product.',
    focus: ['roles: agency', 'roles: freelance', 'competitor_tool'].map(focusRef),
  },
];

/** Deep copy of the reference test configuration (8 facts across all 5 fact types, English). */
export function sampleCustomersConfig(): Config {
  return {
    project: { summary: '' },
    alternatives: [],
    facts: structuredClone([...SAMPLE_FACTS]),
    instructions: startingInstructions(['customers'], 'en'),
    subagents: structuredClone(DEFAULT_SUBAGENTS),
  };
}

/** Deep copy of the 2 reference target profiles matching `sampleCustomersConfig()`. */
export function sampleCustomersProfiles(): DraftProfile[] {
  return structuredClone([...SAMPLE_PROFILES]);
}
