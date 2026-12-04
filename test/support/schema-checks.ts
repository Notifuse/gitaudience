import type { ClientBase, Pool } from 'pg';

export interface ForeignKeyWithoutIndex {
  table: string;
  constraint: string;
  columns: string[];
}

/**
 * Model §2 (D1), fiche 02: every foreign key has a non-partial index whose
 * first column is the key's first column (T02.4); for a composite key, the
 * index of its first column is enough (fiche 02, « Clés étrangères »: the
 * primary key `person_id` of `lock_dossiers` serves `(person_id, lock_id)`).
 */
export async function foreignKeysWithoutIndex(db: Pool | ClientBase): Promise<ForeignKeyWithoutIndex[]> {
  const { rows } = await db.query<ForeignKeyWithoutIndex>(`
    SELECT c.conrelid::regclass::text AS table,
           c.conname AS constraint,
           array_agg(a.attname ORDER BY k.ord)::text[] AS columns
      FROM pg_constraint c
      CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
     WHERE c.contype = 'f'
       AND c.connamespace = 'public'::regnamespace
       AND NOT EXISTS (
         SELECT 1 FROM pg_index i
          WHERE i.indrelid = c.conrelid
            AND i.indpred IS NULL
            AND (i.indkey::int2[])[0] = c.conkey[1]
       )
     GROUP BY c.conrelid, c.conname
     ORDER BY 1, 2`);
  return rows;
}

export async function tableNames(db: Pool | ClientBase, schema = 'public'): Promise<string[]> {
  const { rows } = await db.query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_class c
      WHERE c.relnamespace = $1::regnamespace AND c.relkind IN ('r', 'p', 'm', 'v')
      ORDER BY 1`,
    [schema],
  );
  return rows.map((row) => row.name);
}
