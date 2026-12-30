import { z } from 'zod';
import YAML from 'yaml';
import { ALL_RULE_IDS, RULE_CATALOG, isRuleId } from '../rules/catalog.js';
import type { RuleId, Severity } from './types.js';

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly source?: string,
  ) {
    super(source ? `${source}: ${message}` : message);
    this.name = 'ConfigError';
  }
}

const severity = z.enum(['error', 'warning', 'info']);
const globList = z.union([z.string(), z.array(z.string())]).transform((v) => (Array.isArray(v) ? v : [v]));

const ruleSetting = z.union([
  z.enum(['off', 'error', 'warning', 'info']),
  z
    .object({
      enabled: z.boolean().optional(),
      severity: severity.optional(),
      /**
       * Marks an advisory rule (inferred conventions, similarity) as reviewed by maintainers,
       * so its findings count towards the gate like any other finding.
       */
      approved: z.boolean().optional(),
      options: z.record(z.string(), z.unknown()).optional(),
    })
    .strict(),
]);

const exception = z
  .object({
    rule: z.union([z.string(), z.array(z.string())]).transform((v) => (Array.isArray(v) ? v : [v])),
    files: globList,
    reason: z.string().min(3, 'an exception needs a reason'),
    expires: z
      .union([z.string(), z.date()])
      .optional()
      .transform((v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v)),
  })
  .strict();

const placementRule = z
  .object({
    files: globList,
    allowed: globList,
    message: z.string().optional(),
  })
  .strict();

const layer = z
  .object({
    name: z.string(),
    files: globList,
    mayImport: z.array(z.string()).default([]),
  })
  .strict();

const forbiddenImport = z
  .object({
    from: globList,
    import: globList,
    message: z.string().optional(),
  })
  .strict();

const sharedModule = z
  .object({
    name: z.string(),
    module: z.string(),
    /** Module specifiers (e.g. axios) or globals (e.g. fetch) that the shared module wraps. */
    replaces: z.array(z.string()).min(1),
    allowIn: globList.default([]),
  })
  .strict();

const docRequirement = z
  .object({
    files: globList,
    symbols: z.array(z.enum(['function', 'component', 'hook', 'class', 'const', 'type'])).default(['function', 'component', 'hook', 'class']),
  })
  .strict();

const namingCase = z.enum(['PascalCase', 'camelCase', 'kebab-case', 'snake_case', 'inferred', 'any']);

export const configSchema = z
  .object({
    version: z.literal(1),
    extends: z.string().optional(),
    analysis: z
      .object({
        scope: z.enum(['changed-files', 'all-files']).default('changed-files'),
        maxFileSizeKb: z.number().int().positive().default(512),
        maxFiles: z.number().int().positive().default(25000),
        timeoutSeconds: z.number().int().positive().default(600),
        include: z.array(z.string()).default(['**/*']),
        ignore: z.array(z.string()).default([]),
        /** Directory for the base index cache; relative to the repository root. */
        cacheDir: z.string().default('.repoguard-cache'),
      })
      .strict()
      .prefault({}),
    rules: z.record(z.string(), ruleSetting).default({}),
    exceptions: z.array(exception).default([]),
    structure: z
      .object({
        rootDepth: z.number().int().min(1).max(6).default(2),
        placement: z.array(placementRule).default([]),
        forbidden: z.array(z.string()).default([]),
      })
      .strict()
      .prefault({}),
    architecture: z
      .object({
        layers: z.array(layer).default([]),
        forbiddenImports: z.array(forbiddenImport).default([]),
        aliases: z.record(z.string(), z.string()).default({}),
      })
      .strict()
      .prefault({}),
    naming: z
      .object({
        componentFiles: namingCase.default('inferred'),
        hookFiles: namingCase.default('inferred'),
        styleFiles: namingCase.default('inferred'),
        utilityFiles: namingCase.default('inferred'),
      })
      .strict()
      .prefault({}),
    tokens: z
      .object({
        /** Files that define design tokens; hardcoded values are allowed there. */
        files: z.array(z.string()).default(['**/tokens/**', '**/_variables.scss', '**/variables.scss', '**/_tokens.scss', '**/theme/**', '**/theme.*']),
      })
      .strict()
      .prefault({}),
    sharedModules: z.array(sharedModule).default([]),
    uiComponents: z.record(z.string(), z.string()).default({}),
    stateManagement: z
      .object({ allowed: z.array(z.string()).default([]) })
      .strict()
      .prefault({}),
    documentation: z
      .object({ require: z.array(docRequirement).default([]) })
      .strict()
      .prefault({}),
    qualityGate: z
      .object({
        failOnError: z.boolean().default(true),
        failOnWarning: z.boolean().default(false),
        minimumScore: z.number().min(0).max(100).default(80),
        enforceScore: z.boolean().default(false),
        /** Treat an incomplete analysis (crashed check, timeout, unreadable history) as a failure. */
        failOnAnalysisError: z.boolean().default(true),
      })
      .strict()
      .prefault({}),
    scoring: z
      .object({
        weights: z.record(z.string(), z.number().min(0)).default({}),
      })
      .strict()
      .prefault({}),
    /** Files whose modification needs separate approval (RG023). */
    protectedFiles: z.array(z.string()).optional(),
    /** Set only by an organization config: rules a repository cannot disable or downgrade. */
    lockedRules: z.array(z.string()).default([]),
  })
  .strict();

export type RepoGuardConfig = z.infer<typeof configSchema>;
export type RuleSetting = z.infer<typeof ruleSetting>;

export const DEFAULT_PROTECTED_FILES = ['.repoguard.yml', '.repoguard.yaml', '.github/workflows/**', '.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'];

export const DEFAULT_IGNORE = [
  '**/node_modules/**',
  '**/dist/**',
  '**/build/**',
  '**/coverage/**',
  '**/.next/**',
  '**/out/**',
  '**/vendor/**',
  '**/generated/**',
  '**/__generated__/**',
  '**/*.min.js',
  '**/*.min.css',
  '**/*.map',
  '**/*.snap',
  '.repoguard-cache/**',
];

/** Category weights used by the score; configurable and uncalibrated. */
export const DEFAULT_WEIGHTS: Record<string, number> = {
  architecture: 20,
  reuse: 20,
  styling: 15,
  duplication: 10,
  naming: 10,
  'error-handling': 10,
  readability: 5,
  dependencies: 5,
  testing: 5,
  security: 20,
  'type-safety': 10,
  policy: 20,
  accessibility: 5,
};

/** Keys whose children are user data, not schema keys, so they keep their spelling. */
const OPAQUE_PATHS = new Set(['rules', 'architecture.aliases', 'uiComponents', 'scoring.weights']);
const OPAQUE_CHILDREN = /^rules\.[^.]+\.options$/;

function camel(key: string): string {
  return key.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

function kebab(key: string): string {
  return key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

/** Converts kebab-case YAML keys into the camelCase used internally, leaving user data alone. */
export function camelizeKeys(value: unknown, path = ''): unknown {
  if (Array.isArray(value)) return value.map((v) => camelizeKeys(v, path));
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  const out: Record<string, unknown> = {};
  const opaque = OPAQUE_PATHS.has(path);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = opaque ? k : camel(k);
    const childPath = path ? `${path}.${key}` : key;
    if (path === 'rules') {
      out[key] = camelizeKeys(v, childPath);
    } else if (OPAQUE_CHILDREN.test(childPath)) {
      out[key] = camelizeKeys(v, childPath);
    } else {
      out[key] = opaque ? v : camelizeKeys(v, childPath);
    }
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
}

/** Deep merge for configuration layers: objects merge, arrays and scalars replace. */
export function mergeConfig(base: unknown, override: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(override)) return override === undefined ? base : override;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) out[k] = mergeConfig(base[k], v);
  return out;
}

export function parseConfigText(text: string, source: string): Record<string, unknown> {
  let doc: unknown;
  try {
    doc = YAML.parse(text, { prettyErrors: true });
  } catch (err) {
    throw new ConfigError(`invalid YAML: ${(err as Error).message}`, source);
  }
  if (doc === null || doc === undefined) return {};
  if (!isPlainObject(doc)) throw new ConfigError('the configuration must be a YAML mapping', source);
  return camelizeKeys(doc) as Record<string, unknown>;
}

export function validateConfig(raw: unknown, source: string): RepoGuardConfig {
  const result = configSchema.safeParse(raw);
  if (!result.success) {
    const lines = result.error.issues.map((issue) => {
      const where = issue.path.map((p) => (typeof p === 'string' ? kebab(p) : String(p))).join('.');
      return `  - ${where || '(root)'}: ${issue.message}`;
    });
    throw new ConfigError(`invalid configuration:\n${lines.join('\n')}`, source);
  }
  const config = result.data;
  for (const id of Object.keys(config.rules)) {
    if (!isRuleId(id)) throw new ConfigError(`unknown rule "${id}" (known: ${ALL_RULE_IDS.join(', ')})`, source);
  }
  for (const ex of config.exceptions) {
    for (const id of ex.rule) {
      if (!isRuleId(id)) throw new ConfigError(`exception refers to unknown rule "${id}"`, source);
    }
    if (ex.expires && Number.isNaN(Date.parse(ex.expires))) {
      throw new ConfigError(`exception expiry "${ex.expires}" is not a date (use YYYY-MM-DD)`, source);
    }
  }
  for (const id of config.lockedRules) {
    if (!isRuleId(id)) throw new ConfigError(`locked-rules refers to unknown rule "${id}"`, source);
  }
  const layerNames = new Set(config.architecture.layers.map((l) => l.name));
  for (const l of config.architecture.layers) {
    for (const target of l.mayImport) {
      if (!layerNames.has(target)) throw new ConfigError(`layer "${l.name}" may-import refers to unknown layer "${target}"`, source);
    }
  }
  return config;
}

export interface ConfigLayer {
  source: string;
  raw: Record<string, unknown>;
}

const SEVERITY_RANK: Record<Severity, number> = { info: 0, warning: 1, error: 2 };

/**
 * Applies organisation locks: a repository layer may not disable a locked rule or lower its severity.
 * Returns human-readable notes about overrides that were refused.
 */
function enforceLocks(orgRules: Record<string, unknown>, repoRules: Record<string, unknown>, locked: string[]): string[] {
  const notes: string[] = [];
  for (const id of locked) {
    const repo = repoRules[id];
    if (repo === undefined) continue;
    const org = orgRules[id];
    const orgSeverity = normaliseSetting(org, id).severity;
    const repoSetting = normaliseSetting(repo, id);
    if (!repoSetting.enabled) {
      notes.push(`${id} is locked by the organization configuration; the repository cannot disable it`);
      delete repoRules[id];
    } else if (SEVERITY_RANK[repoSetting.severity] < SEVERITY_RANK[orgSeverity]) {
      notes.push(`${id} is locked at ${orgSeverity}; the repository cannot lower it to ${repoSetting.severity}`);
      delete repoRules[id];
    }
  }
  return notes;
}

function normaliseSetting(setting: unknown, id: string): { enabled: boolean; severity: Severity } {
  const metaDefaults = isRuleId(id) ? RULE_CATALOG[id] : undefined;
  const fallback = { enabled: metaDefaults?.defaultEnabled ?? true, severity: metaDefaults?.defaultSeverity ?? 'warning' };
  if (setting === undefined) return fallback;
  if (typeof setting === 'string') {
    if (setting === 'off') return { enabled: false, severity: fallback.severity };
    return { enabled: true, severity: setting as Severity };
  }
  const s = setting as { enabled?: boolean; severity?: Severity };
  return { enabled: s.enabled ?? true, severity: s.severity ?? fallback.severity };
}

/**
 * Builds the effective configuration from ordered layers: built-in defaults, organization defaults,
 * then repository configuration (with its `extends` chain already expanded by the caller).
 */
export function resolveConfig(orgLayer: ConfigLayer | undefined, repoLayers: ConfigLayer[]): { config: RepoGuardConfig; notes: string[] } {
  const notes: string[] = [];
  let merged: Record<string, unknown> = { version: 1 };
  const locked: string[] = [];
  if (orgLayer) {
    validateConfig(mergeConfig({ version: 1 }, orgLayer.raw), orgLayer.source);
    merged = mergeConfig(merged, orgLayer.raw) as Record<string, unknown>;
    locked.push(...((orgLayer.raw.lockedRules as string[] | undefined) ?? []));
  }
  for (const layerItem of repoLayers) {
    const raw = { ...layerItem.raw };
    if ('lockedRules' in raw) {
      notes.push(`${layerItem.source}: locked-rules is only honoured in the organization configuration; ignored`);
      delete raw.lockedRules;
    }
    if (locked.length && isPlainObject(raw.rules)) {
      const rules = { ...(raw.rules as Record<string, unknown>) };
      notes.push(...enforceLocks((orgLayer?.raw.rules as Record<string, unknown>) ?? {}, rules, locked));
      raw.rules = rules;
    }
    merged = mergeConfig(merged, raw) as Record<string, unknown>;
  }
  delete merged.extends;
  merged.lockedRules = locked;
  const config = validateConfig(merged, repoLayers.at(-1)?.source ?? orgLayer?.source ?? 'defaults');
  return { config, notes };
}

export interface EffectiveRuleSetting {
  enabled: boolean;
  severity: Severity;
  /** Findings are advisory by default (rule catalog) and the maintainers have not approved the rule. */
  advisory: boolean;
  approved: boolean;
  options: Record<string, unknown>;
}

export function effectiveRuleSetting(config: RepoGuardConfig, id: RuleId): EffectiveRuleSetting {
  const meta = RULE_CATALOG[id];
  const raw = config.rules[id];
  const base = normaliseSetting(raw, id);
  const obj = typeof raw === 'object' ? raw : undefined;
  return {
    enabled: base.enabled,
    severity: base.severity,
    advisory: meta.advisoryByDefault && !(obj?.approved ?? false),
    approved: obj?.approved ?? false,
    options: obj?.options ?? {},
  };
}

export function protectedFiles(config: RepoGuardConfig): string[] {
  return config.protectedFiles ?? DEFAULT_PROTECTED_FILES;
}

export function ignoreGlobs(config: RepoGuardConfig): string[] {
  return [...DEFAULT_IGNORE, ...config.analysis.ignore];
}

export function categoryWeights(config: RepoGuardConfig): Record<string, number> {
  return { ...DEFAULT_WEIGHTS, ...config.scoring.weights };
}

/** Example configuration written by `repoguard init`. */
export const EXAMPLE_CONFIG = `# RepoGuard configuration. Enforcement policy is read from the base branch, so
# changes to this file only take effect after they are merged.
version: 1

analysis:
  scope: changed-files        # or all-files to audit the whole repository
  ignore:
    - '**/generated/**'

rules:
  RG003: { severity: error }  # inline styles
  RG005: error                # layer violations
  # RG001: { approved: true } # make inferred placement findings blocking once reviewed

# exceptions:
#   - rule: RG003
#     files: ['src/legacy/**']
#     reason: Legacy widgets are being migrated in JIRA-123
#     expires: 2027-06-30

# structure:
#   placement:
#     - files: 'src/**/use*.ts'
#       allowed: ['src/hooks/**', 'src/features/*/hooks/**']

# architecture:
#   layers:
#     - { name: components, files: 'src/components/**', may-import: [hooks, utils] }
#     - { name: hooks, files: 'src/hooks/**', may-import: [utils, services] }
#     - { name: services, files: 'src/services/**', may-import: [utils] }
#     - { name: utils, files: 'src/utils/**' }

# shared-modules:
#   - name: API client
#     module: src/services/apiClient.ts
#     replaces: [axios, fetch]
#     allow-in: ['src/services/**']

quality-gate:
  fail-on-error: true
  minimum-score: 80
  enforce-score: false
`;
