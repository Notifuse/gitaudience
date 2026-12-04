/**
 * The sensitive terms of the server checks (model §4.5, fiche 15): health,
 * religion, opinions, orientation, origin, private life; French and English.
 * A text holding one of them sends the enrichment to review. Versioned with
 * the code: a change of the list applies to the enrichments saved after it.
 * Terms are compared without case nor accents, as whole words; a term of
 * several words matches any spaces between them. Words that only look alike
 * (`race`, `union`, `politique`) are left out on purpose: they are too common
 * in technical texts.
 */
export const SENSITIVE_TERMS_VERSION = 1;

export const sensitiveTerms: readonly string[] = [
  // Health.
  'health condition',
  'illness',
  'cancer',
  'diagnosed',
  'diagnosis',
  'disability',
  'disabled',
  'mental health',
  'depression',
  'pregnant',
  'pregnancy',
  'hiv',
  'maladie',
  'diagnostique',
  'handicap',
  'handicape',
  'sante mentale',
  'enceinte',
  'grossesse',
  'vih',
  // Religion.
  'religion',
  'religious',
  'church',
  'mosque',
  'synagogue',
  'christian',
  'muslim',
  'jewish',
  'catholic',
  'atheist',
  'religieux',
  'religieuse',
  'eglise',
  'mosquee',
  'chretien',
  'chretienne',
  'musulman',
  'musulmane',
  'juif',
  'juive',
  'catholique',
  'athee',
  // Opinions.
  'political party',
  'political opinion',
  'political opinions',
  'trade union',
  'union member',
  'parti politique',
  'opinion politique',
  'opinions politiques',
  'syndicat',
  'syndique',
  'syndiquee',
  // Orientation.
  'sexual orientation',
  'gay',
  'lesbian',
  'bisexual',
  'transgender',
  'orientation sexuelle',
  'homosexuel',
  'homosexuelle',
  'lesbienne',
  'bisexuel',
  'bisexuelle',
  'transgenre',
  // Origin.
  'ethnicity',
  'ethnic origin',
  'racial origin',
  'origine ethnique',
  'ethnie',
  // Private life.
  'divorced',
  'divorce',
  'criminal record',
  'casier judiciaire',
  'divorcee',
];

/** Lower case, without accents. */
function folded(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

const patterns = sensitiveTerms.map((term) => ({
  term,
  pattern: new RegExp(`(^|[^\\p{L}\\p{N}])${folded(term).split(' ').join('\\s+')}($|[^\\p{L}\\p{N}])`, 'u'),
}));

/** The first sensitive term found in `text`, or null. */
export function sensitiveTermIn(text: string): string | null {
  const value = folded(text);
  return patterns.find(({ pattern }) => pattern.test(value))?.term ?? null;
}
