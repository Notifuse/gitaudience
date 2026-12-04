import type { HighlightedReport, ProjectView } from '@gitaudience/shared';

export interface ReportsSyncOptions<V = ProjectView> {
  save: (reports: readonly HighlightedReport[]) => Promise<V>;
  /**
   * The answer of the latest selection only: an answer overtaken by a newer selection is never reported, it would
   * tick again a report unticked meanwhile.
   */
  onSaved: (view: V) => void;
  onError: (error: unknown) => void;
}

interface PendingReports {
  reports: readonly HighlightedReport[];
  generation: number;
}

/** Serialized queue for step 8 `highlighted_reports` writes (`PUT /api/projects/:slug/highlighted-reports`). */
export class ReportsSync<V = ProjectView> {
  private readonly options: ReportsSyncOptions<V>;
  private generation = 0;
  private pending: PendingReports | null = null;
  private failure: unknown = null;
  private running = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: ReportsSyncOptions<V>) {
    this.options = options;
  }

  get dirty(): boolean {
    return this.pending !== null || this.running > 0;
  }

  write(reports: readonly HighlightedReport[]): void {
    this.generation += 1;
    this.pending = { reports, generation: this.generation };
    this.failure = null;
    this.options.onError(null);
    this.schedule();
  }

  async flush(): Promise<void> {
    if (this.pending !== null && this.running === 0) {
      this.failure = null;
      this.options.onError(null);
      this.schedule();
    }
    await this.queue;
    if (this.failure !== null) throw this.failure;
  }

  private schedule(): void {
    if (this.running > 0) return;
    this.running += 1;
    this.queue = this.queue.then(async () => {
      try {
        while (this.pending !== null) {
          const target = this.pending;
          this.pending = null;
          try {
            const view = await this.options.save(target.reports);
            const settled = target.generation === this.generation && this.pending === null;
            if (settled) {
              this.failure = null;
              this.options.onError(null);
              this.options.onSaved(view);
            }
          } catch (error) {
            if (this.pending !== null) continue;
            this.failure = error;
            this.pending = target;
            this.options.onError(error);
            break;
          }
        }
      } finally {
        this.running -= 1;
      }
    });
  }
}
