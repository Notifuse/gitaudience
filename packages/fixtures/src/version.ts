/**
 * Version of the generator (fiche 23): written in
 * `instance_settings.fixture.generator_version` and part of the cache key of
 * the perf base (fiche 18, #96). Raise it whenever the same seed, `now` and
 * stage would give another world or another written database: a change of
 * the generator, or of a write function of packages/db (`write.ts`) that
 * changes what the generation writes. `PERF_REGENERATE=1` forces a new
 * generation of the perf base without it.
 */
export const GENERATOR_VERSION = 34;
