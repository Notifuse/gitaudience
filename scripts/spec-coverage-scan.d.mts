export function scanTestText(text: string): { named: string[]; todo: string[] };
export function coverageStatus(
  id: string,
  named: ReadonlySet<string>,
  todo: ReadonlySet<string>,
): 'covered' | 'partial' | 'missing';
