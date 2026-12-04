import type { Executor } from '@gitaudience/db';
import { shareConfigVersion } from '@gitaudience/db/config/read';
import { readProjectionEnrichment, readPublishedFacts } from '@gitaudience/db/lifecycle/read';
import { applyPersonEvent, lockPerson } from '@gitaudience/db/lifecycle/write';
import {
  companyExists,
  type FicheRows,
  readCompanyNames,
  readFicheRows,
  readLabelById,
  readMemberEmails,
} from '@gitaudience/db/people/read';
import {
  addPersonLabels,
  excludePerson,
  removePersonEmail,
  removePersonLabel,
  savePersonNote,
  setSuspectOverride,
  writePersonOverrides,
} from '@gitaudience/db/people/write';
import {
  countProcessedCapped,
  isPersonCounted,
  lockProjectQuota,
  requireDefaultProjectId,
} from '@gitaudience/db/projects/read';
import {
  DomainError,
  dossierImageUrls,
  type EmployerRef,
  employerKey,
  FACT_OVERRIDE_PREFIX,
  type FactOverride,
  FREE_TIER_LIMIT,
  type Overrides,
  overridesSchema,
  type PersonView,
  personViewSchemaFor,
  projectPerson,
  storedCrawlDossierSchema,
  storedPayloadSchema,
  UNKNOWN_VALUE,
} from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { ID_GENERATOR, type IdGenerator } from '../infra/ids.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { EntitlementService } from '../projects/entitlement.service.js';
import { removeCorrection, setCorrection } from './corrections.js';
import { readListContext } from './list-context.js';
import { type Asker, relaunchOne } from './people.service.js';
import { buildPersonView, personActorIds } from './person-view.js';

@Injectable()
export class PersonService {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ID_GENERATOR) private readonly ids: IdGenerator,
    @Inject(EntitlementService) private readonly entitlement: EntitlementService,
  ) {}

  async view(personId: number, projectId?: number): Promise<PersonView> {
    return this.db.transaction(
      async (db) => {
        const pid = projectId ?? (await requireDefaultProjectId(db));
        const rows = await readFicheRows(db, pid, personId);
        if (rows === null) throw new DomainError('not_found');
        const context = await readListContext(db, pid);
        const key = rows.facts?.employerKey ?? null;
        const options = {
          fixture: context.fixture,
          removedEmails: new Set(rows.emails.filter((row) => row.removedAt !== null).map((row) => row.emailNorm)),
          imageUrls: context.fixture ? imagesOf(rows) : new Set<string>(),
        };
        const current =
          rows.person.currentEnrichmentId === null
            ? null
            : await readProjectionEnrichment(db, rows.person.currentEnrichmentId);
        const projection = projectPerson({
          current,
          publishedFacts: await readPublishedFacts(db, pid),
          overrides: overridesSchema.parse(rows.person.overrides),
        });
        const view = buildPersonView({
          rows,
          context,
          companyEmployers: projection.companyEmployers,
          companyLinked: key !== null && (await companyExists(db, pid, key)),
          pendingNames: await pendingNames(db, pid, rows),
          memberEmails: await readMemberEmails(db, personActorIds(rows)),
          options,
        });
        return personViewSchemaFor(options).parse(view);
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  async setOverride(
    asker: Asker,
    personId: number,
    field: string,
    body: unknown,
    projectId?: number,
  ): Promise<PersonView> {
    const resolved = projectId ?? (await requireDefaultProjectId(this.db));
    const entitlement = await this.entitlement.evaluate(resolved, 'lazy');
    const pid = await this.uow.run(async ({ tx, jobs }) => {
      const { now, source } = await this.lockedSource(tx, resolved, personId);
      if (source.publishedVersion === null) throw new DomainError('validation', { path: 'config' });
      const next = setCorrection({
        field,
        body,
        overrides: source.overrides,
        current: source.current,
        context: source.context,
        projection: projectPerson({
          current: source.current,
          publishedFacts: source.publishedFacts,
          overrides: source.overrides,
        }),
        actor: asker.id,
        now,
      });
      // Control 4 bis (model §4.1, fiche 25, T25.15): `lockedSource` already took `people FOR UPDATE -> projects FOR SHARE`.
      if (entitlement.state !== 'unlimited' && !(await isPersonCounted(tx, resolved, personId))) {
        await lockProjectQuota(tx, resolved);
        const used = await countProcessedCapped(tx, resolved, FREE_TIER_LIMIT + 1);
        if (used >= FREE_TIER_LIMIT) throw new DomainError('project_limit_exceeded');
      }
      await writePersonOverrides(tx, resolved, personId, next);
      await applyPersonEvent(tx, jobs, {
        projectId: resolved,
        personId,
        event: { type: 'override_set', actor: asker.id, field },
        now,
      });
      return resolved;
    });
    return this.view(personId, pid);
  }

  async removeOverride(asker: Asker, personId: number, field: string, projectId?: number): Promise<PersonView> {
    const pid = await this.uow.run(async ({ tx, jobs }) => {
      const resolved = projectId ?? (await requireDefaultProjectId(tx));
      const { now, source } = await this.lockedSource(tx, resolved, personId);
      const next = removeCorrection(source.overrides, field);
      await writePersonOverrides(tx, resolved, personId, next);
      await applyPersonEvent(tx, jobs, {
        projectId: resolved,
        personId,
        event: { type: 'override_removed', actor: asker.id, field },
        now,
      });
      return resolved;
    });
    return this.view(personId, pid);
  }

  private async lockedSource(tx: Executor, projectId: number, personId: number) {
    const person = await lockPerson(tx, personId, projectId);
    const now = this.clock.now();
    const publishedVersion = await shareConfigVersion(tx, projectId);
    const context = await readListContext(tx, projectId);
    const current =
      person.currentEnrichmentId === null ? null : await readProjectionEnrichment(tx, person.currentEnrichmentId);
    const source = {
      publishedVersion,
      context,
      current,
      publishedFacts: await readPublishedFacts(tx, projectId),
      overrides: overridesSchema.parse(person.overrides),
    };
    return { person, now, source };
  }

  async removeEmail(asker: Asker, personId: number, emailNorm: string, projectId?: number): Promise<PersonView> {
    const pid = await this.uow.run(async ({ tx, jobs }) => {
      const resolved = projectId ?? (await requireDefaultProjectId(tx));
      await lockPerson(tx, personId, resolved);
      const now = this.clock.now();
      const removed = await removePersonEmail(tx, { personId, emailNorm, actor: asker.id }, now);
      if (removed === 'absent') throw new DomainError('validation', { path: 'email' });
      if (removed === 'removed') {
        await applyPersonEvent(tx, jobs, {
          projectId: resolved,
          personId,
          event: { type: 'email_removed', actor: asker.id },
          now,
        });
      }
      return resolved;
    });
    return this.view(personId, pid);
  }

  async saveNote(asker: Asker, personId: number, body: string, projectId?: number): Promise<PersonView> {
    const pid = await this.uow.run(async ({ tx }) => {
      const resolved = projectId ?? (await requireDefaultProjectId(tx));
      await lockPerson(tx, personId, resolved);
      const now = this.clock.now();
      await savePersonNote(tx, { personId, body, actor: asker.id }, now);
      return resolved;
    });
    return this.view(personId, pid);
  }

  async addLabel(personId: number, label: string, projectId?: number): Promise<PersonView> {
    const pid = await this.uow.run(async ({ tx }) => {
      const resolved = projectId ?? (await requireDefaultProjectId(tx));
      await lockPerson(tx, personId, resolved);
      await addPersonLabels(tx, resolved, [personId], label, this.ids.labelId());
      return resolved;
    });
    return this.view(personId, pid);
  }

  async removeLabel(
    personId: number,
    target: { label: string } | { labelId: string },
    projectId?: number,
  ): Promise<PersonView> {
    const pid = await this.uow.run(async ({ tx }) => {
      const resolved = projectId ?? (await requireDefaultProjectId(tx));
      await lockPerson(tx, personId, resolved);
      const label = 'label' in target ? target.label : await readLabelById(tx, resolved, target.labelId);
      if (label !== null) await removePersonLabel(tx, personId, label);
      return resolved;
    });
    return this.view(personId, pid);
  }

  async relaunch(asker: Asker, personId: number, projectId?: number): Promise<PersonView> {
    const pid = await this.uow.run(async ({ tx, jobs }) => {
      const resolved = projectId ?? (await requireDefaultProjectId(tx));
      await lockPerson(tx, personId, resolved);
      await relaunchOne(tx, jobs, resolved, personId, asker.id, this.clock.now());
      return resolved;
    });
    return this.view(personId, pid);
  }

  async setSuspect(asker: Asker, personId: number, value: boolean | null, projectId?: number): Promise<PersonView> {
    const pid = await this.uow.run(async ({ tx, jobs }) => {
      const resolved = projectId ?? (await requireDefaultProjectId(tx));
      await lockPerson(tx, personId, resolved);
      const now = this.clock.now();
      await setSuspectOverride(tx, resolved, personId, value);
      await applyPersonEvent(tx, jobs, {
        projectId: resolved,
        personId,
        event: { type: 'suspect_changed', actor: asker.id },
        now,
      });
      return resolved;
    });
    return this.view(personId, pid);
  }

  async exclude(asker: Asker, personId: number, confirmation: string, projectId?: number): Promise<{ deleted: true }> {
    const now = this.clock.now();
    await this.uow.run(async ({ tx, jobs }) => {
      const resolved = projectId ?? (await requireDefaultProjectId(tx));
      await excludePerson(tx, { projectId: resolved, personId, confirmation, actor: asker.id }, now);
      await applyPersonEvent(tx, jobs, { projectId: resolved, personId, event: { type: 'excluded' }, now });
    });
    return { deleted: true };
  }
}

function imagesOf(rows: FicheRows): Set<string> {
  const urls = new Set<string>();
  for (const enrichment of rows.enrichments) {
    const dossier = storedCrawlDossierSchema.safeParse(enrichment.crawlDossier);
    if (dossier.success) for (const url of dossierImageUrls(dossier.data)) urls.add(url);
  }
  return urls;
}

async function pendingNames(db: Executor, projectId: number, rows: FicheRows): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const add = (employer: EmployerRef | null | undefined) => {
    if (employer === null || employer === undefined) return;
    const key = employerKey(employer);
    if (key !== null && !names.has(key)) names.set(key, employer.name);
  };
  const overrides: Overrides = overridesSchema.parse(rows.person.overrides);
  for (const [key, entry] of Object.entries(overrides)) {
    if (!key.startsWith(FACT_OVERRIDE_PREFIX) || entry === undefined || Array.isArray(entry)) continue;
    // `overridesSchema` parsed each `facts.<key>` entry with the schema of a fact correction.
    add((entry as FactOverride).employer);
  }
  for (const decision of overrides.company_facts ?? []) {
    add(decision.to_employer);
    for (const employer of decision.from_employers) add(employer);
  }
  for (const enrichment of rows.enrichments) {
    const payload = storedPayloadSchema.safeParse(enrichment.payload);
    if (payload.success && payload.data.employer !== UNKNOWN_VALUE) add(payload.data.employer);
  }
  const missing = pendingKeysOf(rows).filter((key) => !names.has(key));
  for (const [key, name] of await readCompanyNames(db, projectId, missing)) names.set(key, name);
  return names;
}

function pendingKeysOf(rows: FicheRows): string[] {
  const current = rows.facts?.employerKey ?? null;
  return rows.factValues.flatMap((row) =>
    row.scope === 'company' &&
    row.valueNorm !== UNKNOWN_VALUE &&
    row.employerKey !== null &&
    row.employerKey !== current
      ? [row.employerKey]
      : [],
  );
}
