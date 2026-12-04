// T01.3 (docs/architecture/01-modules.md, model §1.9): the state of a person
// is written by packages/db/src/lifecycle/write.ts only; T01.10 (v17, model
// §2.6): the tables and columns of v17 (`projects`, `instance_settings`,
// `locks`, `lock_dossiers`, `labels`, `target_profiles`,
// `target_profile_versions`) are written by their own write.ts only.
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { parseSync } from '@swc/core';

const LIFECYCLE = 'packages/db/src/lifecycle/write.ts';
const ENRICHMENT = 'packages/db/src/enrichment/write.ts';
const SYNC = 'packages/db/src/sync/write.ts';
const FIXTURES = 'packages/db/src/fixtures/write.ts';
const PEOPLE = 'packages/db/src/people/write.ts';
const CONFIG = 'packages/db/src/config/write.ts';
const INSTANCE = 'packages/db/src/instance/write.ts';
const PROJECTS = 'packages/db/src/projects/write.ts';
const REPORTS = 'packages/db/src/reports/write.ts';

const snakeCase = (name) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

function rules({ protectedColumns, protectedTables, byColumn = [], allowed }) {
  const sqlTableOf = {
    ...Object.fromEntries(Object.keys(protectedColumns).map((table) => [table, snakeCase(table)])),
    ...protectedTables,
  };
  return {
    protectedColumns,
    protectedTables,
    byColumn,
    allowed,
    sqlTableOf,
    columnTables: Object.keys(protectedColumns).map(snakeCase),
    allColumns: [...new Set(Object.values(protectedColumns).flatMap((columns) => Object.values(columns)))],
    protectedTablesBySql: Object.fromEntries(Object.values(protectedTables).map((name) => [name, true])),
  };
}

/** The columns of person_emails the caller of E21 writes in people/write.ts (model §2.6, §4.3). */
const EMAIL_REMOVAL_COLUMNS = ['removed_by', 'removed_at'];

/** T01.3: the state of a person (v17: adds `people.enrichment_counted`, `people.overrides`, `excluded_people.counted`). */
const stateRules = rules({
  protectedColumns: {
    people: {
      enrichState: 'enrich_state',
      pendingReason: 'pending_reason',
      queueAt: 'queue_at',
      skipReason: 'skip_reason',
      currentEnrichmentId: 'current_enrichment_id',
      enrichmentCounted: 'enrichment_counted',
      overrides: 'overrides',
    },
    enrichments: { reviewState: 'review_state' },
    excludedPeople: { counted: 'counted' },
  },
  protectedTables: {
    personEvents: 'person_events',
    personFacts: 'person_facts',
    personFactValues: 'person_fact_values',
    personProfileScores: 'person_profile_scores',
    personEmails: 'person_emails',
  },
  byColumn: ['personEmails'],
  allowed(file, write, protectedTablesBySql) {
    if (file === LIFECYCLE) return true;
    if (write.kind === 'insert' && write.table === 'enrichments' && write.column === 'review_state') {
      return file === ENRICHMENT;
    }
    if (write.kind === 'insert' && write.table === 'people' && write.column === 'queue_at') return file === SYNC;
    if (write.kind === 'insert' && write.table === 'people' && write.column === '?') return file === SYNC;
    if (write.table === 'people' && write.column === 'overrides') return file === PEOPLE;
    if (write.kind === 'insert' && write.table === 'excluded_people' && write.column === 'counted') {
      return file === PEOPLE;
    }
    if (write.kind === 'update' && write.table === 'excluded_people' && write.column === 'counted') {
      return file === ENRICHMENT;
    }
    if (write.kind === 'update' && write.table === 'person_emails' && EMAIL_REMOVAL_COLUMNS.includes(write.column)) {
      return file === PEOPLE;
    }
    if (write.kind === 'delete' && write.table in protectedTablesBySql) return file === FIXTURES;
    return false;
  },
});

/** T01.10: the owners of v17 tables and columns (model §2.6, fiche 01). */
const v17Owners = {
  lock_dossiers: [ENRICHMENT],
  labels: [PEOPLE],
  target_profiles: [CONFIG],
  target_profile_versions: [CONFIG],
  // `projects` columns: partitioned across Projects, Config, Enrichment; never Github nor Instance.
  'projects.slug': [PROJECTS],
  'projects.github_repo_id': [PROJECTS],
  'projects.repo_owner_github_id': [PROJECTS],
  'projects.repo_owner_login': [PROJECTS],
  'projects.repo_full_name': [PROJECTS],
  'projects.stargazer_count_api': [PROJECTS],
  'projects.onboarding_step': [PROJECTS],
  'projects.ai_goals': [PROJECTS],
  'projects.mcp_server_name': [PROJECTS],
  'projects.agent_client': [PROJECTS],
  'projects.mcp_server_name_changed_at': [PROJECTS],
  'projects.mcp_server_name_revision': [PROJECTS],
  'projects.created_at': [PROJECTS],
  'projects.highlighted_reports': [PROJECTS, CONFIG],
  'projects.config_version': [CONFIG],
  'projects.config_draft': [CONFIG],
  'projects.config_draft_revision': [CONFIG],
  'projects.profiles_revision': [CONFIG],
  'projects.enrichment_phase': [ENRICHMENT],
  'projects.calibration_seed': [ENRICHMENT],
  'projects.enrichment_opened_at': [ENRICHMENT],
  'projects.subagent_tools_checked_at': [ENRICHMENT, PROJECTS],
  'projects.subagent_mode': [ENRICHMENT, PROJECTS],
  'projects.subagent_tools_missing_at': [ENRICHMENT, PROJECTS],
  // `instance_settings`: strictly instance-level columns.
  'instance_settings.name': [INSTANCE],
  'instance_settings.github_points_per_hour': [INSTANCE],
  'instance_settings.repo_counts_refreshed_at': [REPORTS],
  'instance_settings.employer_key_version': [LIFECYCLE],
  'instance_settings.fixture': [FIXTURES],
  // `locks` snapshot, capability & creation columns.
  'locks.config_version': [ENRICHMENT],
  'locks.profile_versions': [ENRICHMENT],
  'locks.crawl_capability_hash': [ENRICHMENT],
  'locks.decide_capability_hash': [ENRICHMENT],
  'locks.tools_seen': [ENRICHMENT],
  'locks.mcp_server_name_revision': [ENRICHMENT],
  'locks.created_at': [ENRICHMENT],
};

const v17Rules = rules({
  protectedColumns: {
    projects: {
      slug: 'slug',
      githubRepoId: 'github_repo_id',
      repoOwnerGithubId: 'repo_owner_github_id',
      repoOwnerLogin: 'repo_owner_login',
      repoFullName: 'repo_full_name',
      stargazerCountApi: 'stargazer_count_api',
      onboardingStep: 'onboarding_step',
      aiGoals: 'ai_goals',
      configVersion: 'config_version',
      configDraft: 'config_draft',
      configDraftRevision: 'config_draft_revision',
      profilesRevision: 'profiles_revision',
      enrichmentPhase: 'enrichment_phase',
      calibrationSeed: 'calibration_seed',
      enrichmentOpenedAt: 'enrichment_opened_at',
      mcpServerName: 'mcp_server_name',
      agentClient: 'agent_client',
      mcpServerNameChangedAt: 'mcp_server_name_changed_at',
      mcpServerNameRevision: 'mcp_server_name_revision',
      subagentToolsCheckedAt: 'subagent_tools_checked_at',
      subagentMode: 'subagent_mode',
      subagentToolsMissingAt: 'subagent_tools_missing_at',
      highlightedReports: 'highlighted_reports',
      createdAt: 'created_at',
    },
    instanceSettings: {
      name: 'name',
      githubPointsPerHour: 'github_points_per_hour',
      repoCountsRefreshedAt: 'repo_counts_refreshed_at',
      fixture: 'fixture',
      employerKeyVersion: 'employer_key_version',
    },
    locks: {
      configVersion: 'config_version',
      profileVersions: 'profile_versions',
      crawlCapabilityHash: 'crawl_capability_hash',
      decideCapabilityHash: 'decide_capability_hash',
      toolsSeen: 'tools_seen',
      mcpServerNameRevision: 'mcp_server_name_revision',
      createdAt: 'created_at',
    },
  },
  protectedTables: {
    lockDossiers: 'lock_dossiers',
    labels: 'labels',
    targetProfiles: 'target_profiles',
    targetProfileVersions: 'target_profile_versions',
  },
  allowed(file, write, protectedTablesBySql) {
    if (write.kind === 'delete' && write.table in protectedTablesBySql) {
      if (file === FIXTURES) return true;
    }
    if (write.column === '?') {
      const owners = Object.entries(v17Owners)
        .filter(([key]) => key.startsWith(`${write.table}.`))
        .map(([, files]) => files);
      return owners.length > 0 && owners.every((files) => files.includes(file));
    }
    const key = write.column === '*' ? write.table : `${write.table}.${write.column}`;
    return v17Owners[key]?.includes(file) ?? false;
  },
});

function tableName(node, aliases = new Map()) {
  if (node?.type === 'Identifier') return aliases.get(node.value) ?? node.value;
  if (node?.type === 'MemberExpression' && node.property?.type === 'Identifier') return node.property.value;
  return undefined;
}

function tableAliases(module, spec) {
  const aliases = new Map();
  walk(module, (node) => {
    if (node.type !== 'VariableDeclarator' || node.id?.type !== 'Identifier') return;
    const table = tableName(node.init);
    if (table !== undefined && table in spec.sqlTableOf) aliases.set(node.id.value, table);
  });
  return aliases;
}

function chainRoot(node, aliases) {
  let current = node;
  while (current) {
    if (current.type === 'CallExpression' && current.callee?.type === 'MemberExpression') {
      const method = current.callee.property?.value;
      if (method === 'insert' || method === 'update' || method === 'delete') {
        const table = tableName(current.arguments?.[0]?.expression, aliases);
        return { kind: method, table: table ?? '?' };
      }
      current = current.callee.object;
    } else if (current.type === 'MemberExpression') {
      current = current.object;
    } else if (current.type === 'AwaitExpression' || current.type === 'ParenthesisExpression') {
      current = current.argument ?? current.expression;
    } else {
      return undefined;
    }
  }
  return undefined;
}

function objectKeys(node) {
  if (node?.type !== 'ObjectExpression') return null;
  const keys = [];
  for (const property of node.properties) {
    if (property.type === 'Identifier') keys.push(property.value);
    else if (property.type === 'KeyValueProperty' && ['Identifier', 'StringLiteral'].includes(property.key?.type)) {
      keys.push(property.key.value);
    } else return null;
  }
  return keys;
}

function objectProperty(node, name) {
  if (node?.type !== 'ObjectExpression') return undefined;
  return node.properties.find((property) => property.type === 'KeyValueProperty' && property.key?.value === name)
    ?.value;
}

function walk(node, visit) {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  if (typeof node.type === 'string') visit(node);
  for (const [key, value] of Object.entries(node)) if (key !== 'span') walk(value, visit);
}

function drizzleWrites(module, spec) {
  const writes = [];
  const aliases = tableAliases(module, spec);
  const record = (kind, drizzleTable, columns, where) => {
    if (drizzleTable === '?') {
      writes.push({ kind, table: '?', column: '?', where });
      return;
    }
    const table = spec.sqlTableOf[drizzleTable];
    if (table === undefined) return;
    if (drizzleTable in spec.protectedTables) {
      writes.push({ kind, table, column: '*', where });
      return;
    }
    const watched = spec.protectedColumns[drizzleTable];
    if (columns === null) {
      writes.push({ kind, table, column: '?', where });
      return;
    }
    for (const column of columns) if (column in watched) writes.push({ kind, table, column: watched[column], where });
  };
  walk(module, (node) => {
    if (node.type !== 'CallExpression' || node.callee?.type !== 'MemberExpression') return;
    const method = node.callee.property?.value;
    const argument = node.arguments?.[0]?.expression;
    if (method === 'insert' || method === 'update' || method === 'delete') {
      const table = tableName(argument, aliases);
      if (table in spec.protectedTables && !(method === 'update' && spec.byColumn.includes(table))) {
        record(method, table, null, `.${method}(${table})`);
      }
      return;
    }
    const root = chainRoot(node.callee.object, aliases);
    if (root !== undefined && spec.byColumn.includes(root.table) && root.kind === 'update' && method === 'set') {
      const table = spec.protectedTables[root.table];
      const keys = objectKeys(argument);
      if (keys === null) writes.push({ kind: 'update', table, column: '?', where: '.set' });
      else for (const key of keys) writes.push({ kind: 'update', table, column: snakeCase(key), where: '.set' });
      return;
    }
    if (root === undefined || root.table in spec.protectedTables) return;
    if (method === 'set' && root.kind === 'update') record('update', root.table, objectKeys(argument), '.set');
    if (method === 'values' && root.kind === 'insert') {
      const rows =
        argument?.type === 'ArrayExpression' ? argument.elements.map((element) => element?.expression) : [argument];
      for (const row of rows) record('insert', root.table, objectKeys(row), '.values');
    }
    if (method === 'onConflictDoUpdate' && root.kind === 'insert') {
      record('conflict-update', root.table, objectKeys(objectProperty(argument, 'set')), '.onConflictDoUpdate');
    }
  });
  return writes;
}

function interpolated(node, aliases, spec) {
  if (node?.type === 'Identifier') {
    const table = aliases.get(node.value) ?? node.value;
    return spec.sqlTableOf[table] ?? '$';
  }
  if (node?.type === 'MemberExpression' && node.property?.type === 'Identifier') {
    if (node.property.value in spec.sqlTableOf) return spec.sqlTableOf[node.property.value];
    const owner = tableName(node.object, aliases);
    if (owner !== undefined && owner in spec.sqlTableOf) return snakeCase(node.property.value);
  }
  return '$';
}

function sqlTexts(module, spec) {
  const texts = [];
  const aliases = tableAliases(module, spec);
  walk(module, (node) => {
    if (node.type === 'StringLiteral') texts.push(node.value);
    if (node.type === 'TemplateLiteral') {
      const parts = [];
      node.quasis.forEach((quasi, index) => {
        parts.push(quasi.cooked ?? quasi.raw);
        const expression = node.expressions?.[index];
        if (expression !== undefined) parts.push(interpolated(expression, aliases, spec));
      });
      texts.push(parts.join(''));
    }
  });
  return texts;
}

const word = (name) => `"?${name}"?`;

function updateSet(sql, table) {
  return sql.match(new RegExp(`\\bupdate\\s+${word(table)}\\s+(?:as\\s+\\w+\\s+|\\w+\\s+)?set\\b([\\s\\S]*)`))?.[1];
}

function sqlWrites(module, spec) {
  const writes = [];
  const columns = spec.allColumns.join('|');
  const byColumnSql = spec.byColumn.map((table) => spec.protectedTables[table]);
  for (const text of sqlTexts(module, spec)) {
    const sql = text.toLowerCase();
    for (const table of Object.values(spec.protectedTables)) {
      if (new RegExp(`\\binsert\\s+into\\s+${word(table)}`).test(sql))
        writes.push({ kind: 'insert', table, column: '*' });
      if (byColumnSql.includes(table)) {
        const set = updateSet(sql, table);
        if (set !== undefined) {
          const clause = set.split(/\b(?:from|where|returning)\b/)[0] ?? '';
          const assigned = [...clause.matchAll(/(?:^|,)\s*"?([a-z_]+)"?\s*=/g)].map((match) => match[1]);
          for (const column of assigned.length > 0 ? assigned : ['?']) writes.push({ kind: 'update', table, column });
        }
      } else if (new RegExp(`\\bupdate\\s+${word(table)}\\s`).test(sql)) {
        writes.push({ kind: 'update', table, column: '*' });
      }
      if (new RegExp(`\\bdelete\\s+from\\s+${word(table)}`).test(sql))
        writes.push({ kind: 'delete', table, column: '*' });
    }
    if (columns === '') continue;
    for (const table of spec.columnTables) {
      for (const match of updateSet(sql, table)?.matchAll(new RegExp(`(?:^|[\\s,.(])"?(${columns})"?\\s*=`, 'g')) ??
        []) {
        writes.push({ kind: 'update', table, column: match[1] });
      }
      const insert = sql.match(new RegExp(`\\binsert\\s+into\\s+${word(table)}\\s*\\(([^)]*)\\)`));
      for (const match of insert?.[1]?.matchAll(new RegExp(`"?\\b(${columns})\\b"?`, 'g')) ?? []) {
        writes.push({ kind: 'insert', table, column: match[1] });
      }
      if (new RegExp(`\\binsert\\s+into\\s+${word(table)}\\b`).test(sql)) {
        const conflict = sql.match(/\bon\s+conflict\b[\s\S]*?\bdo\s+update\s+set\b([\s\S]*)/);
        for (const match of conflict?.[1]?.matchAll(new RegExp(`(?:^|[\\s,.(])"?(${columns})"?\\s*=`, 'g')) ?? []) {
          writes.push({ kind: 'conflict-update', table, column: match[1] });
        }
      }
    }
  }
  return writes.map((write) => ({ ...write, where: 'SQL' }));
}

export async function productionFiles(root, dirs = ['apps', 'packages']) {
  const found = [];
  const visit = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (['node_modules', 'dist', '.turbo', 'migrations'].includes(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (
        /\.tsx?$/.test(entry.name) &&
        !/\.(test|spec)\.tsx?$/.test(entry.name) &&
        !entry.name.endsWith('.d.ts')
      ) {
        found.push(path);
      }
    }
  };
  for (const dir of dirs)
    await visit(join(root, dir)).catch((error) => {
      if (error?.code !== 'ENOENT') throw error;
    });
  return found.sort();
}

async function findWrites(root, files, spec) {
  const violations = [];
  for (const path of files) {
    const file = relative(root, path).split(sep).join('/');
    const source = await readFile(path, 'utf8');
    const module = parseSync(source, { syntax: 'typescript', tsx: path.endsWith('.tsx'), decorators: true });
    for (const write of [...drizzleWrites(module, spec), ...sqlWrites(module, spec)]) {
      if (!spec.allowed(file, write, spec.protectedTablesBySql)) violations.push({ file, ...write });
    }
  }
  return violations;
}

export async function findStateWrites(root, files) {
  return findWrites(root, files, stateRules);
}

/** The writes of the v17 protected tables and columns outside their own write.ts (T01.10). */
export async function findV17OwnershipWrites(root, files) {
  return findWrites(root, files, v17Rules);
}
