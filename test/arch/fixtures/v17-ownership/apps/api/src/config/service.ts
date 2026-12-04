// T01.10 fixture: writes outside write.ts (all forbidden).
declare const tx: unknown;
declare const lockDossiers: unknown;
declare const labels: unknown;
declare const projects: unknown;
declare const values: unknown;

export async function forbidden(): Promise<void> {
  await tx.delete(lockDossiers);
  await tx.insert(labels).values({ id: 'a', projectId: 1, label: 'x' });
  await tx.update(projects).set(values);
}
