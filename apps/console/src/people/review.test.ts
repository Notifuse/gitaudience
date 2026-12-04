import type { EnrichmentView } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { caseFacts, caseSources, fieldFindings } from './review.js';

const source = (sourceId: string) => ({
  sourceId,
  url: `https://acme.example/${sourceId}`,
  kind: 'page' as const,
  notes: 'notes',
  matchedOn: [],
  imageRejected: null,
});

const view: EnrichmentView = {
  enrichmentId: 1,
  personId: 1,
  login: 'mo-builds',
  createdAt: '2026-11-17T23:40:00.000Z',
  modelDeclared: 'Claude Sonnet',
  configVersion: 5,
  reviewState: 'to_review',
  confidence: 'medium',
  summary: 'CTO',
  agentReasons: [],
  serverReasons: ['evidence_not_admissible', 'company_fact_without_employer'],
  employer: { name: 'Vatra', domain: 'vatra.example', sourceId: 's2' },
  facts: [
    {
      key: 'roles',
      label: 'Rôles',
      type: 'multi',
      scope: 'person',
      state: 'known',
      values: [
        { value: 'backend', display: 'Dév backend', sourceId: 's1' },
        { value: 'cto', display: 'CTO', sourceId: 's10' },
      ],
    },
    { key: 'need', label: 'Besoin exprimé', type: 'bool', scope: 'person', state: 'unknown', values: [] },
    {
      key: 'size',
      label: 'Taille',
      type: 'choice',
      scope: 'company',
      state: 'known',
      values: [{ value: '201-1000', display: '201–1 000', sourceId: 's2' }],
    },
  ],
  profiles: [],
  dossier: {
    pagesAttempted: [],
    pagesVisited: [],
    sources: [source('s10'), source('s2'), source('s1'), source('s3')],
    emailsTruncated: false,
    publicAccounts: [],
    emails: [],
  },
  findings: [
    { code: 'evidence_not_admissible', sources: ['s2'], fields: [] },
    { code: 'company_fact_without_employer', sources: [], fields: ['facts.size'] },
  ],
};

describe('a case of À revoir read whole (fiche 15, « Lire un cas »)', () => {
  it('puts the blocks in the order of the source_id, each fact beside the source it cites, with its reasons', () => {
    const blocks = caseSources(view);
    expect(blocks.map((block) => block.source.sourceId)).toEqual(['s1', 's2', 's3', 's10']);
    expect(blocks[0]?.facts.map((fact) => fact.display)).toEqual(['Dév backend']);
    expect(blocks[1]?.facts.map((fact) => [fact.key, fact.display, fact.findings])).toEqual([
      ['employer', 'Vatra', []],
      ['size', '201–1 000', ['company_fact_without_employer']],
    ]);
    expect(blocks[1]?.findings).toEqual(['evidence_not_admissible']);
    // A source cited by no fact stays (« Citée par aucun fait »).
    expect(blocks[2]?.facts).toEqual([]);
    expect(blocks[3]?.facts.map((fact) => fact.display)).toEqual(['CTO']);
  });

  it('lists the reasons of a field', () => {
    expect(fieldFindings(view, 'facts.size')).toEqual(['company_fact_without_employer']);
    expect(fieldFindings(view, 'summary')).toEqual([]);
  });

  it('T15.20 lists the dossier by fact: the employer first, one row per fact with its values and sources, then the facts not found', () => {
    expect(caseFacts(view)).toEqual([
      {
        key: 'employer',
        label: null,
        values: [{ value: 'Vatra', display: 'Vatra', sourceId: 's2' }],
        state: 'known',
        findings: [],
      },
      {
        key: 'roles',
        label: 'Rôles',
        values: [
          { value: 'backend', display: 'Dév backend', sourceId: 's1' },
          { value: 'cto', display: 'CTO', sourceId: 's10' },
        ],
        state: 'known',
        findings: [],
      },
      {
        key: 'size',
        label: 'Taille',
        values: [{ value: '201-1000', display: '201–1 000', sourceId: 's2' }],
        state: 'known',
        findings: ['company_fact_without_employer'],
      },
      { key: 'need', label: 'Besoin exprimé', values: [], state: 'unknown', findings: [] },
    ]);
  });

  it('T15.20 counts the facts of each source and keeps a source cited by no fact', () => {
    const counts = caseSources(view).map((block) => [block.source.sourceId, block.facts.length]);
    expect(counts).toEqual([
      ['s1', 1],
      ['s2', 2],
      ['s3', 0],
      ['s10', 1],
    ]);
  });
});
