import path from 'node:path/posix';
import { ts } from '../adapters/typescript/ast.js';
import type { TsPathConfig } from './types.js';

const EXTENSIONS = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '.cjs', '.scss', '.sass', '.css', '.json'];
const INDEX_FILES = ['index.ts', 'index.tsx', 'index.js', 'index.jsx', 'index.mjs'];

export interface ImportResolver {
  resolve(fromFile: string, specifier: string): string | undefined;
}

/** Reads `compilerOptions.baseUrl/paths` from a tsconfig/jsconfig, following local `extends`. */
export function readTsPathConfig(configPath: string, read: (p: string) => string | undefined, depth = 0): TsPathConfig | undefined {
  const text = read(configPath);
  if (text === undefined || depth > 4) return undefined;
  const parsed = ts.parseConfigFileTextToJson(configPath, text);
  if (parsed.error || !parsed.config) return undefined;
  const dir = path.dirname(configPath);
  let inherited: TsPathConfig | undefined;
  const ext = parsed.config.extends;
  if (typeof ext === 'string' && ext.startsWith('.')) {
    const target = path.normalize(path.join(dir, ext.endsWith('.json') ? ext : `${ext}.json`));
    inherited = readTsPathConfig(target, read, depth + 1);
  }
  const opts = parsed.config.compilerOptions ?? {};
  const paths = opts.paths as Record<string, string[]> | undefined;
  const baseUrl = opts.baseUrl as string | undefined;
  if (!paths && baseUrl === undefined) return inherited ? { ...inherited } : undefined;
  return {
    baseDir: paths || baseUrl !== undefined ? dir : inherited!.baseDir,
    baseUrl: baseUrl ?? inherited?.baseUrl,
    paths: paths ?? inherited?.paths ?? {},
  };
}

export function createResolver(files: Iterable<string>, tsconfigs: TsPathConfig[], aliases: Record<string, string>): ImportResolver {
  const fileSet = files instanceof Set ? (files as Set<string>) : new Set(files);
  // Nearest tsconfig wins: sort deepest first.
  const configs = [...tsconfigs].sort((a, b) => b.baseDir.length - a.baseDir.length);
  const cache = new Map<string, string | undefined>();

  const tryFile = (candidate: string): string | undefined => {
    const c = path.normalize(candidate).replace(/^\.\//, '');
    if (c.startsWith('..')) return undefined;
    if (fileSet.has(c)) return c;
    // ESM-style specifiers that name the compiled extension (./foo.js → ./foo.ts)
    const swapped = c.replace(/\.(m|c)?js$/, '');
    if (swapped !== c) {
      for (const ext of ['.ts', '.tsx', '.mts', '.cts']) if (fileSet.has(swapped + ext)) return swapped + ext;
    }
    for (const ext of EXTENSIONS) if (fileSet.has(c + ext)) return c + ext;
    // SCSS partials: @use 'button' → _button.scss
    const partial = path.join(path.dirname(c), `_${path.basename(c)}`);
    for (const ext of ['.scss', '.sass']) if (fileSet.has(partial + ext)) return partial + ext;
    for (const idx of INDEX_FILES) if (fileSet.has(path.join(c, idx))) return path.join(c, idx);
    return undefined;
  };

  const resolveUncached = (fromFile: string, spec: string): string | undefined => {
    if (spec.startsWith('.')) return tryFile(path.join(path.dirname(fromFile), spec));
    if (spec.startsWith('/')) return tryFile(spec.slice(1));
    for (const [prefix, target] of Object.entries(aliases)) {
      if (spec === prefix.replace(/\/$/, '') || spec.startsWith(prefix)) {
        const hit = tryFile(path.join(target, spec.slice(prefix.length)));
        if (hit) return hit;
      }
    }
    for (const cfg of configs) {
      if (cfg.baseDir !== '.' && !fromFile.startsWith(cfg.baseDir + '/')) continue;
      const root = path.join(cfg.baseDir, cfg.baseUrl ?? '.');
      for (const [pattern, targets] of Object.entries(cfg.paths)) {
        const star = pattern.indexOf('*');
        let captured: string | undefined;
        if (star < 0) captured = spec === pattern ? '' : undefined;
        else {
          const pre = pattern.slice(0, star);
          const post = pattern.slice(star + 1);
          if (spec.startsWith(pre) && spec.endsWith(post) && spec.length >= pre.length + post.length) {
            captured = spec.slice(pre.length, spec.length - post.length);
          }
        }
        if (captured === undefined) continue;
        for (const t of targets) {
          const hit = tryFile(path.join(root, t.replace('*', captured)));
          if (hit) return hit;
        }
      }
      if (cfg.baseUrl !== undefined) {
        const hit = tryFile(path.join(root, spec));
        if (hit) return hit;
      }
    }
    return undefined;
  };

  return {
    resolve(fromFile, spec) {
      const key = `${path.dirname(fromFile)}\0${spec}`;
      if (cache.has(key)) return cache.get(key);
      const r = resolveUncached(fromFile, spec);
      cache.set(key, r);
      return r;
    },
  };
}
