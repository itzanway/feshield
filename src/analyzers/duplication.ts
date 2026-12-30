import { isScriptFile, jaccard, touches } from '../adapters/typescript/ast.js';
import { moduleFunctions } from '../adapters/typescript/module.js';
import { FRAMEWORK_EXPORTS, samePackage } from '../context/packages.js';
import type { FunctionRecord, RepoIndex } from '../context/types.js';
import type { RawFinding, Rule } from '../core/types.js';
import { RULE_CATALOG } from '../rules/catalog.js';
import { setJaccard } from './helpers.js';
import { isTestLike, location, sourceOf } from './helpers.js';

interface Located extends FunctionRecord {
  path: string;
}

interface FunctionTable {
  byHash: Map<string, Located[]>;
  all: Located[];
}

const tables = new WeakMap<RepoIndex, FunctionTable>();

function functionTable(index: RepoIndex, includeTests: boolean): FunctionTable {
  const cached = tables.get(index);
  if (cached) return cached;
  const table: FunctionTable = { byHash: new Map(), all: [] };
  for (const m of Object.values(index.modules)) {
    if (!includeTests && (m.kind === 'test' || m.kind === 'story')) continue;
    for (const f of m.functions) {
      const loc: Located = { ...f, path: m.path };
      table.all.push(loc);
      const list = table.byHash.get(f.fp.hash) ?? [];
      list.push(loc);
      table.byHash.set(f.fp.hash, list);
    }
  }
  tables.set(index, table);
  return table;
}

/** Same shape and mostly the same collaborators; otherwise it is a repeated pattern, not duplicated logic. */
function sameCollaborators(a: FunctionRecord, b: FunctionRecord): boolean {
  if (!a.externals.length && !b.externals.length) return true;
  return setJaccard(a.externals, b.externals) >= 0.6;
}

function nearest(fn: FunctionRecord, pool: Located[], threshold: number, minTokens: number): { match: Located; similarity: number } | undefined {
  if (fn.fp.tokenCount < minTokens) return undefined;
  let best: { match: Located; similarity: number } | undefined;
  for (const other of pool) {
    const ratio = other.fp.tokenCount / fn.fp.tokenCount;
    if (ratio < 0.75 || ratio > 1.33 || other.fp.tokenCount < minTokens || !sameCollaborators(fn, other)) continue;
    const sim = jaccard(fn.fp.shingles, other.fp.shingles);
    if (sim >= threshold && (!best || sim > best.similarity)) best = { match: other, similarity: sim };
  }
  return best;
}

const duplicateLogic: Rule = {
  meta: RULE_CATALOG.RG004,
  appliesTo: (p) => isScriptFile(p),
  checkFile(file, ctx) {
    const includeTests = Boolean(ctx.ruleOptions.includeTests ?? false);
    if (!includeTests && isTestLike(file.path)) return [];
    const threshold = Number(ctx.ruleOptions.similarity ?? 0.85);
    const minTokens = Number(ctx.ruleOptions.minTokens ?? 60);
    const table = functionTable(ctx.index, includeTests);
    const sf = sourceOf(file);
    const own = moduleFunctions(sf);
    const exclude = new Set([file.path, file.oldPath]);
    const comparable = (p: string) => !exclude.has(p) && samePackage(ctx.index, p, file.path) && !(ctx.mode === 'all-files' && p > file.path);
    const inThisChange = ctx.mode === 'all-files' ? '' : ' (both added in this change)';
    const out: RawFinding[] = [];
    const report = (fn: FunctionRecord, other: Located, similarity: number, where: string) => {
      const exact = similarity >= 1;
      out.push({
        file: file.path,
        line: fn.line,
        endLine: fn.endLine,
        message: `${fn.name} ${exact ? 'is structurally identical to' : `is ${Math.round(similarity * 100)}% similar to`} ${other.name} (${location(other.path, other.line)})${where}.`,
        evidence: [
          `${other.name} spans ${location(other.path, other.line)}-${other.endLine}${other.exported ? ' and is exported' : ''}; ${fn.fp.tokenCount} vs ${other.fp.tokenCount} normalised tokens`,
        ],
        suggestion: other.exported
          ? `Import and reuse ${other.name} instead of duplicating it.`
          : `Extract the shared logic into one function and call it from both places.`,
        confidence: exact ? 'high' : similarity >= 0.92 ? 'medium' : 'low',
        scope: 'line',
        key: `dup:${fn.name}:${other.path}#${other.name}`,
      });
    };

    for (const fn of own) {
      if (!touches(file.changed.addedLines, fn.line, fn.endLine)) continue;
      if (FRAMEWORK_EXPORTS.has(fn.name)) continue;
      // 1. Against the base branch: other files in the same workspace package.
      const exact = (table.byHash.get(fn.fp.hash) ?? []).filter((f) => comparable(f.path) && f.name !== '<anonymous>' && sameCollaborators(fn, f));
      if (exact.length) {
        report(fn, exact[0]!, 1, exact.length > 1 ? ` and ${exact.length - 1} other place(s)` : '');
        continue;
      }
      const pool = table.all.filter((f) => comparable(f.path) && f.name !== '<anonymous>');
      const near = nearest(fn, pool, threshold, minTokens);
      if (near) {
        report(fn, near.match, near.similarity, '');
        continue;
      }
      // 2. Within the file, and against other files of this change (reported once, on the later one).
      if (file.isBaseline || fn.name === '<anonymous>') continue;
      const peers: Located[] = [];
      for (const other of own) if (other !== fn && other.line < fn.line && other.name !== '<anonymous>') peers.push({ ...other, path: file.path });
      for (const [p, rec] of Object.entries(ctx.headModules)) {
        if (p >= file.path || (!includeTests && isTestLike(p)) || !samePackage(ctx.index, p, file.path)) continue;
        for (const f of rec.functions) peers.push({ ...f, path: p });
      }
      const peerExact = peers.find((p) => p.fp.hash === fn.fp.hash && sameCollaborators(fn, p));
      if (peerExact) report(fn, peerExact, 1, peerExact.path === file.path ? ' in the same file' : inThisChange);
      else {
        const peerNear = nearest(
          fn,
          peers.filter((p) => p.name !== '<anonymous>'),
          threshold,
          minTokens,
        );
        if (peerNear) report(fn, peerNear.match, peerNear.similarity, peerNear.match.path === file.path ? ' in the same file' : inThisChange);
      }
    }
    return out;
  },
};

export const duplicationRules: Rule[] = [duplicateLogic];
