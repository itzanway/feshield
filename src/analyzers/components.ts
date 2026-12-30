import path from 'node:path/posix';
import {
  componentProps,
  externalNames,
  fingerprint,
  getJsxAttribute,
  hasSpreadAttribute,
  isFunctionLike,
  isIntrinsicTag,
  jsxTagName,
  jsxTagsIn,
  normalisedTokens,
  parse,
  startLine,
  endLine,
  topLevelFunctions,
  touches,
  ts,
  walk,
  isScriptFile,
} from '../adapters/typescript/ast.js';
import { moduleSymbols } from '../adapters/typescript/module.js';
import { FRAMEWORK_EXPORTS, samePackage } from '../context/packages.js';
import type { FileUnderCheck, RawFinding, Rule, RuleContext } from '../core/types.js';
import { RULE_CATALOG } from '../rules/catalog.js';
import { retrieveSimilar } from '../semantic/retrieval.js';
import { confidenceFromScore, isJsxFile, isTestLike, location, nodeFinding, sourceOf } from './helpers.js';

/** Names of top-level symbols that already existed in the base version of this file. */
function baseSymbolNames(file: FileUnderCheck): Set<string> {
  const base = file.changed.baseContent;
  if (!base || file.isBaseline) return new Set();
  const sf = parse(file.oldPath ?? file.path, base);
  return new Set(moduleSymbols(sf).map((s) => s.name));
}

function importedLocalPaths(file: FileUnderCheck, ctx: RuleContext): Set<string> {
  const rec = ctx.headModules[file.path];
  return new Set((rec?.imports ?? []).map((i) => i.resolved).filter((p): p is string => !!p));
}

// ---------------------------------------------------------------------------------------------
// FS002: existing component / hook / utility not reused
// ---------------------------------------------------------------------------------------------

const reuse: Rule = {
  meta: RULE_CATALOG.FS002,
  appliesTo: (p) => isScriptFile(p) && !isTestLike(p),
  checkFile(file, ctx) {
    if (file.isBaseline) return [];
    const sf = sourceOf(file);
    const existing = baseSymbolNames(file);
    const imported = importedLocalPaths(file, ctx);
    const symbols = moduleSymbols(sf);
    const minScore = Number(ctx.ruleOptions.minScore ?? 0.5);
    const out: RawFinding[] = [];
    for (const fn of topLevelFunctions(sf)) {
      if (existing.has(fn.name) || FRAMEWORK_EXPORTS.has(fn.name)) continue;
      const sym = symbols.find((s) => s.name === fn.name);
      if (!sym || (sym.kind !== 'component' && sym.kind !== 'hook' && !(sym.kind === 'function' && fn.exported))) continue;
      if (!touches(file.changed.addedLines, startLine(fn.declaration, sf), endLine(fn.declaration, sf))) continue;
      const tokens = fn.node.body ? normalisedTokens(fn.node.body, sf) : [];
      const candidates = retrieveSimilar(ctx.index, {
        name: fn.name,
        kind: sym.kind,
        props: sym.kind === 'component' ? componentProps(fn.node, sf) : undefined,
        jsxTags: sym.kind === 'component' ? jsxTagsIn(fn.node) : undefined,
        fp: tokens.length >= 20 ? fingerprint(tokens) : undefined,
        externals: externalNames(fn.node),
        exclude: [file.path, file.oldPath ?? ''],
        importedPaths: imported,
        accept: (p) => samePackage(ctx.index, p, file.path),
      }).filter((c) => c.score >= minScore);
      if (ctx.mode === 'all-files') {
        // Report each pair once, on the later path.
        candidates.splice(0, candidates.length, ...candidates.filter((c) => c.path < file.path));
      }
      const best = candidates[0];
      if (!best) continue;
      const nameNode = (fn.declaration as ts.FunctionDeclaration).name ?? fn.declaration;
      const what = sym.kind === 'component' ? 'component' : sym.kind === 'hook' ? 'hook' : 'function';
      out.push(
        nodeFinding(
          file,
          nameNode,
          `${ctx.mode === 'all-files' ? `${what[0]!.toUpperCase()}${what.slice(1)}` : `New ${what}`} ${fn.name} may duplicate existing ${best.name} (${location(best.path, best.line)}).`,
          {
            evidence: candidates.map(
              (c) => `${c.name} in ${location(c.path, c.line)}: ${c.reasons.join('; ')}; imported by ${c.importers} module${c.importers === 1 ? '' : 's'}`,
            ),
            suggestion: `Check whether ${best.name} supports this use case (or can be extended) before adding a parallel ${what}.`,
            confidence: confidenceFromScore(best.score),
            key: `reuse:${fn.name}:${best.path}#${best.name}`,
          },
        ),
      );
    }
    return out;
  },
};

// ---------------------------------------------------------------------------------------------
// FS022: wrappers that add nothing
// ---------------------------------------------------------------------------------------------

function singleReturnedExpression(fn: ts.SignatureDeclaration & { body?: ts.ConciseBody }): ts.Expression | undefined {
  const body = fn.body;
  if (!body) return undefined;
  if (!ts.isBlock(body)) return body;
  if (body.statements.length !== 1) return undefined;
  const st = body.statements[0]!;
  return ts.isReturnStatement(st) ? st.expression : undefined;
}

function unwrapParens(e: ts.Expression | undefined): ts.Expression | undefined {
  let x = e;
  while (x && ts.isParenthesizedExpression(x)) x = x.expression;
  return x;
}

const needlessAbstraction: Rule = {
  meta: RULE_CATALOG.FS022,
  appliesTo: (p) => isScriptFile(p) && !isTestLike(p),
  checkFile(file) {
    if (file.isBaseline) return [];
    const sf = sourceOf(file);
    const existing = baseSymbolNames(file);
    const out: RawFinding[] = [];
    for (const fn of topLevelFunctions(sf)) {
      if (existing.has(fn.name)) continue;
      if (!touches(file.changed.addedLines, startLine(fn.declaration, sf), endLine(fn.declaration, sf))) continue;
      const expr = unwrapParens(singleReturnedExpression(fn.node));
      if (!expr) continue;
      const nameNode = (fn.declaration as ts.FunctionDeclaration).name ?? fn.declaration;
      // <Other {...props} /> or <Other {...props}>{children}</Other> with at most one fixed prop
      const el = ts.isJsxSelfClosingElement(expr) ? expr : ts.isJsxElement(expr) ? expr.openingElement : undefined;
      if (el) {
        const tag = jsxTagName(el);
        const attrs = el.attributes.properties;
        const spreads = attrs.filter(ts.isJsxSpreadAttribute);
        const fixed = attrs.length - spreads.length;
        const children = ts.isJsxElement(expr) ? expr.children.filter((c) => !(ts.isJsxText(c) && c.containsOnlyTriviaWhiteSpaces)) : [];
        const forwardsChildren =
          children.length === 0 || (children.length === 1 && ts.isJsxExpression(children[0]!) && /children$/.test(children[0]!.expression?.getText(sf) ?? ''));
        if (!isIntrinsicTag(tag) && spreads.length === 1 && fixed <= 1 && forwardsChildren) {
          out.push(
            nodeFinding(file, nameNode, `${fn.name} only forwards its props to ${tag}${fixed ? ' with one fixed prop' : ''}.`, {
              suggestion: `Use ${tag} directly${fixed ? ' (pass the prop at the call site or add a variant to it)' : ''} instead of adding a pass-through component.`,
              confidence: fixed ? 'low' : 'medium',
              keyPrefix: 'wrapper:',
            }),
          );
        }
        continue;
      }
      // A function whose only statement calls another function with exactly its own parameters.
      if (ts.isCallExpression(expr) && !fn.node.parameters.some((p) => !ts.isIdentifier(p.name))) {
        const params = fn.node.parameters.map((p) => p.name.getText(sf));
        const args = expr.arguments.map((a) => a.getText(sf));
        const callee = expr.expression.getText(sf);
        const isMethodOnParam = params.some((p) => callee.startsWith(`${p}.`));
        // Naming a regex or literal method call (isHook = (s) => /^use/.test(s)) documents intent.
        const onLiteral =
          ts.isPropertyAccessExpression(expr.expression) &&
          (ts.isRegularExpressionLiteral(expr.expression.expression) ||
            ts.isStringLiteral(expr.expression.expression) ||
            ts.isArrayLiteralExpression(expr.expression.expression));
        if (
          params.length > 0 &&
          args.join(',') === params.join(',') &&
          !isMethodOnParam &&
          !onLiteral &&
          !/^(await|new)\b/.test(callee) &&
          !isFunctionLike(expr.expression)
        ) {
          out.push(
            nodeFinding(file, nameNode, `${fn.name} only forwards its arguments to ${callee}().`, {
              suggestion: `Call ${callee}() directly, or document what the indirection is for.`,
              confidence: 'low',
              keyPrefix: 'forwarder:',
            }),
          );
        }
      }
    }
    return out;
  },
};

// ---------------------------------------------------------------------------------------------
// FS024: accessibility and UI consistency
// ---------------------------------------------------------------------------------------------

const NON_INTERACTIVE = new Set([
  'div',
  'span',
  'li',
  'p',
  'section',
  'article',
  'td',
  'tr',
  'img',
  'header',
  'footer',
  'main',
  'aside',
  'nav',
  'ul',
  'ol',
  'label',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);

function attrLiteral(el: ts.JsxOpeningLikeElement, name: string): string | undefined {
  const a = getJsxAttribute(el, name);
  if (!a?.initializer) return a ? '' : undefined;
  if (ts.isStringLiteral(a.initializer)) return a.initializer.text;
  if (ts.isJsxExpression(a.initializer) && a.initializer.expression) {
    const e = a.initializer.expression;
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
    if (ts.isNumericLiteral(e)) return e.text;
    if (ts.isPrefixUnaryExpression(e) && ts.isNumericLiteral(e.operand)) return `-${e.operand.text}`;
  }
  return undefined; // dynamic
}

function hasAttr(el: ts.JsxOpeningLikeElement, ...names: string[]): boolean {
  return names.some((n) => !!getJsxAttribute(el, n));
}

function hasAccessibleText(el: ts.JsxElement): boolean {
  for (const c of el.children) {
    if (ts.isJsxText(c) && c.text.trim()) return true;
    if (ts.isJsxExpression(c) && c.expression) return true; // dynamic text
    if (ts.isJsxElement(c)) {
      const tag = jsxTagName(c.openingElement);
      if (!/^(svg|Icon|img)$/i.test(tag) && !/Icon$/.test(tag)) return true;
      if (hasAttr(c.openingElement, 'aria-label', 'title', 'alt')) return true;
    }
    if (ts.isJsxSelfClosingElement(c)) {
      const tag = jsxTagName(c);
      if (hasAttr(c, 'aria-label', 'title', 'alt')) return true;
      if (!/^(svg|img)$/i.test(tag) && !/Icon$/.test(tag)) return true; // a component may render text
    }
  }
  return false;
}

function insideLabel(node: ts.Node): boolean {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isJsxElement(p) && /^(label|Label|FormLabel|FormField|Field)$/.test(jsxTagName(p.openingElement))) return true;
    if (isFunctionLike(p)) return false;
  }
  return false;
}

interface UiMapping {
  component: string;
  path: string;
  importers?: number;
  configured: boolean;
}

function uiMappings(ctx: RuleContext): Map<string, UiMapping> {
  const map = new Map<string, UiMapping>();
  for (const [intrinsic, p] of Object.entries(ctx.config.uiComponents)) {
    map.set(intrinsic, {
      component: path
        .basename(p)
        .replace(/\.[^.]+$/, '')
        .replace(/^index$/, path.basename(path.dirname(p))),
      path: p,
      configured: true,
    });
  }
  const minImporters = Number(ctx.ruleOptions.minComponentImporters ?? 5);
  for (const u of ctx.index.conventions.uiComponents) {
    if (map.has(u.intrinsic) || u.importers < minImporters) continue;
    map.set(u.intrinsic, { component: u.component, path: u.path, importers: u.importers, configured: false });
  }
  return map;
}

const accessibility: Rule = {
  meta: RULE_CATALOG.FS024,
  appliesTo: (p) => isScriptFile(p) && isJsxFile(p),
  checkFile(file, ctx) {
    const sf = sourceOf(file);
    const out: RawFinding[] = [];
    const ui = uiMappings(ctx);
    const testLike = isTestLike(file.path);
    const ownExports = new Set(ctx.headModules[file.path]?.symbols.filter((s) => s.exported).map((s) => s.name) ?? []);
    const ownDir = path.dirname(file.path);
    walk(sf, (n) => {
      if (!ts.isJsxOpeningElement(n) && !ts.isJsxSelfClosingElement(n)) return;
      const tag = jsxTagName(n);
      if (!isIntrinsicTag(tag)) return;
      const spread = hasSpreadAttribute(n);
      if (tag === 'img' && !spread && !hasAttr(n, 'alt', 'aria-label', 'aria-labelledby', 'role')) {
        out.push(
          nodeFinding(file, n, '<img> without alt text.', {
            suggestion: 'Add alt="" for decorative images or a description for meaningful ones.',
            confidence: 'high',
            keyPrefix: 'img-alt:',
          }),
        );
      }
      if (NON_INTERACTIVE.has(tag) && hasAttr(n, 'onClick') && !hasAttr(n, 'role')) {
        const keyboard = hasAttr(n, 'onKeyDown', 'onKeyUp', 'onKeyPress');
        out.push(
          nodeFinding(
            file,
            n,
            `Click handler on <${tag}> without a role${keyboard ? '' : ' or keyboard handler'}; it is not reachable by keyboard or assistive technology.`,
            {
              suggestion: 'Use a <button> (or the shared Button component), or add role, tabIndex and a key handler.',
              confidence: spread ? 'low' : 'high',
              keyPrefix: 'click-a11y:',
            },
          ),
        );
      }
      if (tag === 'a') {
        const href = attrLiteral(n, 'href');
        if (!spread && (href === undefined ? !hasAttr(n, 'href') : href === '' || href === '#' || /^javascript:/i.test(href)) && hasAttr(n, 'onClick')) {
          out.push(
            nodeFinding(file, n, '<a> used as a button (no real href).', {
              suggestion: 'Use a <button> for actions; keep <a> for navigation.',
              confidence: 'high',
              keyPrefix: 'anchor-button:',
            }),
          );
        }
      }
      const tabIndex = attrLiteral(n, 'tabIndex');
      if (tabIndex && Number(tabIndex) > 0) {
        out.push(
          nodeFinding(file, n, `tabIndex={${tabIndex}} overrides the natural focus order.`, {
            suggestion: 'Use tabIndex 0 or -1 and order elements in the DOM instead.',
            confidence: 'high',
            keyPrefix: 'tabindex:',
          }),
        );
      }
      if (
        tag === 'button' &&
        ts.isJsxOpeningElement(n) &&
        !spread &&
        !hasAttr(n, 'aria-label', 'aria-labelledby', 'title') &&
        !hasAccessibleText(n.parent as ts.JsxElement)
      ) {
        out.push(
          nodeFinding(file, n, 'Button without an accessible name (icon-only).', {
            suggestion: 'Add aria-label describing the action.',
            confidence: 'medium',
            keyPrefix: 'button-name:',
          }),
        );
      }
      if ((tag === 'input' || tag === 'select' || tag === 'textarea') && !spread) {
        const type = attrLiteral(n, 'type');
        if (!/^(hidden|submit|button|reset|image)$/.test(type ?? '') && !hasAttr(n, 'aria-label', 'aria-labelledby', 'id', 'title') && !insideLabel(n)) {
          out.push(
            nodeFinding(file, n, `<${tag}> without an associated label.`, {
              suggestion: 'Wrap it in a <label>, reference it with htmlFor/id, or add aria-label.',
              confidence: 'medium',
              keyPrefix: 'input-label:',
            }),
          );
        }
      }
      // UI consistency: raw element where a shared component exists.
      const mapping = ui.get(tag);
      if (
        mapping &&
        !testLike &&
        path.dirname(mapping.path) !== ownDir &&
        mapping.path !== file.path &&
        !ownExports.has(mapping.component) &&
        (mapping.configured || samePackage(ctx.index, mapping.path, file.path))
      ) {
        out.push(
          nodeFinding(file, n, `Raw <${tag}> where the shared ${mapping.component} component exists.`, {
            evidence: [
              mapping.configured
                ? `ui-components maps <${tag}> to ${mapping.path}`
                : `${mapping.component} (${mapping.path}) is imported by ${mapping.importers} modules in the base branch`,
            ],
            suggestion: `Use ${mapping.component} from ${mapping.path} so styling and behaviour stay consistent.`,
            confidence: mapping.configured ? 'high' : 'medium',
            advisory: !mapping.configured,
            keyPrefix: 'ui-consistency:',
          }),
        );
      }
    });
    return out;
  },
};

export const componentRules: Rule[] = [reuse, needlessAbstraction, accessibility];
