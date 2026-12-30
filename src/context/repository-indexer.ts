import path from 'node:path/posix';
import picomatch from 'picomatch';
import { analyseModule } from '../adapters/typescript/module.js';
import { isScriptFile } from '../adapters/typescript/ast.js';
import { isStyleFile, parseStyles, summariseStyles } from '../adapters/scss/parse.js';
import { ignoreGlobs, type RepoGuardConfig } from '../core/config.js';
import { INDEX_SCHEMA_VERSION, VERSION } from '../version.js';
import { buildImporters, detectConventions } from './convention-detector.js';
import { createResolver, readTsPathConfig, type ImportResolver } from './resolver.js';
import type { ModuleRecord, PackageRecord, RepoIndex, StyleRecord, TsPathConfig } from './types.js';

export interface FileSource {
  /** Identifier of the snapshot (commit SHA or "WORKTREE"). */
  id: string;
  list(): Promise<Array<{ path: string; size: number }>>;
  read(paths: string[]): Promise<Map<string, string>>;
}

export function makeMatcher(globs: string[]): (p: string) => boolean {
  if (globs.length === 0) return () => false;
  return picomatch(globs, { dot: true });
}

export function isTokenFile(config: RepoGuardConfig, p: string): boolean {
  return makeMatcher(config.tokens.files)(p);
}

const TSCONFIG_RE = /(^|\/)(tsconfig|jsconfig)(\.[\w-]+)?\.json$/;

export interface IndexedSnapshot {
  index: RepoIndex;
  resolver: ImportResolver;
}

export async function buildIndex(source: FileSource, config: RepoGuardConfig, log: (m: string) => void = () => {}): Promise<IndexedSnapshot> {
  const started = Date.now();
  const ignored = makeMatcher(ignoreGlobs(config));
  const included = makeMatcher(config.analysis.include);
  const maxBytes = config.analysis.maxFileSizeKb * 1024;
  const skipped: RepoIndex['skipped'] = [];

  const listed = await source.list();
  const files: string[] = [];
  const toRead: string[] = [];
  for (const e of listed) {
    if (ignored(e.path) || !included(e.path)) continue;
    files.push(e.path);
    const wanted = isScriptFile(e.path) || isStyleFile(e.path) || path.basename(e.path) === 'package.json' || TSCONFIG_RE.test(e.path);
    if (!wanted) continue;
    if (e.size > maxBytes) {
      skipped.push({ file: e.path, reason: `larger than ${config.analysis.maxFileSizeKb} KB` });
      continue;
    }
    if (toRead.length >= config.analysis.maxFiles) {
      skipped.push({ file: e.path, reason: `index limit of ${config.analysis.maxFiles} files reached` });
      continue;
    }
    toRead.push(e.path);
  }
  const contents = await source.read(toRead);

  const tsconfig: TsPathConfig[] = [];
  for (const p of toRead.filter((f) => TSCONFIG_RE.test(f) && /(^|\/)(tsconfig|jsconfig)\.json$/.test(f))) {
    const cfg = readTsPathConfig(p, (f) => contents.get(f));
    if (cfg) tsconfig.push(cfg);
  }
  const fileSet = new Set(files);
  const resolver = createResolver(fileSet, tsconfig, config.architecture.aliases);

  const modules: Record<string, ModuleRecord> = {};
  const styles: Record<string, StyleRecord> = {};
  const packages: PackageRecord[] = [];
  const tokenFile = makeMatcher(config.tokens.files);
  for (const p of toRead) {
    const text = contents.get(p);
    if (text === undefined) {
      skipped.push({ file: p, reason: 'unreadable or binary' });
      continue;
    }
    try {
      if (isScriptFile(p)) modules[p] = analyseModule(p, text, resolver);
      else if (isStyleFile(p)) {
        const root = parseStyles(p, text);
        if (!root) {
          skipped.push({ file: p, reason: 'stylesheet could not be parsed' });
          continue;
        }
        const s = summariseStyles(root);
        styles[p] = {
          path: p,
          variables: s.variables,
          customProperties: s.customProperties,
          selectors: s.rules.map((r) => (r.context ? `${r.context} » ${r.selector}` : r.selector)),
          isTokenFile: tokenFile(p),
        };
      } else if (path.basename(p) === 'package.json') {
        const pkg = parsePackageJson(p, text);
        if (pkg) packages.push(pkg);
      }
    } catch (err) {
      skipped.push({ file: p, reason: `analysis failed: ${(err as Error).message}` });
    }
  }

  const importers = buildImporters(modules);
  const packageUsage: Record<string, number> = {};
  for (const m of Object.values(modules)) {
    for (const pkg of new Set(m.imports.map((i) => i.pkg).filter((x): x is string => !!x))) packageUsage[pkg] = (packageUsage[pkg] ?? 0) + 1;
  }
  const conventions = detectConventions(files, modules, styles, importers, config.structure.rootDepth);
  log(
    `indexed ${Object.keys(modules).length} modules and ${Object.keys(styles).length} stylesheets at ${source.id.slice(0, 12)} in ${Date.now() - started} ms`,
  );
  return {
    index: {
      schemaVersion: INDEX_SCHEMA_VERSION,
      toolVersion: VERSION,
      sha: source.id,
      files,
      modules,
      styles,
      packages,
      tsconfig,
      conventions,
      importers,
      packageUsage,
      skipped,
    },
    resolver,
  };
}

export function parsePackageJson(p: string, text: string): PackageRecord | undefined {
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    const deps = (k: string) => (json[k] && typeof json[k] === 'object' ? (json[k] as Record<string, string>) : {});
    return {
      path: p,
      name: typeof json.name === 'string' ? json.name : undefined,
      dependencies: deps('dependencies'),
      devDependencies: deps('devDependencies'),
      peerDependencies: deps('peerDependencies'),
      optionalDependencies: deps('optionalDependencies'),
    };
  } catch {
    return undefined;
  }
}

/** Resolver for a previously cached index (the file list and tsconfig paths are stored in it). */
export function resolverForIndex(index: RepoIndex, config: RepoGuardConfig): ImportResolver {
  return createResolver(new Set(index.files), index.tsconfig, config.architecture.aliases);
}
