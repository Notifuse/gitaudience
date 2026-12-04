// T01.10 fixture: github/write.ts never writes projects.
declare const tx: unknown;
declare const projects: unknown;

export async function forbidden(): Promise<void> {
  await tx.update(projects).set({ repoFullName: 'a/b' });
}
