// T01.10 fixture: sync/write.ts never writes locks snapshot or projects.highlighted_reports.
declare const tx: unknown;
declare const locks: unknown;
declare const projects: unknown;

export async function forbidden(): Promise<void> {
  await tx.insert(locks).values({ toolsSeen: 1 });
  await tx
    .insert(projects)
    .values({ highlightedReports: [] })
    .onConflictDoUpdate({ set: { highlightedReports: [] } });
}
