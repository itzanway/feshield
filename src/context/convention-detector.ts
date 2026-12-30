import path from 'node:path/posix';
import { classifyPath, isSourceKind, nameCase, rootOf, stem } from './classify.js';
import type { Conventions, FileKind, ModuleRecord, NameCase, RepoIndex, StyleRecord } from './types.js';

/** Libraries grouped by the concern they own; RG012 flags a second library for the same concern. */
export const STATE_LIBRARY_GROUPS: Record<string, string[]> = {
  'client state': [
    'redux',
    '@reduxjs/toolkit',
    'react-redux',
    'zustand',
    'jotai',
    'recoil',
    'mobx',
    'mobx-react',
    'mobx-react-lite',
    'mobx-state-tree',
    'valtio',
    'effector',
    'xstate',
    '@xstate/react',
    'easy-peasy',
    'unistore',
    'nanostores',
    '@preact/signals-react',
  ],
  'server state': ['@tanstack/react-query', 'react-query', 'swr', '@apollo/client', 'urql', '@urql/core', 'react-relay', 'rtk-query'],
};

/** Packages that belong to the same library family and should not count as competitors. */
export const LIBRARY_FAMILIES: string[][] = [
  ['redux', '@reduxjs/toolkit', 'react-redux'],
  ['mobx', 'mobx-react', 'mobx-react-lite', 'mobx-state-tree'],
  ['xstate', '@xstate/react'],
  ['@tanstack/react-query', 'react-query'],
  ['urql', '@urql/core'],
];

export function libraryFamily(pkg: string): string {
  return LIBRARY_FAMILIES.find((f) => f.includes(pkg))?.[0] ?? pkg;
}

/** Globals that repositories commonly wrap in a shared module (API client, storage helper). */
export const WRAPPABLE_GLOBALS = ['fetch', 'XMLHttpRequest', 'localStorage', 'sessionStorage', 'WebSocket', 'EventSource'];

export const HTTP_CLIENTS = ['axios', 'ky', 'got', 'node-fetch', 'superagent', 'ofetch', 'cross-fetch', 'isomorphic-fetch', 'redaxios', 'wretch', 'undici'];

/** Shared components that typically replace an intrinsic element. */
export const UI_COMPONENT_NAMES: Record<string, string[]> = {
  button: ['Button', 'IconButton'],
  input: ['Input', 'TextInput', 'TextField'],
  select: ['Select', 'Dropdown'],
  textarea: ['TextArea', 'Textarea'],
  a: ['Link', 'Anchor'],
  img: ['Image', 'Img', 'Picture'],
  table: ['Table', 'DataTable'],
  dialog: ['Modal', 'Dialog'],
  label: ['Label'],
};

const CSS_IN_JS = new Set(['styled-components', '@emotion/styled', '@emotion/react', '@stitches/react', '@vanilla-extract/css', 'goober']);

function bump<K extends string>(rec: Partial<Record<K, number>>, key: K, by = 1): void {
  rec[key] = (rec[key] ?? 0) + by;
}

/** Importers of a module, counting importers of barrel files that re-export it (two levels). */
export function effectiveImporters(index: Pick<RepoIndex, 'importers' | 'modules'>, modulePath: string): Set<string> {
  const result = new Set<string>();
  const visit = (p: string, depth: number) => {
    for (const importer of index.importers[p] ?? []) {
      const rec = index.modules[importer];
      const isBarrel = rec?.imports.some((i) => i.resolved === p && i.kind === 'reexport');
      if (isBarrel && depth < 2) visit(importer, depth + 1);
      else if (rec && rec.kind !== 'test' && rec.kind !== 'story') result.add(importer);
    }
  };
  visit(modulePath, 0);
  result.delete(modulePath);
  return result;
}

export function buildImporters(modules: Record<string, ModuleRecord>): Record<string, string[]> {
  const importers: Record<string, string[]> = {};
  for (const m of Object.values(modules)) {
    for (const i of m.imports) {
      if (!i.resolved || i.resolved === m.path) continue;
      (importers[i.resolved] ??= []).push(m.path);
    }
  }
  for (const k of Object.keys(importers)) importers[k] = [...new Set(importers[k])].sort();
  return importers;
}

export function detectConventions(
  files: string[],
  modules: Record<string, ModuleRecord>,
  styles: Record<string, StyleRecord>,
  importers: Record<string, string[]>,
  rootDepth: number,
): Conventions {
  const kindRoots: Conventions['kindRoots'] = {};
  const fileNameCase: Conventions['fileNameCase'] = {};
  const record = (p: string, kind: FileKind) => {
    bump((kindRoots[kind] ??= {}), rootOf(p, rootDepth));
    const s = stem(p);
    if (s !== 'index' && s !== 'main') bump((fileNameCase[kind] ??= {}) as Partial<Record<NameCase, number>>, nameCase(s));
  };
  for (const p of files) {
    const m = modules[p];
    if (m) record(p, m.kind);
    else if (styles[p]) record(p, 'style');
    else {
      const k = classifyPath(p);
      if (k) record(p, k);
    }
  }

  // Tests: which source modules have a test with the same stem, and where tests live.
  const testFiles = files.filter((p) => classifyPath(p) === 'test' && /\.[cm]?[jt]sx?$/.test(p));
  const testStems = new Map<string, string[]>();
  for (const t of testFiles) {
    const key = stem(t).toLowerCase();
    (testStems.get(key) ?? testStems.set(key, []).get(key)!).push(t);
  }
  const tests: Conventions['tests'] = { sourceFiles: 0, testFiles: testFiles.length, testedSourceFiles: 0, colocated: 0, dunderTests: 0, separateRoot: 0 };
  for (const m of Object.values(modules)) {
    if (!isSourceKind(m.kind)) continue;
    tests.sourceFiles++;
    const candidates = testStems.get(stem(m.path).toLowerCase());
    if (!candidates) continue;
    tests.testedSourceFiles++;
    const dir = path.dirname(m.path);
    if (candidates.some((t) => path.dirname(t) === dir)) tests.colocated++;
    else if (candidates.some((t) => path.dirname(t) === path.join(dir, '__tests__'))) tests.dunderTests++;
    else tests.separateRoot++;
  }

  const stateLibraries: Record<string, number> = {};
  const wrappedUsage: Record<string, number> = {};
  const wrappedByModule = new Map<string, string[]>();
  const stateAll = new Set(Object.values(STATE_LIBRARY_GROUPS).flat());
  const styleApproach = { scssModules: 0, plainStyles: 0, cssInJs: 0 };
  let inlineStyleFiles = 0;
  let componentFiles = 0;
  for (const m of Object.values(modules)) {
    if (m.kind === 'test' || m.kind === 'story') continue;
    const pkgs = new Set(m.imports.map((i) => i.pkg).filter((p): p is string => !!p));
    for (const p of pkgs) if (stateAll.has(p)) bump(stateLibraries, p);
    if (m.imports.some((i) => i.pkg === 'react' && i.names.includes('createContext'))) bump(stateLibraries, 'react-context');
    const wrapped = [...pkgs].filter((p) => HTTP_CLIENTS.includes(p));
    for (const g of m.globalsUsed) if (WRAPPABLE_GLOBALS.includes(g)) wrapped.push(g);
    for (const h of wrapped) bump(wrappedUsage, h);
    if (wrapped.length) wrappedByModule.set(m.path, wrapped);
    if (m.kind === 'component') {
      componentFiles++;
      if (m.inlineStyleCount > 0) inlineStyleFiles++;
      if (m.imports.some((i) => /\.module\.(s?css|sass)$/.test(i.specifier))) styleApproach.scssModules++;
      else if (m.imports.some((i) => /\.(s?css|sass)$/.test(i.specifier))) styleApproach.plainStyles++;
      if ([...pkgs].some((p) => CSS_IN_JS.has(p))) styleApproach.cssInJs++;
    }
  }

  const index = { importers, modules };
  const wrappers: Conventions['wrappers'] = [];
  for (const [p, wraps] of wrappedByModule) {
    const n = effectiveImporters(index, p).size;
    if (n >= 2) wrappers.push({ path: p, wraps, importers: n });
  }
  wrappers.sort((a, b) => b.importers - a.importers || a.path.localeCompare(b.path));

  const uiComponents: Conventions['uiComponents'] = [];
  for (const m of Object.values(modules)) {
    if (m.kind !== 'component') continue;
    for (const s of m.symbols) {
      if (s.kind !== 'component' || !s.exported) continue;
      for (const [intrinsic, names] of Object.entries(UI_COMPONENT_NAMES)) {
        if (!names.includes(s.name)) continue;
        // The shared component must itself render the element it stands in for.
        if (!s.jsxTags?.includes(intrinsic) && !s.jsxTags?.some((t) => !/^[a-z]/.test(t))) continue;
        const n = effectiveImporters(index, m.path).size;
        if (n >= 3) uiComponents.push({ intrinsic, component: s.name, path: m.path, importers: n });
      }
    }
  }
  uiComponents.sort((a, b) => b.importers - a.importers);

  return {
    kindRoots,
    fileNameCase,
    tests,
    stateLibraries,
    wrappedUsage,
    wrappers,
    uiComponents,
    inlineStyleFiles,
    componentFiles,
    styleApproach,
  };
}

/** Dominant value in a histogram when it has enough support; used for inferred conventions. */
export function dominant<K extends string>(
  hist: Partial<Record<K, number>> | undefined,
  minSamples = 5,
  minShare = 0.8,
): { value: K; count: number; total: number } | undefined {
  if (!hist) return undefined;
  const entries = Object.entries(hist) as Array<[K, number]>;
  const total = entries.reduce((s, [, n]) => s + n, 0);
  if (total < minSamples) return undefined;
  const [value, count] = entries.sort((a, b) => b[1] - a[1])[0]!;
  return count / total >= minShare ? { value, count, total } : undefined;
}
