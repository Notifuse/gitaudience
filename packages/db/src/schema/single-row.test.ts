import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { singleRowTables } from './instance.js';

describe('single-row tables', () => {
  it('T02.8 singleRowTables contains only instance_settings in v17 (github_apps is multi-row)', () => {
    expect(singleRowTables.map((table) => getTableConfig(table).name)).toEqual(['instance_settings']);
  });

  it.each(singleRowTables.map((table) => [getTableConfig(table).name, table] as const))(
    'T02.8 %s refuses a second row: boolean id primary key, default true, CHECK (id)',
    (_name, table) => {
      const config = getTableConfig(table);
      const id = config.columns.find((column) => column.name === 'id');
      expect(id?.primary).toBe(true);
      expect(id?.getSQLType()).toBe('boolean');
      expect(id?.default).toBe(true);
      const check = config.checks.find((candidate) => candidate.name === `${config.name}_single_row`);
      expect(check?.name).toBe(`${config.name}_single_row`);
      const others = config.checks.filter((candidate) => candidate !== check);
      for (const other of others) expect(new PgDialect().sqlToQuery(other.value).sql).not.toContain('"id"');
      if (check === undefined) throw new Error('no CHECK');
      expect(new PgDialect().sqlToQuery(check.value)).toEqual({ sql: `"${config.name}"."id"`, params: [] });
    },
  );
});
