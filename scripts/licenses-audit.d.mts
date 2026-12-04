export declare const EXPECTED_WORKSPACE_LICENSE: string;
export declare const ALLOWED_LICENSES: ReadonlySet<string>;

export interface ExtractedLicense {
  expression: string | null;
  raw: string;
}

export type LicenseVerdict =
  | { ok: true; kind: 'allowed' }
  | { ok: false; kind: 'missing' | 'invalid' | 'forbidden-copyleft' | 'unreviewed'; details: string[] };

export interface DependencyLicenseViolation {
  name: string;
  version: string;
  license: string;
  kind: 'missing' | 'invalid' | 'forbidden-copyleft' | 'unreviewed';
  details: string[];
  path: string;
}

export interface DependencyAuditReport {
  packagesCount: number;
  byLicense: Record<string, number>;
  violations: DependencyLicenseViolation[];
}

export interface WorkspaceManifestEntry {
  file: string;
  name: string;
  license: string;
}

export interface WorkspaceManifestViolation extends WorkspaceManifestEntry {
  reason: string;
}

export interface WorkspaceAuditReport {
  checked: WorkspaceManifestEntry[];
  violations: WorkspaceManifestViolation[];
}

export function extractLicense(
  manifest: { license?: unknown; licenses?: unknown } | null | undefined,
): ExtractedLicense;
export function evaluateLicense(expression: string | null | undefined): LicenseVerdict;
export function auditDependencyLicenses(root: string): Promise<DependencyAuditReport>;
export function auditWorkspaceManifests(root: string): Promise<WorkspaceAuditReport>;
