#!/usr/bin/env node
// Rebuilds packages/fixtures/data/catalog.json (fiche 23, #82): the most
// starred public repositories created at least 365 days before the record,
// with their public metadata only (github_id, full_name, topics,
// stargazer_count, creation date) and the date of the record. Descriptions
// are not recorded: free texts written by people may hold an address, a
// mention of an account or the name of a person. Manual script: it uses the
// network (public GitHub search API, without a token: 10 searches a minute),
// never run by the CI. When the search runs out before `size` repositories,
// it fails and writes nothing.
// A capped starred list holds 3,000 repositories: the demo needs at least as
// many real ones (3,200 by default).
// Usage: node packages/fixtures/scripts/build-catalog.mjs [--size 3200]
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { collectCatalog } from './catalog-select.mjs';

const out = fileURLToPath(new URL('../data/catalog.json', import.meta.url));
const sizeArg = process.argv.indexOf('--size');
const size = sizeArg >= 0 ? Number(process.argv[sizeArg + 1]) : 3200;
const headers = { accept: 'application/vnd.github+json', 'user-agent': 'gitaudience-catalog-script' };
const PAUSE_MS = 7000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function search(query, page) {
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=100&page=${page}`;
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetch(url, { headers });
    if (response.ok) return (await response.json()).items;
    if (attempt >= 5) throw new Error(`GitHub search ${response.status}: ${await response.text()}`);
    await sleep(PAUSE_MS * attempt * 2);
  }
}

const recordedAt = new Date().toISOString().slice(0, 10);
let repos;
try {
  repos = await collectCatalog({
    search,
    size,
    recordedAt,
    pause: async (kept) => {
      process.stderr.write(`${kept} repos\n`);
      await sleep(PAUSE_MS);
    },
  });
} catch (error) {
  process.stderr.write(`build-catalog: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
// One repository per line: readable diffs when the catalog is rebuilt.
const lines = repos.map((repo) => `  ${JSON.stringify(repo)}`).join(',\n');
await writeFile(out, `{"recorded_at": ${JSON.stringify(recordedAt)}, "repos": [\n${lines}\n]}\n`);
process.stderr.write(`wrote ${repos.length} repos to ${out}\n`);
