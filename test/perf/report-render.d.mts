export declare const AIM_MS: number;
export function renderReport(
  entries: ReadonlyArray<Record<string, unknown>>,
  run: { key: string; obtained: string; at: string; previous?: ReadonlyArray<Record<string, unknown>> },
): string;
