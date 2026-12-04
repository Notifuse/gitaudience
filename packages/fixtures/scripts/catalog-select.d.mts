export declare const MIN_AGE_DAYS: number;

export interface SearchItem {
  id: number;
  full_name: string;
  stargazers_count: number;
  created_at: string;
  topics?: string[];
  fork?: boolean;
  private?: boolean;
}

export interface CatalogEntry {
  github_id: number;
  full_name: string;
  topics: string[];
  stargazer_count: number;
  created_at: string;
}

export declare function createdLongEnoughBefore(createdAt: string, recordedAt: string): boolean;

export declare function collectCatalog(options: {
  search: (query: string, page: number) => Promise<SearchItem[]>;
  size: number;
  recordedAt: string;
  pause: (kept: number) => Promise<void>;
}): Promise<CatalogEntry[]>;
