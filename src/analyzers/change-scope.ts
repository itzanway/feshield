import path from 'node:path/posix';
import { isScriptFile, ts } from '../adapters/typescript/ast.js';
import { isStyleFile } from '../adapters/scss/parse.js';
import { classifyFile, isSourceKind, rootOf, stem } from '../context/classify.js';
import { makeMatcher } from '../context/repository-indexer.js';
import { isGenerated } from '../context/packages.js';
import { protectedFiles } from '../core/config.js';
import { commentMask } from '../adapters/comment-mask.js';
import { parseSuppressions } from '../core/suppressions.js';
import type { ChangedFile, RawFinding, Rule, RuleContext } from '../core/types.js';
import { RULE_CATALOG } from '../rules/catalog.js';
import { option, plural } from './helpers.js';

const LOCKFILES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'npm-shrinkwrap.json', 'bun.lockb', 'bun.lock']);

function counted(f: ChangedFile): boolean {
  return !f.ignored && !LOCKFILES.has(path.basename(f.path)) && !/\.snap$|\.svg$|\.min\.\w+$/.test(f.path);
}

// ---------------------------------------------------------------------------------------------
// RG013: change scope and churn
// ---------------------------------------------------------------------------------------------

const changeScope: Rule = {
  meta: RULE_CATALOG.RG013,
  checkChange(ctx) {
    if (ctx.mode === 'all-files') return [];
    const out: RawFinding[] = [];
    const files = ctx.change.files;
    for (const f of files) {
      if (f.whitespaceOnly && counted(f)) {
        out.push({
          file: f.path,
          line: 1,
          scope: 'change',
          message: 'Formatting-only change (no change once whitespace is ignored).',
          suggestion: 'Revert it or move reformatting into a separate change so reviewers can see the real diff.',
          confidence: 'high',
          key: 'whitespace-only',
        });
      }
    }
    const relevant = files.filter(counted);
    const lines = relevant.reduce((s, f) => s + f.additions + f.deletions, 0);
    const maxLines = option(ctx, 'maxChangedLines', 1000);
    const maxFiles = option(ctx, 'maxChangedFiles', 40);
    const largest = [...relevant].sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions))[0];
    if (largest && (lines > maxLines || relevant.length > maxFiles)) {
      out.push({
        file: largest.path,
        line: 1,
        scope: 'change',
        message: `Large change: ${plural(relevant.length, 'file')} and ${lines} changed lines (limits ${maxFiles} files / ${maxLines} lines).`,
        evidence: [...relevant]
          .sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions))
          .slice(0, 5)
          .map((f) => `${f.path}: +${f.additions} -${f.deletions}`),
        suggestion: 'Split it into smaller, reviewable changes.',
        confidence: 'high',
        key: 'large-change',
      });
    }
    const areas = new Set(relevant.filter((f) => isScriptFile(f.path)).map((f) => rootOf(f.path, Math.max(2, ctx.config.structure.rootDepth))));
    const maxAreas = option(ctx, 'maxAreas', 6);
    if (areas.size > maxAreas && largest) {
      out.push({
        file: largest.path,
        line: 1,
        scope: 'change',
        message: `Change touches ${areas.size} separate areas of the codebase.`,
        evidence: [[...areas].sort().slice(0, 10).join(', ')],
        suggestion: 'Check that every area belongs to this change.',
        confidence: 'low',
        key: 'many-areas',
      });
    }
    const manifestChanged = files.some((f) => path.basename(f.path) === 'package.json');
    for (const f of files) {
      if (LOCKFILES.has(path.basename(f.path)) && f.status !== 'deleted' && !manifestChanged) {
        out.push({
          file: f.path,
          line: 1,
          scope: 'change',
          message: 'Lockfile changed without a package.json change.',
          suggestion: 'Revert unintended lockfile churn (e.g. from a different package manager version).',
          confidence: 'medium',
          key: 'lockfile-churn',
        });
      }
    }
    return out;
  },
};

// ---------------------------------------------------------------------------------------------
// RG016: missing tests
// ---------------------------------------------------------------------------------------------

function hasTestFor(p: string, ctx: RuleContext): string | undefined {
  const s = stem(p).toLowerCase();
  const dir = path.dirname(p);
  let fallback: string | undefined;
  for (const f of ctx.headFiles) {
    if (!/(^|\/)__tests__\/|[._-](test|spec)\.[cm]?[jt]sx?$/.test(f)) continue;
    if (stem(f).toLowerCase() !== s) continue;
    const fd = path.dirname(f);
    if (fd === dir || fd === path.join(dir, '__tests__')) return f;
    fallback ??= f;
  }
  return fallback;
}

function suggestedTestPath(p: string, ctx: RuleContext): string {
  const t = ctx.index.conventions.tests;
  const ext = p.endsWith('x') ? path.extname(p) : path.extname(p);
  const base = path.basename(p, path.extname(p));
  if (t.dunderTests > t.colocated) return path.join(path.dirname(p), '__tests__', `${base}.test${ext}`);
  return path.join(path.dirname(p), `${base}.test${ext}`);
}

const missingTests: Rule = {
  meta: RULE_CATALOG.RG016,
  checkChange(ctx) {
    // Whole-repository test coverage is a metric, not a consistency finding; see `repoguard conventions`.
    if (ctx.mode === 'all-files') return [];
    const t = ctx.index.conventions.tests;
    const minRatio = option(ctx, 'minTestedRatio', 0.3);
    if (t.testFiles === 0 || t.sourceFiles === 0) return [];
    const ratio = t.testedSourceFiles / t.sourceFiles;
    if (ratio < minRatio) return [];
    const minLines = option(ctx, 'minAddedLines', 20);
    const out: RawFinding[] = [];
    const evidence = `${t.testedSourceFiles} of ${t.sourceFiles} source modules in the base branch have a matching test (${Math.round(ratio * 100)}%)`;
    for (const f of ctx.change.files) {
      if (f.ignored || f.status === 'deleted' || !isScriptFile(f.path)) continue;
      const rec = ctx.headModules[f.path];
      const kind = rec?.kind ?? classifyFile(f.path);
      if (!isSourceKind(kind) || (kind === 'module' && !rec?.functions.length)) continue;
      if (!rec?.symbols.some((s) => s.exported && s.kind !== 'type' && s.kind !== 'const')) continue;
      const existing = hasTestFor(f.path, ctx);
      const isNew = f.status === 'added' || f.status === 'copied';
      if (isNew && !existing) {
        out.push({
          file: f.path,
          line: 1,
          scope: 'change',
          message: `New ${kind} module without tests.`,
          evidence: [evidence],
          suggestion: `Add ${suggestedTestPath(f.path, ctx)}.`,
          confidence: ratio >= 0.6 ? 'medium' : 'low',
          key: 'no-test',
        });
      } else if (!isNew && existing && f.additions >= minLines && ctx.mode === 'changed-files' && !ctx.change.files.some((c) => c.path === existing)) {
        out.push({
          file: f.path,
          line: 1,
          scope: 'change',
          message: `${f.additions} lines added but its test ${existing} was not updated.`,
          suggestion: `Extend ${existing} to cover the new behaviour.`,
          confidence: 'low',
          severity: 'info',
          key: 'test-not-updated',
        });
      }
    }
    return out;
  },
};

// ---------------------------------------------------------------------------------------------
// RG023: suppressed checks and weakened policy
// ---------------------------------------------------------------------------------------------

const STRICT_FLAGS = [
  'strict',
  'noImplicitAny',
  'strictNullChecks',
  'strictFunctionTypes',
  'strictBindCallApply',
  'strictPropertyInitialization',
  'noImplicitThis',
  'alwaysStrict',
  'noImplicitReturns',
  'noUncheckedIndexedAccess',
  'noUnusedLocals',
  'noUnusedParameters',
  'exactOptionalPropertyTypes',
  'noFallthroughCasesInSwitch',
  'checkJs',
  'useUnknownInCatchVariables',
  'noImplicitOverride',
  'forceConsistentCasingInFileNames',
  'isolatedModules',
];

function compilerOptions(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined;
  const parsed = ts.parseConfigFileTextToJson('tsconfig.json', text);
  return parsed.error ? undefined : ((parsed.config?.compilerOptions ?? {}) as Record<string, unknown>);
}

function lineContaining(content: string, needle: string): number {
  const i = content.split('\n').findIndex((l) => l.includes(needle));
  return i >= 0 ? i + 1 : 1;
}

const DISABLE_COMMENT =
  /\/\*\s*eslint-disable\s*\*\/|\/\/\s*eslint-disable(?!-)\s*$|eslint-disable(-next-line|-line)?\s*(\S[^\n]*)?|stylelint-disable(-next-line|-line)?|(istanbul|c8|v8) ignore|@ts-nocheck/;
const RULE_OFF = /["']?([@\w/.-]+)["']?\s*:\s*(?:\[\s*)?(?:["'](off|warn)["']|\b(0|1|null)\b)/;

function weakenedLintConfig(f: ChangedFile): RawFinding[] {
  const out: RawFinding[] = [];
  const headLines = (f.headContent ?? '').split('\n');
  const base = f.baseContent ?? '';
  for (const line of f.addedLines) {
    const text = headLines[line - 1] ?? '';
    const m = RULE_OFF.exec(text);
    if (!m || /^(version|parserOptions|ecmaVersion|indent|tabWidth|printWidth|max-warnings)$/.test(m[1]!)) continue;
    const rule = m[1]!;
    const level = m[2] ?? m[3];
    const wasStrict = new RegExp(`["']?${rule.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}["']?\\s*:\\s*(?:\\[\\s*)?(?:["']error["']|\\b2\\b)`).test(base);
    if (level === 'warn' || level === '1') {
      if (wasStrict)
        out.push({
          file: f.path,
          line,
          scope: 'line',
          message: `Lint rule ${rule} lowered from error to warning.`,
          confidence: 'high',
          key: `lint-lowered:${rule}`,
        });
    } else {
      out.push({
        file: f.path,
        line,
        scope: 'line',
        message: `Lint rule ${rule} turned off.`,
        suggestion: 'Fix the violations, or disable it in a scoped override with a documented reason.',
        confidence: wasStrict ? 'high' : 'medium',
        key: `lint-off:${rule}`,
      });
    }
  }
  for (const line of f.addedLines) {
    const text = headLines[line - 1] ?? '';
    if (/\b(ignorePatterns|ignores|ignoreFiles)\b/.test(text)) {
      out.push({
        file: f.path,
        line,
        scope: 'line',
        message: 'Linter ignore list changed.',
        suggestion: 'Make sure no source files are being excluded from linting.',
        confidence: 'low',
        severity: 'warning',
        key: 'lint-ignores',
      });
    }
  }
  return out;
}

function weakenedThresholds(f: ChangedFile): RawFinding[] {
  const out: RawFinding[] = [];
  const re = /\b(branches|functions|lines|statements)\b["']?\s*:\s*(\d+)/g;
  const before = new Map<string, number>();
  for (const m of (f.baseContent ?? '').matchAll(re)) before.set(m[1]!, Number(m[2]));
  const headLines = (f.headContent ?? '').split('\n');
  for (const line of f.addedLines) {
    for (const m of (headLines[line - 1] ?? '').matchAll(re)) {
      const prev = before.get(m[1]!);
      if (prev !== undefined && Number(m[2]) < prev) {
        out.push({
          file: f.path,
          line,
          scope: 'line',
          message: `Coverage threshold for ${m[1]} lowered from ${prev} to ${m[2]}.`,
          confidence: 'high',
          key: `coverage:${m[1]}`,
        });
      }
    }
  }
  return out;
}

function weakenedScripts(f: ChangedFile): RawFinding[] {
  const out: RawFinding[] = [];
  const headLines = (f.headContent ?? '').split('\n');
  for (const line of f.addedLines) {
    const text = headLines[line - 1] ?? '';
    if (!/^\s*"(lint|test|typecheck|type-check|check|ci|verify|build)[\w:-]*"\s*:/.test(text)) continue;
    if (/\|\|\s*(true|exit 0)|--passWithNoTests|--max-warnings[= ](\d{2,}|[1-9])|--no-verify|; *exit 0|--quiet\b|--silent\b.*\|\|/.test(text)) {
      out.push({
        file: f.path,
        line,
        scope: 'line',
        message: 'Check script changed so that failures no longer fail the build.',
        evidence: [text.trim()],
        confidence: 'high',
        key: `script:${text.trim()}`,
      });
    }
  }
  return out;
}

function weakenedWorkflow(f: ChangedFile): RawFinding[] {
  const out: RawFinding[] = [];
  const base = f.baseContent ?? '';
  const head = f.headContent ?? '';
  if (/repoguard|repo-guard/i.test(base) && !/repoguard|repo-guard/i.test(head)) {
    out.push({
      file: f.path,
      line: 1,
      scope: 'change',
      message: 'Removes the RepoGuard check from the workflow.',
      confidence: 'high',
      key: 'workflow-removed',
    });
  }
  const headLines = head.split('\n');
  for (const line of f.addedLines) {
    const text = headLines[line - 1] ?? '';
    if (/continue-on-error:\s*true|if:\s*(false|\$\{\{\s*false\s*\}\})|--no-verify|\|\|\s*true\s*$/.test(text)) {
      out.push({
        file: f.path,
        line,
        scope: 'line',
        message: 'Workflow change lets a failing step pass.',
        evidence: [text.trim()],
        confidence: 'high',
        key: `workflow:${text.trim()}`,
      });
    }
  }
  return out;
}

const weakenedPolicy: Rule = {
  meta: RULE_CATALOG.RG023,
  appliesTo: (p) => isScriptFile(p) || isStyleFile(p),
  checkFile(file) {
    // Suppression comments added in this change.
    const out: RawFinding[] = [];
    const lines = file.content.split('\n');
    const comments = commentMask(file.path, file.content).split('\n');
    for (const line of file.changed.addedLines) {
      const text = comments[line - 1] ?? '';
      const m = DISABLE_COMMENT.exec(text);
      if (!m) continue;
      const fileWide =
        /\/\*\s*eslint-disable\s*\*\/|\/\/\s*eslint-disable(?!-)\s*$|@ts-nocheck/.test(text) ||
        (/^\s*\/\*\s*eslint-disable\s+[\w@/-]/.test(text) && !/-line|-next-line/.test(text));
      const justified = /--\s*\S{3,}/.test(text);
      if (/@ts-nocheck/.test(text)) continue; // reported by RG015
      out.push({
        file: file.path,
        line,
        scope: 'line',
        message: fileWide
          ? 'Disables lint checks for the whole file.'
          : `Suppression comment${justified ? '' : ' without a reason'}: ${text.trim().slice(0, 100)}`,
        suggestion: 'Fix the underlying issue; if the suppression is necessary, scope it to one rule and line and add "-- reason".',
        confidence: 'high',
        severity: fileWide ? undefined : justified ? 'info' : 'warning',
        key: `suppress:${text.trim().slice(0, 120)}`,
      });
    }
    for (const s of parseSuppressions(file.content, file.path)) {
      if (!s.problem || !file.changed.addedLines.has(s.line)) continue;
      out.push({
        file: file.path,
        line: s.line,
        scope: 'line',
        message: `RepoGuard suppression ${s.problem}; it is not applied.`,
        confidence: 'high',
        severity: 'warning',
        key: `rg-suppress:${lines[s.line - 1]?.trim()}`,
      });
    }
    return out;
  },
  checkChange(ctx) {
    if (ctx.mode === 'all-files') return [];
    const out: RawFinding[] = [];
    const isProtected = makeMatcher(protectedFiles(ctx.config));
    for (const f of ctx.change.files) {
      const name = path.basename(f.path);
      const isWorkflow = /^\.github\/workflows\//.test(f.path);
      if (isProtected(f.path) || (f.oldPath && isProtected(f.oldPath))) {
        out.push({
          file: f.path,
          line: 1,
          scope: 'change',
          message:
            f.status === 'deleted'
              ? 'Deletes a protected policy file.'
              : 'Modifies a protected policy file; this needs separate approval by the policy owners.',
          evidence: [`protected-files: ${protectedFiles(ctx.config).join(', ')}`],
          confidence: 'high',
          severity: isWorkflow ? 'warning' : undefined,
          key: 'protected',
        });
      }
      if (f.status === 'deleted') continue;
      if (f.headContent && f.baseContent && isGenerated(f.headContent) && !isGenerated(f.baseContent)) {
        out.push({
          file: f.path,
          line: 1,
          scope: 'change',
          message: 'Marks a reviewed source file as generated, which excludes it from analysis.',
          suggestion: 'Remove the generated-file marker unless the file is now really produced by a generator.',
          confidence: 'high',
          key: 'generated-marker',
        });
      }
      if (isWorkflow) out.push(...weakenedWorkflow(f));
      if (/^(tsconfig|jsconfig)(\.[\w-]+)?\.json$/.test(name) && f.baseContent) {
        const before = compilerOptions(f.baseContent) ?? {};
        const after = compilerOptions(f.headContent) ?? {};
        for (const flag of STRICT_FLAGS) {
          if (before[flag] === true && after[flag] !== true && !(flag !== 'strict' && after.strict === true && before.strict === true)) {
            out.push({
              file: f.path,
              line: lineContaining(f.headContent ?? '', flag),
              scope: 'change',
              message: `Compiler option ${flag} weakened (${String(before[flag])} → ${after[flag] === undefined ? 'removed' : String(after[flag])}).`,
              confidence: 'high',
              key: `tsconfig:${flag}`,
            });
          }
        }
        if (before.skipLibCheck !== true && after.skipLibCheck === true) {
          out.push({
            file: f.path,
            line: lineContaining(f.headContent ?? '', 'skipLibCheck'),
            scope: 'change',
            message: 'skipLibCheck enabled.',
            confidence: 'medium',
            severity: 'info',
            key: 'tsconfig:skipLibCheck',
          });
        }
      }
      if (/(^\.?eslintrc|^eslint\.config\.|^\.?stylelintrc|^stylelint\.config\.|^biome\.jsonc?$|^\.oxlintrc)/.test(name)) out.push(...weakenedLintConfig(f));
      if (/^(jest|vitest|vite)\.config\.|^package\.json$|^\.nycrc|^\.c8rc/.test(name)) out.push(...weakenedThresholds(f));
      if (name === 'package.json') out.push(...weakenedScripts(f));
    }
    return out;
  },
};

export const changeScopeRules: Rule[] = [changeScope, missingTests, weakenedPolicy];
