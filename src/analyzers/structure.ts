import path from 'node:path/posix';
import { containsJsx, isHookName, isPascalCase, isScriptFile, returnsJsx, topLevelFunctions, ts, walk } from '../adapters/typescript/ast.js';
import { isStyleFile } from '../adapters/scss/parse.js';
import { caseMatches, classifyFile, classifyPath, nameCase, rootOf, stem } from '../context/classify.js';
import { dominant } from '../context/convention-detector.js';
import { makeMatcher } from '../context/repository-indexer.js';
import type { FileKind, NameCase } from '../context/types.js';
import type { FileUnderCheck, RawFinding, Rule, RuleContext } from '../core/types.js';
import { RULE_CATALOG } from '../rules/catalog.js';
import { fileFinding, nodeFinding, sourceOf } from './helpers.js';

function isNewLocation(file: FileUnderCheck): boolean {
  if (file.status === 'added' || file.status === 'copied') return true;
  return file.status === 'renamed' && !!file.oldPath && path.dirname(file.oldPath) !== path.dirname(file.path);
}

function headKind(file: FileUnderCheck, ctx: RuleContext): FileKind {
  return ctx.headModules[file.path]?.kind ?? classifyFile(file.path);
}

const KIND_LABEL: Record<FileKind, string> = {
  component: 'components',
  hook: 'hooks',
  test: 'tests',
  story: 'stories',
  style: 'stylesheets',
  types: 'type modules',
  constants: 'constant modules',
  service: 'services',
  util: 'utilities',
  config: 'config files',
  module: 'modules',
  other: 'files',
};

// ---------------------------------------------------------------------------------------------
// FS001: placement
// ---------------------------------------------------------------------------------------------

const INFERRED_PLACEMENT_KINDS = new Set<FileKind>(['component', 'hook', 'service', 'util', 'types', 'constants', 'style', 'story']);

const placement: Rule = {
  meta: RULE_CATALOG.FS001,
  checkFile(file, ctx) {
    if (file.isBaseline || !isNewLocation(file)) return [];
    const out: RawFinding[] = [];
    const { structure } = ctx.config;

    if (structure.forbidden.length && makeMatcher(structure.forbidden)(file.path)) {
      out.push(
        fileFinding(file.path, 'New file in a location the repository configuration forbids.', {
          evidence: [`structure.forbidden: ${structure.forbidden.join(', ')}`],
          confidence: 'high',
          advisory: false,
          key: 'forbidden',
        }),
      );
    }
    let configured = false;
    for (const rule of structure.placement) {
      if (!makeMatcher(rule.files)(file.path)) continue;
      configured = true;
      if (makeMatcher(rule.allowed)(file.path)) continue;
      out.push(
        fileFinding(file.path, rule.message ?? `File matches "${rule.files.join(', ')}" but is outside the allowed locations.`, {
          evidence: [`structure.placement allows: ${rule.allowed.join(', ')}`],
          suggestion: `Move the file under ${rule.allowed[0]}.`,
          confidence: 'high',
          advisory: false,
          key: `placement:${rule.files.join(',')}`,
        }),
      );
    }
    if (configured || out.length) return out;

    // Inferred placement: compare with where files of the same kind live in the base branch.
    const kind = headKind(file, ctx);
    if (!INFERRED_PLACEMENT_KINDS.has(kind)) return out;
    const hist = { ...(ctx.index.conventions.kindRoots[kind] ?? {}) };
    const root = rootOf(file.path, ctx.config.structure.rootDepth);
    if (ctx.mode === 'all-files' && hist[root]) hist[root]--;
    const total = Object.values(hist).reduce((s, n) => s + n, 0);
    const minSamples = Number(ctx.ruleOptions.minSamples ?? 5);
    if (total < minSamples || (hist[root] ?? 0) > 0) return out;
    const established = Object.entries(hist)
      .filter(([, n]) => n >= 2)
      .sort((a, b) => b[1] - a[1]);
    const coverage = established.reduce((s, [, n]) => s + n, 0) / total;
    if (!established.length || coverage < 0.8) return out;
    const top = established.slice(0, 3);
    out.push(
      fileFinding(file.path, `New ${kind} file in ${root}/, where the repository has no ${KIND_LABEL[kind]}.`, {
        evidence: top.map(([r, n]) => `${n} of ${total} ${KIND_LABEL[kind]} live under ${r}/`),
        suggestion: `Move it under ${top[0]![0]}/ unless this starts a new, intended location (then approve it in structure.placement).`,
        confidence: top[0]![1] / total >= 0.8 ? 'medium' : 'low',
        key: `inferred:${kind}`,
      }),
    );
    return out;
  },
};

// ---------------------------------------------------------------------------------------------
// FS007: naming
// ---------------------------------------------------------------------------------------------

const NAMING_KEY: Partial<Record<FileKind, 'componentFiles' | 'hookFiles' | 'styleFiles' | 'utilityFiles'>> = {
  component: 'componentFiles',
  hook: 'hookFiles',
  style: 'styleFiles',
  util: 'utilityFiles',
  service: 'utilityFiles',
  module: 'utilityFiles',
};

function callsHook(node: ts.Node): boolean {
  let found = false;
  walk(node, (n) => {
    if (found) return 'skip';
    if (n !== node && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n))) return 'skip';
    if (ts.isCallExpression(n)) {
      const callee = ts.isIdentifier(n.expression) ? n.expression.text : ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : '';
      if (isHookName(callee)) found = true;
    }
    return undefined;
  });
  return found;
}

function fileNameFinding(file: FileUnderCheck, ctx: RuleContext): RawFinding | undefined {
  if (!isNewLocation(file) && !(file.status === 'renamed')) return undefined;
  const kind = headKind(file, ctx);
  const key = NAMING_KEY[kind];
  if (!key) return undefined;
  const s = stem(file.path);
  // Entry points and framework route files are named by the framework, not the team.
  if (/^(index|main|App)$/.test(s) || /^\[.*\]$/.test(s) || /^\d+$/.test(s) || path.basename(file.path).startsWith('_')) return undefined;
  if (
    /^(page|layout|route|loading|error|not-found|template|default|head|global-error|middleware|instrumentation|sitemap|robots|manifest|opengraph-image|icon)$/.test(
      s,
    )
  )
    return undefined;
  if (/(^|\/)(pages|routes)\//.test(file.path) && kind === 'component') return undefined;
  const actual = nameCase(s);
  const configured = ctx.config.naming[key];
  if (configured === 'any') return undefined;
  let expected: NameCase | undefined;
  let advisory = false;
  let evidence: string[] = [];
  if (configured !== 'inferred') expected = configured;
  else {
    const hist = { ...(ctx.index.conventions.fileNameCase[kind] ?? {}) };
    if (ctx.mode === 'all-files' && hist[actual]) hist[actual] = hist[actual]! - 1;
    // 'flat' names fit several conventions and say nothing about which is used.
    const informative = Object.fromEntries(Object.entries(hist).filter(([k]) => k !== 'flat' && k !== 'other')) as Partial<Record<NameCase, number>>;
    const d = dominant(informative, 5, 0.8);
    if (!d) return undefined;
    expected = d.value;
    advisory = true;
    evidence = [`${d.count} of ${d.total} ${KIND_LABEL[kind]} in the base branch use ${d.value} file names`];
  }
  if (!expected || caseMatches(actual, expected)) return undefined;
  if (kind === 'hook' && /^use[A-Z]/.test(s) && expected === 'camelCase') return undefined;
  return fileFinding(file.path, `File name "${path.basename(file.path)}" is ${actual}; ${KIND_LABEL[kind]} use ${expected}.`, {
    evidence,
    advisory,
    confidence: advisory ? 'medium' : 'high',
    key: `filename:${kind}`,
  });
}

const naming: Rule = {
  meta: RULE_CATALOG.FS007,
  appliesTo: (p) => isScriptFile(p) || isStyleFile(p),
  checkFile(file, ctx) {
    const out: RawFinding[] = [];
    if (!file.isBaseline) {
      const f = fileNameFinding(file, ctx);
      if (f) out.push(f);
    }
    if (!isScriptFile(file.path) || classifyPath(file.path) === 'test') return out;
    const sf = sourceOf(file);
    for (const fn of topLevelFunctions(sf)) {
      const hasJsx = containsJsx(fn.node);
      const usesHooks = callsHook(fn.node);
      const nameNode = (fn.declaration as ts.FunctionDeclaration).name ?? fn.declaration;
      if (hasJsx && fn.exported && returnsJsx(fn.node) && !isPascalCase(fn.name) && !isHookName(fn.name) && !/^render[A-Z]/.test(fn.name)) {
        out.push(
          nodeFinding(file, nameNode, `Component "${fn.name}" should be PascalCase.`, {
            suggestion: `Rename it to ${fn.name[0]!.toUpperCase()}${fn.name.slice(1)}; React treats lowercase JSX tags as DOM elements.`,
            confidence: 'medium',
            keyPrefix: 'component-case:',
          }),
        );
      }
      if (usesHooks && !hasJsx && !isHookName(fn.name) && !isPascalCase(fn.name)) {
        out.push(
          nodeFinding(file, nameNode, `"${fn.name}" calls React hooks but is not named use…; hooks rules and tooling will not recognise it.`, {
            suggestion: `Rename it to use${fn.name[0]!.toUpperCase()}${fn.name.slice(1)}.`,
            confidence: 'high',
            keyPrefix: 'hook-name:',
          }),
        );
      }
      if (isHookName(fn.name) && !usesHooks && !hasJsx) {
        out.push(
          nodeFinding(file, nameNode, `"${fn.name}" is named like a hook but calls no hooks.`, {
            suggestion: 'Rename it to a plain function name, or it will be subject to the rules of hooks for no reason.',
            confidence: 'medium',
            keyPrefix: 'fake-hook:',
          }),
        );
      }
    }
    return out;
  },
};

export const structureRules: Rule[] = [placement, naming];
