import { CONFIG_DRAFT_BODY_MAX_BYTES, DomainError, toErrorBody } from '@gitaudience/shared';
import express, { type ErrorRequestHandler, type RequestHandler } from 'express';

/**
 * The routes whose body may be larger than 100 kB: the requalification (#93:
 * 10,000 ids of a selection), and the draft of the configuration and the two
 * imports (`…/config/draft`, `…/config/draft/import`,
 * `…/onboarding/ai-import`: 4 MiB, `CONFIG_DRAFT_BODY_MAX_BYTES`; the worst
 * compact draft fits under it, and an import of 2 MiB with its spaces,
 * fiche 16, #146).
 */
const LARGER_BODIES: ReadonlyArray<{ pattern: RegExp; limit: string | number }> = [
  { pattern: /^\/api\/projects\/[^/]+\/enrichment\/requalify$/, limit: '128kb' },
  {
    pattern: /^\/api\/projects\/[^/]+\/(?:config\/draft(?:\/import)?|onboarding\/ai-import)$/,
    limit: CONFIG_DRAFT_BODY_MAX_BYTES,
  },
];

/**
 * The only body parser of the api (model §4.9, T00.17): JSON, objects and
 * arrays only (`strict`), 100 kB at most (the limit Nest sets by default),
 * 128 kB for the requalification (fiche 14, #93: 10,000 ids of ten digits),
 * 4 MiB for the draft and the imports of the configuration. No route
 * of v1 reads a raw body nor a form.
 */
export function jsonBody(): RequestHandler {
  const standard = express.json({ limit: '100kb', strict: true });
  const larger = LARGER_BODIES.map(({ pattern, limit }) => ({
    pattern,
    parser: express.json({ limit, strict: true }),
  }));
  return (request, response, next) => {
    const match = larger.find((entry) => entry.pattern.test(request.path));
    (match?.parser ?? standard)(request, response, next);
  };
}

/**
 * A body that is not valid JSON, or that is a bare JSON value (a string,
 * `null`), gets `validation` (400) with the body of the catalogue, on every
 * route, `/mcp` included. Other errors go on (`entity.too.large` stays as
 * it is for T04.17).
 */
export const jsonBodyError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (typeof error === 'object' && error !== null && 'type' in error && error.type === 'entity.parse.failed') {
    const validation = new DomainError('validation');
    response.status(validation.status).json(toErrorBody(validation));
    return;
  }
  next(error);
};
