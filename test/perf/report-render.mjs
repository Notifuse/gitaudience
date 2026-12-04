// make perf: the text of .perf/report.md from the lines of .perf/results.jsonl (AGENTS.md §7: the plans are blocking
// in the tests; the times are reported here). Pure, without I/O: test/perf/report.mjs reads and writes the files.
//
// The lines are written by test/perf/support.ts: `reportPlan` (kind `plan`: the query named, its statements, the
// sum of their execution times and of their blocks), `reportTime` (kind `time`: the query named, cold, p50 and p95
// wall times) and `report` (the other measures, and the sizes of T18.9).

/** The p95 aimed at for a route or a service (fiche 18, T18.7): reported, never asserted. */
export const AIM_MS = 300;

const SIZE_KINDS = ['table', 'index', 'database'];

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** A cell of a table: a missing value is shown as such, never as `undefined`. */
function cell(value) {
  if (value === undefined || value === null) return '–';
  return String(value).replace(/\|/g, '\\|');
}

/**
 * The report of a run.
 * @param {Array<Record<string, unknown>>} entries the lines of results.jsonl
 * @param {{ key: string, obtained: string, at: string, previous?: Array<Record<string, unknown>> }} run the cache
 *   key, how the base was obtained, the date, the lines of a previous run (the change of each size)
 * @returns {string}
 */
export function renderReport(entries, { key, obtained, at, previous = [] }) {
  const lines = [`# make perf (${at})`, '', `Base: key \`${key}\`, ${obtained}.`, ''];

  const times = entries.filter((entry) => entry.kind === 'time');
  if (times.length > 0) {
    const over = times.filter((entry) => typeof entry.p95Ms === 'number' && entry.p95Ms > AIM_MS);
    lines.push(
      `## Routes and services (warm p95; aim ${AIM_MS} ms, reported)`,
      '',
      `${over.length} of ${times.length} above ${AIM_MS} ms.`,
      '',
      '| Test | Query | cold ms | p50 ms | p95 ms |',
      '|---|---|---|---|---|',
    );
    for (const entry of times) {
      const flag = typeof entry.p95Ms === 'number' && entry.p95Ms > AIM_MS ? ' ⚠' : '';
      lines.push(
        `| ${cell(entry.test)} | ${cell(entry.query)} | ${cell(entry.coldMs)} | ${cell(entry.p50Ms)} | ${cell(entry.p95Ms)}${flag} |`,
      );
    }
    lines.push('');
  }

  const plans = entries.filter((entry) => entry.kind === 'plan');
  if (plans.length > 0) {
    lines.push(
      '## Plans asserted (EXPLAIN ANALYZE: execution time and blocks, summed over the statements of the query)',
      '',
      '| Test | Query | statements | ms | blocks |',
      '|---|---|---|---|---|',
    );
    for (const entry of plans) {
      const statements = Array.isArray(entry.statements) ? entry.statements.length : undefined;
      lines.push(
        `| ${cell(entry.test)} | ${cell(entry.query)} | ${cell(statements)} | ${cell(entry.ms)} | ${cell(entry.blocks)} |`,
      );
    }
    lines.push('');
    const slowest = plans
      .flatMap((entry) =>
        (Array.isArray(entry.statements) ? entry.statements : []).map((statement) => ({ entry, statement })),
      )
      .sort((a, b) => (b.statement.ms ?? 0) - (a.statement.ms ?? 0))
      .slice(0, 15);
    if (slowest.length > 0) {
      lines.push(
        '### The slowest statements',
        '',
        '| Test | Query | ms | blocks | Statement |',
        '|---|---|---|---|---|',
      );
      for (const { entry, statement } of slowest) {
        lines.push(
          `| ${cell(entry.test)} | ${cell(entry.query)} | ${cell(statement.ms)} | ${cell(statement.blocks)} | \`${cell(statement.text)}\` |`,
        );
      }
      lines.push('');
    }
  }

  const others = entries.filter((entry) => !['time', 'plan', ...SIZE_KINDS].includes(String(entry.kind)));
  if (others.length > 0) {
    lines.push('## Measures', '');
    for (const entry of others) {
      const { test, kind, ...rest } = entry;
      lines.push(`- ${cell(test)} ${cell(kind)}: \`${JSON.stringify(rest)}\``);
    }
    lines.push('');
  }

  const sizes = entries.filter((entry) => SIZE_KINDS.includes(String(entry.kind)));
  if (sizes.length > 0) {
    const sizeKey = (entry) => `${entry.kind}:${entry.name ?? ''}`;
    const measuredBefore = previous.filter((entry) => SIZE_KINDS.includes(String(entry.kind)));
    const before = new Map(measuredBefore.map((entry) => [sizeKey(entry), entry]));
    // No size in the previous run (none, or a run before T18.9): no change can be given, nothing is « new ».
    const comparable = measuredBefore.length > 0;
    lines.push(
      '## Sizes (T18.9, the change from the previous run)',
      '',
      ...(comparable ? [] : ['No size measured by a previous run: no change to give.', '']),
      '| Relation | Kind | Size | Change |',
      '|---|---|---|---|',
    );
    for (const entry of sizes) {
      const old = before.get(sizeKey(entry));
      const change = !comparable
        ? '–'
        : old === undefined
          ? 'absent before'
          : `${Number(entry.bytes) >= Number(old.bytes) ? '+' : '−'}${mb(Math.abs(Number(entry.bytes) - Number(old.bytes)))}`;
      lines.push(
        `| ${cell(entry.name ?? '(database)')} | ${cell(entry.kind)} | ${mb(Number(entry.bytes))} | ${change} |`,
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}
