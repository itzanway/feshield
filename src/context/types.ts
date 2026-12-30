import type { StructuralFingerprint } from '../adapters/typescript/ast.js';

export type FileKind = 'component' | 'hook' | 'test' | 'story' | 'style' | 'types' | 'constants' | 'service' | 'util' | 'config' | 'module' | 'other';

export type NameCase = 'PascalCase' | 'camelCase' | 'kebab-case' | 'snake_case' | 'flat' | 'other';

export type SymbolKind = 'component' | 'hook' | 'function' | 'class' | 'const' | 'type';

export interface SymbolRecord {
  name: string;
  kind: SymbolKind;
  line: number;
  exported: boolean;
  documented: boolean;
  props?: string[];
  jsxTags?: string[];
  params?: string[];
}

export interface FunctionRecord {
  name: string;
  line: number;
  endLine: number;
  exported: boolean;
  fp: StructuralFingerprint;
  /** Identifiers the function uses but does not declare (imports, globals, outer scope). */
  externals: string[];
}

export interface ImportRecord {
  specifier: string;
  /** Repository path the import resolves to, when it is a local module. */
  resolved?: string;
  /** npm package name for bare specifiers. */
  pkg?: string;
  names: string[];
  defaultName?: string;
  line: number;
  typeOnly: boolean;
  kind: 'import' | 'reexport' | 'require' | 'dynamic';
}

export interface ModuleRecord {
  path: string;
  kind: FileKind;
  symbols: SymbolRecord[];
  functions: FunctionRecord[];
  imports: ImportRecord[];
  /** Browser/runtime globals the module calls directly (fetch, localStorage, ...). */
  globalsUsed: string[];
  inlineStyleCount: number;
  parseError?: boolean;
}

export interface StyleRecord {
  path: string;
  variables: Array<{ name: string; value: string; line: number }>;
  customProperties: Array<{ name: string; value: string; line: number }>;
  selectors: string[];
  isTokenFile: boolean;
}

export interface PackageRecord {
  path: string;
  name?: string;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  optionalDependencies: Record<string, string>;
}

export interface TsPathConfig {
  /** Directory (repo-relative) that path mappings are relative to. */
  baseDir: string;
  baseUrl?: string;
  paths: Record<string, string[]>;
}

export interface Conventions {
  /** For each file kind, how many files live under each root directory. */
  kindRoots: Partial<Record<FileKind, Record<string, number>>>;
  /** For each file kind, how file names are cased. */
  fileNameCase: Partial<Record<FileKind, Partial<Record<NameCase, number>>>>;
  tests: {
    sourceFiles: number;
    testFiles: number;
    testedSourceFiles: number;
    colocated: number;
    dunderTests: number;
    separateRoot: number;
  };
  /** State-management libraries and the number of files importing each. */
  stateLibraries: Record<string, number>;
  /** HTTP clients and wrappable globals (fetch, localStorage) and the number of files using each directly. */
  wrappedUsage: Record<string, number>;
  /** Local modules that wrap an HTTP client or browser API and are imported by other modules. */
  wrappers: Array<{ path: string; wraps: string[]; importers: number }>;
  /** Shared components that stand in for an intrinsic element (Button for <button>). */
  uiComponents: Array<{ intrinsic: string; component: string; path: string; importers: number }>;
  inlineStyleFiles: number;
  componentFiles: number;
  /** Number of component files importing SCSS modules / plain SCSS / CSS-in-JS. */
  styleApproach: { scssModules: number; plainStyles: number; cssInJs: number };
}

export interface RepoIndex {
  schemaVersion: number;
  toolVersion: string;
  sha: string;
  files: string[];
  modules: Record<string, ModuleRecord>;
  styles: Record<string, StyleRecord>;
  packages: PackageRecord[];
  tsconfig: TsPathConfig[];
  conventions: Conventions;
  /** Reverse import graph: module path → modules importing it. */
  importers: Record<string, string[]>;
  /** npm package → number of modules importing it. */
  packageUsage: Record<string, number>;
  /** Files that were not indexed and why. */
  skipped: Array<{ file: string; reason: string }>;
}
