import { findColors, findLengths, isStyleFile, normaliseColor, parseStyles, SPACING_PROPS, summariseStyles, usesToken } from '../adapters/scss/parse.js';
import { isScriptFile, ts, walk } from '../adapters/typescript/ast.js';
import { classifyPath } from '../context/classify.js';
import { isTokenFile } from '../context/repository-indexer.js';
import { TOOLING_FILE } from '../context/packages.js';
import type { RepoIndex } from '../context/types.js';
import type { FileUnderCheck, RawFinding, Rule, RuleContext } from '../core/types.js';
import { RULE_CATALOG } from '../rules/catalog.js';
import { isJsxFile, lineFinding, location, nodeFinding, option, plural, sourceOf } from './helpers.js';

// ---------------------------------------------------------------------------------------------
// Design token lookup
// ---------------------------------------------------------------------------------------------

interface TokenRef {
  name: string;
  path: string;
  line: number;
  value: string;
}

interface TokenTable {
  byValue: Map<string, TokenRef[]>;
  colorTokens: number;
  lengthTokens: number;
  files: string[];
}

const tokenTables = new WeakMap<RepoIndex, TokenTable>();

export function normaliseTokenValue(v: string): string {
  const colors = findColors(v);
  if (colors.length === 1 && colors[0]!.length === v.trim().length) return normaliseColor(v);
  return v.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function tokenTable(index: RepoIndex): TokenTable {
  const cached = tokenTables.get(index);
  if (cached) return cached;
  const table: TokenTable = { byValue: new Map(), colorTokens: 0, lengthTokens: 0, files: [] };
  for (const s of Object.values(index.styles)) {
    const defs = [...s.variables, ...s.customProperties];
    if (defs.length && (s.isTokenFile || defs.length >= 5)) table.files.push(s.path);
    for (const d of defs) {
      const key = normaliseTokenValue(d.value);
      const list = table.byValue.get(key) ?? [];
      list.push({ name: d.name, path: s.path, line: d.line, value: d.value });
      table.byValue.set(key, list);
      if (findColors(d.value).length === 1 && !usesToken(d.value)) table.colorTokens++;
      if (/^-?\d*\.?\d+(px|rem|em)$/.test(d.value.trim())) table.lengthTokens++;
    }
  }
  table.files.sort();
  tokenTables.set(index, table);
  return table;
}

function tokenSuggestion(table: TokenTable, value: string): { text: string; evidence?: string; exact: boolean } {
  const matches = table.byValue.get(normaliseTokenValue(value));
  if (matches?.length) {
    const m = matches[0]!;
    const ref = m.name.startsWith('--') ? `var(${m.name})` : m.name;
    return { text: `Use ${ref} instead of ${value}.`, evidence: `${m.name}: ${m.value} is defined in ${location(m.path, m.line)}`, exact: true };
  }
  const where = table.files.slice(0, 3).join(', ');
  return { text: where ? `Use or add a design token (see ${where}).` : 'Move the value into a shared design token.', exact: false };
}

// ---------------------------------------------------------------------------------------------
// FS003: inline styles
// ---------------------------------------------------------------------------------------------

function isStaticValue(e: ts.Expression): boolean {
  if (ts.isStringLiteral(e) || ts.isNumericLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return true;
  if (ts.isPrefixUnaryExpression(e) && ts.isNumericLiteral(e.operand)) return true;
  if (e.kind === ts.SyntaxKind.NullKeyword || e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword) return true;
  if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e)) return isStaticValue(e.expression);
  return false;
}

function propName(p: ts.ObjectLiteralElementLike): string | undefined {
  if (!p.name) return undefined;
  if (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) return p.name.text;
  return undefined;
}

function resolveLocalObject(id: ts.Identifier, sf: ts.SourceFile): ts.ObjectLiteralExpression | undefined {
  let found: ts.ObjectLiteralExpression | undefined;
  walk(sf, (n) => {
    if (found) return 'skip';
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === id.text && n.initializer) {
      let init: ts.Expression = n.initializer;
      while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
      if (ts.isObjectLiteralExpression(init)) found = init;
    }
    return undefined;
  });
  return found;
}

const inlineStyles: Rule = {
  meta: RULE_CATALOG.FS003,
  appliesTo: (p) => isScriptFile(p) && isJsxFile(p),
  checkFile(file, ctx) {
    const sf = sourceOf(file);
    const allowDynamic = option(ctx, 'allowDynamic', true);
    const allowed = new Set(option<string[]>(ctx, 'allowedProperties', []));
    const conv = ctx.index.conventions;
    const inlineIsCommon = conv.componentFiles >= 10 && conv.inlineStyleFiles / conv.componentFiles >= 0.3;
    const evidence: string[] = [];
    if (conv.styleApproach.scssModules + conv.styleApproach.plainStyles > 0) {
      evidence.push(
        `${plural(conv.styleApproach.scssModules + conv.styleApproach.plainStyles, 'component file')} in the base branch import stylesheets` +
          (conv.componentFiles ? `; ${conv.inlineStyleFiles} of ${conv.componentFiles} use inline styles` : ''),
      );
    }
    const out: RawFinding[] = [];
    walk(sf, (n) => {
      if (!ts.isJsxAttribute(n) || n.name.getText(sf) !== 'style' || !n.initializer || !ts.isJsxExpression(n.initializer) || !n.initializer.expression) return;
      const expr = n.initializer.expression;
      let obj: ts.ObjectLiteralExpression | undefined;
      if (ts.isObjectLiteralExpression(expr)) obj = expr;
      else if (ts.isIdentifier(expr)) obj = resolveLocalObject(expr, sf);
      const props = (obj?.properties ?? []).filter((p) => {
        const name = propName(p);
        return !(name && (name.startsWith('--') || allowed.has(name)));
      });
      const staticProps = props.filter((p) => ts.isPropertyAssignment(p) && isStaticValue(p.initializer));
      const dynamicCount = props.length - staticProps.length;
      if (staticProps.length === 0) {
        // Fully dynamic styles (computed positions, sizes) are legitimate unless the repository disallows them.
        if (allowDynamic || (obj && props.length === 0)) return;
        out.push(
          nodeFinding(file, n, 'Inline style attribute (dynamic inline styles are disabled for this repository).', {
            suggestion: 'Pass runtime values as CSS custom properties and keep the declarations in the stylesheet.',
            confidence: 'medium',
            evidence,
          }),
        );
        return;
      }
      const names = staticProps.map(propName).filter(Boolean).join(', ');
      const mixed = dynamicCount > 0;
      out.push(
        nodeFinding(file, n, mixed ? `Inline style mixes dynamic values with static declarations (${names}).` : `Static inline style (${names}).`, {
          suggestion: mixed
            ? 'Keep only the values computed at runtime inline (or pass them as CSS custom properties) and move the static declarations into the component stylesheet.'
            : 'Move these declarations into the component stylesheet (SCSS module) and apply them with className.',
          confidence: inlineIsCommon ? 'low' : mixed ? 'medium' : 'high',
          evidence,
        }),
      );
    });
    return out;
  },
};

// ---------------------------------------------------------------------------------------------
// FS006: hardcoded values
// ---------------------------------------------------------------------------------------------

const COLOR_PROP_HINT = /(color|background|border|shadow|fill|stroke|outline|\[#)/i;
const WHOLE_COLOR = /^\s*(#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})|(?:rgba?|hsla?)\([^)]*\))\s*$/i;
const URL_RE = /\b(?:https?|wss?):\/\/[^\s'"`<>]+/i;
const URL_EXEMPT = /^(https?:\/\/)?(www\.)?(w3\.org|schema\.org|json-schema\.org|example\.(com|org|net)|xmlns\.com|purl\.org)/i;
const URL_CONTEXT_NAME = /(url|uri|endpoint|host|origin|base|api|server|domain)/i;
const NETWORK_CALLEES = /^(fetch|axios(\.\w+)?|ky(\.\w+)?|got(\.\w+)?|request|\w+\.(get|post|put|patch|delete|request))$/;

function exemptForHardcoding(ctx: RuleContext, p: string): boolean {
  const kind = classifyPath(p);
  return (
    kind === 'test' ||
    kind === 'story' ||
    kind === 'config' ||
    kind === 'constants' ||
    isTokenFile(ctx.config, p) ||
    /(^|\/)(theme|tokens?|constants?|config|env)(\.[^/]+)?$/i.test(p.replace(/\.[^.]+$/, ''))
  );
}

function enclosingName(node: ts.Node): string | undefined {
  let p: ts.Node | undefined = node.parent;
  for (let i = 0; p && i < 4; i++, p = p.parent) {
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
    if (ts.isPropertyAssignment(p)) return p.name.getText();
    if (ts.isJsxAttribute(p)) return `jsx:${p.name.getText()}`;
    if (ts.isCallExpression(p)) return `call:${p.expression.getText()}`;
    if (ts.isNewExpression(p)) return `new:${p.expression.getText()}`;
  }
  return undefined;
}

function isUpperConst(node: ts.Node): boolean {
  const p = node.parent;
  return !!p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && /^[A-Z][A-Z0-9_]+$/.test(p.name.text);
}

function hardcodedInScript(file: FileUnderCheck, ctx: RuleContext, table: TokenTable): RawFinding[] {
  const sf = sourceOf(file);
  const out: RawFinding[] = [];
  const checkUrls = option(ctx, 'urls', true);
  const checkColors = option(ctx, 'colors', true);
  walk(sf, (n) => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) return 'skip';
    const isText = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n);
    if (!isText) return undefined;
    const text = (n as ts.StringLiteral).text;
    if (isUpperConst(n)) return undefined;
    const name = enclosingName(n) ?? '';
    if (checkColors) {
      const colors = findColors(text);
      if (colors.length && (WHOLE_COLOR.test(text) || COLOR_PROP_HINT.test(text) || COLOR_PROP_HINT.test(name))) {
        const s = tokenSuggestion(table, colors[0]!);
        out.push(
          nodeFinding(file, n, `Hardcoded colour ${colors[0]}${name && !name.startsWith('call:') ? ` in ${name.replace(/^jsx:/, '')}` : ''}.`, {
            suggestion: s.text,
            evidence: s.evidence ? [s.evidence] : [],
            confidence: s.exact ? 'high' : table.colorTokens > 0 ? 'medium' : 'low',
            keyPrefix: 'color:',
          }),
        );
        return undefined;
      }
    }
    if (checkUrls && !TOOLING_FILE.test(file.path)) {
      const m = URL_RE.exec(text);
      if (!m || URL_EXEMPT.test(m[0])) return undefined;
      if (name.startsWith('jsx:') && /^jsx:(href|src|srcSet|action|cite|poster)$/.test(name)) return undefined;
      const callee = name.startsWith('call:') || name.startsWith('new:') ? name.split(':')[1]! : '';
      const apiLike =
        NETWORK_CALLEES.test(callee) ||
        /^(WebSocket|EventSource)$/.test(callee) ||
        URL_CONTEXT_NAME.test(name) ||
        /\/api\b|graphql|\/v\d+\/|localhost|127\.0\.0\.1|:\d{2,5}\//.test(m[0]);
      if (!apiLike) return undefined;
      out.push(
        nodeFinding(file, n, `Hardcoded URL ${m[0].slice(0, 80)}.`, {
          suggestion: 'Read the URL from configuration (environment variables or the shared API client base URL) so it can differ per environment.',
          confidence: /localhost|127\.0\.0\.1/.test(m[0]) ? 'high' : 'medium',
          keyPrefix: 'url:',
        }),
      );
    }
    return undefined;
  });
  return out;
}

function hardcodedInStyles(file: FileUnderCheck, ctx: RuleContext, table: TokenTable): RawFinding[] {
  const root = parseStyles(file.path, file.content);
  if (!root) return [];
  const summary = summariseStyles(root);
  const out: RawFinding[] = [];
  const checkColors = option(ctx, 'colors', true) && table.colorTokens >= option(ctx, 'minColorTokens', 3);
  const checkSpacing = option(ctx, 'spacing', true) && table.lengthTokens >= option(ctx, 'minSpacingTokens', 3);
  for (const d of summary.declarations) {
    if (d.inTokenDefinition || usesToken(d.value)) continue;
    if (checkColors) {
      for (const c of findColors(d.value)) {
        const s = tokenSuggestion(table, c);
        out.push(
          lineFinding(file, d.line, `Hardcoded colour ${c} in ${d.prop}.`, {
            suggestion: s.text,
            evidence: s.evidence ? [s.evidence] : [],
            confidence: s.exact ? 'high' : 'medium',
            key: `color:${d.prop}:${normaliseColor(c)}`,
          }),
        );
      }
    }
    if (checkSpacing && SPACING_PROPS.test(d.prop)) {
      for (const len of findLengths(d.value)) {
        const s = tokenSuggestion(table, len);
        out.push(
          lineFinding(file, d.line, `Hardcoded spacing ${len} in ${d.prop}.`, {
            suggestion: s.text,
            evidence: s.evidence ? [s.evidence] : [],
            confidence: s.exact ? 'high' : 'low',
            key: `space:${d.prop}:${len}`,
          }),
        );
      }
    }
  }
  return out;
}

const hardcodedValues: Rule = {
  meta: RULE_CATALOG.FS006,
  appliesTo: (p) => isScriptFile(p) || isStyleFile(p),
  checkFile(file, ctx) {
    if (exemptForHardcoding(ctx, file.path)) return [];
    const table = tokenTable(ctx.index);
    return isStyleFile(file.path) ? hardcodedInStyles(file, ctx, table) : hardcodedInScript(file, ctx, table);
  },
};

// ---------------------------------------------------------------------------------------------
// FS020: SCSS duplication
// ---------------------------------------------------------------------------------------------

function meaningfulTokenValue(v: string): boolean {
  const t = v.trim();
  if (/^(0|none|inherit|initial|unset|auto|transparent|currentcolor|100%|1|normal)$/i.test(t)) return false;
  if (usesToken(t)) return false;
  return (findColors(t).length === 1 && findColors(t)[0]!.length === t.length) || /^-?\d*\.?\d+(px|rem|em)$/.test(t);
}

const scssDuplication: Rule = {
  meta: RULE_CATALOG.FS020,
  appliesTo: (p) => isStyleFile(p),
  checkFile(file, ctx) {
    const root = parseStyles(file.path, file.content);
    if (!root) {
      if (!file.isBaseline) ctx.skip('stylesheet could not be parsed', file.path);
      return [];
    }
    const summary = summariseStyles(root);
    const out: RawFinding[] = [];
    const seen = new Map<string, number>();
    for (const r of summary.rules) {
      if (/@(keyframes|font-face)/.test(r.context)) continue;
      const key = `${r.context} » ${r.selector}`;
      const first = seen.get(key);
      if (first !== undefined) {
        out.push(
          lineFinding(file, r.line, `Selector "${r.selector}" is already defined at line ${first} in the same scope.`, {
            suggestion: 'Merge the declarations into the existing rule.',
            endLine: r.endLine,
            confidence: 'high',
            key: `selector:${key}`,
          }),
        );
      } else seen.set(key, r.line);
      const decls = new Map<string, number>();
      for (const d of r.declarations) {
        const k = `${d.prop}:${d.value}`;
        if (decls.has(k)) {
          out.push(
            lineFinding(file, d.line, `Duplicate declaration "${d.prop}: ${d.value}" in "${r.selector}".`, { confidence: 'high', key: `decl:${key}:${k}` }),
          );
        } else decls.set(k, d.line);
      }
    }
    // New tokens whose value already exists under another name in the base branch.
    if (!file.isBaseline) {
      const table = tokenTable(ctx.index);
      for (const def of [...summary.variables, ...summary.customProperties]) {
        if (!meaningfulTokenValue(def.value)) continue;
        // Semantic aliases inside one token file are deliberate; duplicates across files are drift.
        const existing = (table.byValue.get(normaliseTokenValue(def.value)) ?? []).filter(
          (t) => t.name !== def.name && t.path !== file.path && t.path !== file.oldPath,
        );
        if (!existing.length) continue;
        const e = existing[0]!;
        out.push(
          lineFinding(file, def.line, `Token ${def.name} duplicates the value of existing token ${e.name} (${def.value}).`, {
            suggestion: `Reuse ${e.name} or alias it (${def.name}: ${e.name.startsWith('--') ? `var(${e.name})` : e.name}).`,
            evidence: existing.slice(0, 3).map((t) => `${t.name}: ${t.value} in ${location(t.path, t.line)}`),
            confidence: 'medium',
            key: `token:${def.name}`,
          }),
        );
      }
    }
    return out;
  },
};

export const stylingRules: Rule[] = [inlineStyles, hardcodedValues, scssDuplication];
