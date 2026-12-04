import { z } from 'zod';

/**
 * Fictitious data (model §2.1, §8 bis; fiche 23): the scenarios and stages
 * of `gitaudience seed`, and the marker it writes in
 * `instance_settings.fixture` at the end of a generation. The api reads the
 * marker (`GET /api/settings/about`, field `fixture`) and the console shows the
 * banner from it; it is validated by this schema at each read and write.
 */

export const fixtureScenarios = ['dev', 'demo', 'perf'] as const;
export type FixtureScenario = (typeof fixtureScenarios)[number];

/** `day1` stops after step 5, `calibration` after 30 of the 50 calibration people, `full` goes to the end. */
export const fixtureStages = ['day1', 'calibration', 'full'] as const;
export type FixtureStage = (typeof fixtureStages)[number];

/** Sample mode of the demo (model §8 bis): a fictitious sample of `size` people out of the public `total`. */
export const fixtureSampleSchema = z.strictObject({
  size: z.number().int().min(1),
  total: z.number().int().min(1),
});
export type FixtureSample = z.infer<typeof fixtureSampleSchema>;

export const fixtureMarkerSchema = z.strictObject({
  scenario: z.enum(fixtureScenarios),
  seed: z.number().int().min(0),
  /** The `now` of the generation (ISO 8601). */
  now: z.iso.datetime(),
  stage: z.enum(fixtureStages),
  generator_version: z.number().int().min(1),
  /** Present in the sample mode of the demo only. */
  sample: fixtureSampleSchema.optional(),
});
export type FixtureMarker = z.infer<typeof fixtureMarkerSchema>;

/** github_id of a real repository: below 10¹²; every fictitious or synthetic one is at or above (#82). */
export const REAL_GITHUB_ID_LIMIT = 1_000_000_000_000;

const publicDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * The real catalog of the generator (`packages/fixtures/data/catalog.json`,
 * fiche 23, #82): public metadata of repositories only, no description, and
 * the date of the record. A JSON frontier, read by `packages/fixtures`.
 */
export const fixtureCatalogSchema = z.strictObject({
  recorded_at: publicDaySchema,
  repos: z.array(
    z.strictObject({
      github_id: z
        .number()
        .int()
        .min(1)
        .max(REAL_GITHUB_ID_LIMIT - 1),
      full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
      topics: z.array(z.string()),
      stargazer_count: z.number().int().min(0),
      created_at: publicDaySchema,
    }),
  ),
});
export type FixtureCatalog = z.infer<typeof fixtureCatalogSchema>;
