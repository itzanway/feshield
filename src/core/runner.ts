import { createHash } from 'node:crypto';
import path from 'node:path';
import { analyseModule } from '../adapters/typescript/module.js';
import { isScriptFile } from '../adapters/typescript/ast.js';
import { indexCacheKey, readCachedIndex, writeCachedIndex } from '../context/cache.js';
import { buildIndex, makeMatcher, resolverForIndex, type FileSource } from '../context/repository-indexer.js';
import { createResolver } from '../context/resolver.js';
import { isGenerated } from '../context/packages.js';
import type { ModuleRecord, RepoIndex } from '../context/types.js';
import { ALL_RULES } from '../rules/index.js';
import { VERSION } from '../version.js';
import { effectiveRuleSetting, ignoreGlobs, type RepoGuardConfig } from './config.js';
import { loadConfig, type ConfigSource } from './config-loader.js';
import { computeChangedFiles, markAllLinesAdded } from './git-diff.js';
import { defaultBaseRef, listTree, listWorktree, mergeBase, readBlobs, readWorktreeFiles, repoRoot, resolveCommit } from './git.js';
import { computeScore, evaluateGate } from './scoring.js';
import { applySuppressions } from './suppressions.js';
import type {
  AnalysisMode,
  ChangeSet,
  ChangedFile,
  FileUnderCheck,
  Finding,
  RawFinding,
  Report,
  Rule,
  RuleContext,
  RuleId,
  Severity,
  SkippedCheck,
} from './types.js';

export interface RunOptions {
  cwd: string;
  /** Base ref or SHA (default: GITHUB_BASE_REF, then origin/HEAD, main, master). */
  base?: string;
  /** Head ref or SHA, or WORKTREE for uncommitted changes (default: HEAD). */
  head?: string;
  mode?: AnalysisMode;
  /** Read configuration from this file instead of the base commit (trusted contexts only). */
  configPath?: string;
  /** Read configuration from the head instead of the base (local experiments; never in CI). */
  configFromHead?: boolean;
  orgConfigPath?: string;
  noCache?: boolean;
  /** Run only these rules. */
  only?: RuleId[];
  today?: string;
  log?: (message: string) => void;
}

export class AnalysisError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnalysisError';
  }
}

const SEVERITY_RANK: Record<Severity, number> = { info: 0, warning: 1, error: 2 };
const BINARY_EXT =
  /\.(png|jpe?g|gif|webp|avif|ico|bmp|tiff?|psd|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|war|mp[34]|mov|avi|webm|wav|ogg|flac|exe|dll|so|dylib|bin|wasm|node|class|pyc)$/i;

function gitSource(root: string, sha: string): FileSource {
  return { id: sha, list: async () => listTree(root, sha), read: (paths) => readBlobs(root, sha, paths) };
}

function worktreeSource(root: string): FileSource {
  return { id: 'WORKTREE', list: () => listWorktree(root), read: (paths) => readWorktreeFiles(root, paths) };
}

async function loadIndex(root: string, source: FileSource, config: RepoGuardConfig, opts: RunOptions, log: (m: string) => void): Promise<RepoIndex> {
  const cacheDir = path.resolve(root, config.analysis.cacheDir);
  const cacheable = source.id !== 'WORKTREE' && !opts.noCache;
  const key = indexCacheKey(source.id, config);
  if (cacheable) {
    const cached = await readCachedIndex(cacheDir, key);
    if (cached) {
      log(`using cached index for ${source.id.slice(0, 12)}`);
      return cached;
    }
  }
  const { index } = await buildIndex(source, config, log);
  if (cacheable) {
    try {
      await writeCachedIndex(cacheDir, key, index);
    } catch (err) {
      log(`could not write index cache: ${(err as Error).message}`);
    }
  }
  return index;
}

/** Keeps head findings that are new relative to the base version of the same file. */
export function baselineFilter(head: RawFinding[], base: RawFinding[], file: ChangedFile, mode: AnalysisMode): RawFinding[] {
  const kept: RawFinding[] = [];
  const lineScoped = new Map<string, RawFinding[]>();
  for (const f of head) {
    if (f.scope !== 'line') {
      kept.push(f);
      continue;
    }
    const list = lineScoped.get(f.key) ?? [];
    list.push(f);
    lineScoped.set(f.key, list);
  }
  const baseCounts = new Map<string, number>();
  for (const f of base) if (f.scope === 'line') baseCounts.set(f.key, (baseCounts.get(f.key) ?? 0) + 1);
  for (const [key, list] of lineScoped) {
    const onAdded = list.filter((f) => {
      for (let l = f.line; l <= (f.endLine ?? f.line); l++) if (file.addedLines.has(l)) return true;
      return false;
    });
    if (mode === 'all-files') {
      kept.push(...onAdded);
      continue;
    }
    const surplus = list.length - (baseCounts.get(key) ?? 0);
    if (surplus <= 0) continue;
    kept.push(...onAdded.slice(-surplus));
  }
  return kept;
}

function fingerprintOf(ruleId: string, file: string, key: string, occurrence: number): string {
  return createHash('sha256').update(`${ruleId}\0${file}\0${key}\0${occurrence}`).digest('hex').slice(0, 20);
}

function finalise(raw: RawFinding[], rule: Rule, config: RepoGuardConfig): Finding[] {
  const setting = effectiveRuleSetting(config, rule.meta.id);
  const occurrences = new Map<string, number>();
  return [...raw]
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
    .map((r) => {
      let severity = setting.severity;
      if (r.severity && SEVERITY_RANK[r.severity] < SEVERITY_RANK[severity]) severity = r.severity;
      const advisory = setting.approved ? false : (r.advisory ?? rule.meta.advisoryByDefault);
      if (advisory && severity === 'error') severity = 'warning';
      const occKey = `${r.file}\0${r.key}`;
      const occ = occurrences.get(occKey) ?? 0;
      occurrences.set(occKey, occ + 1);
      return {
        ruleId: rule.meta.id,
        ruleName: rule.meta.name,
        category: rule.meta.category,
        severity,
        confidence: r.confidence ?? 'high',
        advisory,
        file: r.file,
        line: r.line,
        endLine: r.endLine && r.endLine !== r.line ? r.endLine : undefined,
        column: r.column,
        message: r.message,
        evidence: r.evidence ?? [],
        suggestion: r.suggestion,
        fingerprint: fingerprintOf(rule.meta.id, r.file, r.key, occ),
      } satisfies Finding;
    });
}

interface Revisions {
  root: string;
  mode: AnalysisMode;
  headIsWorktree: boolean;
  headSha: string;
  baseSha: string;
  mergeBaseSha: string;
}

/** Diagnostics collected while running; `problems` make the analysis incomplete. */
interface Diagnostics {
  skipped: SkippedCheck[];
  problems: string[];
  /** Files skipped because their header marks them as generated. */
  generated: string[];
}

/** Resolves head, base and merge base, then loads configuration from the trusted source. */
async function resolveRevisionsAndConfig(opts: RunOptions, log: (m: string) => void): Promise<{ rev: Revisions; config: RepoGuardConfig; notes: string[] }> {
  const root = repoRoot(opts.cwd);
  const headIsWorktree = (opts.head ?? 'HEAD') === 'WORKTREE';
  const headSha = resolveCommit(root, headIsWorktree ? 'HEAD' : (opts.head ?? 'HEAD'));
  const envBase = process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : undefined;
  const rev: Revisions = { root, mode: opts.mode ?? 'changed-files', headIsWorktree, headSha, baseSha: headSha, mergeBaseSha: headSha };
  if (rev.mode === 'changed-files') {
    rev.baseSha = resolveCommit(root, opts.base ?? envBase ?? defaultBaseRef(root));
    rev.mergeBaseSha = mergeBase(root, rev.baseSha, headSha);
  }
  let source: ConfigSource = { kind: 'commit', sha: rev.baseSha };
  if (opts.configPath) source = { kind: 'file', path: path.resolve(opts.cwd, opts.configPath) };
  else if (opts.configFromHead) source = headIsWorktree ? { kind: 'worktree' } : { kind: 'commit', sha: headSha };
  const loaded = await loadConfig(root, source, opts.orgConfigPath ?? process.env.REPOGUARD_ORG_CONFIG);
  log(`configuration: ${loaded.sources.join(' → ') || 'built-in defaults'}`);
  if (!opts.mode) rev.mode = loaded.config.analysis.scope;
  if (rev.mode === 'all-files') {
    rev.baseSha = headSha;
    rev.mergeBaseSha = headSha;
  } else if (rev.baseSha === headSha && !opts.base && !envBase && !headIsWorktree) {
    loaded.notes.push('Base and head are the same commit; nothing to compare. Use --base <ref> or --mode all-files.');
  }
  return { rev, config: loaded.config, notes: loaded.notes };
}

function readHead(rev: Revisions, paths: string[]): Promise<Map<string, string>> {
  return rev.headIsWorktree ? readWorktreeFiles(rev.root, paths) : readBlobs(rev.root, rev.headSha, paths);
}

const POLICY_FILE = /(^|\/)(package\.json|tsconfig[\w.-]*\.json|\.github\/workflows\/.+)$/;

/** Lists changed files (or every file in all-files mode) and loads their head and base contents. */
async function collectChanges(rev: Revisions, config: RepoGuardConfig, snapshot: FileSource, diag: Diagnostics): Promise<ChangedFile[]> {
  const ignored = makeMatcher(ignoreGlobs(config));
  const included = makeMatcher(config.analysis.include);
  const maxBytes = config.analysis.maxFileSizeKb * 1024;
  const tooLarge = `larger than ${config.analysis.maxFileSizeKb} KB`;
  const files: ChangedFile[] =
    rev.mode === 'all-files'
      ? (await snapshot.list())
          .filter((e) => !BINARY_EXT.test(e.path))
          .map((e) => ({
            path: e.path,
            status: 'added',
            addedLines: new Set<number>(),
            additions: 0,
            deletions: 0,
            whitespaceOnly: false,
            binary: false,
            ignored: false,
            ...(e.size > maxBytes ? { skippedReason: tooLarge } : {}),
          }))
      : await computeChangedFiles(rev.root, rev.mergeBaseSha, rev.headIsWorktree ? 'WORKTREE' : rev.headSha);
  for (const f of files) f.ignored = ignored(f.path) || !included(f.path);

  // Ignored policy files (manifests, compiler settings, workflows) are still read for change-level rules.
  const wanted = files.filter((f) => !f.binary && f.status !== 'deleted' && !f.skippedReason && (!f.ignored || POLICY_FILE.test(f.path)));
  const headContents = await readHead(
    rev,
    wanted.map((f) => f.path),
  );
  const baseWanted = rev.mode === 'changed-files' ? wanted.filter((f) => f.status !== 'added') : [];
  const baseContents = await readBlobs(
    rev.root,
    rev.mergeBaseSha,
    baseWanted.map((f) => f.oldPath ?? f.path),
  );
  for (const f of wanted) {
    const content = headContents.get(f.path);
    if (content === undefined)
      f.binary = true; // NUL bytes, or vanished from the worktree
    else if (content.length > maxBytes) f.skippedReason = tooLarge;
    else {
      f.headContent = content;
      f.baseContent = baseContents.get(f.oldPath ?? f.path);
      // Generated/vendored files are not reviewed per file (RG023 reports a marker newly added to a reviewed file).
      if (!f.ignored && isGenerated(content) && (f.baseContent === undefined || isGenerated(f.baseContent))) {
        f.ignored = true;
        diag.generated.push(f.path);
      }
      if (rev.mode === 'all-files' || f.status === 'added' || f.status === 'copied') markAllLinesAdded(f, content);
    }
  }
  for (const f of files) if (f.skippedReason && !f.ignored) diag.skipped.push({ file: f.path, reason: f.skippedReason });
  return files;
}

/** Module records for the head version of changed script files, resolved against the head file list. */
function buildHeadView(rev: Revisions, config: RepoGuardConfig, index: RepoIndex, files: ChangedFile[], diag: Diagnostics) {
  const headFiles = new Set(index.files);
  if (rev.mode === 'changed-files') {
    for (const f of files) {
      if (f.status === 'deleted' || f.status === 'renamed') headFiles.delete(f.oldPath ?? f.path);
      if (f.status !== 'deleted' && !f.ignored) headFiles.add(f.path);
    }
  }
  const resolver = rev.mode === 'all-files' ? resolverForIndex(index, config) : createResolver(headFiles, index.tsconfig, config.architecture.aliases);
  const headModules: Record<string, ModuleRecord> = {};
  for (const f of files) {
    if (f.ignored || f.headContent === undefined || !isScriptFile(f.path)) continue;
    const cached = rev.mode === 'all-files' ? index.modules[f.path] : undefined;
    try {
      headModules[f.path] = cached ?? analyseModule(f.path, f.headContent, resolver);
    } catch (err) {
      diag.skipped.push({ file: f.path, reason: `could not analyse: ${(err as Error).message}` });
    }
  }
  return { headFiles, resolver, headModules };
}

/** Runs one rule's per-file check on the head version and, for baseline comparison, the base version. */
function checkOneFile(rule: Rule, f: ChangedFile, ctx: RuleContext, guard: (what: string, fn: () => RawFinding[]) => RawFinding[]): RawFinding[] {
  const headFile: FileUnderCheck = { path: f.path, content: f.headContent!, status: f.status, oldPath: f.oldPath, isBaseline: false, changed: f };
  const headRaw = guard(f.path, () => rule.checkFile!(headFile, ctx));
  let baseRaw: RawFinding[] = [];
  if (ctx.mode === 'changed-files' && f.baseContent !== undefined && headRaw.some((r) => r.scope === 'line')) {
    const baseChanged: ChangedFile = { ...f, addedLines: new Set(), headContent: f.baseContent, baseContent: undefined, status: 'modified' };
    markAllLinesAdded(baseChanged, f.baseContent);
    const baseFile: FileUnderCheck = { path: f.path, content: f.baseContent, status: 'modified', isBaseline: true, changed: baseChanged };
    baseRaw = guard(`${f.path} (base version)`, () => rule.checkFile!(baseFile, ctx));
  }
  return baselineFilter(headRaw, baseRaw, f, ctx.mode);
}

function runRules(base: Omit<RuleContext, 'ruleOptions' | 'skip'>, opts: RunOptions, files: ChangedFile[], deadline: number, diag: Diagnostics): Finding[] {
  const { config } = base;
  const enabled = ALL_RULES.filter((r) => effectiveRuleSetting(config, r.meta.id).enabled && (!opts.only || opts.only.includes(r.meta.id)));
  const analysable = files.filter((f) => !f.ignored && f.headContent !== undefined && f.status !== 'deleted');
  const findings: Finding[] = [];
  for (const rule of enabled) {
    const ctx: RuleContext = {
      ...base,
      ruleOptions: effectiveRuleSetting(config, rule.meta.id).options,
      skip: (reason, file) => diag.skipped.push({ ruleId: rule.meta.id, reason, file }),
    };
    const guard = (what: string, fn: () => RawFinding[]): RawFinding[] => {
      try {
        return fn();
      } catch (err) {
        diag.problems.push(`${rule.meta.id} failed on ${what}: ${(err as Error).message}`);
        diag.skipped.push({ ruleId: rule.meta.id, file: what === 'change set' ? undefined : what, reason: `check crashed: ${(err as Error).message}` });
        return [];
      }
    };
    const raw: RawFinding[] = rule.checkChange ? guard('change set', () => rule.checkChange!(ctx)) : [];
    for (const f of rule.checkFile ? analysable : []) {
      if (rule.appliesTo && !rule.appliesTo(f.path)) continue;
      if (Date.now() > deadline) {
        const msg = `analysis stopped after ${config.analysis.timeoutSeconds}s (analysis.timeout-seconds); remaining checks were skipped`;
        diag.problems.push(msg);
        diag.skipped.push({ reason: msg });
        return [...findings, ...finalise(raw, rule, config)];
      }
      raw.push(...checkOneFile(rule, f, ctx, guard));
    }
    findings.push(...finalise(raw, rule, config));
  }
  return findings;
}

const SEVERITY_ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

function compareFindings(a: Finding, b: Finding): number {
  return (
    Number(a.advisory) - Number(b.advisory) ||
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
    a.file.localeCompare(b.file) ||
    a.line - b.line ||
    a.ruleId.localeCompare(b.ruleId)
  );
}

export async function run(opts: RunOptions): Promise<Report> {
  const started = Date.now();
  const log = opts.log ?? (() => {});
  const { rev, config, notes } = await resolveRevisionsAndConfig(opts, log);
  const diag: Diagnostics = { skipped: [], problems: [], generated: [] };

  const snapshot =
    rev.mode === 'all-files' ? (rev.headIsWorktree ? worktreeSource(rev.root) : gitSource(rev.root, rev.headSha)) : gitSource(rev.root, rev.mergeBaseSha);
  const index = await loadIndex(rev.root, snapshot, config, opts, log);
  for (const s of index.skipped) diag.skipped.push({ file: s.file, reason: `not indexed: ${s.reason}` });

  const files = await collectChanges(rev, config, snapshot, diag);
  const change: ChangeSet = { baseSha: rev.baseSha, headSha: rev.headSha, mergeBaseSha: rev.mergeBaseSha, headIsWorktree: rev.headIsWorktree, files };
  const { headFiles, resolver, headModules } = buildHeadView(rev, config, index, files, diag);
  const ruleBase = { config, mode: rev.mode, index, change, headModules, headFiles, resolveHead: (from: string, spec: string) => resolver.resolve(from, spec) };
  const findings = runRules(ruleBase, opts, files, started + config.analysis.timeoutSeconds * 1000, diag);

  const unique = new Map<string, Finding>();
  for (const f of findings) if (!unique.has(f.fingerprint)) unique.set(f.fingerprint, f);
  const contents = new Map(files.filter((f) => f.headContent !== undefined).map((f) => [f.path, f.headContent!]));
  const sup = applySuppressions([...unique.values()], config, contents, opts.today);
  const kept = sup.kept.sort(compareFindings);
  const score = computeScore(kept, config);
  return {
    tool: { name: 'repoguard', version: VERSION },
    base: rev.baseSha,
    head: rev.headIsWorktree ? 'WORKTREE' : rev.headSha,
    mergeBase: rev.mergeBaseSha,
    mode: rev.mode,
    filesAnalyzed: files.filter((f) => !f.ignored && f.headContent !== undefined && f.status !== 'deleted').length,
    findings: kept,
    suppressed: sup.suppressed,
    skipped: diag.skipped,
    score,
    gate: evaluateGate(kept, score, config, diag.problems),
    notes: [
      ...notes,
      ...sup.notes,
      ...(diag.generated.length
        ? [`Skipped ${diag.generated.length} file(s) marked as generated: ${diag.generated.slice(0, 5).join(', ')}${diag.generated.length > 5 ? ', …' : ''}`]
        : []),
    ],
    incomplete: diag.problems.length > 0,
    durationMs: Date.now() - started,
  };
}
