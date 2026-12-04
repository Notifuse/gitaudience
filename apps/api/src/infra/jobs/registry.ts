import { jobDataSchemas } from '@gitaudience/shared';
import type { z } from 'zod';

/** Queue name → data schema. The default is the registry of packages/shared. */
export type JobRegistry = Readonly<Record<string, z.ZodType<object>>>;
export type DefaultRegistry = typeof jobDataSchemas;
export const JOB_REGISTRY = Symbol('JOB_REGISTRY');
export const defaultJobRegistry: DefaultRegistry = jobDataSchemas;

/** Looks up a queue schema; unknown queues are a programming error. */
export function queueSchema<R extends JobRegistry, Q extends keyof R & string>(registry: R, name: Q): R[Q] {
  const schema: R[Q] | undefined = registry[name];
  if (schema === undefined) throw new Error(`Unknown queue ${name}`);
  return schema;
}

export function parseJobData<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  return schema.parse(data);
}
