import path from 'node:path/posix';
import {
  allFunctions,
  collectComments,
  complexity,
  functionName,
  isScriptFile,
  lineOf,
  parse,
  startLine,
  endLine,
  touches,
  ts,
  walk,
  type ComplexityMetrics,
} from '../adapters/typescript/ast.js';
import type { RawFinding, Rule, FileUnderCheck } from '../core/types.js';
import { RULE_CATALOG } from '../rules/catalog.js';
import { TOOLING_FILE } from '../context/packages.js';
import { globOption, isTestLike, lineText, nodeFinding, option, sourceOf } from './helpers.js';

// ---------------------------------------------------------------------------------------------
// RG011: error handling
// ---------------------------------------------------------------------------------------------

function isConsoleCall(st: ts.Statement): boolean {
  return ts.isExpressionStatement(st) && ts.isCallExpression(st.expression) && /^console\.\w+$/.test(st.expression.expression.getText());
}

function blockHasComment(block: ts.Block, sf: ts.SourceFile): boolean {
  const text = sf.getFullText().slice(block.getStart(sf) + 1, block.getEnd() - 1);
  return /\/\/|\/\*/.test(text);
}

const errorHandling: Rule = {
  meta: RULE_CATALOG.RG011,
  appliesTo: (p) => isScriptFile(p),
  checkFile(file) {
    const sf = sourceOf(file);
    const out: RawFinding[] = [];
    walk(sf, (n) => {
      if (ts.isCatchClause(n)) {
        const stmts = n.block.statements;
        if (stmts.length === 0 && !blockHasComment(n.block, sf)) {
          out.push(
            nodeFinding(file, n, 'Empty catch block swallows the error.', {
              suggestion: 'Handle the error, rethrow it, or add a comment explaining why it is safe to ignore.',
              confidence: 'high',
              keyPrefix: 'empty-catch:',
            }),
          );
        } else if (stmts.length > 0 && stmts.every(isConsoleCall)) {
          out.push(
            nodeFinding(file, n, 'catch block only logs the error and continues as if nothing failed.', {
              suggestion: 'Surface the failure to the caller or the user (rethrow, return an error state, or use the shared error handler).',
              confidence: 'medium',
              keyPrefix: 'log-only-catch:',
            }),
          );
        }
      }
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'catch' && n.arguments.length === 1) {
        const handler = n.arguments[0]!;
        const empty =
          (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) &&
          ((ts.isBlock(handler.body) && handler.body.statements.length === 0 && !blockHasComment(handler.body, sf)) ||
            (!ts.isBlock(handler.body) && /^(null|undefined|void 0|\{\}|\[\]|false)$/.test(handler.body.getText(sf))));
        if (empty || (ts.isIdentifier(handler) && /^(noop|_\.noop)$/.test(handler.text))) {
          out.push(
            nodeFinding(file, n.expression.name, 'Promise rejection is silently discarded.', {
              suggestion: 'Handle the rejection or let it propagate.',
              confidence: 'high',
              keyPrefix: 'empty-promise-catch:',
            }),
          );
        }
      }
      if (
        ts.isThrowStatement(n) &&
        n.expression &&
        (ts.isStringLiteral(n.expression) ||
          ts.isTemplateExpression(n.expression) ||
          ts.isNoSubstitutionTemplateLiteral(n.expression) ||
          ts.isNumericLiteral(n.expression) ||
          ts.isObjectLiteralExpression(n.expression))
      ) {
        out.push(
          nodeFinding(file, n, 'Throws a non-Error value; stack traces and instanceof checks are lost.', {
            suggestion: 'Throw an Error (or a project error class) with this message.',
            confidence: 'high',
            keyPrefix: 'throw-literal:',
          }),
        );
      }
      if (ts.isCallExpression(n) && /^(React\.)?(useEffect|useLayoutEffect)$/.test(n.expression.getText(sf))) {
        const cb = n.arguments[0];
        if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) {
          out.push(
            nodeFinding(file, cb, 'async effect callback: React ignores the returned promise, so rejections go unhandled and cleanup cannot be returned.', {
              suggestion: 'Define an async function inside the effect, call it, and handle its errors.',
              confidence: 'high',
              keyPrefix: 'async-effect:',
            }),
          );
        }
      }
    });
    return out;
  },
};

// ---------------------------------------------------------------------------------------------
// RG014: complexity
// ---------------------------------------------------------------------------------------------

interface Limits {
  cyclomatic: number;
  maxNesting: number;
  lines: number;
  params: number;
}

const METRIC_LABEL: Record<keyof Limits, string> = {
  cyclomatic: 'cyclomatic complexity',
  maxNesting: 'nesting depth',
  lines: 'length (lines)',
  params: 'parameter count',
};

function baseMetrics(file: FileUnderCheck): Map<string, ComplexityMetrics> {
  const m = new Map<string, ComplexityMetrics>();
  const base = file.changed.baseContent;
  if (!base || file.isBaseline) return m;
  const sf = parse(file.oldPath ?? file.path, base);
  for (const fn of allFunctions(sf)) m.set(functionName(fn), complexity(fn, sf));
  return m;
}

const complexityRule: Rule = {
  meta: RULE_CATALOG.RG014,
  appliesTo: (p) => isScriptFile(p) && !isTestLike(p),
  checkFile(file, ctx) {
    if (file.isBaseline) return [];
    const limits: Limits = {
      cyclomatic: option(ctx, 'maxComplexity', 20),
      maxNesting: option(ctx, 'maxNesting', 4),
      lines: option(ctx, 'maxLines', 150),
      params: option(ctx, 'maxParams', 5),
    };
    const sf = sourceOf(file);
    const before = baseMetrics(file);
    const out: RawFinding[] = [];
    for (const fn of allFunctions(sf)) {
      const start = startLine(fn, sf);
      const end = endLine(fn, sf);
      if (!touches(file.changed.addedLines, start, end)) continue;
      const name = functionName(fn);
      const m = complexity(fn, sf);
      const prev = name === '<anonymous>' ? undefined : before.get(name);
      const breaches: string[] = [];
      for (const key of Object.keys(limits) as Array<keyof Limits>) {
        if (m[key] <= limits[key]) continue;
        if (prev && prev[key] >= m[key]) continue; // existing debt that did not get worse
        breaches.push(
          prev && prev[key] > limits[key]
            ? `${METRIC_LABEL[key]} rose from ${prev[key]} to ${m[key]} (limit ${limits[key]})`
            : `${METRIC_LABEL[key]} ${m[key]} (limit ${limits[key]})`,
        );
      }
      if (!breaches.length) continue;
      out.push({
        file: file.path,
        line: start,
        endLine: end,
        message: `${name === '<anonymous>' ? 'Function' : name}: ${breaches.join('; ')}.`,
        suggestion: 'Split it into smaller functions, use early returns, or extract sub-components.',
        confidence: 'high',
        scope: 'file', // already compared against the base version above
        key: `complexity:${name}:${breaches.join('|')}`,
      });
    }
    return out;
  },
};

// ---------------------------------------------------------------------------------------------
// RG015: unsafe types
// ---------------------------------------------------------------------------------------------

const unsafeTypes: Rule = {
  meta: RULE_CATALOG.RG015,
  appliesTo: (p) => /\.[cm]?tsx?$/.test(p),
  checkFile(file, ctx) {
    const sf = sourceOf(file);
    const out: RawFinding[] = [];
    const checkNonNull = option(ctx, 'nonNullAssertions', false);
    const allowAnyInTests = option(ctx, 'allowAnyInTests', true);
    const test = isTestLike(file.path);
    const anyLines = new Set<number>();
    walk(sf, (n) => {
      if (n.kind === ts.SyntaxKind.AnyKeyword && !(test && allowAnyInTests)) {
        const line = startLine(n, sf);
        if (anyLines.has(line)) return; // one finding per line
        anyLines.add(line);
        const p = n.parent;
        const asAny = p && (ts.isAsExpression(p) || ts.isTypeAssertionExpression(p));
        const target = asAny ? p : n;
        out.push(
          nodeFinding(file, target, asAny ? 'Cast to any disables type checking for this value.' : 'Explicit any disables type checking.', {
            suggestion: 'Use a precise type, unknown with narrowing, or a generic.',
            confidence: 'high',
            keyPrefix: asAny ? 'as-any:' : 'any:',
          }),
        );
      }
      let inner: ts.Expression | undefined = ts.isAsExpression(n) ? n.expression : undefined;
      while (inner && ts.isParenthesizedExpression(inner)) inner = inner.expression;
      if (inner && ts.isAsExpression(inner) && inner.type.kind === ts.SyntaxKind.UnknownKeyword) {
        out.push(
          nodeFinding(file, n, 'Double assertion (as unknown as T) bypasses type checking.', {
            suggestion: 'Fix the type mismatch or validate the value at runtime.',
            confidence: 'high',
            keyPrefix: 'double-cast:',
          }),
        );
      }
      if (checkNonNull && ts.isNonNullExpression(n)) {
        out.push(
          nodeFinding(file, n, 'Non-null assertion (!) hides a possible null/undefined.', {
            suggestion: 'Narrow the value with a check instead.',
            confidence: 'medium',
            keyPrefix: 'non-null:',
          }),
        );
      }
    });
    for (const c of collectComments(sf)) {
      const m = /@ts-(ignore|nocheck|expect-error)\b(.*)$/m.exec(c.body);
      if (!m) continue;
      const [, directive, rest] = m;
      if (directive === 'expect-error' && (rest ?? '').replace(/^[\s:-]+/, '').trim().length >= 5) continue;
      out.push({
        file: file.path,
        line: c.line,
        message:
          directive === 'nocheck'
            ? '@ts-nocheck disables type checking for the whole file.'
            : directive === 'ignore'
              ? '@ts-ignore suppresses a type error without saying which or why.'
              : '@ts-expect-error without an explanation.',
        suggestion:
          directive === 'ignore'
            ? 'Fix the error, or use @ts-expect-error with a reason so the suppression fails once the error is gone.'
            : 'Fix the underlying type error or explain why it is expected.',
        confidence: 'high',
        scope: 'line',
        key: `ts-${directive}:${lineText(file.content, c.line + 1)
          .trim()
          .slice(0, 120)}`,
      });
    }
    return out;
  },
};

// ---------------------------------------------------------------------------------------------
// RG017: dead code (uses the TypeScript checker on the single file; imports are not resolved)
// ---------------------------------------------------------------------------------------------

const UNUSED_CODES = new Set([6133, 6192, 6196, 6198, 6205, 7027, 7028]);

export function unusedDiagnostics(filePath: string, content: string): Array<{ line: number; endLine: number; code: number; message: string; name?: string }> {
  const fileName = `/__repoguard__/${filePath}`;
  const sf = ts.createSourceFile(
    fileName,
    content,
    ts.ScriptTarget.Latest,
    true,
    /\.[jt]sx$/.test(filePath) || /\.[cm]?js$/.test(filePath) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const isJs = /\.[cm]?jsx?$/.test(filePath);
  const host: ts.CompilerHost = {
    getSourceFile: (f) => (f === fileName ? sf : undefined),
    getDefaultLibFileName: () => 'lib.d.ts',
    writeFile: () => {},
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (f) => f,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (f) => f === fileName,
    readFile: (f) => (f === fileName ? content : undefined),
  };
  const program = ts.createProgram({
    rootNames: [fileName],
    options: {
      noLib: true,
      noResolve: true,
      types: [],
      noUnusedLocals: true,
      noUnusedParameters: false,
      allowUnreachableCode: false,
      allowUnusedLabels: false,
      jsx: ts.JsxEmit.ReactJSX,
      allowJs: isJs,
      checkJs: isJs,
      noEmit: true,
    },
    host,
  });
  return program
    .getSemanticDiagnostics(sf)
    .filter((d) => UNUSED_CODES.has(d.code) && d.start !== undefined)
    .map((d) => {
      const message = ts.flattenDiagnosticMessageText(d.messageText, '\n');
      return {
        line: lineOf(sf, d.start!),
        endLine: lineOf(sf, d.start! + (d.length ?? 0)),
        code: d.code,
        message,
        name: /'([^']+)'/.exec(message)?.[1],
      };
    });
}

const deadCode: Rule = {
  meta: RULE_CATALOG.RG017,
  appliesTo: (p) => isScriptFile(p),
  checkFile(file) {
    const out: RawFinding[] = [];
    for (const d of unusedDiagnostics(file.path, file.content)) {
      if (d.name && (d.name.startsWith('_') || d.name === 'React')) continue;
      const unreachable = d.code === 7027;
      out.push({
        file: file.path,
        line: d.line,
        endLine: unreachable ? d.endLine : d.line,
        message: unreachable ? 'Unreachable code.' : d.code === 7028 ? 'Unused label.' : `${d.message.replace(/\.$/, '')}.`,
        suggestion: unreachable ? 'Remove the statements after the return/throw.' : 'Remove it.',
        confidence: 'high',
        scope: 'line',
        key: `${d.code}:${d.name ?? lineText(file.content, d.line).trim().slice(0, 120)}`,
      });
    }
    return out;
  },
};

// ---------------------------------------------------------------------------------------------
// RG018: debug artifacts and temporary files
// ---------------------------------------------------------------------------------------------

const DEBUG_CONSOLE = /^console\.(log|debug|trace|dir|dirxml|table|time|timeEnd|timeLog|count|group|groupCollapsed|groupEnd|profile|profileEnd)$/;
const FOCUSED_TEST = /^(it|test|describe|context|suite)\.only$|^(fit|fdescribe|xit|xdescribe|xtest)$|^(it|test|describe)\.skip$/;
const TEMP_FILE =
  /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|npm-debug\.log.*|yarn-error\.log|.*\.(orig|rej|bak|tmp|temp|swp|swo|log)|.*~|scratch(pad)?\.[\w]+|tmp_.*|temp_.*|untitled.*\.\w+)$/i;
const TEMP_DIR = /(^|\/)(tmp|temp|scratch|playground|backup|old)\//i;
const TEMP_MARKER =
  /\b(TODO|FIXME|XXX|HACK)\b.*\b(remove|delete|temp|temporary|before (merge|release|commit)|revert)\b|\b(temporary|temp) (fix|hack|workaround|code)\b|\bdo not (merge|commit)\b|\bremove (me|this|before)\b/i;

const debugArtifacts: Rule = {
  meta: RULE_CATALOG.RG018,
  appliesTo: (p) => isScriptFile(p),
  checkFile(file, ctx) {
    const sf = sourceOf(file);
    const allowConsole = globOption(ctx, 'allowConsoleIn', [
      '**/scripts/**',
      '**/bin/**',
      '**/cli/**',
      '**/*.config.*',
      '**/server/**',
      '**/logger.*',
      '**/logging/**',
    ]);
    const consoleAllowed = allowConsole(file.path) || TOOLING_FILE.test(file.path);
    const out: RawFinding[] = [];
    walk(sf, (n) => {
      if (n.kind === ts.SyntaxKind.DebuggerStatement) {
        out.push(nodeFinding(file, n, 'debugger statement.', { suggestion: 'Remove it.', confidence: 'high', keyPrefix: 'debugger:' }));
      }
      if (ts.isCallExpression(n)) {
        const callee = n.expression.getText(sf);
        if (!consoleAllowed && DEBUG_CONSOLE.test(callee)) {
          out.push(
            nodeFinding(file, n, `${callee}() left in the code.`, {
              suggestion: 'Remove it, or use the project logger with an appropriate level.',
              confidence: 'high',
              keyPrefix: 'console:',
            }),
          );
        }
        if (FOCUSED_TEST.test(callee)) {
          const skipped = /skip$|^x/.test(callee);
          out.push(
            nodeFinding(file, n.expression, skipped ? `${callee}() skips a test.` : `${callee}() focuses the test run and silently skips the other tests.`, {
              suggestion: skipped ? 'Fix or delete the test instead of skipping it.' : 'Remove .only before merging.',
              confidence: skipped ? 'medium' : 'high',
              keyPrefix: 'focused:',
            }),
          );
        }
      }
    });
    for (const c of collectComments(sf)) {
      if (TEMP_MARKER.test(c.body)) {
        out.push({
          file: file.path,
          line: c.line,
          message: `Temporary-code marker: "${c.body.split('\n')[0]!.slice(0, 80)}".`,
          suggestion: 'Resolve it before merging or track it in an issue.',
          confidence: 'medium',
          scope: 'line',
          key: `marker:${c.body.slice(0, 120)}`,
        });
      }
    }
    return out;
  },
  checkChange(ctx) {
    if (ctx.mode === 'all-files') return [];
    const out: RawFinding[] = [];
    for (const f of ctx.change.files) {
      if (f.status !== 'added' && f.status !== 'renamed' && f.status !== 'copied') continue;
      if (TEMP_FILE.test(f.path) || TEMP_DIR.test(f.path)) {
        out.push({
          file: f.path,
          line: 1,
          scope: 'change',
          message: `Temporary or editor artifact committed: ${path.basename(f.path)}.`,
          suggestion: 'Delete it and add the pattern to .gitignore.',
          confidence: TEMP_FILE.test(f.path) ? 'high' : 'medium',
          key: 'temp-file',
        });
      }
    }
    return out;
  },
};

export const codeQualityRules: Rule[] = [errorHandling, complexityRule, unsafeTypes, deadCode, debugArtifacts];
