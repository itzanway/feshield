import { collectComments, isScriptFile, startLine, topLevelFunctions, touches, ts, type CommentInfo } from '../adapters/typescript/ast.js';
import { moduleSymbols } from '../adapters/typescript/module.js';
import { makeMatcher } from '../context/repository-indexer.js';
import type { RawFinding, Rule } from '../core/types.js';
import { RULE_CATALOG } from '../rules/catalog.js';
import { isTestLike, sourceOf, splitWords } from './helpers.js';

const DIRECTIVE =
  /^(eslint|tslint|prettier|istanbul|c8|@ts-|stylelint|jshint|global |webpackChunkName|webpack|#region|#endregion|region|endregion|repoguard-|biome-|oxlint|@vite-ignore|noinspection|@jsx|@refresh|harmony|sourceMappingURL|\/\s*<reference)/i;
const LICENSE = /(copyright|license|licensed|spdx|all rights reserved)/i;
const NARRATION =
  /^(?:(?:i(?:'ve| have)?|we(?:'ve| have)?)\s+)?(added|updated|changed|modified|fixed|removed|refactored|replaced|moved|now uses?|new:|new code|edit:|change:)\b/i;
const NARRATION_PHRASE =
  /\b(as (you )?requested|per (the )?(review|request|feedback)|instead of the old|previously (this|it|we)|the user (asked|wants|requested)|this (fixes|change|update) (the|a)|(now|here) (we|it) (use|uses|call|calls)|was (broken|wrong) before|old (implementation|code|version))\b/i;
const STOP = new Set([
  'the',
  'a',
  'an',
  'to',
  'of',
  'and',
  'or',
  'this',
  'that',
  'it',
  'its',
  'is',
  'are',
  'we',
  'for',
  'in',
  'on',
  'with',
  'from',
  'by',
  'be',
  'will',
  'then',
  'here',
  'our',
  'into',
  'as',
  'at',
  'value',
  'new',
  'just',
  'now',
  'all',
  'some',
]);
const OPERATOR_WORDS: Array<[RegExp, string[]]> = [
  [/\+\+|\+= ?1\b/, ['increment', 'increase', 'add']],
  [/--|-= ?1\b/, ['decrement', 'decrease', 'subtract']],
  [/\breturn\b/, ['return', 'returns']],
  [/===?|!==?/, ['check', 'equal', 'equals', 'compare']],
  [/\bif\b/, ['check', 'if']],
  [/\bawait\b/, ['wait', 'await']],
  [/\bfor\b|\.forEach\(|\.map\(/, ['loop', 'iterate', 'each', 'map', 'over']],
  [/\bimport\b/, ['import']],
  [/\bexport\b/, ['export']],
  [/\bnew\b/, ['create', 'instantiate']],
  [/\btrue\b/, ['true', 'enable']],
  [/\bfalse\b/, ['false', 'disable']],
  [/\bnull\b|\bundefined\b/, ['null', 'reset', 'clear']],
  [/=(?!=)/, ['set', 'assign', 'store']],
  [/\bthrow\b/, ['throw', 'error']],
  [/\bconsole\.\w+/, ['log']],
];

function stemWord(w: string): string {
  return w.replace(/(ing|ed|es|s)$/, '').slice(0, 6);
}

function contentWordsOfComment(body: string): string[] {
  return body
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !STOP.has(w) && !/^\d+$/.test(w));
}

function codeWords(code: string): Set<string> {
  const words = new Set<string>();
  for (const id of code.match(/[A-Za-z_$][\w$]*/g) ?? []) for (const w of splitWords(id)) words.add(stemWord(w));
  for (const [re, ws] of OPERATOR_WORDS) if (re.test(code)) ws.forEach((w) => words.add(stemWord(w)));
  return words;
}

/** Next non-empty, non-comment line after a comment. */
function nextCodeLine(content: string, afterLine: number): { line: number; text: string } | undefined {
  const all = content.split('\n');
  for (let i = afterLine; i < all.length && i < afterLine + 3; i++) {
    const t = all[i]!.trim();
    if (!t) continue;
    if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('{/*')) return undefined;
    return { line: i + 1, text: t };
  }
  return undefined;
}

/** True when the comment body parses as code and contains code structure rather than prose. */
export function looksLikeCode(body: string, isTsx: boolean): boolean {
  const text = body.trim();
  if (text.length < 6 || !/[;{}()=]|=>/.test(text)) return false;
  if (/^(?:(?:TODO|FIXME|NOTE|HACK|XXX|see|example)\b|e\.g\.|i\.e\.)/i.test(text)) return false;
  if (/https?:\/\//.test(text) && !/[;{}]/.test(text)) return false;
  const words = text.split(/\s+/).filter((w) => /^[A-Za-z]+[,.]?$/.test(w));
  if (words.length >= 6 && words.length / text.split(/\s+/).length > 0.7) return false; // prose with parentheses
  const sf = ts.createSourceFile(isTsx ? 'c.tsx' : 'c.ts', text, ts.ScriptTarget.Latest, false, isTsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  // parseDiagnostics is not part of the public API; a full program would cost ~100 ms per comment.
  const diags = (Reflect.get(sf, 'parseDiagnostics') as unknown[] | undefined) ?? [];
  if (diags.length) return false;
  return sf.statements.some((s) => {
    if (ts.isExpressionStatement(s)) {
      const e = s.expression;
      return (
        ts.isCallExpression(e) ||
        ts.isBinaryExpression(e) ||
        ts.isAwaitExpression(e) ||
        ts.isJsxElement(e) ||
        ts.isJsxSelfClosingElement(e) ||
        ts.isPostfixUnaryExpression(e) ||
        ts.isPrefixUnaryExpression(e)
      );
    }
    return (
      ts.isVariableStatement(s) ||
      ts.isReturnStatement(s) ||
      ts.isIfStatement(s) ||
      ts.isImportDeclaration(s) ||
      ts.isFunctionDeclaration(s) ||
      ts.isForStatement(s) ||
      ts.isForOfStatement(s) ||
      ts.isExportDeclaration(s)
    );
  });
}

/** Splits a block of line comments into runs of code-like lines and runs of prose lines. */
function splitRuns(group: CommentInfo[], isTsx: boolean): CommentInfo[][] {
  const runs: CommentInfo[][] = [];
  let prevCode: boolean | undefined;
  for (const c of group) {
    const code = looksLikeCode(c.body, isTsx);
    if (code === prevCode && code) runs.at(-1)!.push(c);
    else runs.push([c]);
    prevCode = code;
  }
  return runs;
}

/** Groups consecutive single-line comments (commented-out blocks span several lines). */
function groupLineComments(comments: CommentInfo[]): CommentInfo[][] {
  const groups: CommentInfo[][] = [];
  for (const c of comments) {
    const last = groups.at(-1);
    const prev = last?.at(-1);
    if (prev && c.kind === 'line' && prev.kind === 'line' && c.line === prev.line + 1) last!.push(c);
    else groups.push([c]);
  }
  return groups;
}

const commentQuality: Rule = {
  meta: RULE_CATALOG.RG008,
  appliesTo: (p) => isScriptFile(p),
  checkFile(file) {
    const sf = sourceOf(file);
    const isTsx = /x$/.test(file.path) || /\.[cm]?js$/.test(file.path);
    const comments = collectComments(sf).filter((c) => !c.jsdoc && !DIRECTIVE.test(c.body));
    const out: RawFinding[] = [];
    const firstCommentPos = comments[0]?.pos;
    for (const whole of groupLineComments(comments)) {
      const first0 = whole[0]!;
      if (!touches(file.changed.addedLines, first0.line, whole.at(-1)!.endLine)) continue;
      if (first0.pos === firstCommentPos && LICENSE.test(whole.map((c) => c.body).join(' '))) continue;
      // A block of line comments may mix commented-out code with prose; split it into runs.
      const wholeBody = whole.map((c) => c.body).join('\n');
      const runs: CommentInfo[][] = looksLikeCode(wholeBody, isTsx) || whole.length === 1 ? [whole] : splitRuns(whole, isTsx);
      for (const group of runs) {
        const first = group[0]!;
        const last = group.at(-1)!;
        if (!touches(file.changed.addedLines, first.line, last.endLine)) continue;
        const body = group.map((c) => c.body).join('\n');
        const base = { file: file.path, line: first.line, endLine: last.endLine, scope: 'line' as const };

        if (looksLikeCode(body, isTsx)) {
          out.push({
            ...base,
            message: `Commented-out code (${group.length > 1 ? `${group.length} lines` : '1 line'}).`,
            suggestion: 'Delete it; version control keeps the history.',
            confidence: 'high',
            key: `code:${body.replace(/\s+/g, ' ').slice(0, 200)}`,
          });
          continue;
        }
        // In tests a leading past-tense verb usually describes the scenario ("moved, not new"), so only strong phrases count.
        if ((NARRATION.test(body) && !isTestLike(file.path)) || NARRATION_PHRASE.test(body)) {
          out.push({
            ...base,
            message: `Comment narrates the change ("${body.split('\n')[0]!.slice(0, 60)}") instead of explaining the code.`,
            suggestion: 'Describe why the code is the way it is, or move the change description to the commit message / PR.',
            confidence: 'medium',
            key: `narration:${body.slice(0, 200)}`,
          });
          continue;
        }
        // Step comments in tests are a convention, not noise.
        if (
          group.length === 1 &&
          !isTestLike(file.path) &&
          !/\b(because|since|so that|otherwise|workaround|note|why|avoid|must|never|always|todo|fixme|hack|warning)\b/i.test(body)
        ) {
          const words = contentWordsOfComment(body);
          if (words.length === 0 || words.length > 8) continue;
          const next = nextCodeLine(file.content, last.endLine);
          if (!next) continue;
          const code = codeWords(next.text);
          const matched = words.filter((w) => code.has(stemWord(w))).length;
          const jsxSingle = words.length === 1 && new RegExp(`^<${words[0]}\\b`, 'i').test(next.text);
          if ((words.length >= 2 && matched / words.length >= 0.75) || jsxSingle) {
            out.push({
              ...base,
              message: `Comment restates the code on line ${next.line}.`,
              suggestion: 'Remove it, or explain intent or constraints the code cannot express.',
              confidence: matched === words.length ? 'medium' : 'low',
              key: `restate:${body}|${next.text.slice(0, 120)}`,
            });
          }
        }
      }
    }
    return out;
  },
};

// ---------------------------------------------------------------------------------------------
// RG009: required documentation
// ---------------------------------------------------------------------------------------------

const requiredDocs: Rule = {
  meta: RULE_CATALOG.RG009,
  appliesTo: (p) => isScriptFile(p) && !isTestLike(p),
  checkFile(file, ctx) {
    const reqs = ctx.config.documentation.require.length
      ? ctx.config.documentation.require
      : [{ files: ['**/*'], symbols: ['function', 'component', 'hook', 'class'] as const }];
    const kinds = new Set<string>();
    for (const r of reqs) if (makeMatcher([...r.files])(file.path)) r.symbols.forEach((s) => kinds.add(s));
    if (!kinds.size) return [];
    const sf = sourceOf(file);
    const fnDecls = new Map(topLevelFunctions(sf).map((f) => [f.name, f.declaration]));
    const out: RawFinding[] = [];
    for (const s of moduleSymbols(sf)) {
      if (!s.exported || s.documented || !kinds.has(s.kind)) continue;
      if (!file.changed.addedLines.has(s.line)) continue;
      const decl = fnDecls.get(s.name);
      out.push({
        file: file.path,
        line: decl ? startLine(decl, sf) : s.line,
        message: `Exported ${s.kind} ${s.name} has no JSDoc comment.`,
        suggestion: 'Document what it is for and any non-obvious behaviour.',
        confidence: 'high',
        scope: 'line',
        key: `doc:${s.kind}:${s.name}`,
      });
    }
    return out;
  },
};

export const commentRules: Rule[] = [commentQuality, requiredDocs];
