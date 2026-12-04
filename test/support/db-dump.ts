import { schema } from '@gitaudience/db';
import { overridesSchema } from '@gitaudience/shared';
import { is, SQL } from 'drizzle-orm';
import { getTableConfig, type PgColumn, PgDialect, PgTable } from 'drizzle-orm/pg-core';
import type { Pool } from 'pg';

/**
 * Every table of the schema as comparable rows (T23.7): two bases generated
 * with the same seed and the same `now` must give the same dump. Left out:
 * audit columns `DEFAULT now()` and generated columns; identifiers from
 * sequences (identity columns, and the foreign keys to them) are replaced by
 * their rank in their table (a DELETE does not reset sequences). Rows are
 * sorted by their JSON, so the order of insertion does not matter.
 */
export type Dump = Record<string, string[]>;

const dialect = new PgDialect();

/** The SQL name of a column: the schema uses `casing: 'snake_case'` (packages/db/src/client.ts). */
const sqlName = (column: PgColumn): string => column.name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

function isAuditDefault(column: PgColumn): boolean {
  if (!column.hasDefault || !is(column.default, SQL)) return false;
  return dialect.sqlToQuery(column.default).sql.includes('now()');
}

function plain(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(plain);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>; // a JSON column
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, plain(record[key])]),
    );
  }
  return value;
}

/**
 * Columns that hold an identifier from a sequence without being a foreign
 * key (model §2.5): the bounds of the lots of a pass of starred lists are
 * person ids (fiche 13).
 */
const idColumns: Record<string, [string, string][]> = {
  // (v16) The score of a target profile: its id, a foreign key to the composite key of its versions only.
  person_profile_scores: [['profile_id', 'target_profiles.id']],
  sync_run_lots: [
    ['first_person_id', 'people.id'],
    ['last_person_id', 'people.id'],
  ],
};

/**
 * Keys of a JSON column that hold an identifier from a sequence (model
 * §2.3): the `detail.enrichment_id` of the events of an enrichment (fiche 14),
 * the `detail.cursor` of a pass `bulk` (the last person id of its slices, fiche 03).
 */
const jsonIdKeys: Record<string, Record<string, Record<string, string>>> = {
  person_events: { detail: { enrichment_id: 'enrichments.id' } },
  sync_runs: { detail: { cursor: 'people.id' } },
};

/**
 * JSON columns keyed by target profile ids (v16): `''` for the column itself, otherwise the key of the object
 * inside it (`payload.profile_scores`).
 */
const profileKeyed: Record<string, Record<string, string>> = {
  enrichments: { profile_versions: '', payload: 'profile_scores' },
  locks: { profile_versions: '' },
  companies: { profile_scores: '' },
};

export async function comparableDump(pool: Pool): Promise<Dump> {
  const exported: unknown[] = Object.values(schema);
  const tables = exported.filter((value): value is PgTable => is(value, PgTable));
  const ranks = new Map<string, Map<string, number>>();
  const identityOf = (table: PgTable) =>
    getTableConfig(table).columns.find((column) => column.generatedIdentity !== undefined);
  for (const table of tables) {
    const identity = identityOf(table);
    if (identity === undefined) continue;
    const name = getTableConfig(table).name;
    const column = sqlName(identity);
    // Ordered by the column of the table, not by the text alias ("10" would come before "6").
    const { rows } = await pool.query<{ id: string }>(
      `SELECT ${column}::text AS id FROM ${name} ORDER BY ${name}.${column}`,
    );
    ranks.set(`${name}.${column}`, new Map(rows.map((row, rank) => [row.id, rank + 1])));
  }

  /** The rank of a target profile named in a JSON; a profile the base does not hold fails the dump. */
  const profileRank = (id: string): number => {
    const rank = ranks.get('target_profiles.id')?.get(id);
    if (rank === undefined) throw new Error(`the dump names the target profile ${id}, absent from the base`);
    return rank;
  };
  const dump: Dump = {};
  for (const table of tables) {
    const config = getTableConfig(table);
    const references = new Map<string, string>(idColumns[config.name] ?? []);
    if (config.name !== 'projects' && config.columns.some((column) => sqlName(column) === 'project_id')) {
      references.set('project_id', 'projects.id');
    }
    for (const foreignKey of config.foreignKeys) {
      const reference = foreignKey.reference();
      for (let i = 0; i < reference.columns.length; i += 1) {
        const column = reference.columns[i];
        const foreign = reference.foreignColumns[i];
        if (column === undefined || foreign === undefined || foreign.generatedIdentity === undefined) continue;
        references.set(sqlName(column), `${getTableConfig(reference.foreignTable).name}.${sqlName(foreign)}`);
      }
    }
    const kept = config.columns.filter((column) => !isAuditDefault(column) && column.generated === undefined);
    const select = kept.map((column) => `${sqlName(column)}::text AS "${sqlName(column)}"`).join(', ');
    const { rows } = await pool.query<Record<string, string | null>>(`SELECT ${select} FROM ${config.name}`);
    dump[config.name] = rows
      .map((row) => {
        const out: Record<string, unknown> = {};
        for (const column of kept) {
          const name = sqlName(column);
          const value = row[name] ?? null;
          const ownIdentity = column.generatedIdentity !== undefined ? `${config.name}.${name}` : undefined;
          const target = ownIdentity ?? references.get(name);
          out[name] = target === undefined || value === null ? plain(value) : `#${ranks.get(target)?.get(value)}`;
          if (config.name === 'people' && name === 'overrides' && value !== null) {
            // An override's author is a member identity inside JSON, not a literal value of the generated world.
            const overrides = overridesSchema.parse(JSON.parse(value));
            const author = (by: number) => {
              const rank = ranks.get('members.id')?.get(String(by));
              if (rank === undefined) throw new Error('a correction has an unknown member');
              return `#${rank}`;
            };
            out[name] = plain(
              Object.fromEntries(
                Object.entries(overrides).map(([key, entry]) => {
                  // A correction of a profile score names the target profile by its id (`profiles.<id>`, v16).
                  const profileId = key.startsWith('profiles.') ? key.slice('profiles.'.length) : null;
                  const field = profileId === null ? key : `profiles.#${profileRank(profileId)}`;
                  if (entry === undefined) return [field, entry];
                  // `company_facts` (v16, model §4.6) is a list of decisions, each with its author.
                  if (Array.isArray(entry)) return [field, entry.map((item) => ({ ...item, by: author(item.by) }))];
                  return [field, { ...entry, by: author(entry.by) }];
                }),
              ),
            );
          }
          if (config.name === 'saved_filters' && name === 'filter' && value !== null) {
            // A saved filter names target profiles by their id (its keys) and followed repositories by theirs (fiche 19).
            const parsed: unknown = JSON.parse(value);
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
              const filter: Record<string, unknown> = { ...parsed };
              const rank = (table: string, id: unknown) => `#${ranks.get(table)?.get(String(id))}`;
              const profiles = filter.profiles;
              if (typeof profiles === 'object' && profiles !== null) {
                filter.profiles = Object.fromEntries(
                  Object.entries(profiles).map(([id, level]) => [rank('target_profiles.id', id), level]),
                );
              }
              const repos = filter.repos;
              if (typeof repos === 'object' && repos !== null && 'ids' in repos && Array.isArray(repos.ids)) {
                filter.repos = { ...repos, ids: repos.ids.map((id: unknown) => rank('compare_repos.id', id)) };
              }
              out[name] = plain(filter);
            }
          }
          // (v16) Objects keyed by target profile ids: the snapshot of a lock or of an enrichment, the scores of a
          // payload, the best scores of a company (#107, #108).
          const byProfile = profileKeyed[config.name]?.[name];
          if (byProfile !== undefined && value !== null) {
            const parsed: unknown = JSON.parse(value);
            const rekey = (record: unknown) =>
              typeof record === 'object' && record !== null && !Array.isArray(record)
                ? Object.fromEntries(Object.entries(record).map(([id, item]) => [`#${profileRank(id)}`, item]))
                : record;
            if (byProfile === '') out[name] = plain(rekey(parsed));
            else if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
              const record: Record<string, unknown> = { ...parsed };
              record[byProfile] = rekey(record[byProfile]);
              out[name] = plain(record);
            }
          }
          const jsonIds = jsonIdKeys[config.name]?.[name];
          if (jsonIds !== undefined && value !== null) {
            const parsed: unknown = JSON.parse(value);
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
              const record: Record<string, unknown> = { ...parsed };
              for (const [key, idTarget] of Object.entries(jsonIds)) {
                if (key in record) record[key] = `#${ranks.get(idTarget)?.get(String(record[key]))}`;
              }
              // A corrected key names a target profile by its id (`profiles.<id>`, v16, model §2.3).
              const field = record.field;
              if (typeof field === 'string' && field.startsWith('profiles.')) {
                record.field = `profiles.#${profileRank(field.slice('profiles.'.length))}`;
              }
              out[name] = plain(record);
            }
          }
        }
        return JSON.stringify(out);
      })
      .sort();
  }
  return dump;
}
