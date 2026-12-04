import type { Executor } from '@gitaudience/db';
import { listTargetProfiles, readPublishedConfig } from '@gitaudience/db/config/read';
import {
  readCalibrationScreen,
  readEnrichmentScreenSettings,
  readLastRequalification,
  readRecentEnrichments,
  type ScreenEnrichmentValues,
} from '@gitaudience/db/enrichment/read';
import { countRequalifyCauses, readRequalifySettings } from '@gitaudience/db/people/read';
import { requireDefaultProjectId } from '@gitaudience/db/projects/read';
import { readAudienceCounts } from '@gitaudience/db/reports/read';
import {
  type EnrichmentScreenView,
  enrichmentScreenQuerySchema,
  enrichmentScreenViewSchema,
  type ListFact,
  rolesFactOf,
  type StoredFact,
} from '@gitaudience/shared';
import { Controller, Get, Inject, Injectable, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { RouteAction } from '../infra/auth/route-action.js';
import type { Clock } from '../infra/clock/clock.js';
import { parseInput } from '../infra/http/parse-input.js';
import { currentProject } from '../infra/projects/project-context.js';
import { CLOCK, DB } from '../infra/tokens.js';

/** The latest enrichments of the screen (fiche 14). */
const RECENT = 20;

/** The first active profile (`display_order`) and its current version. */
interface FirstProfile {
  id: number;
  version: number;
}

/**
 * The fact `roles` of a row, raw from the payload, in the form of a fact of
 * the list (fiche 14): `not_searched` when the payload has no `roles` (the
 * fact was not in the configuration of this enrichment), `unknown`, or
 * `known` with the option keys and `removed` when one of them is no longer a
 * published option (as the list does, fiche 19).
 */
function rolesOf(raw: unknown, roles: StoredFact): ListFact {
  if (raw === null || raw === undefined) return { state: 'not_searched' };
  const values =
    typeof raw === 'object' && 'values' in raw && Array.isArray(raw.values)
      ? raw.values.flatMap((item: unknown) =>
          typeof item === 'object' && item !== null && 'key' in item && typeof item.key === 'string' ? [item.key] : [],
        )
      : [];
  if (values.length === 0) return { state: 'unknown' };
  const options = new Set((roles.options ?? []).map((option) => option.key));
  return values.some((key) => !options.has(key))
    ? { state: 'known', value: values, removed: true }
    : { state: 'known', value: values };
}

/** The four values of a row, all null without an enrichment (fiche 14); checked by `EnrichmentScreenView`. */
function rowValues(values: ScreenEnrichmentValues, roles: StoredFact | null, first: FirstProfile | null) {
  if (!values.hasEnrichment) return { roles: null, profile: null, confidence: null, sources: null };
  return {
    roles: roles === null ? null : rolesOf(values.roles, roles),
    // Provisional: a missing score is not « à recalculer » (`stale` false); its cause is « Profil visé ajouté ».
    profile:
      first === null
        ? null
        : {
            profileId: first.id,
            level: values.level,
            stale: values.level !== null && (values.profileVersion ?? 0) < first.version,
          },
    confidence: values.confidence,
    sources: values.sources,
  };
}

/**
 * The screen Enrichissement (fiche 14, v16): every read in one `REPEATABLE
 * READ READ ONLY` transaction, on one connection (the rule of the reports,
 * fiche 18): they see the same state. The answer is parsed by
 * `EnrichmentScreenView`; it holds no email.
 */
@Injectable()
export class EnrichmentScreenService {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async read(projectId?: number): Promise<EnrichmentScreenView> {
    const now = this.clock.now();
    return this.db.transaction(
      async (tx) => {
        const pid = projectId ?? (await requireDefaultProjectId(tx));
        const settings = await readEnrichmentScreenSettings(tx, pid);
        const published = await readPublishedConfig(tx, pid);
        const roles = rolesFactOf(published?.config.facts ?? []);
        const active = (await listTargetProfiles(tx, pid)).find((profile) => profile.archivedAt === null);
        const first = active === undefined ? null : { id: active.id, version: active.version };
        const counts = await readAudienceCounts(tx, pid, now);
        const calibration = await readCalibrationScreen(tx, pid, first?.id ?? null);
        const recent = await readRecentEnrichments(tx, pid, first?.id ?? null, RECENT);
        const requalify = await readRequalifySettings(tx, pid);
        const causes =
          requalify.configVersion === null
            ? { configOutdated: 0, profileMissing: 0, profileOutdated: 0, total: 0 }
            : await countRequalifyCauses(tx, pid, {
                publishedVersion: requalify.configVersion,
                activeProfiles: requalify.activeProfiles,
              });
        const last = await readLastRequalification(tx, pid);
        return enrichmentScreenViewSchema.parse({
          phase: settings.phase,
          openedAt: settings.openedAt?.toISOString() ?? null,
          configVersion: settings.configVersion,
          progress: {
            audience: counts.audience,
            enriched: counts.enriched,
            pending: counts.pending,
            toReview: counts.toReview,
            skipped: counts.skipped,
            error: counts.error,
          },
          calibration: {
            drawn: settings.drawn,
            count: calibration.length,
            people: calibration.map((row) => ({
              personId: row.personId,
              login: row.login,
              enrichState: row.enrichState,
              ...rowValues(row, roles, first),
            })),
          },
          recent: recent.map((row) => ({
            enrichmentId: row.enrichmentId,
            personId: row.personId,
            login: row.login,
            createdAt: row.createdAt.toISOString(),
            reviewState: row.reviewState,
            ...rowValues(row, roles, first),
          })),
          requalify: causes,
          lastRequalification:
            last === null
              ? null
              : {
                  runId: last.runId,
                  status: last.status,
                  expected: last.expected,
                  done: last.done,
                  startedAt: last.startedAt.toISOString(),
                  stopped: last.stopped === 'outdated' ? 'outdated' : null,
                },
        });
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }
}

/** `GET /api/projects/:slug/enrichment` (fiche 14): `read`, `read`, owner and member (model §2.1); no parameter. */
@Controller('api/projects/:slug/enrichment')
export class EnrichmentScreenController {
  constructor(@Inject(EnrichmentScreenService) private readonly screen: EnrichmentScreenService) {}

  @Get()
  @RouteAction('read', 'read')
  async read(@Req() request: Request, @Query() query: unknown): Promise<EnrichmentScreenView> {
    parseInput(enrichmentScreenQuerySchema, query);
    return this.screen.read(currentProject(request).id);
  }
}
