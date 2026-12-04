import { createHash } from 'node:crypto';
import { worldPeople } from './build.js';
import type { World } from './types.js';

/**
 * Canonical JSON (fiche 23, T23.1): object keys sorted, dates as ISO 8601,
 * `undefined` left out. Two equal worlds give the same text.
 */
export function canonicalJson(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item ?? null)).join(',')}]`;
  const record = value as Record<string, unknown>; // a plain object of the world
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined && typeof record[key] !== 'function')
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

/** The world without its functions: header values, every catalog entry and every person. */
export function worldParts(world: World): { header: Record<string, unknown>; catalog: () => Iterable<unknown> } {
  const { person: _person, catalog, ...header } = world;
  return {
    header: { ...header, catalogSize: catalog.size },
    *catalog() {
      for (let rank = 0; rank < catalog.size; rank += 1) yield catalog.at(rank);
    },
  };
}

/** sha256 of the canonical JSON of the whole world (header, catalog, people), streamed. */
export function worldFingerprint(world: World): string {
  const hash = createHash('sha256');
  const parts = worldParts(world);
  hash.update(canonicalJson(parts.header));
  for (const repo of parts.catalog()) hash.update(`\n${canonicalJson(repo)}`);
  for (const person of worldPeople(world)) hash.update(`\n${canonicalJson(person)}`);
  return hash.digest('hex');
}
