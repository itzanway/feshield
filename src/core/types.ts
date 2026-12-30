import type { RepoGuardConfig } from './config.js';
import type { ModuleRecord, RepoIndex } from '../context/types.js';

export type Severity = 'error' | 'warning' | 'info';
export type Confidence = 'high' | 'medium' | 'low';

export type RuleId =
  | 'RG001'
  | 'RG002'
  | 'RG003'
  | 'RG004'
  | 'RG005'
  | 'RG006'
  | 'RG007'
  | 'RG008'
  | 'RG009'
  | 'RG010'
  | 'RG011'
  | 'RG012'
  | 'RG013'
  | 'RG014'
  | 'RG015'
  | 'RG016'
  | 'RG017'
  | 'RG018'
  | 'RG019'
  | 'RG020'
  | 'RG021'
  | 'RG022'
  | 'RG023'
  | 'RG024';

export type Category =
  | 'architecture'
  | 'reuse'
  | 'styling'
  | 'duplication'
  | 'naming'
  | 'error-handling'
  | 'readability'
  | 'dependencies'
  | 'testing'
  | 'security'
  | 'type-safety'
  | 'policy'
  | 'accessibility';

export interface RuleMeta {
  id: RuleId;
  name: string;
  category: Category;
  description: string;
  defaultSeverity: Severity;
  /** Rules disabled by default need explicit configuration to be useful. */
  defaultEnabled: boolean;
  /**
   * Findings derived from inferred conventions or similarity are advisory:
   * they are reported but never fail the gate unless the maintainer marks the rule as approved.
   */
  advisoryByDefault: boolean;
}

/**
 * Where a finding applies, which decides how it is compared to the baseline:
 * - line: must sit on an added/modified line and must not have existed in the base version.
 * - file: about the file as a whole (placement, naming); the rule decides when it is new.
 * - change: about the change set (churn, dependencies, policy files).
 */
export type FindingScope = 'line' | 'file' | 'change';

export interface RawFinding {
  file: string;
  line: number;
  endLine?: number;
  column?: number;
  message: string;
  /** Facts from the trusted baseline that support the finding (paths, symbols, counts). */
  evidence?: string[];
  suggestion?: string;
  confidence?: Confidence;
  /** Overrides the rule's advisory default for this finding. */
  advisory?: boolean;
  /** Text identifying the violation independently of its line number; used for fingerprints. */
  key: string;
  scope: FindingScope;
  /** Overrides the configured severity for this finding (e.g. a lower-risk variant). */
  severity?: Severity;
}

export interface Finding {
  ruleId: RuleId;
  ruleName: string;
  category: Category;
  severity: Severity;
  confidence: Confidence;
  advisory: boolean;
  file: string;
  line: number;
  endLine?: number;
  column?: number;
  message: string;
  evidence: string[];
  suggestion?: string;
  fingerprint: string;
}

export type ChangeStatus = 'added' | 'modified' | 'renamed' | 'deleted' | 'copied' | 'type-changed';

export interface ChangedFile {
  path: string;
  oldPath?: string;
  status: ChangeStatus;
  /** 1-based line numbers in the head version that were added or modified. */
  addedLines: Set<number>;
  /** Number of added / removed lines (for churn analysis). */
  additions: number;
  deletions: number;
  /** True when the diff disappears if whitespace is ignored. */
  whitespaceOnly: boolean;
  binary: boolean;
  /** Matched by the ignore configuration: not analysed per file, still visible to change-level rules. */
  ignored: boolean;
  headContent?: string;
  baseContent?: string;
  /** Set when the file was not analysed (too large, binary, unreadable). */
  skippedReason?: string;
}

export interface ChangeSet {
  baseSha: string;
  headSha: string;
  /** Commit the base was compared from (merge base of base and head). */
  mergeBaseSha: string;
  headIsWorktree: boolean;
  files: ChangedFile[];
}

export interface SkippedCheck {
  ruleId?: RuleId;
  file?: string;
  reason: string;
}

export type AnalysisMode = 'changed-files' | 'all-files';

/** Read-only view handed to rules. */
export interface RuleContext {
  config: RepoGuardConfig;
  mode: AnalysisMode;
  /** Index of the trusted base snapshot (in all-files mode: of the analysed snapshot). */
  index: RepoIndex;
  change: ChangeSet;
  /** Module records for the head version of changed script files. */
  headModules: Record<string, ModuleRecord>;
  /** All files present in the head snapshot. */
  headFiles: Set<string>;
  resolveHead(fromFile: string, specifier: string): string | undefined;
  ruleOptions: Record<string, unknown>;
  /** Report that a check could not run. */
  skip(reason: string, file?: string): void;
}

export interface FileUnderCheck {
  path: string;
  content: string;
  status: ChangeStatus;
  oldPath?: string;
  /** True when this pass analyses the base version (used for baseline comparison). */
  isBaseline: boolean;
  changed: ChangedFile;
}

export interface Rule {
  meta: RuleMeta;
  /** Files this rule's checkFile is interested in. */
  appliesTo?(path: string): boolean;
  checkFile?(file: FileUnderCheck, ctx: RuleContext): RawFinding[];
  checkChange?(ctx: RuleContext): RawFinding[];
}

export interface Score {
  total: number;
  byCategory: Record<string, { weight: number; penalty: number }>;
  enforced: boolean;
}

export type GateStatus = 'pass' | 'fail' | 'error';

export interface GateResult {
  status: GateStatus;
  reasons: string[];
}

export interface Report {
  tool: { name: 'repoguard'; version: string };
  base: string;
  head: string;
  mergeBase: string;
  mode: AnalysisMode;
  filesAnalyzed: number;
  findings: Finding[];
  suppressed: Array<Finding & { suppression: string }>;
  skipped: SkippedCheck[];
  score: Score;
  gate: GateResult;
  /** Configuration notes, expired exceptions and other information for maintainers. */
  notes: string[];
  /** True when some checks could not run; the result is not a clean bill of health. */
  incomplete: boolean;
  durationMs: number;
}
