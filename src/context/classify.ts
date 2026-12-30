import path from 'node:path/posix';
import { isStyleFile } from '../adapters/scss/parse.js';
import { isDeclarationFile, isScriptFile } from '../adapters/typescript/ast.js';
import type { FileKind, NameCase, SymbolRecord } from './types.js';

export const TEST_FILE_RE =
  /(^|\/)(__tests__|__mocks__|__fixtures__)\/|[._-](test|spec)\.[cm]?[jt]sx?$|(^|\/)(test|tests|e2e|cypress|playwright|testing|mocks)\//;
export const STORY_FILE_RE = /\.stories\.[cm]?[jt]sx?$|\.story\.[cm]?[jt]sx?$/;
const CONFIG_FILE_RE =
  /(^|\/)[^/]*\.config\.[cm]?[jt]s$|(^|\/)\.[^/]+rc(\.[cm]?[jt]s|\.json|\.ya?ml)?$|(^|\/)(vite|webpack|rollup|babel|jest|vitest|tailwind|postcss|next|eslint|prettier|stylelint)\.[^/]+$/;

/** File name without directory, extensions or role suffixes (`.test`, `.module`, `.stories`). */
export function stem(p: string): string {
  let base = path.basename(p);
  base = base.replace(/\.d\.[mc]?ts$/, '');
  base = base.replace(/\.[^.]+$/, '');
  base = base.replace(/\.(test|spec|stories|story|module|styles?)$/, '');
  return base.replace(/^_/, ''); // SCSS partials
}

export function nameCase(name: string): NameCase {
  if (/^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)*$/.test(name) || /^[A-Z][A-Za-z0-9]*$/.test(name)) return 'PascalCase';
  if (/^[a-z][a-z0-9]*$/.test(name)) return 'flat';
  if (/^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+$/.test(name)) return 'camelCase';
  if (/^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.test(name)) return 'kebab-case';
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(name)) return 'snake_case';
  return 'other';
}

/** A single lowercase word satisfies camel, kebab and snake case alike. */
export function caseMatches(actual: NameCase, expected: NameCase): boolean {
  if (actual === expected) return true;
  if (actual === 'flat') return expected === 'camelCase' || expected === 'kebab-case' || expected === 'snake_case';
  return false;
}

export function classifyPath(p: string): FileKind | undefined {
  if (TEST_FILE_RE.test(p)) return 'test';
  if (STORY_FILE_RE.test(p)) return 'story';
  if (isStyleFile(p)) return 'style';
  if (CONFIG_FILE_RE.test(p)) return 'config';
  if (isDeclarationFile(p)) return 'types';
  if (!isScriptFile(p)) return undefined;
  const s = stem(p);
  if (/^use[A-Z0-9]/.test(s)) return 'hook';
  if (/^(types?|interfaces?|models?)$/i.test(s) || /\.types?$/.test(s)) return 'types';
  if (/^(constants?|consts?|config)$/i.test(s)) return 'constants';
  return undefined;
}

/** Classifies a file using its path and, for scripts, its top-level symbols. */
export function classifyFile(p: string, symbols?: SymbolRecord[]): FileKind {
  const byPath = classifyPath(p);
  if (byPath) return byPath;
  if (!isScriptFile(p)) return 'other';
  const exported = (symbols ?? []).filter((s) => s.exported);
  if (exported.some((s) => s.kind === 'component')) return 'component';
  if (exported.length && exported.every((s) => s.kind === 'hook')) return 'hook';
  if (exported.length && exported.every((s) => s.kind === 'type')) return 'types';
  const s = stem(p).toLowerCase();
  const dir = path.dirname(p).toLowerCase();
  if (/(service|api|client|repository|gateway)s?$/.test(s) || /(^|\/)(services?|api|clients?)(\/|$)/.test(dir)) return 'service';
  if (/(util|helper|lib)s?$/.test(s) || /(^|\/)(utils?|helpers?|lib)(\/|$)/.test(dir)) return 'util';
  return 'module';
}

/** Leading directory segments used to compare where files of a kind live. */
export function rootOf(p: string, depth: number): string {
  const dir = path.dirname(p);
  if (dir === '.') return '.';
  return dir.split('/').slice(0, depth).join('/');
}

export function isSourceKind(kind: FileKind): boolean {
  return kind === 'component' || kind === 'hook' || kind === 'service' || kind === 'util' || kind === 'module';
}
