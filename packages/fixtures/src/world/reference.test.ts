import { createHash } from 'node:crypto';
import type { FixtureScenario } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { GENERATOR_VERSION } from '../version.js';
import { buildWorld, worldPeople } from './build.js';
import { canonicalJson, worldParts } from './canonical.js';
import type { World } from './types.js';

/**
 * Reference fingerprints of the worlds, by generator version (review G5).
 * Any change of a draw, of the vocabulary, of the denylist or of
 * `catalog.json` changes them: raise GENERATOR_VERSION and add the new
 * fingerprints under the new version, never change those of an older one.
 * The perf cache key (fiche 23) relies on this version.
 */
const REFERENCE: Record<number, Record<FixtureScenario, string>> = {
  2: {
    dev: '90ec04145e5564a69dd98c1df60d08ea5b3647ddbd891c51c7796b9c3eb7e40a',
    demo: '5828aae28be8752548f48a46da069fd0c4ba2b9974f7a33ddeb4e78a22b54902',
    perf: 'be2504c81ce105446f83c3343e3368778d7da4288026a34d8167086a544fcdfd',
  },
  // Catalog limited to repositories created at least 365 days before the record, new record (#82, 10b).
  3: {
    dev: '6a8ffc1b5688e900a059c893c18c970137d4355291cd12efd5548f0bd788d337',
    demo: '02e9c84bb2b9831ccc4b93d1607b9245da9fe681d8ff62a31f01ac5be3b7d68f',
    perf: '4cec1638ff9251a1bb7789d3a2ac44270183a99e7cd8c5ae082b7de6f149376a',
  },
  // The token of the invitation link of each invited member, from the PRNG (fiche 10, writer step 1).
  4: {
    dev: '4ce66008c0382822271f18d09769f418dd257a1ef6ed934da9663e404bfcbb3c',
    demo: '607425c0673930fa7022a7b9bc2734ca4fb6385b6cf44816dfe7fed69dba84bc',
    perf: 'a125099e6e7f6e9c46a9ee12168be68c2269abdf0a16567deada4000dcf870d2',
  },
  // The same draws; the writer publishes the configurations v1 and v2 (fiche 16): the written base changes
  // (perf cache key), and the version written in the header with it.
  5: {
    dev: '87ac8c149ddcb895bce5fc683e36992339068fb1c317af8b8fc56e48fec0a7fe',
    demo: 'cfd7c43153b172c86fc952018b6f137dd660861d23268bc2ebf3915df6ba80ee',
    perf: 'fdf99521db22a72c00719ad9085508634fe33c0a3a168ae2716fcb6c9fbd0a8e',
  },
  // The same draws; instance_settings has config_draft_revision, raised by each write of the draft (fiche 16, #84):
  // the written base changes (perf cache key), and the version written in the header with it.
  6: {
    dev: '3877a096802e529cc34f4724e0df4bc01206b9e1105324d75c632e5596671acf',
    demo: 'bd49e12e190ba9a925decca8ab02027631217131e7ddcf01e9c2af5568d220d0',
    perf: '56600e308d83b745e0fa9216d42e88f194a1f446cc82b72356ef308900d7fcf8',
  },
  // The same draws; the writer adds the followed repositories and their lookup (fiche 11, step 2):
  // the written base changes (perf cache key), and the version written in the header with it.
  7: {
    dev: '7e75d0fb93aa508341428068bcf4bca589d3c805f6b2c6a32c68315b253d2f69',
    demo: '4d24068e870b60334a3e2ec28713047b97792d8344aee67650043205f429862d',
    perf: 'a2ff298b143ffbe5b319c08c9879c9f26e907f8a67f1ebf59d93d4c649faa4cf',
  },
  // The use case becomes a configuration (#86, step 4 bis): "Your project" sheet, lists of sizes and industries,
  // five company fields drawn per employer then four, fictitious tool and product names; no emailing tool.
  8: {
    dev: 'e7c84726b3f9eb948fbf8990d3f5ae5a901041d944bc5443dd1d9e7ec83aba40',
    demo: 'cd09c5cca6f9276a1eaabf141f836123a7fbbdb2cef1236e91998fde3278c725',
    perf: '1b634a4f3ecd6a43e17fe79f250b913ee34ea6c356110a2a77a89fbd33636ddf',
  },
  // The same draws; the writer adds the MCP tokens (fiche 22, step 1) and instance_settings has source_url and
  // latest_release: the written base changes (perf cache key), and the version written in the header with it.
  9: {
    dev: 'aa62538fadf1738927dbd167a2d8c9fa5b72da7cc0afd251a742b062c6bf9a8f',
    demo: '10f2d7b602fdac7ccc2a36f74f48509f9271208b726f679ff8973c7d4a8ed3b0',
    perf: 'f40cc5abf0443fcabb805cf3c1b61ea8ca40638ad1966142e911f490335e9ecc',
  },
  // The same draws; the writer adds the passes of the "own" repositories (fiche 12, steps 3 and 7): people,
  // stars, passes and alerts; the written base changes (perf cache key), and the version written in the header with it.
  10: {
    dev: 'c9ef1e614b9e446ae7c3088f3996fece3995227b421ec48781b8bc8f2cfc912c',
    demo: '81223a78e955e05a97c0f6654505b9b0eb7094d18a0e88c00bf6d33163b2f4e5',
    perf: 'dae58a09d5f286848b02fe0fea14591df91ed7277b264b7923ce108e0f6412b4',
  },
  // The same draws; the passes compare to the totalCount of the list and every close sends the lookup (#90):
  // the written base changes (perf cache key), and the version written in the header with it.
  11: {
    dev: 'd7cb09b42ac25018718df059e9e95368aeb4353693a60c27513ce577bac5280a',
    demo: '4f9485327a1c843f82140498e5fa2a3999726f648b7d901feef3d8c47f3531a7',
    perf: '8ec03327c16218ebcd4b2385e2b9b8baecd03dd5ca5d3d064ee57f47dbe9f6f9',
  },
  // The same draws; the writer adds the passes of the starred lists (fiche 13, steps 5 and 7) and the refresh of
  // audience_repo_counts (step 9): the written base changes (perf cache key), and the version written in the header with it.
  12: {
    dev: 'cc8c2a9c0c2891b95a97ccc1d7c2429d6b28c358ab54d1985de09ca4b4b2f32b',
    demo: 'cacfb09bce4a7d3b5b432a1d50b10fa479096f905fd0ce4a485737d4037c639b',
    perf: '6cd506f12c7881a92437153e65ae78bedf73b15a760755b400f2dfd89e7aee8b',
  },
  // The same draws; the refresh of step 9 writes repo_counts_refreshed_at (#91 (3)) and the lists of a full pass
  // are skipped by their last_full_at only (#91 (2)): the written base changes, and the version in the header with it.
  13: {
    dev: 'f10bfb16822f91a1db024464b81bea0aea0dfa2d4ea75c19ba295031c7a84de9',
    demo: 'f9edeb29a083b49d5374b8307b81e4a44b255e0e1340d0cf11a74fffacee5a23',
    perf: 'a23676c8e0e7f7141a0f2bc5e00c6e4292205515d3807cb65546d3f7c0b8d120',
  },
  // The same draws; the writer draws the calibration (step 4) and serves the people of the world to its
  // agent (step 6, fiche 14): the written base changes, and the version written in the header with it.
  14: {
    dev: '891da13d1a0ae6cb9e1fd7d9ada8491c3fc2b7e6735748f4317ea0874a209ffd',
    demo: '7b4f018371b57ad5e81790aa317ae00fb9e397b0de25806c37e5a5325aa3d7e9',
    perf: 'ce640934714de4a6929ce0cd63cd99fa5c6283b8fd1093b69586337029f5db10',
  },
  // The same draws; the writer applies the decisions of the owner on the « à revoir » (step 8, fiche 15):
  // the written base changes, and the version written in the header with it.
  15: {
    dev: '79789b5aee32c32b707aab9389a43cb4796f73ef90f4af1ac28033b657227258',
    demo: 'bc33458a931bfbf0b807b407e4ca9a28ac92779f515453d4252421af3feae2f2',
    perf: 'da2100dfe902370c21210dc3b08b3319d2af42b680201694d3e1cc0fdb978af5',
  },
  // The same draws; the writer recomputes the companies at the end (step 9, fiche 17):
  // the written base changes, and the version written in the header with it.
  16: {
    dev: '3f4f1e956e5803e5fb023fd879215eae298f18db329fcb2d8cb5f8a34d447a1c',
    demo: '597f0bee6c681fc90fdd129f5154df0e67228c04a827e090102cfe5bf9bc5bf1',
    perf: '127f81e78e5d96f137fe8a4a2135bde09144174e5a04022d1e6fda2878dda5db',
  },
  // The same draws; the writer serves again the people made pending again, with the next answers of the world
  // (second service of steps 7 and 8, fiche 23): the written base changes, and the version written in the header with it.
  17: {
    dev: 'd97609478a85b16968ea8e9d0382ff42aab14a44b9743d1bd14d5224d2df7145',
    demo: '570681d5440c68e19cadb9383af9ff15ccd6bc4b468e0ff1443da533fd725816',
    perf: '8401781c7ffe0883a4b6d485ce738d8db62cc9649219561e54298e4825c12c07',
  },
  // The same draws; the second service follows the rules of #96 (event read in person_events, version published at
  // its instant, a requalified person never served again) and the writer applies the requalifications of the
  // world (E11, step 8): the written base changes (perf cache key), and the version written in the header with it.
  18: {
    dev: '1094b6de5e076f3d7f954b2dbbbb175b9097c23e518e49193bfa62fa8256f7df',
    demo: 'ded53fe0cf051c1fdf4b9b7aad9dec3bc66f80960a23321b9c4cc4506631d16f',
    perf: '9871ea7db0efd55551be454b621f901e871cd9efcca9f68332dfa1f1fd50feae',
  },
  // Fiche 19: saved filter on company_stage added and validated by peopleFilterSchema; step 8 writes person_labels and saved_filters.
  19: {
    dev: 'd87d319c70160de076f7c1bff08cc2845238bdee6a738e0ad3198c882e8b6ae4',
    demo: '256caaed3de5c887db0c122031cc603f03b481f7197755d539acd7b72a38fdff',
    perf: 'f031f5e4767f6522938f7920fd45b4684a7f5dc94d2dad63d63bc5a4dcdca347',
  },
  // Fiche 20: notes, corrections, suspect overrides and permanent exclusions in the written base.
  20: {
    dev: '78e64847c4d85e1c94619d88887ab5db6e3cae423955c545a0239cbed9d0c35c',
    demo: '86dd5372f2ad2ef5a633855f5efe1f43ab43af53ecdfaf51c07b75e5329b7fc0',
    perf: '9eafe67d4219adffa2abb10278e8e1036176bdba32c65eb9882d52d9d6742f50',
  },
  // Fiche 21: the installation finishes the onboarding (onboarding_step = 6); the world is the same, its header changes.
  21: {
    dev: '1d7bc3d767492d494360d576c3488d0841f5b7f05d2b8ea4b0445eb10e2d1874',
    demo: '0d106b43979a70f790c4d77edbc30c69d16b87a66f01acd08f5f6fdf95b81066',
    perf: '8950d4ff9c037d2eb2c816582dc965a2119fbce197133dd15ab7fc5ce8a8fb08',
  },
  // #101: the organisations written by the effect of people.orgs after each pass, no longer by the sync.
  22: {
    dev: 'c59f27085e776d5a03747f39b7a42eea19c54f902a1621d3668ebf5465a7074c',
    demo: 'da514bc2fc5004677b9c8329a198959fbb3b20dead20be87826c4599a86fa41a',
    perf: '1cab803e9ea59c6d8e49021a2ce6b5b1c60fff7eb4ee529a7cbca32ea05a541a',
  },
  // #102: the installation finishes the onboarding in six steps (onboarding_step = 7); the world is the same.
  23: {
    dev: 'c1221fc2bd1412b1773054ee11dbe75a01c72c1121e9165818eea3467915bb2d',
    demo: '63a6f6afbf63375330da8d09bbbcec18ca2eb8d28c871eddd0c5640e42569c96',
    perf: '5cea894700d6b348f655680d99a65ac8b636697f49648f5ef5d86c4945d8b1ea',
  },
  // #103: the installation finishes the onboarding in five steps (onboarding_step = 6); the world is the same.
  24: {
    dev: '63b3e95ca77c1a1a5758e7d826f037246f16092965db1c11720da72422c6b67a',
    demo: '667ca9d7ac8697fb71d83771dd82e8a16e76b9888f08175d8a68b96a29cf1b92',
    perf: '2381c22ee196de555089fe0810d0a8a7525837b2a685a195bdc3c6a206bd3794',
  },
  // v16 (#106 to #111, fiche 23 « v16 »): the agent of the world (what it knows of each person, its answers, the
  // company facts of the employers, the fictitious tools and products), complete at step 10 of the passage to the
  // v16; this version may still change on the branch v16 until its merge (fiche 23, T23.28).
  25: {
    dev: '3ace45dc3191743033af7732f70eca549cb51dca3758546ce7e9846bf5fd29f8',
    demo: 'f9c7ef4b3140752bd0de8a1b8b92a339a7f1b370a7c35c3f753c8125c48a86dd',
    perf: '29c046f78858ef23b809a7fe0ce70faec408d7e99765b608892310035d973b34',
  },
  // v17 (#115 to #124, fiche 23 step 7): multi-project worlds (dev: orbit 250 + beacon 50; demo: single project n8n;
  // perf: sync-engine 100,000 + sync-studio 1,000 witness), per-project lock_id rank and tokens.
  26: {
    dev: '84a7373a27fd391165b39a99f0a3fdd4b4eff1f870862667dd63a97722ddbdcd',
    demo: 'd4fdee1482e37f97c54769821899c2d357b24438bb9e6562533169eed5f2db18',
    perf: '8738429dccbacd412484f1ee3a66cffa47f0ea303714eaee789435a87b364be1',
  },
  // #128: highlighted_reports drops evolution and geo (['fact:roles', 'overlap', 'companies']).
  27: {
    dev: '5b921075d8e36f46401419c3c0cf027c22b05e3bd540e108ab59941f46cbc93b',
    demo: 'd425ae044873abfac0680c8fee89b9bd6524babaf3134d0a8a3ed47c0e91cdfc',
    perf: '3d775ec9f618f4dd1a3ef92abbfd371dba81cfacc98f6578d7fbfe758cee5e1f',
  },
  // #129: adds person text fact `headline` (14 facts in v1 & v2, 60% known / 40% unknown, pool of 16 taglines).
  28: {
    dev: 'ea3612764814a9c2c9572b9a99ee260e73528aef06050870e94a32dd267091a8',
    demo: 'b7bc2a928ff69926f252e728aaa269790acc10ae2945fb1bc5c9928ac7cf5ab2',
    perf: 'd6bc81d63d264daa3407e403474761520b18ea270be8105bf9ec5822d5012e14',
  },
  // #136: the same draws; a low_confidence answer of a person the world knows nothing about reads a seniority
  // (`mid`), so that its payload asserts a fact (the header carries the version, hence new fingerprints).
  29: {
    dev: 'a08809b0a1b3ac59670ab53a6b9087ad28967e85348a68b55c60b95a757e9ada',
    demo: 'd7ca9feca3c095afe692e167a275f978a741ee5c5e5a21092ee7c85b6d0ec478',
    perf: '86e8016f9ff831fea6b4744391175952259701d228d86e1a40db4337983f9b37',
  },
  // #142: the same draws; the configurations written take the new default models of the sub-agents (sonnet for
  // the research agent, opus for the evaluation agent): the written base changes, and the header with the version.
  30: {
    dev: '3bdd4aea0e09c8b2434d7a16f49c0477da91741d6b489f0c997feabe1d168bc8',
    demo: 'b2854483e89a9d78620f8ef9102df70602c37341922174ec77d9d395887aac86',
    perf: '15eddee7058a7ec7ea23dc52f8fb0fc2601b9a5907b22256ebff9547881d25c3',
  },
  // #144: a special case `review_insufficient_research` (an employer on the profile, a dossier without any page read)
  // shifts the special cases after it; the base has `people.repos` and `repos_read_at` (none written).
  31: {
    dev: '46ffdfba993c0adc41317c3d3701bef23c7ee23f5fd051e9230ffcf8f1dfbbe9',
    demo: '938264308e5984322c02b75d675ce19c547f09f1a9728c147e6fc9921e8f74e7',
    perf: '5aa206e9f6d19674839e02cdea01c09c9032f4495054b7ceb560b2876760a493',
  },
  // #145: a special case `ok_empty_profile` (a profile without any lead) shifts the special cases after it; the
  // case `review_flag` declares its employer, and the dossiers carry their searches.
  32: {
    dev: 'f2352bad1a19f59f10ff845d96241ffd09560554991f82fc484601d0e11779cf',
    demo: '96daa95e1c6bf88a517fbc9f82616c3f80412ed8c33ff80871e5e1c5f39cbd79',
    perf: 'b485fd588013d8d961aa12f392060d9c28373238db30e8ebb7053aaf0e0770bc',
  },
  // #148: a special case `review_company_account` (a company account whose website names its founder) shifts the
  // special cases after it.
  33: {
    dev: 'ef51e39607d5978a3e8e592599b496aa63fd6e9730763b5bbd2094fd4396ea9b',
    demo: '294a076e37e4ebdb774c2d692f7c5e64b181da16ebc9d96daa4e9a2880f0185a',
    perf: 'e2f88372ca07ce44b95a9ca18229880af6103d9d0f78eb62696aa5840832f06b',
  },
  // #151: `config.alternatives` flattened from `{ products, repos }` to `string[]` (0..40).
  34: {
    dev: '4ccc1440427b1ea66d605303b2733d48a313ce8430fb13125e44dd3a9e06355b',
    demo: '654e2af2441d3762abe488bf79921cd30297bc170e58034e032a15d679fcdced',
    perf: '4f4b2d64dcccbb6a4bc6f56e01def8d8ca53fb79ccb2333773f8f97f0585a75d',
  },
  // The same draws; the written configuration uses Opus for the research agent.
  35: {
    dev: '3a9ce2895293b2e54e0735752444327aaf9d8b295f00ce71cf1759e4f465d038',
    demo: 'a4b33805e0a7ff6a7bccdc11ced398126083551f5c1a3f52a47cd1bf54d072bd',
    perf: '5806554cd9997e94cd376f024f56f82f27e92b6a2cbe6a3ee8528d8ab30bc697',
  },
};

const NOW = new Date('2026-11-18T00:00:00.000Z');
const SIZES: Record<FixtureScenario, number> = { dev: 60, demo: 200, perf: 100 };

/** sha256 of the header, of the real catalog and the first synthetic repositories, and of every person. */
function referenceFingerprint(world: World): string {
  const hash = createHash('sha256');
  hash.update(canonicalJson(worldParts(world).header));
  const ranks = Math.min(world.catalog.size, world.catalog.realCount + 100);
  for (let rank = 0; rank < ranks; rank += 1) hash.update(`\n${canonicalJson(world.catalog.at(rank))}`);
  for (const person of worldPeople(world)) hash.update(`\n${canonicalJson(person)}`);
  return hash.digest('hex');
}

describe('reference fingerprints of the worlds (review G5)', () => {
  it('GENERATOR_VERSION is the latest version of the references', () => {
    expect(GENERATOR_VERSION).toBe(Math.max(...Object.keys(REFERENCE).map(Number)));
  });

  for (const scenario of ['dev', 'demo', 'perf'] as const) {
    it(`${scenario}: the world of seed 1 has the fingerprint of version ${GENERATOR_VERSION}`, () => {
      const world = buildWorld({ scenario, seed: 1, now: NOW, people: SIZES[scenario] });
      expect(
        referenceFingerprint(world),
        'The world changed: raise GENERATOR_VERSION and add its fingerprints to REFERENCE (never edit an older version).',
      ).toBe(REFERENCE[GENERATOR_VERSION]?.[scenario]);
    });
  }
});
