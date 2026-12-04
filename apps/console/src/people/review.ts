import type { EnrichmentView, ServerReviewCheck } from '@gitaudience/shared';

/**
 * A case of À revoir read whole (fiche 15, « Lire un cas »): the dossier
 * by source, each fact beside the block of the source it cites, the places
 * of the reasons of the server (`findings`).
 */

type Source = NonNullable<EnrichmentView['dossier']>['sources'][number];

/** A fact (or the employer) beside its source: its label, its value, the reasons that point at it. */
export interface CitedFact {
  /** `employer`, or the key of the fact. */
  key: string;
  label: string | null;
  value: boolean | string;
  display: string;
  findings: ServerReviewCheck[];
}

export interface CaseSource {
  source: Source;
  facts: CitedFact[];
  findings: ServerReviewCheck[];
}

/** The number of `s1` … `s8`, to keep the order of the `source_id`. */
function rank(sourceId: string): number {
  const match = /^s([0-9]+)$/.exec(sourceId);
  return match === null ? Number.MAX_SAFE_INTEGER : Number(match[1]);
}

/** The reasons of the server that point at a field (`summary`, `employer.name`, `facts.<key>`, `profiles.<id>.reason`). */
export function fieldFindings(view: Pick<EnrichmentView, 'findings'>, field: string): ServerReviewCheck[] {
  return view.findings.filter((finding) => finding.fields.includes(field)).map((finding) => finding.code);
}

/**
 * The blocks of the dossier, in the order of the `source_id`: each with the
 * facts that cite it (the employer first, then the facts in their order;
 * an element of a `multi` or a `list` under the source it cites) and the
 * reasons of the server that point at it.
 */
export function caseSources(view: EnrichmentView): CaseSource[] {
  const sources = [...(view.dossier?.sources ?? [])].sort((a, b) => rank(a.sourceId) - rank(b.sourceId));
  return sources.map((source) => {
    const facts: CitedFact[] = [];
    if (view.employer !== 'unknown' && view.employer.sourceId === source.sourceId) {
      facts.push({
        key: 'employer',
        label: null,
        value: view.employer.name,
        display: view.employer.name,
        findings: fieldFindings(view, 'employer.name'),
      });
    }
    for (const fact of view.facts) {
      if (fact.state !== 'known') continue;
      for (const value of fact.values) {
        if (value.sourceId !== source.sourceId) continue;
        facts.push({
          key: fact.key,
          label: fact.label,
          value: value.value,
          display: value.display,
          findings: fieldFindings(view, `facts.${fact.key}`),
        });
      }
    }
    return {
      source,
      facts,
      findings: view.findings
        .filter((finding) => finding.sources.includes(source.sourceId))
        .map((finding) => finding.code),
    };
  });
}

/** A row of the dossier read by fact (Réglages v2 redesign of the dossier): the employer or a fact, its values and sources. */
export interface CaseFact {
  /** `employer`, or the key of the fact. */
  key: string;
  label: string | null;
  values: { value: boolean | string; display: string; sourceId: string }[];
  state: 'known' | 'unknown';
  findings: ServerReviewCheck[];
}

/**
 * The dossier read by fact: the employer first (when known), then the known facts in their order (all the values
 * of a `multi` or a `list` in one row, each with the source it cites), then the facts searched without evidence.
 */
export function caseFacts(view: EnrichmentView): CaseFact[] {
  const rows: CaseFact[] = [];
  if (view.employer !== 'unknown') {
    rows.push({
      key: 'employer',
      label: null,
      values: [{ value: view.employer.name, display: view.employer.name, sourceId: view.employer.sourceId }],
      state: 'known',
      findings: fieldFindings(view, 'employer.name'),
    });
  }
  for (const fact of view.facts) {
    if (fact.state !== 'known') continue;
    rows.push({
      key: fact.key,
      label: fact.label,
      values: fact.values.map((value) => ({ value: value.value, display: value.display, sourceId: value.sourceId })),
      state: 'known',
      findings: fieldFindings(view, `facts.${fact.key}`),
    });
  }
  for (const fact of view.facts) {
    if (fact.state !== 'unknown') continue;
    rows.push({
      key: fact.key,
      label: fact.label,
      values: [],
      state: 'unknown',
      findings: fieldFindings(view, `facts.${fact.key}`),
    });
  }
  return rows;
}
