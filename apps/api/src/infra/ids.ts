import { randomBytes, randomUUID } from 'node:crypto';

/**
 * The random identifiers (AGENTS.md §8, model §4.2): the `lock_id` of
 * `next_people`, the two capabilities of each lock (v16, #108), the seed of
 * the calibration draw and the identifier of a label come from this injected generator,
 * never from `gen_random_uuid()`. The tests inject a deterministic sequence
 * of distinct values.
 */
export interface IdGenerator {
  lockId(): string;
  /** A capability of a sub-agent (model §4.1): base64url, 20 to 200 characters; 43 here, for 32 random bytes. */
  capability(): string;
  calibrationSeed(): string;
  /** The identifier of a label of the team (`labels.id`, review of step 8): a UUID, never derived from its text. */
  labelId(): string;
}

export const ID_GENERATOR = Symbol('ID_GENERATOR');

export const randomIds: IdGenerator = {
  lockId: () => randomUUID(),
  capability: () => randomBytes(32).toString('base64url'),
  calibrationSeed: () => randomBytes(16).toString('hex'),
  labelId: () => randomUUID(),
};
