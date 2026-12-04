import { z } from 'zod';

/** The longest key of a fact or of an option (model §4.8). */
export const KEY_MAX = 80;

/**
 * A key as it is read back from a stored version or draft (model §4.8, like
 * P18): any non-empty text, so that a tighter pattern never prevents reading
 * a version already published.
 */
export const storedKeySchema = z.string().min(1);

/**
 * Key of a fact of the configuration (`facts[].key`, model §4.8): a
 * lowercase ASCII letter, then lowercase letters, digits or `_`, 80
 * characters at most. No dot: the override key `facts.<key>` stays
 * unambiguous.
 */
export const CONFIG_KEY_PATTERN = /^[a-z][a-z0-9_]{0,79}$/;

/**
 * Refused although they may follow the pattern (model §4.8, v16): the
 * country and the recent star on an alternative are computed by GitAudience
 * (§3, §4.6), never facts; `employer`, `emails` and `summary` are fields of
 * the payload and of the dossier; `unknown` is the value of a fact not
 * established; `constructor`, `prototype` and `__proto__` would break an
 * object indexed by key (the pattern already excludes `__proto__`).
 */
export const RESERVED_CONFIG_KEYS: readonly string[] = [
  'country',
  'alternative_star',
  'employer',
  'emails',
  'summary',
  'unknown',
  'constructor',
  'prototype',
  '__proto__',
];

export const configKeySchema = z
  .string()
  .regex(CONFIG_KEY_PATTERN, 'a lowercase letter, then lowercase letters, digits or _ (80 characters at most)')
  .refine((key) => !RESERVED_CONFIG_KEYS.includes(key), { message: 'reserved key', params: { rule: 'reserved_key' } });

/**
 * Key of an option of a `choice` or a `multi` fact (`facts[].options[].key`,
 * model §4.8): a lowercase ASCII letter or a digit, then lowercase letters,
 * digits, `_`, `+` or `-`, 80 characters at most. The starting ranges `2-10`
 * and `5000+` follow it; the dot stays excluded. An option key is a value,
 * never the key of an indexed object.
 */
export const VALUE_KEY_PATTERN = /^[a-z0-9][a-z0-9_+-]{0,79}$/;

/** Refused although they follow the pattern (model §4.8). */
export const RESERVED_VALUE_KEYS: readonly string[] = ['unknown', 'constructor', 'prototype'];

export const valueKeySchema = z
  .string()
  .regex(VALUE_KEY_PATTERN, 'a lowercase letter or a digit, then lowercase letters, digits, _, + or - (80 at most)')
  .refine((key) => !RESERVED_VALUE_KEYS.includes(key), { message: 'reserved key', params: { rule: 'reserved_key' } });
