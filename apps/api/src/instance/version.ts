import { readFileSync } from 'node:fs';
import { z } from 'zod';

/**
 * The installed version (fiche 22): the `version` of the package of the
 * api, read once. `src/instance/version.ts` and, in the image,
 * `dist/instance/version.js` are both two levels below the package.json of
 * `@gitaudience/api` (Dockerfile: `pnpm deploy` writes it in `/app`).
 */
let cached: string | undefined;

export function installedVersion(): string {
  cached ??= z
    .object({ version: z.string().min(1) })
    .parse(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))).version;
  return cached;
}
