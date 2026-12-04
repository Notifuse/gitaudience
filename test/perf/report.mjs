#!/usr/bin/env node
// make perf: sums up .perf/results.jsonl into .perf/report.md and prints it (the text: report-render.mjs).
// Usage: node test/perf/report.mjs <report dir> <cache key> <how the base was obtained>
// PERF_PREVIOUS_REPORT (the results.jsonl of a previous run) gives the change of each size (T18.9).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderReport } from './report-render.mjs';

const [dir = '.perf', key = '', obtained = ''] = process.argv.slice(2);

function lines(file) {
  if (file === undefined || file === '' || !existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

const text = renderReport(lines(join(dir, 'results.jsonl')), {
  key,
  obtained,
  at: new Date().toISOString(),
  previous: lines(process.env.PERF_PREVIOUS_REPORT),
});
writeFileSync(join(dir, 'report.md'), text);
process.stdout.write(`${text}\n`);
