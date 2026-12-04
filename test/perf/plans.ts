/**
 * Reading the plans of `make perf` (`EXPLAIN (ANALYZE, BUFFERS, FORMAT
 * JSON)`), without a database: the nodes, the work on disk of every node
 * and of every parallel worker, the heap fetches of an index-only scan, the
 * sorts of the plan of `next_people` (fiche 18 T18.7, fiche 14 T14.21, #96).
 */

/** A node of a plan, with its children under `Plans` and its parallel workers under `Workers`. */
export interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Sort Method'?: string;
  'Sort Space Type'?: string;
  'Disk Usage'?: number;
  'HashAgg Batches'?: number;
  'Hash Batches'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'Temp Read Blocks'?: number;
  'Temp Written Blocks'?: number;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Heap Fetches'?: number;
  Plans?: PlanNode[];
  Workers?: Record<string, unknown>[];
  [key: string]: unknown;
}

export function nodes(plan: PlanNode): PlanNode[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

/** auto_explain's multiline JSON ends before optional CONTEXT/STATEMENT log lines. */
export function autoExplainPlans(log: string): Array<{ 'Query Text': string; Plan: PlanNode }> {
  const plans: Array<{ 'Query Text': string; Plan: PlanNode }> = [];
  for (const match of log.matchAll(/plan:\s*\{/g)) {
    const start = match.index + match[0].length - 1;
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let index = start; index < log.length; index += 1) {
      const char = log[index];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === '{') depth += 1;
      else if (char === '}' && --depth === 0) {
        const parsed: unknown = JSON.parse(log.slice(start, index + 1));
        if (
          parsed !== null &&
          typeof parsed === 'object' &&
          'Plan' in parsed &&
          'Query Text' in parsed &&
          typeof parsed['Query Text'] === 'string'
        ) {
          // PostgreSQL's EXPLAIN JSON; PlanNode describes the fields consumed by the plan assertions.
          plans.push(parsed as { 'Query Text': string; Plan: PlanNode });
        }
        break;
      }
    }
  }
  return plans;
}

/** The nodes that read a table or an index: their type, relation and index. */
export function accessNodes(plan: PlanNode): string[] {
  return nodes(plan)
    .filter((node) => node['Relation Name'] !== undefined)
    .map(
      (node) =>
        `${node['Node Type']} ${node['Relation Name']}${node['Index Name'] === undefined ? '' : ` ${node['Index Name']}`}`,
    )
    .sort();
}

function number(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}

/** The work on disk of one node or one worker of it: an external sort, an aggregate or a hash on disk or in batches. */
function onDisk(label: string, values: Record<string, unknown>): string[] {
  const found: string[] = [];
  const method = values['Sort Method'];
  if (typeof method === 'string' && /external/.test(method)) found.push(`${label}: sort method ${method}`);
  if (values['Sort Space Type'] === 'Disk') found.push(`${label}: sort space Disk`);
  if (number(values['Disk Usage']) > 0) found.push(`${label}: disk usage ${number(values['Disk Usage'])}`);
  for (const key of ['HashAgg Batches', 'Hash Batches']) {
    if (number(values[key]) > 1) found.push(`${label}: ${number(values[key])} batches`);
  }
  return found;
}

/**
 * Everything a plan does on disk (T18.7, blocking): every node and every
 * parallel worker of it (`Workers`), and the temporary blocks written,
 * counted at the root (they include the children and the workers).
 */
export function diskUses(plan: PlanNode): string[] {
  const found: string[] = [];
  const temp = number(plan['Temp Written Blocks']);
  if (temp > 0) found.push(`${plan['Node Type']}: ${temp} temporary blocks written`);
  for (const node of nodes(plan)) {
    const type = node['Node Type'];
    found.push(...onDisk(type, node));
    for (const worker of node.Workers ?? [])
      found.push(...onDisk(`${type} (worker ${number(worker['Worker Number'])})`, worker));
  }
  return found;
}

/** The largest share of heap fetches of the index-only scans of a relation: `Heap Fetches / (Actual Rows × Actual Loops)`. */
export function worstHeapFetches(plan: PlanNode, relation: string): number {
  let worst = 0;
  for (const node of nodes(plan)) {
    if (node['Node Type'] !== 'Index Only Scan' || node['Relation Name'] !== relation) continue;
    const read = number(node['Actual Rows']) * Math.max(1, number(node['Actual Loops']));
    if (read > 0) worst = Math.max(worst, number(node['Heap Fetches']) / read);
  }
  return worst;
}

/**
 * The rows a sort receives (T14.21): those its input gives, `Actual Rows ×
 * Actual Loops` of its child. A top-N sort can give 10 rows out of 1,000:
 * its own `Actual Rows` would hide them.
 */
function rowsIn(sort: PlanNode): number {
  const child = sort.Plans?.[0];
  if (child === undefined) return number(sort['Actual Rows']) * Math.max(1, number(sort['Actual Loops']));
  return number(child['Actual Rows']) * Math.max(1, number(child['Actual Loops']));
}

/**
 * The sorts of the plan of `next_people` (T14.21, blocking): the only one
 * allowed numbers the n ≤ 10 people taken (`row_number()` over the CTE
 * `picked`): in memory, right over a `CTE Scan` of `picked`, 10 rows at most.
 */
export function queueSortProblems(plan: PlanNode): string[] {
  const found: string[] = [];
  for (const node of nodes(plan)) {
    const type = node['Node Type'];
    if (type !== 'Sort' && type !== 'Incremental Sort') continue;
    const child = node.Plans?.[0];
    if (child === undefined || child['Node Type'] !== 'CTE Scan' || child['CTE Name'] !== 'picked') {
      found.push(`${type}: not over the CTE picked`);
      continue;
    }
    if (rowsIn(node) > 10) found.push(`${type}: ${rowsIn(node)} rows in, more than 10`);
    if (onDisk(type, node).length > 0 || (node.Workers ?? []).some((worker) => onDisk(type, worker).length > 0)) {
      found.push(`${type}: on disk`);
    }
  }
  return found;
}

/**
 * The sorts of the two writes of `next_people` (T14.21, blocking: the
 * deletion of the old dossiers and the upsert of the locks): none on disk,
 * in no node nor worker, and none that receives more than the `n` people
 * taken (the rows of its input, `rowsIn`).
 */
export function boundedSortProblems(plan: PlanNode, n: number): string[] {
  const found: string[] = [];
  for (const node of nodes(plan)) {
    const type = node['Node Type'];
    if (type !== 'Sort' && type !== 'Incremental Sort') continue;
    const rows = rowsIn(node);
    if (rows > n) found.push(`${type}: ${rows} rows in, more than ${n}`);
    if (onDisk(type, node).length > 0 || (node.Workers ?? []).some((worker) => onDisk(type, worker).length > 0)) {
      found.push(`${type}: on disk`);
    }
  }
  return found;
}
