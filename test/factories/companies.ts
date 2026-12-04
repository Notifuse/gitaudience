import { type Executor, schema } from '@gitaudience/db';
import { defineFactory } from './factory.js';
import { ensureDefaultProjectId } from './projects.js';

type CompanyInsert = typeof schema.companies.$inferInsert;
type CompanyRow = typeof schema.companies.$inferSelect;

export const companyFactory = defineFactory(schema.companies, (n) => ({
  projectId: 0,
  domain: `company${n}.example`,
  nameKey: null,
  name: `Company ${n}`,
  personCount: 1,
  enrichedCount: 1,
  computedAt: new Date('2026-11-17T09:00:00.000Z'),
}));

export async function makeCompany(db: Executor, overrides: Partial<CompanyInsert> = {}): Promise<CompanyRow> {
  const projectId = overrides.projectId ?? (await ensureDefaultProjectId(db));
  return companyFactory.make(db, { ...overrides, projectId });
}
