export interface Row {
  id: number;
}

export function githubWrite<T extends Row>(row: T, _limit: number): T {
  return row;
}
