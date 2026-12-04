import type { Pool } from 'pg';

/**
 * Snapshot of whole tables and their difference, to check that a write does
 * what it should **and nothing else** (T14.2). Generated columns derived from
 * other columns (`queue_rank`, `suspect_effective`, `search_tsv`) are left
 * out: they follow the columns they are computed from.
 */
const tables: Readonly<Record<string, { key: string | readonly string[]; skip?: readonly string[] }>> = {
  members: { key: 'id' },
  projects: { key: 'id' },
  api_tokens: { key: 'id' },
  config_versions: { key: ['project_id', 'version'] },
  instance_settings: { key: 'id' },
  people: { key: 'id', skip: ['queue_rank', 'suspect_effective', 'processed', 'search_tsv'] },
  enrichments: { key: 'id' },
  locks: { key: 'person_id' },
  lock_dossiers: { key: 'person_id' },
  person_events: { key: 'id' },
  person_facts: { key: 'person_id', skip: ['shown'] },
  // v16/v17 (model §2.3): the projections, keyed by their primary key (`person_id|…`).
  person_fact_values: { key: ['person_id', 'fact_key', 'value_norm'] },
  person_profile_scores: { key: ['person_id', 'profile_id'], skip: ['effective_level_rank'] },
  person_emails: { key: ['person_id', 'email_norm'] },
  starred_reads: { key: 'person_id' },
  excluded_people: { key: ['project_id', 'github_id'] },
};

function keyOf(row: Row, key: string | readonly string[]): string {
  return typeof key === 'string' ? String(row[key]) : key.map((column) => String(row[column])).join('|');
}

/** Numeric keys in their order, composite keys (`person_id|…`) by their first part then as text. */
function compareKeys(a: string, b: string): number {
  const [headA = '', ...restA] = a.split('|');
  const [headB = '', ...restB] = b.split('|');
  const byHead = Number(headA) - Number(headB);
  if (byHead !== 0 && !Number.isNaN(byHead)) return byHead;
  const left = restA.join('|');
  const right = restB.join('|');
  return left < right ? -1 : left > right ? 1 : 0;
}

type Row = Record<string, unknown>;
export type Snapshot = Map<string, Map<string, Row>>;

function plain(value: unknown): unknown {
  return value instanceof Date ? value.toISOString() : value;
}

export async function snapshot(pool: Pool): Promise<Snapshot> {
  const result: Snapshot = new Map();
  for (const [table, { key, skip = [] }] of Object.entries(tables)) {
    const { rows } = await pool.query<Row>(`SELECT * FROM ${table}`);
    const byKey = new Map<string, Row>();
    for (const row of rows) {
      const kept: Row = {};
      for (const [column, value] of Object.entries(row)) if (!skip.includes(column)) kept[column] = plain(value);
      byKey.set(keyOf(row, key), kept);
    }
    result.set(table, byKey);
  }
  return result;
}

export type Change =
  | { table: string; key: string; inserted: Row }
  | { table: string; key: string; deleted: true }
  | { table: string; key: string; changed: Record<string, [before: unknown, after: unknown]> };

/** The rows inserted, deleted and changed (column by column), sorted by table and key. */
export function diff(before: Snapshot, after: Snapshot): Change[] {
  const changes: Change[] = [];
  for (const [table, afterRows] of after) {
    const beforeRows = before.get(table) ?? new Map<string, Row>();
    for (const [key, row] of afterRows) {
      const old = beforeRows.get(key);
      if (old === undefined) {
        changes.push({ table, key, inserted: row });
        continue;
      }
      const changed: Record<string, [unknown, unknown]> = {};
      for (const [column, value] of Object.entries(row)) {
        if (JSON.stringify(old[column]) !== JSON.stringify(value)) changed[column] = [old[column], value];
      }
      if (Object.keys(changed).length > 0) changes.push({ table, key, changed });
    }
    for (const key of beforeRows.keys()) if (!afterRows.has(key)) changes.push({ table, key, deleted: true });
  }
  const order = Object.keys(tables);
  return changes.sort((a, b) => order.indexOf(a.table) - order.indexOf(b.table) || compareKeys(a.key, b.key));
}
