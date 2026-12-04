import { DomainError } from '@gitaudience/shared';
import type { z } from 'zod';

/** zod at the HTTP boundary (AGENTS.md §8): an invalid body or query is refused by `validation` (400). */
export function parseInput<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw new DomainError('validation');
  return result.data;
}
