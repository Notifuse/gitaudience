// Pure part of build-catalog.mjs (fiche 23, #82), tested in test/scripts:
// which repositories the catalog keeps, and when the record must fail.

/** The catalog keeps only repositories created at least this many days before `recorded_at`. */
export const MIN_AGE_DAYS = 365;

const DAY_MS = 86_400_000;

/** True when the repository was created at least MIN_AGE_DAYS days before the record (dates compared by day, UTC). */
export function createdLongEnoughBefore(createdAt, recordedAt) {
  const created = Date.parse(`${createdAt.slice(0, 10)}T00:00:00Z`);
  const limit = Date.parse(`${recordedAt.slice(0, 10)}T00:00:00Z`) - MIN_AGE_DAYS * DAY_MS;
  return created <= limit;
}

/** Public metadata of a repository, never its description (#82). */
function entry(item) {
  return {
    github_id: item.id,
    full_name: item.full_name,
    topics: [...(item.topics ?? [])].sort(),
    stargazer_count: item.stargazers_count,
    created_at: item.created_at.slice(0, 10),
  };
}

/**
 * Reads the search, most starred first, until `size` repositories old enough
 * are kept (forks and private repositories left out). A search returns 1,000
 * results at most: the next query starts below the last star count read.
 * When the search runs out first, throws: the caller writes no partial catalog.
 * `search(query, page)` returns the items of one page of 100; `pause()` runs
 * after each request.
 */
export async function collectCatalog({ search, size, recordedAt, pause }) {
  const repos = new Map();
  let below = null;
  for (;;) {
    const query = below === null ? 'stars:>1000' : `stars:1000..${below - 1}`;
    let last = null;
    let ended = false;
    for (let page = 1; page <= 10 && repos.size < size; page += 1) {
      const items = await search(query, page);
      for (const item of items) {
        last = item.stargazers_count;
        if (item.private || item.fork || !createdLongEnoughBefore(item.created_at, recordedAt)) continue;
        repos.set(item.id, entry(item));
      }
      await pause(repos.size);
      if (items.length < 100) {
        ended = true;
        break;
      }
    }
    if (repos.size >= size) break;
    if (ended || last === null || (below !== null && last >= below)) {
      throw new Error(
        `search ran out: ${repos.size} repositories created at least ${MIN_AGE_DAYS} days before ${recordedAt}, ${size} needed; no catalog written`,
      );
    }
    below = last;
  }
  return [...repos.values()]
    .sort((a, b) => b.stargazer_count - a.stargazer_count || a.github_id - b.github_id)
    .slice(0, size);
}
