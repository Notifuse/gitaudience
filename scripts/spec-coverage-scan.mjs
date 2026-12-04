// Pure helpers of scripts/spec-coverage.mjs (tested in test/scripts).

const NAMED = /\b(?:it|test|describe)(?:\.each\([^)]*\)|\.only)?\(\s*['"`](T\d+\.\d+)\b/g;
const TODO = /\b(?:it|test)\.todo\(\s*['"`](T\d+\.\d+)\b/g;

/** Ids of the tests named after an expected test, and of the it.todo, in one test file. */
export function scanTestText(text) {
  return {
    named: [...text.matchAll(NAMED)].map((match) => match[1]),
    todo: [...text.matchAll(TODO)].map((match) => match[1]),
  };
}

/** covered, partial (a test and an it.todo with the same id) or missing. */
export function coverageStatus(id, named, todo) {
  if (!named.has(id)) return 'missing';
  return todo.has(id) ? 'partial' : 'covered';
}
