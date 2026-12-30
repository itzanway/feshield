import { isScriptFile, packageName, ts, walk } from '../adapters/typescript/ast.js';
import { WRAPPABLE_GLOBALS } from '../context/convention-detector.js';
import { makeMatcher } from '../context/repository-indexer.js';
import { samePackage } from '../context/packages.js';
import type { ImportRecord } from '../context/types.js';
import type { FileUnderCheck, RawFinding, Rule, RuleContext } from '../core/types.js';
import { RULE_CATALOG } from '../rules/catalog.js';
import { analyseModule } from '../adapters/typescript/module.js';
import { lineText, sourceOf } from './helpers.js';

function importsOf(file: FileUnderCheck, ctx: RuleContext): ImportRecord[] {
  if (!file.isBaseline && ctx.headModules[file.path]) return ctx.headModules[file.path]!.imports;
  return analyseModule(file.path, file.content, { resolve: (from, spec) => ctx.resolveHead(from, spec) }).imports;
}

// ---------------------------------------------------------------------------------------------
// RG005: layers, forbidden imports, new cycles
// ---------------------------------------------------------------------------------------------

function layerOf(ctx: RuleContext, p: string): string | undefined {
  return ctx.config.architecture.layers.find((l) => makeMatcher(l.files)(p))?.name;
}

/** Shortest import path from `from` back to `to` using head-side edges; undefined if none. */
function findCycle(ctx: RuleContext, from: string, to: string): string[] | undefined {
  const deleted = new Set(ctx.change.files.filter((f) => f.status === 'deleted' || f.status === 'renamed').map((f) => f.oldPath ?? f.path));
  const edges = (p: string): string[] => {
    const rec = ctx.headModules[p] ?? (deleted.has(p) ? undefined : ctx.index.modules[p]);
    return (rec?.imports ?? []).filter((i) => i.resolved && !i.typeOnly && i.kind !== 'dynamic').map((i) => i.resolved!);
  };
  const parent = new Map<string, string>([[from, '']]);
  const queue = [from];
  let visited = 0;
  while (queue.length && visited++ < 5000) {
    const cur = queue.shift()!;
    for (const next of edges(cur)) {
      if (parent.has(next)) continue;
      parent.set(next, cur);
      if (next === to) {
        const pathOut = [to];
        for (let p = cur; p; p = parent.get(p)!) pathOut.unshift(p);
        return pathOut;
      }
      queue.push(next);
    }
  }
  return undefined;
}

const layers: Rule = {
  meta: RULE_CATALOG.RG005,
  appliesTo: (p) => isScriptFile(p),
  checkFile(file, ctx) {
    const { layers: layerDefs, forbiddenImports } = ctx.config.architecture;
    const imports = importsOf(file, ctx).filter((i) => file.changed.addedLines.has(i.line));
    if (!imports.length) return [];
    const out: RawFinding[] = [];
    const myLayer = layerOf(ctx, file.path);
    const layerDef = layerDefs.find((l) => l.name === myLayer);
    const detectCycles = Boolean(ctx.ruleOptions.cycles ?? true);
    for (const imp of imports) {
      const base = { file: file.path, line: imp.line, scope: 'line' as const };
      for (const rule of forbiddenImports) {
        if (!makeMatcher(rule.from)(file.path)) continue;
        const target = makeMatcher(rule.import);
        if (target(imp.specifier) || (imp.resolved && target(imp.resolved)) || (imp.pkg && target(imp.pkg))) {
          out.push({
            ...base,
            message: rule.message ?? `Import of "${imp.specifier}" is forbidden here.`,
            evidence: [`architecture.forbidden-imports: from ${rule.from.join(', ')} may not import ${rule.import.join(', ')}`],
            confidence: 'high',
            key: `forbidden:${imp.specifier}`,
          });
        }
      }
      if (layerDef && imp.resolved && !imp.typeOnly) {
        const targetLayer = layerOf(ctx, imp.resolved);
        if (targetLayer && targetLayer !== myLayer && !layerDef.mayImport.includes(targetLayer)) {
          out.push({
            ...base,
            message: `Layer "${myLayer}" imports from layer "${targetLayer}" (${imp.resolved}).`,
            evidence: [`layer "${myLayer}" may import: ${layerDef.mayImport.length ? layerDef.mayImport.join(', ') : 'no other layers'}`],
            suggestion: `Move the shared code into a layer "${myLayer}" may depend on, or invert the dependency.`,
            confidence: 'high',
            key: `layer:${imp.specifier}`,
          });
        }
      }
      if (detectCycles && imp.resolved && !imp.typeOnly && imp.kind !== 'dynamic' && !file.isBaseline) {
        const cycle = findCycle(ctx, imp.resolved, file.path);
        if (cycle) {
          out.push({
            ...base,
            message: `Import of ${imp.specifier} creates a circular dependency.`,
            evidence: [[file.path, ...cycle].join(' → ')],
            suggestion: 'Move the shared part into a module both sides can import, or use a type-only import if only types are needed.',
            confidence: 'high',
            severity: 'warning',
            key: `cycle:${imp.specifier}`,
          });
        }
      }
    }
    return out;
  },
};

// ---------------------------------------------------------------------------------------------
// RG021: bypassing shared modules
// ---------------------------------------------------------------------------------------------

interface Usage {
  what: string;
  line: number;
}

function directUsages(file: FileUnderCheck, ctx: RuleContext): Usage[] {
  const usages: Usage[] = [];
  for (const i of importsOf(file, ctx)) {
    const pkg = i.pkg ?? packageName(i.specifier);
    if (pkg && !i.typeOnly) usages.push({ what: pkg, line: i.line });
  }
  const sf = sourceOf(file);
  walk(sf, (n) => {
    if (!ts.isCallExpression(n) && !ts.isNewExpression(n) && !ts.isPropertyAccessExpression(n)) return;
    let name: string | undefined;
    if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && ts.isIdentifier(n.expression)) name = n.expression.text;
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression)) {
      if (/^(window|globalThis|self)$/.test(n.expression.text)) name = n.name.text;
      else if (n.expression.text === 'localStorage' || n.expression.text === 'sessionStorage') name = n.expression.text;
    }
    if (name && WRAPPABLE_GLOBALS.includes(name)) usages.push({ what: name, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 });
  });
  const seen = new Set<string>();
  return usages.filter((u) => (seen.has(`${u.what}:${u.line}`) ? false : (seen.add(`${u.what}:${u.line}`), true)));
}

const bypass: Rule = {
  meta: RULE_CATALOG.RG021,
  appliesTo: (p) => isScriptFile(p),
  checkFile(file, ctx) {
    const usages = directUsages(file, ctx).filter((u) => file.changed.addedLines.has(u.line));
    if (!usages.length) return [];
    const kind = ctx.headModules[file.path]?.kind;
    if (kind === 'test' || kind === 'story' || kind === 'config') return [];
    const out: RawFinding[] = [];
    const reported = new Set<string>();
    for (const u of usages) {
      if (reported.has(u.what)) continue;
      // Configured shared modules are authoritative and not advisory.
      const configured = ctx.config.sharedModules.find((s) => s.replaces.includes(u.what));
      if (configured) {
        if (configured.module === file.path || makeMatcher(configured.allowIn)(file.path)) continue;
        reported.add(u.what);
        out.push({
          file: file.path,
          line: u.line,
          scope: 'line',
          message: `Direct use of ${u.what}; this repository routes it through ${configured.name}.`,
          evidence: [`shared-modules: ${configured.name} (${configured.module}) replaces ${configured.replaces.join(', ')}`],
          suggestion: `Use ${configured.module} instead.`,
          confidence: 'high',
          advisory: false,
          key: `bypass:${u.what}`,
        });
        continue;
      }
      // Inferred: a widely imported local wrapper exists and direct use is rare in the base branch.
      const wrapper = ctx.index.conventions.wrappers.find((w) => w.wraps.includes(u.what) && w.path !== file.path && samePackage(ctx.index, w.path, file.path));
      if (!wrapper || ctx.index.conventions.wrappers.some((w) => w.path === file.path)) continue;
      const minImporters = Number(ctx.ruleOptions.minImporters ?? 3);
      const direct = ctx.index.conventions.wrappedUsage[u.what] ?? 0;
      if (wrapper.importers < minImporters || direct > Math.max(2, wrapper.importers * 0.25)) continue;
      reported.add(u.what);
      out.push({
        file: file.path,
        line: u.line,
        scope: 'line',
        message: `Direct use of ${u.what} bypasses the shared wrapper ${wrapper.path}.`,
        evidence: [
          `${wrapper.path} wraps ${wrapper.wraps.join(', ')} and is imported by ${wrapper.importers} modules`,
          `${direct === 0 ? 'no module' : direct === 1 ? 'only 1 module' : `only ${direct} modules`} in the base branch ${direct === 1 ? 'uses' : 'use'} ${u.what} directly`,
        ],
        suggestion: `Use the existing helpers in ${wrapper.path} (shared configuration, auth and error handling live there).`,
        confidence: wrapper.importers >= 8 ? 'medium' : 'low',
        key: `bypass:${u.what}:${lineText(file.content, u.line).trim().slice(0, 80)}`,
      });
    }
    return out;
  },
};

export const architectureRules: Rule[] = [layers, bypass];
