import { type Executor, schema } from '@gitaudience/db';
import { desc, eq } from 'drizzle-orm';
import { makeMember } from './access.js';
import { ensureDefaultProjectId } from './projects.js';

export type TargetProfileRow = typeof schema.targetProfiles.$inferSelect;
export type TargetProfileVersionRow = typeof schema.targetProfileVersions.$inferSelect;

const publishedAt = new Date('2026-11-01T09:00:00.000Z');
let profileSequence = 0;

export function resetProfileFactories(): void {
  profileSequence = 0;
}

export interface MakeTargetProfileValues {
  projectId?: number;
  name?: string;
  description?: string;
  focus?: ReadonlyArray<{ fact_key: string; option_key?: string }>;
  displayOrder?: number;
  archivedAt?: Date | null;
  publishedBy?: number | null;
  publishedAt?: Date;
}

export async function makeTargetProfile(
  db: Executor,
  values: MakeTargetProfileValues = {},
): Promise<{ profile: TargetProfileRow; version: TargetProfileVersionRow }> {
  profileSequence += 1;
  const projectId = values.projectId ?? (await ensureDefaultProjectId(db));
  const name = values.name ?? `Profile ${profileSequence}`;
  const publishedBy = values.publishedBy === undefined ? (await makeMember(db)).id : values.publishedBy;
  return db.transaction(async (tx) => {
    const [profile] = await tx
      .insert(schema.targetProfiles)
      .values({
        projectId,
        currentVersion: 1,
        currentName: name,
        displayOrder: values.displayOrder ?? profileSequence,
        archivedAt: values.archivedAt ?? null,
        createdAt: values.publishedAt ?? publishedAt,
      })
      .returning();
    if (profile === undefined) throw new Error('insert into target_profiles returned no row');
    const [version] = await tx
      .insert(schema.targetProfileVersions)
      .values({
        profileId: profile.id,
        version: 1,
        name,
        description: values.description ?? `The people ${name} aims at.`,
        focus: values.focus ?? [{ fact_key: 'roles' }],
        publishedBy,
        publishedAt: values.publishedAt ?? publishedAt,
      })
      .returning();
    if (version === undefined) throw new Error('insert into target_profile_versions returned no row');
    return { profile, version };
  });
}

export async function makeTargetProfileVersion(
  db: Executor,
  profileId: number,
  values: Omit<MakeTargetProfileValues, 'projectId' | 'displayOrder' | 'archivedAt'> = {},
): Promise<TargetProfileVersionRow> {
  const publishedBy = values.publishedBy === undefined ? (await makeMember(db)).id : values.publishedBy;
  return db.transaction(async (tx) => {
    const [last] = await tx
      .select()
      .from(schema.targetProfileVersions)
      .where(eq(schema.targetProfileVersions.profileId, profileId))
      .orderBy(desc(schema.targetProfileVersions.version))
      .limit(1);
    if (last === undefined) throw new Error(`no target profile ${profileId}`);
    const name = values.name ?? last.name;
    const [version] = await tx
      .insert(schema.targetProfileVersions)
      .values({
        profileId,
        version: last.version + 1,
        name,
        description: values.description ?? last.description,
        focus: values.focus ?? last.focus,
        publishedBy,
        publishedAt: values.publishedAt ?? publishedAt,
      })
      .returning();
    if (version === undefined) throw new Error('insert into target_profile_versions returned no row');
    await tx
      .update(schema.targetProfiles)
      .set({ currentVersion: version.version, currentName: name })
      .where(eq(schema.targetProfiles.id, profileId));
    return version;
  });
}
