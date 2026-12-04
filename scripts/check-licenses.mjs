#!/usr/bin/env node
// Checks that every workspace manifest refers to its bundled LICENSE and that no installed
// dependency uses a forbidden strong-copyleft (GPL/AGPL) or unreviewed license (#124).
import { fileURLToPath } from 'node:url';
import { auditDependencyLicenses, auditWorkspaceManifests } from './licenses-audit.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const verbose = process.argv.includes('--verbose');

const workspaces = await auditWorkspaceManifests(root);
const deps = await auditDependencyLicenses(root);

if (verbose) {
  console.log(`licenses: ${workspaces.checked.length} workspace manifests checked`);
  console.log(`licenses: ${deps.packagesCount} installed dependency packages audited:`);
  for (const [license, count] of Object.entries(deps.byLicense)) {
    console.log(`  ${license}: ${count}`);
  }
}

let failed = false;
if (workspaces.violations.length > 0) {
  failed = true;
  console.error('check-licenses: workspace manifest license violations:');
  for (const v of workspaces.violations) {
    console.error(`  - ${v.file} (${v.name}): found "${v.license}", ${v.reason}`);
  }
}

if (deps.violations.length > 0) {
  failed = true;
  console.error('check-licenses: dependency license violations (incompatible with Elastic-2.0):');
  for (const v of deps.violations) {
    console.error(`  - ${v.name}@${v.version}: ${v.license} [${v.kind}] (${v.path})`);
  }
}

if (failed) process.exit(1);

const summary = Object.entries(deps.byLicense)
  .map(([license, count]) => `${license} (${count})`)
  .join(', ');
console.log(
  `check-licenses: ok (${workspaces.checked.length} workspace manifests with bundled LICENSE; ${deps.packagesCount} dependencies: ${summary})`,
);
