export interface StateWrite {
  file: string;
  kind: 'insert' | 'update' | 'delete' | 'conflict-update';
  table: string;
  column: string;
  where: string;
}

export function productionFiles(root: string, dirs?: string[]): Promise<string[]>;
export function findStateWrites(root: string, files: string[]): Promise<StateWrite[]>;
export function findV17OwnershipWrites(root: string, files: string[]): Promise<StateWrite[]>;
