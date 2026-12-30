import { normaliseWs, parse, startLine, endLine, ts } from '../adapters/typescript/ast.js';
import { classifyPath } from '../context/classify.js';
import { makeMatcher } from '../context/repository-indexer.js';
import type { Confidence, FileUnderCheck, RawFinding, RuleContext } from '../core/types.js';

export function lines(content: string): string[] {
  return content.split('\n');
}

export function lineText(content: string, line: number): string {
  return content.split('\n')[line - 1] ?? '';
}

export function isJsxFile(p: string): boolean {
  return /\.[jt]sx$/.test(p) || /\.[cm]?js$/.test(p);
}

export function isTestLike(p: string): boolean {
  const k = classifyPath(p);
  return k === 'test' || k === 'story';
}

/** Finding anchored to an AST node; the key is the node's normalised text plus a discriminator. */
export function nodeFinding(
  file: FileUnderCheck,
  node: ts.Node,
  message: string,
  extra: Partial<Omit<RawFinding, 'file' | 'line' | 'message' | 'scope'>> & { keyPrefix?: string } = {},
): RawFinding {
  const sf = node.getSourceFile();
  const { keyPrefix, ...rest } = extra;
  return {
    file: file.path,
    line: startLine(node, sf),
    endLine: endLine(node, sf),
    column: sf.getLineAndCharacterOfPosition(node.getStart(sf)).character + 1,
    message,
    scope: 'line',
    key: `${keyPrefix ?? ''}${normaliseWs(node.getText(sf)).slice(0, 300)}`,
    ...rest,
  };
}

export function lineFinding(
  file: FileUnderCheck,
  line: number,
  message: string,
  extra: Partial<Omit<RawFinding, 'file' | 'line' | 'message'>> = {},
): RawFinding {
  return {
    file: file.path,
    line,
    message,
    scope: 'line',
    key: normaliseWs(lineText(file.content, line)).slice(0, 300),
    ...extra,
  };
}

export function fileFinding(path: string, message: string, extra: Partial<Omit<RawFinding, 'file' | 'message'>> = {}): RawFinding {
  return { file: path, line: 1, message, scope: 'file', key: message, ...extra };
}

export function sourceOf(file: FileUnderCheck): ts.SourceFile {
  return parse(file.path, file.content);
}

export function option<T>(ctx: RuleContext, name: string, fallback: T): T {
  const v = ctx.ruleOptions[name];
  return v === undefined ? fallback : (v as T);
}

export function globOption(ctx: RuleContext, name: string, fallback: string[]): (p: string) => boolean {
  const v = option<string[] | string>(ctx, name, fallback);
  return makeMatcher(Array.isArray(v) ? v : [v]);
}

export function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${n} ${n === 1 ? word : pluralWord}`;
}

export function confidenceFromScore(score: number): Confidence {
  return score >= 0.85 ? 'high' : score >= 0.65 ? 'medium' : 'low';
}

/** Splits identifiers into lowercase words: `useFetchUser` → [use, fetch, user]. */
export function splitWords(identifier: string): string[] {
  return identifier
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

export function setJaccard<T>(a: Iterable<T>, b: Iterable<T>): number {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size === 0 && sb.size === 0) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  return inter / (sa.size + sb.size - inter);
}

export function location(path: string, line?: number): string {
  return line ? `${path}:${line}` : path;
}
