import { z } from 'zod';

/** The longest URL kept (model §4.4). */
export const URL_MAX = 2048;

/** A URL that may become a link: http or https only (model §4.4, AGENTS.md §9). */
export const httpUrlSchema = z
  .string()
  .max(URL_MAX)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'http or https URL');
