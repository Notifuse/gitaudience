import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * T02.2 (v16) is measured by test/perf/run.sh (make perf), which installs
 * the CI set itself: `gitaudience migrate` on an empty base, then
 * `gitaudience seed --scenario perf`. This test reads the script: both
 * durations are measured and written to the results under T02.2, and a run
 * that restores the cached base reports the durations kept with the cache.
 */
const script = readFileSync(new URL('./run.sh', import.meta.url), 'utf8');
const generation = script.slice(script.indexOf('else\n  echo "perf: no cache'), script.indexOf('\nfi\npsql_super'));

describe('T02.2 installation on the CI set of 100,000 people (make perf)', () => {
  it('T02.2 run.sh measures migrate on an empty base, then seed, and reports both durations under T02.2', () => {
    expect(generation).toMatch(/migrate_start=\$\(date \+%s\)[\s\S]*run migrate:dev[\s\S]*migrate_seconds=/);
    expect(generation).toMatch(/seed_start=\$\(date \+%s\)[\s\S]*run seed:dev[\s\S]*seed_seconds=/);
    expect(generation).toContain('\\"test\\":\\"T02.2\\",\\"kind\\":\\"migrate\\"');
    expect(generation).toContain('\\"test\\":\\"T02.2\\",\\"kind\\":\\"seed\\"');
  });

  it('T02.2 a run on the cached base reports the durations measured when the base was generated', () => {
    expect(script).toMatch(/INSTALL="\$CACHE_DIR\/perf-\$KEY\.install\.jsonl"/);
    expect(script).toMatch(/cat "\$INSTALL" >>"\$REPORT_DIR\/results\.jsonl"/);
  });

  it('the cache key holds a fingerprint of the content of the migrations, so that a migration changed in place (the v16 starting migration before the merge) never reuses a stale base', () => {
    expect(script).toMatch(
      /migrations_hash=\$\(cat packages\/db\/migrations\/\*\.sql \| shasum -a 256 \| cut -c1-12\)/,
    );
    expect(script).toMatch(
      /KEY="g\$\{generator\}-\$\{migration\}-\$\{migrations_hash\}-w\$\{writer_hash\}-s\$\{SEED\}"/,
    );
  });

  it('the cache key holds a fingerprint of the writer of the fictitious data and of the write.ts it calls: a change of what the generation writes never reuses a stale base (review of step 8)', () => {
    expect(script).toMatch(/writer_hash=\$\(find packages\/fixtures\/src packages\/db\/src /);
    expect(script).toMatch(/-path '\*\/fixtures\/src\/\*' -o -name write\.ts/);
  });
});
