import { z } from 'zod';

/**
 * Must be imported first in `main.tsx` (before any module that parses a Zod
 * schema at evaluation time) so Zod v4 skips its `new Function()` JIT probe
 * and strict `script-src 'self'` CSP never emits a `securitypolicyviolation`
 * (`T04.29`).
 */
z.config({ jitless: true });
