// T01.10 fixture: fixtures/write.ts may delete every protected table and write instance_settings.fixture.
declare const tx: unknown;
declare const lockDossiers: unknown;
declare const labels: unknown;
declare const targetProfiles: unknown;
declare const targetProfileVersions: unknown;
declare const instanceSettings: unknown;

export async function allowed(): Promise<void> {
  await tx.delete(lockDossiers);
  await tx.delete(labels);
  await tx.delete(targetProfileVersions);
  await tx.delete(targetProfiles);
  await tx.update(instanceSettings).set({ fixture: {} });
}
