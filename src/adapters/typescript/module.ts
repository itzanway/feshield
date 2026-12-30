import { classifyFile } from '../../context/classify.js';
import type { ImportResolver } from '../../context/resolver.js';
import type { FunctionRecord, ModuleRecord, SymbolRecord } from '../../context/types.js';
import {
  allFunctions,
  collectImports,
  componentProps,
  containsJsx,
  endLine,
  fingerprint,
  functionName,
  hasExportModifier,
  isHookName,
  isPascalCase,
  jsxTagsIn,
  normalisedTokens,
  packageName,
  parse,
  startLine,
  topLevelFunctions,
  exportedLocalNames,
  externalNames,
  ts,
  walk,
} from './ast.js';

/** Functions shorter than this many tokens are too small to be meaningful duplicates. */
export const MIN_FINGERPRINT_TOKENS = 40;

const TRACKED_GLOBALS = new Set(['fetch', 'XMLHttpRequest', 'localStorage', 'sessionStorage', 'WebSocket', 'EventSource']);

export function documented(declaration: ts.Node): boolean {
  if (ts.getJSDocCommentsAndTags(declaration).length > 0) return true;
  if (ts.isVariableStatement(declaration)) {
    return declaration.declarationList.declarations.some((d) => ts.getJSDocCommentsAndTags(d).length > 0);
  }
  return false;
}

export function moduleSymbols(sf: ts.SourceFile): SymbolRecord[] {
  const symbols: SymbolRecord[] = [];
  const seen = new Set<string>();
  const { named, defaultName } = exportedLocalNames(sf);
  for (const f of topLevelFunctions(sf)) {
    const isComponent = isPascalCase(f.name) && containsJsx(f.node);
    const kind = isComponent ? 'component' : isHookName(f.name) ? 'hook' : 'function';
    seen.add(f.name);
    symbols.push({
      name: f.name,
      kind,
      line: startLine(f.declaration, sf),
      exported: f.exported,
      documented: documented(f.declaration),
      props: isComponent ? componentProps(f.node, sf) : undefined,
      jsxTags: isComponent ? jsxTagsIn(f.node) : undefined,
      params: kind === 'function' || kind === 'hook' ? f.node.parameters.map((p) => p.name.getText(sf)) : undefined,
    });
  }
  const isExported = (n: ts.Node, name: string) => hasExportModifier(n) || named.has(name) || defaultName === name;
  for (const st of sf.statements) {
    if (ts.isClassDeclaration(st) && st.name && !seen.has(st.name.text)) {
      symbols.push({ name: st.name.text, kind: 'class', line: startLine(st, sf), exported: isExported(st, st.name.text), documented: documented(st) });
    } else if ((ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st)) && !seen.has(st.name.text)) {
      symbols.push({ name: st.name.text, kind: 'type', line: startLine(st, sf), exported: isExported(st, st.name.text), documented: documented(st) });
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || seen.has(d.name.text)) continue;
        symbols.push({ name: d.name.text, kind: 'const', line: startLine(st, sf), exported: isExported(st, d.name.text), documented: documented(st) });
      }
    }
  }
  return symbols;
}

export function moduleFunctions(sf: ts.SourceFile): FunctionRecord[] {
  const exportedNames = new Set(
    topLevelFunctions(sf)
      .filter((f) => f.exported)
      .map((f) => f.name),
  );
  const out: FunctionRecord[] = [];
  for (const fn of allFunctions(sf)) {
    const tokens = normalisedTokens(fn.body!, sf);
    if (tokens.length < MIN_FINGERPRINT_TOKENS) continue;
    const name = functionName(fn);
    out.push({
      name,
      line: startLine(fn, sf),
      endLine: endLine(fn, sf),
      exported: exportedNames.has(name),
      fp: fingerprint(tokens),
      externals: externalNames(fn),
    });
  }
  return out;
}

export function analyseModule(path: string, content: string, resolver: ImportResolver): ModuleRecord {
  const sf = parse(path, content);
  const parseError = ((Reflect.get(sf, 'parseDiagnostics') as unknown[] | undefined)?.length ?? 0) > 0;
  const symbols = moduleSymbols(sf);
  const imports = collectImports(sf).map((i) => {
    const resolved = resolver.resolve(path, i.specifier);
    return {
      specifier: i.specifier,
      resolved,
      pkg: resolved ? undefined : packageName(i.specifier),
      names: i.names,
      defaultName: i.defaultName,
      line: i.line,
      typeOnly: i.typeOnly,
      kind: i.kind,
    };
  });
  const globals = new Set<string>();
  let inlineStyleCount = 0;
  walk(sf, (n) => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const e = n.expression;
      if (ts.isIdentifier(e) && TRACKED_GLOBALS.has(e.text)) globals.add(e.text);
      if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
        if (/^(window|globalThis|self)$/.test(e.expression.text) && TRACKED_GLOBALS.has(e.name.text)) globals.add(e.name.text);
        if (TRACKED_GLOBALS.has(e.expression.text)) globals.add(e.expression.text);
      }
    }
    if (ts.isJsxAttribute(n) && n.name.getText(sf) === 'style') inlineStyleCount++;
  });
  return {
    path,
    kind: classifyFile(path, symbols),
    symbols,
    functions: moduleFunctions(sf),
    imports,
    globalsUsed: [...globals].sort(),
    inlineStyleCount,
    parseError: parseError || undefined,
  };
}
