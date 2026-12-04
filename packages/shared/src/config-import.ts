import type { z } from 'zod';
import { type AgentClient, DEFAULT_AGENT_CLIENT, defaultSubagentsFor, replaceRetiredModels } from './agent-clients.js';
import type { MemberLocale } from './auth.js';
import {
  CONFIG_DRAFT_BODY_MAX_BYTES,
  type ConfigRule,
  commonInstructions,
  configBounds,
  configRuleMessages,
  type FocusFact,
  type FocusRef,
  fillRuleMessage,
  focusIssues,
  type ImportData,
  type InitialImportData,
  importSchema,
  initialImportSchema,
  SINGLE_LINE,
  type StoredConfig,
  startingInstructions,
} from './config.js';
import { CONFIG_KEY_PATTERN, VALUE_KEY_PATTERN } from './keys.js';
import { type AiGoal, aiGoalsSchema } from './projects.js';

/**
 * The import of a configuration written by an AI (fiche 16, #110; fiches 16
 * and 21): the console checks the pasted text or the chosen file with
 * `importSchema`, without calling the server, and lists the errors by path
 * in the language of the interface; the api checks it again and replaces
 * the draft. Also the prompt to copy into the AI, generated from the same
 * bounds.
 */

/** An error of the import: its path (`facts[3].type`; empty for the whole text) and its message. */
export interface ConfigIssue {
  path: string;
  message: string;
}

export type ImportCheck = { success: true; data: ImportData } | { success: false; issues: ConfigIssue[] };
export type InitialImportCheck = { success: true; data: InitialImportData } | { success: false; issues: ConfigIssue[] };

/** Which import is checked: that of step 2 (`initialImportSchema`), else that of Consignes (`importSchema`, #146). */
export interface ImportCheckOptions {
  initial?: boolean;
}

/** The messages of the standard checks of zod, in both languages of the interface. */
const standardMessages = {
  type_not_allowed: {
    en: '"{value}" is not an allowed type ({values})',
    fr: "« {value} » n'est pas un type permis ({values})",
    de: '„{value}“ ist kein zulässiger Typ ({values})',
    es: '«{value}» no es un tipo permitido ({values})',
    'pt-BR': '"{value}" não é um tipo permitido ({values})',
    'zh-CN': '“{value}”不是允许的类型（{values}）',
  },
  value_not_allowed: {
    en: '"{value}" is not an allowed value ({values})',
    fr: "« {value} » n'est pas une valeur permise ({values})",
    de: '„{value}“ ist kein zulässiger Wert ({values})',
    es: '«{value}» no es un valor permitido ({values})',
    'pt-BR': '"{value}" não é um valor permitido ({values})',
    'zh-CN': '“{value}”不是允许的值（{values}）',
  },
  required: {
    en: 'required',
    fr: 'obligatoire',
    de: 'erforderlich',
    es: 'obligatorio',
    'pt-BR': 'obrigatório',
    'zh-CN': '必填',
  },
  expected: {
    en: 'expected: {expected}',
    fr: 'attendu : {expected}',
    de: 'erwartet: {expected}',
    es: 'esperado: {expected}',
    'pt-BR': 'esperado: {expected}',
    'zh-CN': '期望：{expected}',
  },
  text_too_long: {
    en: '{limit} characters at most',
    fr: '{limit} caractères au plus',
    de: 'höchstens {limit} Zeichen',
    es: '{limit} caracteres como máximo',
    'pt-BR': 'no máximo {limit} caracteres',
    'zh-CN': '最多 {limit} 个字符',
  },
  text_too_short: {
    en: '{limit} characters at least',
    fr: '{limit} caractères au moins',
    de: 'mindestens {limit} Zeichen',
    es: '{limit} caracteres como mínimo',
    'pt-BR': 'no mínimo {limit} caracteres',
    'zh-CN': '至少 {limit} 个字符',
  },
  too_many: {
    en: '{limit} at most',
    fr: '{limit} au plus',
    de: 'höchstens {limit}',
    es: '{limit} como máximo',
    'pt-BR': 'no máximo {limit}',
    'zh-CN': '最多 {limit} 项',
  },
  too_few: {
    en: '{limit} at least',
    fr: '{limit} au moins',
    de: 'mindestens {limit}',
    es: '{limit} como mínimo',
    'pt-BR': 'no mínimo {limit}',
    'zh-CN': '至少 {limit} 项',
  },
  unknown_keys: {
    en: 'unknown key: {keys}',
    fr: 'clé inconnue : {keys}',
    de: 'unbekannter Schlüssel: {keys}',
    es: 'clave desconocida: {keys}',
    'pt-BR': 'chave desconhecida: {keys}',
    'zh-CN': '未知键：{keys}',
  },
  fact_key_format: {
    en: 'snake_case: a lowercase letter, then lowercase letters, digits or _',
    fr: 'snake_case : une lettre minuscule, puis des minuscules, des chiffres ou _',
    de: 'snake_case: ein Kleinbuchstabe, gefolgt von Kleinbuchstaben, Ziffern oder _',
    es: 'snake_case: una letra minúscula seguida de minúsculas, dígitos o _',
    'pt-BR': 'snake_case: uma letra minúscula seguida de minúsculas, dígitos ou _',
    'zh-CN': 'snake_case：以小写字母开头，后跟小写字母、数字或 _',
  },
  option_key_format: {
    en: 'a lowercase letter or a digit, then lowercase letters, digits, _, + or -',
    fr: 'une minuscule ou un chiffre, puis des minuscules, des chiffres, _, + ou -',
    de: 'ein Kleinbuchstabe oder eine Ziffer, gefolgt von Kleinbuchstaben, Ziffern, _, + oder -',
    es: 'una letra minúscula o un dígito seguido de minúsculas, dígitos, _, + o -',
    'pt-BR': 'uma letra minúscula ou dígito seguido de minúsculas, dígitos, _, + ou -',
    'zh-CN': '以小写字母或数字开头，后跟小写字母、数字、_、+ 或 -',
  },
  one_line: {
    en: 'one line, without control characters',
    fr: 'une ligne, sans caractère de contrôle',
    de: 'eine Zeile ohne Steuerzeichen',
    es: 'una línea, sin caracteres de control',
    'pt-BR': 'uma linha, sem caracteres de controle',
    'zh-CN': '单行文本，不含控制字符',
  },
  invalid: {
    en: 'invalid value',
    fr: 'valeur non valide',
    de: 'ungültiger Wert',
    es: 'valor no válido',
    'pt-BR': 'valor inválido',
    'zh-CN': '无效值',
  },
} as const satisfies Record<string, Record<MemberLocale, string>>;

/** The messages of a pattern, by its source. */
const patternMessages = new Map<string, keyof typeof standardMessages>([
  [String(CONFIG_KEY_PATTERN), 'fact_key_format'],
  [String(VALUE_KEY_PATTERN), 'option_key_format'],
  [String(SINGLE_LINE), 'one_line'],
]);

/** `facts[3].type`: the path of an issue as fiche 16 writes it. */
export function issuePath(path: readonly PropertyKey[]): string {
  return path
    .map((part, index) => (typeof part === 'number' ? `[${part}]` : index === 0 ? String(part) : `.${String(part)}`))
    .join('');
}

function valueAt(input: unknown, path: readonly PropertyKey[]): unknown {
  let value = input;
  for (const part of path) {
    if (typeof value !== 'object' || value === null) return undefined;
    value = Reflect.get(value, part);
  }
  return value;
}

function shown(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
}

const THOUSANDS_SEP: Record<MemberLocale, string> = {
  en: ',',
  fr: ' ',
  de: '.',
  es: '.',
  'pt-BR': '.',
  'zh-CN': ',',
};

/** Formats integer bounds with locale-appropriate thousands separators. */
function formatCount(value: number, locale: MemberLocale): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, THOUSANDS_SEP[locale]);
}

function standard(name: keyof typeof standardMessages, locale: MemberLocale, vars: Record<string, string> = {}) {
  return fillRuleMessage(standardMessages[name][locale], vars);
}

function isConfigRule(rule: unknown): rule is ConfigRule {
  return typeof rule === 'string' && Object.hasOwn(configRuleMessages, rule);
}

/** The message of one issue of the schemas of the configuration, in a language. */
export function configIssueMessage(issue: z.core.$ZodIssue, input: unknown, locale: MemberLocale): string {
  const value = shown(valueAt(input, issue.path));
  switch (issue.code) {
    case 'custom': {
      const params: Record<string, unknown> = issue.params ?? {};
      if (!isConfigRule(params.rule)) return standard('invalid', locale);
      const vars: Record<string, string> = { value };
      for (const [name, item] of Object.entries(params)) if (typeof item === 'string') vars[name] = item;
      return fillRuleMessage(configRuleMessages[params.rule][locale], vars);
    }
    case 'invalid_value': {
      const values = issue.values.map(shown).join(', ');
      const kind = issue.path.at(-1) === 'type' ? 'type_not_allowed' : 'value_not_allowed';
      return standard(kind, locale, { value, values });
    }
    case 'invalid_type':
      return valueAt(input, issue.path) === undefined
        ? standard('required', locale)
        : standard('expected', locale, { expected: issue.expected });
    case 'too_big': {
      const limit = formatCount(Number(issue.maximum), locale);
      return standard(issue.origin === 'string' ? 'text_too_long' : 'too_many', locale, { limit });
    }
    case 'too_small': {
      if (issue.origin === 'string' && Number(issue.minimum) === 1) return standard('required', locale);
      const limit = formatCount(Number(issue.minimum), locale);
      return standard(issue.origin === 'string' ? 'text_too_short' : 'too_few', locale, { limit });
    }
    case 'unrecognized_keys':
      return standard('unknown_keys', locale, { keys: issue.keys.join(', ') });
    case 'invalid_format': {
      const name = issue.pattern === undefined ? undefined : patternMessages.get(issue.pattern);
      return standard(name ?? 'invalid', locale);
    }
    default:
      return standard('invalid', locale);
  }
}

/**
 * The issues of a parse, by path (fiche 16): at most one error per path, the
 * first one, with its message in the language of the interface.
 */
export function configIssues(issues: readonly z.core.$ZodIssue[], input: unknown, locale: MemberLocale): ConfigIssue[] {
  const byPath = new Map<string, ConfigIssue>();
  for (const issue of issues) {
    const path = issuePath(issue.path);
    if (!byPath.has(path)) byPath.set(path, { path, message: configIssueMessage(issue, input, locale) });
  }
  return [...byPath.values()];
}

/**
 * Checks a JSON value of the import (already parsed): with `importSchema`
 * (Consignes), or `initialImportSchema` at step 2 (`initial`, #146).
 */
export function checkImport(value: unknown, locale: MemberLocale): ImportCheck;
export function checkImport(value: unknown, locale: MemberLocale, options: { initial: true }): InitialImportCheck;
export function checkImport(value: unknown, locale: MemberLocale, options?: ImportCheckOptions): ImportCheck;
export function checkImport(
  value: unknown,
  locale: MemberLocale,
  options: ImportCheckOptions = {},
): ImportCheck | InitialImportCheck {
  if (options.initial === true) {
    const result = initialImportSchema.safeParse(value);
    if (result.success) return { success: true, data: result.data };
    return { success: false, issues: configIssues(result.error.issues, value, locale) };
  }
  const result = importSchema.safeParse(value);
  if (result.success) return { success: true, data: result.data };
  return { success: false, issues: configIssues(result.error.issues, value, locale) };
}

function textIssue(rule: ConfigRule, locale: MemberLocale): { success: false; issues: ConfigIssue[] } {
  return { success: false, issues: [{ path: '', message: configRuleMessages[rule][locale] }] };
}

/**
 * Checks the pasted text or the chosen file (fiche 16, #146): a text of more
 * than 4 MiB gives `import_too_large` without being read; a text that is not
 * a JSON gives one error, without a path; otherwise the value is measured as
 * the server measures it (compact JSON, 2 MiB) and checked by the schema,
 * its errors by path. An indented export always passes.
 */
export function parseImport(text: string, locale: MemberLocale): ImportCheck;
export function parseImport(text: string, locale: MemberLocale, options: { initial: true }): InitialImportCheck;
export function parseImport(text: string, locale: MemberLocale, options?: ImportCheckOptions): ImportCheck;
export function parseImport(
  text: string,
  locale: MemberLocale,
  options: ImportCheckOptions = {},
): ImportCheck | InitialImportCheck {
  if (new TextEncoder().encode(text).length > CONFIG_DRAFT_BODY_MAX_BYTES) return textIssue('import_too_large', locale);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return textIssue('not_json', locale);
  }
  return checkImport(value, locale, options);
}

/**
 * The references of the profiles of an import checked against `facts` (#146):
 * those of the draft that results from the import, when the JSON does not give
 * its facts (the schema checks them against those of the JSON otherwise). One
 * issue per profile, at `profiles[i].focus`, in the language of the interface.
 */
export function importIssuesAgainst(
  data: { profiles?: readonly { focus: readonly FocusRef[] }[] | undefined },
  facts: readonly FocusFact[],
  locale: MemberLocale,
): ConfigIssue[] {
  return (data.profiles ?? []).flatMap((profile, index) => {
    const [issue] = focusIssues(profile.focus, facts);
    if (issue === undefined) return [];
    const vars: Record<string, string> = { value: '', ...issue.vars };
    return [
      { path: `profiles[${index}].focus`, message: fillRuleMessage(configRuleMessages[issue.rule][locale], vars) },
    ];
  });
}

/** What an import keeps of its source (fiche 16): the instructions and the sub-agents, as stored. */
export interface ImportKept {
  instructions: string;
  subagents: StoredConfig['subagents'];
}

/**
 * The source of the parts a JSON does not give (#146): the draft, else the
 * published version (whole configurations, read as stored); at step 2, only
 * the instructions and the sub-agents of the starting point.
 */
export interface ImportSource extends ImportKept {
  project?: StoredConfig['project'];
  alternatives?: StoredConfig['alternatives'];
  facts?: StoredConfig['facts'];
}

/** A profile of `draft_profiles`, without the id of a file (an id of another project is never read, #146). */
export interface ImportedDraftProfile {
  name: string;
  description: string;
  focus: FocusRef[];
}

/** The draft an import writes, before the schema of the draft checks it (the caller does). */
export interface ImportedDraft extends ImportKept {
  project: StoredConfig['project'];
  alternatives: StoredConfig['alternatives'];
  facts: StoredConfig['facts'];
  draft_profiles?: ImportedDraftProfile[];
}

function given<T>(value: T | undefined, kept: T | undefined, part: string): T {
  if (value !== undefined) return value;
  if (kept !== undefined) return kept;
  throw new Error(`the import gives no ${part} and its source has none`);
}

/**
 * The draft after an import (fiche 16, #110, #146): each part the JSON gives
 * (`project`, `alternatives`, `facts`, `instructions`, `subagents`) replaces
 * that of the source, each part absent is kept from the draft, read as
 * stored (a draft the schema no longer accepts keeps them too), else from the
 * published version, else, for the instructions and the sub-agents, from the
 * starting point in `locale` before the first publication. The `subagents`
 * of the JSON are not applied when its `agent_client` differs from that of
 * the project; applied or kept, a retired light model becomes the default of
 * its role for the client of the project (#142). Before the first
 * publication, `profiles` fill `draft_profiles` (without their ids); after
 * it, the profiles, the compare repositories and the highlighted reports go
 * to the pending parts (`importIntoDraft`). The result is checked by the
 * schema of the draft by the caller.
 */
export function applyImport(
  data: ImportData,
  draft: ImportSource | null,
  options: {
    published: ImportSource | null;
    locale: MemberLocale;
    goals?: readonly AiGoal[] | undefined;
    agentClient?: AgentClient | undefined;
  },
): ImportedDraft {
  const fallback: ImportKept = {
    instructions:
      options.goals !== undefined
        ? startingInstructions(options.goals, options.locale)
        : commonInstructions[options.locale],
    subagents: defaultSubagentsFor(options.agentClient ?? DEFAULT_AGENT_CLIENT),
  };
  const source: ImportSource = draft ?? options.published ?? fallback;
  const projectClient = options.agentClient ?? DEFAULT_AGENT_CLIENT;
  const fileSubagents =
    data.subagents !== undefined && (data.agent_client === undefined || data.agent_client === projectClient)
      ? data.subagents
      : undefined;
  const imported: ImportedDraft = {
    project: given(data.project, source.project, 'project'),
    alternatives: given(data.alternatives, source.alternatives, 'alternatives'),
    facts: given(data.facts, source.facts, 'facts'),
    instructions: data.instructions ?? source.instructions,
    // A retired light model, from the JSON or kept, becomes the default of its role for the client of the project (#142).
    subagents:
      fileSubagents === undefined
        ? replaceRetiredModels(source.subagents, options.agentClient)
        : replaceRetiredModels(fileSubagents, projectClient),
  };
  if (options.published !== null) return imported;
  return {
    ...imported,
    draft_profiles: (data.profiles ?? []).map((profile) => ({
      name: profile.name,
      description: profile.description,
      focus: profile.focus,
    })),
  };
}

/**
 * The reserved keys the prompt names (fiche 16): those of `RESERVED_CONFIG_KEYS` an AI could pick
 * for a fact, without `constructor`, `prototype` and `__proto__`, which no configuration would name.
 */
const IMPORT_PROMPT_RESERVED_KEYS = [
  'country',
  'alternative_star',
  'employer',
  'emails',
  'summary',
  'unknown',
] as const;

/** Input for generating the step 2 AI prompt (v17, fiche 16 & 21, #123). */
export interface ImportPromptInput {
  repoFullName: string;
  slug: string;
  goals: readonly AiGoal[];
}

const GOAL_PROMPT_LINES: Record<AiGoal, Record<MemberLocale, string>> = {
  customers: {
    fr: '- Trouver des clients : repérer les entreprises qui pourraient acheter le produit et les décideurs qui y travaillent (besoin exprimé, outils concurrents utilisés, taille d’entreprise, secteur).',
    en: '- Find customers: spot companies that could buy the product and the decision makers who work there (expressed need, competing tools used, company size, industry).',
    de: '- Kunden finden: Unternehmen erkennen, die das Produkt kaufen könnten, sowie die Entscheider dort (geäußerter Bedarf, genutzte Konkurrenz-Tools, Unternehmensgröße, Branche).',
    es: '- Encontrar clientes: detectar empresas que podrían comprar el producto y a los decisores que trabajan en ellas (necesidad expresada, herramientas competidoras usadas, tamaño de empresa, sector).',
    'pt-BR':
      '- Encontrar clientes: identificar empresas que poderiam comprar o produto e os decisores que trabalham nelas (necessidade expressa, ferramentas concorrentes usadas, porte da empresa, setor).',
    'zh-CN': '- 发掘客户：识别可能购买产品的公司及在其中任职的决策者（明确需求、使用的竞品工具、公司规模、所属行业）。',
  },
  traction: {
    fr: '- Mesurer la traction : évaluer la part de professionnels en poste dans une organisation identifiable, leur séniorité, leur rôle et le secteur de leur entreprise.',
    en: "- Measure traction: evaluate the share of working professionals in an identifiable organisation, their seniority, their role and their company's industry.",
    de: '- Traktion messen: den Anteil berufstätiger Fachkräfte in einer identifizierbaren Organisation sowie deren Seniorität, Rolle und Branche bewerten.',
    es: '- Medir la tracción: evaluar la proporción de profesionales en activo en una organización identificable, su nivel de experiencia, su rol y el sector de su empresa.',
    'pt-BR':
      '- Medir a tração: avaliar a parcela de profissionais atuantes em uma organização identificável, sua senioridade, função e setor da empresa.',
    'zh-CN': '- 衡量增长与受众质量：评估可识别组织中在职专业人士的比例、职级、职位及所属公司行业。',
  },
  community: {
    fr: '- Animer une communauté : identifier les membres actifs qui publient (blog, conférences, vidéos), animent une communauté ou contribuent visiblement à des projets open source.',
    en: '- Build a community: identify active members who publish (blog, talks, videos), run a community or visibly contribute to open source projects.',
    de: '- Community aufbauen: aktive Mitglieder erkennen, die veröffentlichen (Blog, Vorträge, Videos), eine Community leiten oder sichtbar zu Open-Source-Projekten beitragen.',
    es: '- Impulsar una comunidad: identificar a miembros activos que publican (blog, charlas, vídeos), dinamizan una comunidad o contribuyen visiblemente a proyectos open source.',
    'pt-BR':
      '- Desenvolver a comunidade: identificar membros ativos que publicam (blog, palestras, vídeos), lideram comunidades ou contribuem visivelmente para projetos open source.',
    'zh-CN': '- 建设社区：识别发布内容（博客、演讲、视频）、运营社区或积极为开源项目贡献的活跃成员。',
  },
};

type ImportPromptContext = {
  repoFullName: string;
  slug: string;
  goalLines: readonly string[];
  reservedFactKeys: string;
  n: (value: number) => string;
};

const IMPORT_PROMPT_BUILDERS: Record<MemberLocale, (ctx: ImportPromptContext) => readonly string[]> = {
  fr: ({ repoFullName, slug, goalLines, reservedFactKeys, n }) => {
    const b = configBounds;
    return [
      `Tu configures GitAudience pour le repo GitHub ${repoFullName}.`,
      'Objectifs retenus :',
      ...goalLines,
      '',
      `Lis le README du repo, son site et ceux des concurrents, puis écris le résultat au format JSON dans le fichier gitaudience-${slug}.txt et donne dans ta réponse un lien cliquable vers ce fichier, sans recopier le JSON dans ta réponse :`,
      '',
      '{',
      `  "project": { "summary": "ce que fait le produit et pour qui, ${n(b.summaryMax)} caractères au plus" },`,
      `  "compare_repos": ["owner/nom de repos GitHub publics concurrents ou complémentaires, ${n(b.compareReposMax)} au plus"],`,
      `  "alternatives": ["noms de concurrents directs (produits SaaS ou outils open source), ${n(b.alternativesMax)} au plus, ${n(b.alternativeMax)} caractères au plus chacun"],`,
      '  "facts": [',
      '    {',
      '      "key": "snake_case, unique",',
      `      "label": "libellé court, ${n(b.labelMax)} caractères au plus",`,
      `      "description": "prompt de l’agent de recherche, ${n(b.descriptionMax)} caractères au plus : quoi chercher, où (bio, site, page de l’entreprise) et à quoi le reconnaître. Il ne connaît pas le produit : n’écris jamais « notre produit », cite les alternatives.",`,
      '      "type": "bool | text | choice | multi | list",',
      '      "scope": "person | company",',
      `      "options": [{ "key": "snake_case", "label": "${n(b.labelMax)} caractères au plus" }],`,
      '      "ordered": false',
      '    }',
      '  ],',
      '  "profiles": [',
      '    {',
      `      "name": "${n(b.profileNameMax)} caractères au plus",`,
      `      "description": "prompt de l’agent d’évaluation pour ce profil, ${n(b.profileDescriptionMax)} caractères au plus : qui sont ces personnes, ce qui fait une note forte, moyenne ou faible",`,
      '      "focus": [{ "fact_key": "key d’un fait", "option_key": "key d’une option (facultatif, choice ou multi ; omettre plutôt que null)" }]',
      '    }',
      '  ]',
      '}',
      '',
      'Règles :',
      `- Le JSON fait ${n(b.importBytesMax / 1024)} Ko au plus.`,
      `- "compare_repos" est facultatif (0 à ${n(b.compareReposMax)} repos GitHub publics "owner/nom", hors ${repoFullName}).`,
      `- 0 à ${n(b.factsMax)} faits (3 au moins conseillés) ; "options" (${n(b.optionsMin)} à ${n(b.optionsMax)}) seulement pour choice et multi (à omettre sinon) ; "ordered": true seulement pour choice (tranches) ; "ordered": false est accepté sur tout fait.`,
      '- Garde ces faits s’ils servent : roles (multi), seniority, employment, decision_maker, company_size (choice ordonné), industry.',
      `- Ne crée pas de fait pour le pays ni pour une étoile sur un concurrent : GitAudience les calcule ; n’utilise pas les clés réservées (${reservedFactKeys}) ni la clé d’option "unknown".`,
      `- "profiles" est facultatif ; 0 à ${n(b.profilesMax)} profils visés (1 au moins conseillé) ; chacun cite de 1 à ${n(b.focusMax)} faits ou options de "facts" dans "focus", sans doublon ni option d’un fait déjà cité en entier.`,
      '- Pas de donnée sur la vie privée (santé, opinions, religion, famille).',
    ];
  },
  en: ({ repoFullName, slug, goalLines, reservedFactKeys, n }) => {
    const b = configBounds;
    return [
      `You are configuring GitAudience for the GitHub repository ${repoFullName}.`,
      'Selected goals:',
      ...goalLines,
      '',
      `Read the README of the repository, its website and those of its competitors, then write the JSON result into the file gitaudience-${slug}.txt and give a clickable link to that file in your answer, without pasting the JSON in your answer:`,
      '',
      '{',
      `  "project": { "summary": "what the product does and for whom, ${n(b.summaryMax)} characters at most" },`,
      `  "compare_repos": ["owner/name of competing or complementary public GitHub repositories, ${n(b.compareReposMax)} at most"],`,
      `  "alternatives": ["names of direct competitors (SaaS products or open-source tools), ${n(b.alternativesMax)} at most, ${n(b.alternativeMax)} characters at most each"],`,
      '  "facts": [',
      '    {',
      '      "key": "snake_case, unique",',
      `      "label": "short label, ${n(b.labelMax)} characters at most",`,
      `      "description": "prompt of the research agent, ${n(b.descriptionMax)} characters at most: what to look for, where (bio, website, company page) and how to recognise it. It does not know the product: never write \\"our product\\", name the alternatives.",`,
      '      "type": "bool | text | choice | multi | list",',
      '      "scope": "person | company",',
      `      "options": [{ "key": "snake_case", "label": "${n(b.labelMax)} characters at most" }],`,
      '      "ordered": false',
      '    }',
      '  ],',
      '  "profiles": [',
      '    {',
      `      "name": "${n(b.profileNameMax)} characters at most",`,
      `      "description": "prompt of the evaluation agent for this profile, ${n(b.profileDescriptionMax)} characters at most: who these people are, what makes a high, medium or low score",`,
      '      "focus": [{ "fact_key": "key of a fact", "option_key": "key of an option (optional, choice or multi; omit rather than null)" }]',
      '    }',
      '  ]',
      '}',
      '',
      'Rules:',
      `- The JSON is ${n(b.importBytesMax / 1024)} KB at most.`,
      `- "compare_repos" is optional (0 to ${n(b.compareReposMax)} public GitHub repositories "owner/name", excluding ${repoFullName}).`,
      `- 0 to ${n(b.factsMax)} facts (at least 3 advised); "options" (${n(b.optionsMin)} to ${n(b.optionsMax)}) only for choice and multi (omit otherwise); "ordered": true only for choice (ranges); "ordered": false is accepted on any fact.`,
      '- Keep these facts if they are useful: roles (multi), seniority, employment, decision_maker, company_size (ordered choice), industry.',
      `- Do not create a fact for the country or for a star on a competitor: GitAudience computes them; do not use the reserved keys (${reservedFactKeys}) or the option key "unknown".`,
      `- "profiles" is optional; 0 to ${n(b.profilesMax)} target profiles (at least 1 advised); each one cites 1 to ${n(b.focusMax)} facts or options of "facts" in "focus", with no duplicate and no option of a fact already cited as a whole.`,
      '- No data about private life (health, opinions, religion, family).',
    ];
  },
  de: ({ repoFullName, slug, goalLines, reservedFactKeys, n }) => {
    const b = configBounds;
    return [
      `Du konfigurierst GitAudience für das GitHub-Repository ${repoFullName}.`,
      'Ausgewählte Ziele:',
      ...goalLines,
      '',
      `Lies die README des Repositorys, die zugehörige Website und die der Wettbewerber, schreibe das JSON-Ergebnis anschließend in die Datei gitaudience-${slug}.txt und gib in deiner Antwort einen anklickbaren Link zu dieser Datei an, ohne das JSON in deine Antwort einzufügen:`,
      '',
      '{',
      `  "project": { "summary": "was das Produkt tut und für wen, höchstens ${n(b.summaryMax)} Zeichen" },`,
      `  "compare_repos": ["owner/name öffentlicher konkurrierender oder ergänzender GitHub-Repositorys, höchstens ${n(b.compareReposMax)}"],`,
      `  "alternatives": ["Namen direkter Wettbewerber (SaaS-Produkte oder Open-Source-Tools), höchstens ${n(b.alternativesMax)}, jeweils höchstens ${n(b.alternativeMax)} Zeichen"],`,
      '  "facts": [',
      '    {',
      '      "key": "snake_case, eindeutig",',
      `      "label": "kurze Bezeichnung, höchstens ${n(b.labelMax)} Zeichen",`,
      `      "description": "Prompt für den Recherche-Agenten, höchstens ${n(b.descriptionMax)} Zeichen: welche Informationen gesucht werden, wo (Bio, Website, Unternehmensseite) und anhand welcher Kriterien sie erkannt werden. Er kennt das Produkt nicht: schreibe niemals \\"unser Produkt\\", nenne die Alternativen.",`,
      '      "type": "bool | text | choice | multi | list",',
      '      "scope": "person | company",',
      `      "options": [{ "key": "snake_case", "label": "höchstens ${n(b.labelMax)} Zeichen" }],`,
      '      "ordered": false',
      '    }',
      '  ],',
      '  "profiles": [',
      '    {',
      `      "name": "höchstens ${n(b.profileNameMax)} Zeichen",`,
      `      "description": "Prompt für den Bewertungs-Agenten für dieses Profil, höchstens ${n(b.profileDescriptionMax)} Zeichen: wer diese Personen sind und was eine hohe, mittlere oder niedrige Bewertung ausmacht",`,
      '      "focus": [{ "fact_key": "key eines Fakts", "option_key": "key einer Option (optional, choice oder multi; weglassen statt null)" }]',
      '    }',
      '  ]',
      '}',
      '',
      'Regeln:',
      `- Das JSON darf höchstens ${n(b.importBytesMax / 1024)} KB groß sein.`,
      `- "compare_repos" ist optional (0 bis ${n(b.compareReposMax)} öffentliche GitHub-Repositorys "owner/name", ohne ${repoFullName}).`,
      `- 0 bis ${n(b.factsMax)} Fakten (mindestens 3 empfohlen); "options" (${n(b.optionsMin)} bis ${n(b.optionsMax)}) nur für choice und multi (sonst weglassen); "ordered": true nur für choice (Spannen); "ordered": false ist bei jedem Fakt zulässig.`,
      '- Behalte diese Fakten bei, wenn sie nützlich sind: roles (multi), seniority, employment, decision_maker, company_size (geordnetes choice), industry.',
      `- Erstelle keinen Fakt für das Land oder einen Star bei einem Wettbewerber: GitAudience berechnet diese automatisch; verwende weder die reservierten Schlüssel (${reservedFactKeys}) noch den Optionsschlüssel "unknown".`,
      `- "profiles" ist optional; 0 bis ${n(b.profilesMax)} Zielprofile (mindestens 1 empfohlen); jedes nennt 1 bis ${n(b.focusMax)} Fakten oder Optionen aus "facts" in "focus", ohne Duplikate und ohne Option eines bereits vollständig genannten Fakts.`,
      '- Keine Daten zum Privatleben (Gesundheit, Meinungen, Religion, Familie).',
    ];
  },
  es: ({ repoFullName, slug, goalLines, reservedFactKeys, n }) => {
    const b = configBounds;
    return [
      `Estás configurando GitAudience para el repositorio de GitHub ${repoFullName}.`,
      'Objetivos seleccionados:',
      ...goalLines,
      '',
      `Lee el README del repositorio, su sitio web y los de sus competidores, luego escribe el resultado en JSON en el archivo gitaudience-${slug}.txt e incluye en tu respuesta un enlace clicable a ese archivo, sin pegar el JSON en tu respuesta:`,
      '',
      '{',
      `  "project": { "summary": "qué hace el producto y para quién, ${n(b.summaryMax)} caracteres como máximo" },`,
      `  "compare_repos": ["owner/name de repositorios públicos de GitHub competidores o complementarios, ${n(b.compareReposMax)} como máximo"],`,
      `  "alternatives": ["nombres de competidores directos (productos SaaS o herramientas open source), ${n(b.alternativesMax)} como máximo, ${n(b.alternativeMax)} caracteres como máximo cada uno"],`,
      '  "facts": [',
      '    {',
      '      "key": "snake_case, única",',
      `      "label": "etiqueta corta, ${n(b.labelMax)} caracteres como máximo",`,
      `      "description": "prompt del agente de investigación, ${n(b.descriptionMax)} caracteres como máximo: qué buscar, dónde (bio, web, página de empresa) y cómo reconocerlo. No conoce el producto: nunca escribas \\"nuestro producto\\", cita las alternativas.",`,
      '      "type": "bool | text | choice | multi | list",',
      '      "scope": "person | company",',
      `      "options": [{ "key": "snake_case", "label": "${n(b.labelMax)} caracteres como máximo" }],`,
      '      "ordered": false',
      '    }',
      '  ],',
      '  "profiles": [',
      '    {',
      `      "name": "${n(b.profileNameMax)} caracteres como máximo",`,
      `      "description": "prompt del agente de evaluación para este perfil, ${n(b.profileDescriptionMax)} caracteres como máximo: quiénes son estas personas y qué determina una puntuación alta, media o baja",`,
      '      "focus": [{ "fact_key": "key de un hecho", "option_key": "key de una opción (opcional, choice o multi; omitir en lugar de null)" }]',
      '    }',
      '  ]',
      '}',
      '',
      'Reglas:',
      `- El JSON ocupa ${n(b.importBytesMax / 1024)} KB como máximo.`,
      `- "compare_repos" es opcional (de 0 a ${n(b.compareReposMax)} repositorios públicos de GitHub "owner/name", excluyendo ${repoFullName}).`,
      `- De 0 a ${n(b.factsMax)} hechos (se recomiendan al menos 3); "options" (de ${n(b.optionsMin)} a ${n(b.optionsMax)}) solo para choice y multi (omitir en los demás casos); "ordered": true solo para choice (rangos); "ordered": false se acepta en cualquier hecho.`,
      '- Conserva estos hechos si resultan útiles: roles (multi), seniority, employment, decision_maker, company_size (choice ordenado), industry.',
      `- No crees un hecho para el país ni para una estrella en un competidor: GitAudience los calcula; no uses las claves reservadas (${reservedFactKeys}) ni la clave de opción "unknown".`,
      `- "profiles" es opcional; de 0 a ${n(b.profilesMax)} perfiles objetivo (se recomienda al menos 1); cada uno cita de 1 a ${n(b.focusMax)} hechos u opciones de "facts" en "focus", sin duplicados ni opciones de un hecho ya citado por completo.`,
      '- Ningún dato sobre la vida privada (salud, opiniones, religión, familia).',
    ];
  },
  'pt-BR': ({ repoFullName, slug, goalLines, reservedFactKeys, n }) => {
    const b = configBounds;
    return [
      `Você está configurando o GitAudience para o repositório GitHub ${repoFullName}.`,
      'Objetivos selecionados:',
      ...goalLines,
      '',
      `Leia o README do repositório, o site dele e os dos concorrentes, depois escreva o resultado em JSON no arquivo gitaudience-${slug}.txt e forneça na sua resposta um link clicável para esse arquivo, sem colar o JSON na resposta:`,
      '',
      '{',
      `  "project": { "summary": "o que o produto faz e para quem, no máximo ${n(b.summaryMax)} caracteres" },`,
      `  "compare_repos": ["owner/name de repositórios públicos do GitHub concorrentes ou complementares, no máximo ${n(b.compareReposMax)}"],`,
      `  "alternatives": ["nomes de concorrentes diretos (produtos SaaS ou ferramentas open source), no máximo ${n(b.alternativesMax)}, no máximo ${n(b.alternativeMax)} caracteres cada"],`,
      '  "facts": [',
      '    {',
      '      "key": "snake_case, única",',
      `      "label": "rótulo curto, no máximo ${n(b.labelMax)} caracteres",`,
      `      "description": "prompt do agente de pesquisa, no máximo ${n(b.descriptionMax)} caracteres: o que procurar, onde (bio, site, página da empresa) e como reconhecer. Ele não conhece o produto: nunca escreva \\"nosso produto\\", cite as alternativas.",`,
      '      "type": "bool | text | choice | multi | list",',
      '      "scope": "person | company",',
      `      "options": [{ "key": "snake_case", "label": "no máximo ${n(b.labelMax)} caracteres" }],`,
      '      "ordered": false',
      '    }',
      '  ],',
      '  "profiles": [',
      '    {',
      `      "name": "no máximo ${n(b.profileNameMax)} caracteres",`,
      `      "description": "prompt do agente de avaliação para este perfil, no máximo ${n(b.profileDescriptionMax)} caracteres: quem são essas pessoas e o que define uma pontuação alta, média ou baixa",`,
      '      "focus": [{ "fact_key": "key de um fato", "option_key": "key de uma opção (opcional, choice ou multi; omitir em vez de null)" }]',
      '    }',
      '  ]',
      '}',
      '',
      'Regras:',
      `- O JSON deve ter no máximo ${n(b.importBytesMax / 1024)} KB.`,
      `- "compare_repos" é opcional (0 a ${n(b.compareReposMax)} repositórios públicos do GitHub "owner/name", excluindo ${repoFullName}).`,
      `- 0 a ${n(b.factsMax)} fatos (pelo menos 3 recomendados); "options" (${n(b.optionsMin)} a ${n(b.optionsMax)}) somente para choice e multi (omitir nos demais); "ordered": true somente para choice (faixas); "ordered": false é aceito em qualquer fato.`,
      '- Mantenha estes fatos se forem úteis: roles (multi), seniority, employment, decision_maker, company_size (choice ordenado), industry.',
      `- Não crie fatos para o país nem para estrelas em repositórios concorrentes: o GitAudience calcula esses dados automaticamente; não use as chaves reservadas (${reservedFactKeys}) nem a chave de opção "unknown".`,
      `- "profiles" é opcional; 0 a ${n(b.profilesMax)} perfis-alvo (pelo menos 1 recomendado); cada um cita de 1 a ${n(b.focusMax)} fatos ou opções de "facts" em "focus", sem duplicatas nem opção de um fato já citado por inteiro.`,
      '- Nenhum dado sobre vida privada (saúde, opiniões, religião, família).',
    ];
  },
  'zh-CN': ({ repoFullName, slug, goalLines, reservedFactKeys, n }) => {
    const b = configBounds;
    return [
      `你正在为 GitHub 仓库 ${repoFullName} 配置 GitAudience。`,
      '已选目标：',
      ...goalLines,
      '',
      `请阅读该仓库的 README、官网及竞品网站，然后将 JSON 结果写入文件 gitaudience-${slug}.txt，并在回复中提供指向该文件的可点击链接，不要在回复中粘贴 JSON 内容：`,
      '',
      '{',
      `  "project": { "summary": "产品功能及目标用户，最多 ${n(b.summaryMax)} 个字符" },`,
      `  "compare_repos": ["竞品或互补的公开 GitHub 仓库 owner/name，最多 ${n(b.compareReposMax)} 个"],`,
      `  "alternatives": ["直接竞品名称（SaaS 产品或开源工具），最多 ${n(b.alternativesMax)} 个，每项最多 ${n(b.alternativeMax)} 个字符"],`,
      '  "facts": [',
      '    {',
      '      "key": "snake_case, 唯一",',
      `      "label": "简短标签，最多 ${n(b.labelMax)} 个字符",`,
      `      "description": "调研代理提示词，最多 ${n(b.descriptionMax)} 个字符：说明查什么、去哪里查（bio、个人网站、公司页面）以及如何识别。调研代理不知道产品本身：切勿写「我们的产品」，请直接列举替代品。",`,
      '      "type": "bool | text | choice | multi | list",',
      '      "scope": "person | company",',
      `      "options": [{ "key": "snake_case", "label": "最多 ${n(b.labelMax)} 个字符" }],`,
      '      "ordered": false',
      '    }',
      '  ],',
      '  "profiles": [',
      '    {',
      `      "name": "最多 ${n(b.profileNameMax)} 个字符",`,
      `      "description": "评估代理针对此画像的提示词，最多 ${n(b.profileDescriptionMax)} 个字符：说明这类人群特征以及高、中、低分的判定标准",`,
      '      "focus": [{ "fact_key": "事实的 key", "option_key": "选项的 key（可选，仅用于 choice 或 multi；不要填 null，直接省略）" }]',
      '    }',
      '  ]',
      '}',
      '',
      '规则：',
      `- JSON 大小不得超过 ${n(b.importBytesMax / 1024)} KB。`,
      `- "compare_repos" 可选（0 至 ${n(b.compareReposMax)} 个公开 GitHub 仓库 "owner/name"，不含 ${repoFullName}）。`,
      `- 0 至 ${n(b.factsMax)} 条事实（建议至少 3 条）；"options"（${n(b.optionsMin)} 至 ${n(b.optionsMax)} 项）仅用于 choice 和 multi（其他类型请省略）；"ordered": true 仅用于 choice（有序区间）；"ordered": false 可用于任意事实。`,
      '- 如有用请保留以下事实：roles (multi)、seniority、employment、decision_maker、company_size（有序 choice）、industry。',
      `- 不要为国家或竞品仓库加星创建事实：GitAudience 会自动计算；不要使用保留键（${reservedFactKeys}）或选项键 "unknown"。`,
      `- "profiles" 可选；0 至 ${n(b.profilesMax)} 个目标画像（建议至少 1 个）；每个画像在 "focus" 中引用 "facts" 里的 1 至 ${n(b.focusMax)} 个事实或选项，不得重复，且不要同时引用某个完整事实及其子选项。`,
      '- 不得收集隐私数据（健康、观点、宗教、家庭）。',
    ];
  },
};

/**
 * The prompt to copy into an AI (v17, fiche 16 & 21, #123, #152), in the language of
 * the interface: names `repoFullName`, lists the checked goals in canonical
 * order, asks for a `gitaudience-<slug>.txt` file with a clickable link
 * without pasting the JSON in the answer, and describes `importSchema`
 * (including `compare_repos`) with bounds drawn from `configBounds`.
 * All JSON keys, enum values, filenames and technical identifiers remain literally in English.
 */
export function importPrompt(locale: MemberLocale, input: ImportPromptInput): string {
  const n = (value: number) => formatCount(value, locale);
  const canonicalGoals = aiGoalsSchema.parse(input.goals);
  const goalLines = canonicalGoals.map((goal) => GOAL_PROMPT_LINES[goal][locale]);
  const reservedFactKeys = IMPORT_PROMPT_RESERVED_KEYS.join(', ');
  return IMPORT_PROMPT_BUILDERS[locale]({
    repoFullName: input.repoFullName,
    slug: input.slug,
    goalLines,
    reservedFactKeys,
    n,
  }).join('\n');
}
