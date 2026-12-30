import ts from 'typescript';

export { ts };

export const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

export function isScriptFile(p: string): boolean {
  return TS_EXTENSIONS.some((e) => p.endsWith(e)) && !p.endsWith('.d.ts');
}

export function isDeclarationFile(p: string): boolean {
  return /\.d\.[mc]?ts$/.test(p);
}

function scriptKind(p: string): ts.ScriptKind {
  if (p.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (p.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[mc]?js$/.test(p)) return ts.ScriptKind.JSX; // JS files may contain JSX in React projects
  return ts.ScriptKind.TS;
}

const parseCache = new Map<string, ts.SourceFile>();
const PARSE_CACHE_LIMIT = 2000;

/** Parses a file without type information. Results are memoised by path and content. */
export function parse(p: string, content: string): ts.SourceFile {
  const key = `${p}\0${content.length}\0${hashString(content)}`;
  const cached = parseCache.get(key);
  if (cached) return cached;
  const sf = ts.createSourceFile(p, content, ts.ScriptTarget.Latest, true, scriptKind(p));
  if (parseCache.size >= PARSE_CACHE_LIMIT) parseCache.clear();
  parseCache.set(key, sf);
  return sf;
}

export function hashString(s: string): string {
  // FNV-1a 32-bit, twice with different seeds for a 64-bit-ish key.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x5bd1e995);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

export function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

export function startLine(node: ts.Node, sf = node.getSourceFile()): number {
  return lineOf(sf, node.getStart(sf));
}

export function endLine(node: ts.Node, sf = node.getSourceFile()): number {
  return lineOf(sf, node.getEnd());
}

export function walk(node: ts.Node, visit: (n: ts.Node) => void | 'skip'): void {
  const recur = (n: ts.Node): void => {
    if (visit(n) === 'skip') return;
    ts.forEachChild(n, recur);
  };
  recur(node);
}

export function textOf(node: ts.Node, sf = node.getSourceFile()): string {
  return node.getText(sf);
}

export function normaliseWs(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------------------------
// Comments
// ---------------------------------------------------------------------------------------------

export interface CommentInfo {
  text: string;
  /** Comment body without delimiters. */
  body: string;
  kind: 'line' | 'block';
  pos: number;
  end: number;
  line: number;
  endLine: number;
  /** True for JSDoc-style block comments (`/** ... *\/`). */
  jsdoc: boolean;
}

export function collectComments(sf: ts.SourceFile): CommentInfo[] {
  const text = sf.getFullText();
  const seen = new Set<number>();
  const comments: CommentInfo[] = [];
  const jsxTextStarts = new Set<number>();
  const add = (ranges: readonly ts.CommentRange[] | undefined) => {
    for (const r of ranges ?? []) {
      if (seen.has(r.pos)) continue;
      seen.add(r.pos);
      const raw = text.slice(r.pos, r.end);
      const block = r.kind === ts.SyntaxKind.MultiLineCommentTrivia;
      const body = block
        ? raw
            .replace(/^\/\*+/, '')
            .replace(/\*+\/$/, '')
            .split('\n')
            .map((l) => l.replace(/^\s*\*\s?/, ''))
            .join('\n')
            .trim()
        : raw.replace(/^\/\/+\s?/, '').trim();
      comments.push({
        text: raw,
        body,
        kind: block ? 'block' : 'line',
        pos: r.pos,
        end: r.end,
        line: lineOf(sf, r.pos),
        endLine: lineOf(sf, r.end),
        jsdoc: block && raw.startsWith('/**') && !raw.startsWith('/**/'),
      });
    }
  };
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.JsxText) {
      jsxTextStarts.add(node.pos);
      return;
    }
    for (const child of node.getChildren(sf)) {
      if (child.kind === ts.SyntaxKind.JsxText) jsxTextStarts.add(child.pos);
    }
    if (!jsxTextStarts.has(node.pos)) {
      add(ts.getLeadingCommentRanges(text, node.pos));
      add(ts.getTrailingCommentRanges(text, node.end));
    }
    for (const child of node.getChildren(sf)) visit(child);
  };
  visit(sf);
  return comments.sort((a, b) => a.pos - b.pos);
}

// ---------------------------------------------------------------------------------------------
// Names and functions
// ---------------------------------------------------------------------------------------------

export const isPascalCase = (s: string) => /^[A-Z][A-Za-z0-9]*$/.test(s) && /[a-z]/.test(s);
export const isHookName = (s: string) => /^use[A-Z0-9]/.test(s);

export type FunctionLike =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration
  | ts.ConstructorDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration;

export function isFunctionLike(n: ts.Node): n is FunctionLike {
  return (
    ts.isFunctionDeclaration(n) ||
    ts.isFunctionExpression(n) ||
    ts.isArrowFunction(n) ||
    ts.isMethodDeclaration(n) ||
    ts.isConstructorDeclaration(n) ||
    ts.isGetAccessorDeclaration(n) ||
    ts.isSetAccessorDeclaration(n)
  );
}

/** Wrappers like memo(), forwardRef(), React.memo() whose first argument is the component. */
const COMPONENT_WRAPPERS = new Set(['memo', 'forwardRef', 'observer', 'React.memo', 'React.forwardRef']);

export function unwrapComponentInitializer(expr: ts.Expression | undefined): FunctionLike | undefined {
  let e = expr;
  for (let depth = 0; e && depth < 3; depth++) {
    while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e))) e = e.expression;
    if (!e) return undefined;
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return e;
    if (ts.isCallExpression(e) && COMPONENT_WRAPPERS.has(e.expression.getText())) {
      e = e.arguments[0];
      continue;
    }
    return undefined;
  }
  return undefined;
}

export interface NamedFunction {
  name: string;
  node: FunctionLike;
  /** The statement or declaration that carries the name (for export/JSDoc lookups). */
  declaration: ts.Node;
  exported: boolean;
  defaultExport: boolean;
}

export function hasExportModifier(node: ts.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return !!mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

export function hasDefaultModifier(node: ts.Node): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return !!mods?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
}

/** Names exported through `export { a, b as c }` and `export default a`. */
export function exportedLocalNames(sf: ts.SourceFile): { named: Map<string, string>; defaultName?: string } {
  const named = new Map<string, string>();
  let defaultName: string | undefined;
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) {
        const local = (el.propertyName ?? el.name).text;
        const exported = el.name.text;
        if (exported === 'default') defaultName = local;
        else named.set(local, exported);
      }
    } else if (ts.isExportAssignment(st) && !st.isExportEquals && ts.isIdentifier(st.expression)) {
      defaultName = st.expression.text;
    }
  }
  return { named, defaultName };
}

/** Top-level named functions, including `const X = () => ...` and memo/forwardRef-wrapped components. */
export function topLevelFunctions(sf: ts.SourceFile): NamedFunction[] {
  const { named, defaultName } = exportedLocalNames(sf);
  const out: NamedFunction[] = [];
  const fileBase = sf.fileName
    .split('/')
    .pop()!
    .replace(/\.[^.]+$/, '');
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.body) {
      const isDefault = hasDefaultModifier(st);
      const name = st.name?.text ?? (isDefault ? (fileBase === 'index' ? (sf.fileName.split('/').slice(-2, -1)[0] ?? 'default') : fileBase) : undefined);
      if (!name) continue;
      out.push({
        name,
        node: st,
        declaration: st,
        exported: hasExportModifier(st) || named.has(name) || defaultName === name,
        defaultExport: isDefault || defaultName === name,
      });
    } else if (ts.isVariableStatement(st)) {
      const exportedStmt = hasExportModifier(st);
      for (const decl of st.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const fn = unwrapComponentInitializer(decl.initializer);
        if (!fn) continue;
        const name = decl.name.text;
        out.push({
          name,
          node: fn,
          declaration: st,
          exported: exportedStmt || named.has(name) || defaultName === name,
          defaultExport: defaultName === name,
        });
      }
    } else if (ts.isExportAssignment(st) && !st.isExportEquals) {
      const fn = unwrapComponentInitializer(st.expression);
      if (fn) {
        const name = fileBase === 'index' ? (sf.fileName.split('/').slice(-2, -1)[0] ?? 'default') : fileBase;
        out.push({ name, node: fn, declaration: st, exported: true, defaultExport: true });
      }
    }
  }
  return out;
}

export function containsJsx(node: ts.Node): boolean {
  let found = false;
  walk(node, (n) => {
    if (found) return 'skip';
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) {
      found = true;
      return 'skip';
    }
    // JSX inside a nested component definition does not make the outer function a component.
    if (n !== node && isFunctionLike(n) && !ts.isArrowFunction(n)) return 'skip';
    return undefined;
  });
  return found;
}

export function isComponentFunction(f: NamedFunction): boolean {
  return isPascalCase(f.name) && containsJsx(f.node);
}

function isJsxExpression(e: ts.Expression | undefined): boolean {
  let x = e;
  while (x && (ts.isParenthesizedExpression(x) || ts.isAsExpression(x))) x = x.expression;
  if (!x) return false;
  if (ts.isJsxElement(x) || ts.isJsxSelfClosingElement(x) || ts.isJsxFragment(x)) return true;
  if (ts.isConditionalExpression(x)) return isJsxExpression(x.whenTrue) || isJsxExpression(x.whenFalse);
  if (ts.isBinaryExpression(x)) return isJsxExpression(x.right);
  return false;
}

/** True when the function itself returns JSX (not merely builds JSX for something else). */
export function returnsJsx(fn: FunctionLike): boolean {
  if (fn.body && !ts.isBlock(fn.body)) return isJsxExpression(fn.body as ts.Expression);
  let found = false;
  walk(fn, (n) => {
    if (found) return 'skip';
    if (n !== fn && isFunctionLike(n)) return 'skip';
    if (ts.isReturnStatement(n) && isJsxExpression(n.expression)) found = true;
    return undefined;
  });
  return found;
}

/** Prop names of a component: from a destructuring pattern or from the props type in the same file. */
export function componentProps(fn: FunctionLike, sf: ts.SourceFile): string[] {
  const param = fn.parameters[0];
  if (!param) return [];
  const names = new Set<string>();
  if (ts.isObjectBindingPattern(param.name)) {
    for (const el of param.name.elements) {
      if (el.dotDotDotToken) continue;
      const n = el.propertyName ?? el.name;
      if (ts.isIdentifier(n)) names.add(n.text);
    }
  }
  const typeNode = param.type ?? propsTypeFromWrapper(fn);
  for (const n of membersOfType(typeNode, sf, 0)) names.add(n);
  return [...names].sort();
}

function propsTypeFromWrapper(fn: FunctionLike): ts.TypeNode | undefined {
  // const X: React.FC<Props> = (...) => ...
  const parent = fn.parent;
  if (parent && ts.isVariableDeclaration(parent) && parent.type && ts.isTypeReferenceNode(parent.type)) {
    return parent.type.typeArguments?.[0];
  }
  return undefined;
}

function membersOfType(typeNode: ts.TypeNode | undefined, sf: ts.SourceFile, depth: number): string[] {
  if (!typeNode || depth > 3) return [];
  if (ts.isTypeLiteralNode(typeNode)) return memberNames(typeNode.members);
  if (ts.isIntersectionTypeNode(typeNode)) return typeNode.types.flatMap((t) => membersOfType(t, sf, depth + 1));
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const name = typeNode.typeName.text;
    for (const st of sf.statements) {
      if (ts.isInterfaceDeclaration(st) && st.name.text === name) {
        const inherited = (st.heritageClauses ?? []).flatMap((h) =>
          h.types.flatMap((t) => (ts.isIdentifier(t.expression) ? membersOfType(ts.factory.createTypeReferenceNode(t.expression.text), sf, depth + 1) : [])),
        );
        return [...memberNames(st.members), ...inherited];
      }
      if (ts.isTypeAliasDeclaration(st) && st.name.text === name) return membersOfType(st.type, sf, depth + 1);
    }
  }
  return [];
}

function memberNames(members: ts.NodeArray<ts.TypeElement>): string[] {
  const out: string[] = [];
  for (const m of members) {
    if (m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) out.push(m.name.text);
  }
  return out;
}

export function jsxTagName(node: ts.JsxOpeningLikeElement): string {
  return node.tagName.getText();
}

export function isIntrinsicTag(name: string): boolean {
  return /^[a-z]/.test(name) && !name.includes('.');
}

export function jsxTagsIn(node: ts.Node): string[] {
  const tags = new Set<string>();
  walk(node, (n) => {
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) tags.add(jsxTagName(n));
  });
  return [...tags].sort();
}

export function getJsxAttribute(node: ts.JsxOpeningLikeElement, name: string): ts.JsxAttribute | undefined {
  for (const p of node.attributes.properties) {
    if (ts.isJsxAttribute(p) && p.name.getText() === name) return p;
  }
  return undefined;
}

export function hasSpreadAttribute(node: ts.JsxOpeningLikeElement): boolean {
  return node.attributes.properties.some((p) => ts.isJsxSpreadAttribute(p));
}

// ---------------------------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------------------------

export interface ImportInfo {
  specifier: string;
  names: string[];
  defaultName?: string;
  namespace?: string;
  typeOnly: boolean;
  line: number;
  kind: 'import' | 'reexport' | 'require' | 'dynamic';
}

export function collectImports(sf: ts.SourceFile): ImportInfo[] {
  const out: ImportInfo[] = [];
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const clause = st.importClause;
      const names: string[] = [];
      let namespace: string | undefined;
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) namespace = clause.namedBindings.name.text;
        else for (const el of clause.namedBindings.elements) names.push((el.propertyName ?? el.name).text);
      }
      out.push({
        specifier: st.moduleSpecifier.text,
        names,
        defaultName: clause?.name?.text,
        namespace,
        typeOnly: !!clause?.isTypeOnly,
        line: startLine(st, sf),
        kind: 'import',
      });
    } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
      out.push({ specifier: st.moduleSpecifier.text, names: [], typeOnly: !!st.isTypeOnly, line: startLine(st, sf), kind: 'reexport' });
    }
  }
  walk(sf, (n) => {
    if (ts.isCallExpression(n) && n.arguments.length === 1 && ts.isStringLiteral(n.arguments[0]!)) {
      const isRequire = ts.isIdentifier(n.expression) && n.expression.text === 'require';
      const isDynamic = n.expression.kind === ts.SyntaxKind.ImportKeyword;
      if (isRequire || isDynamic) {
        out.push({
          specifier: (n.arguments[0] as ts.StringLiteral).text,
          names: [],
          typeOnly: false,
          line: startLine(n, sf),
          kind: isRequire ? 'require' : 'dynamic',
        });
      }
    }
  });
  return out;
}

const NODE_BUILTINS = new Set([
  'assert',
  'buffer',
  'child_process',
  'cluster',
  'crypto',
  'dgram',
  'dns',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'querystring',
  'readline',
  'stream',
  'string_decoder',
  'timers',
  'tls',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'worker_threads',
  'zlib',
  'module',
  'inspector',
  'async_hooks',
]);

export function isBuiltinModule(spec: string): boolean {
  return spec.startsWith('node:') || NODE_BUILTINS.has(spec.split('/')[0]!);
}

/** The npm package a bare specifier belongs to (`@scope/pkg/sub` → `@scope/pkg`). */
export function packageName(spec: string): string | undefined {
  if (spec.startsWith('.') || spec.startsWith('/') || isBuiltinModule(spec)) return undefined;
  const parts = spec.split('/');
  if (spec.startsWith('@')) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : undefined;
  return parts[0];
}

// ---------------------------------------------------------------------------------------------
// Structural fingerprints (type-2 clone detection)
// ---------------------------------------------------------------------------------------------

export interface StructuralFingerprint {
  /** Hash of the full normalised token stream. */
  hash: string;
  tokenCount: number;
  /** Winnowed k-gram hashes for near-duplicate similarity. */
  shingles: number[];
}

const SHINGLE_K = 6;
const WINNOW_W = 4;

/**
 * Normalises a node's tokens: identifiers become positional placeholders (consistent renaming),
 * literals become their kind, keywords and punctuation stay. Comments and whitespace are dropped.
 */
export function normalisedTokens(node: ts.Node, sf: ts.SourceFile): string[] {
  const ids = new Map<string, number>();
  const tokens: string[] = [];
  const emit = (leaf: ts.Node): void => {
    const kind = leaf.kind;
    if (kind === ts.SyntaxKind.Identifier || kind === ts.SyntaxKind.PrivateIdentifier) {
      const t = (leaf as ts.Identifier).text;
      const p = leaf.parent;
      // Member names (`.map`), object keys and JSX tag/attribute names carry meaning; local names do not.
      const semantic =
        (p && ts.isPropertyAccessExpression(p) && p.name === leaf) ||
        (p && ts.isQualifiedName(p) && p.right === leaf) ||
        (p && (ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertySignature(p)) && p.name === leaf) ||
        (p && (ts.isJsxOpeningElement(p) || ts.isJsxClosingElement(p) || ts.isJsxSelfClosingElement(p)) && p.tagName === leaf) ||
        (p && ts.isJsxAttribute(p));
      if (semantic) {
        tokens.push(`.${t}`);
        return;
      }
      let id = ids.get(t);
      if (id === undefined) {
        id = ids.size;
        ids.set(t, id);
      }
      tokens.push(`$${id}`);
    } else if (kind === ts.SyntaxKind.StringLiteral || kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral) {
      tokens.push('$s');
    } else if (kind === ts.SyntaxKind.NumericLiteral || kind === ts.SyntaxKind.BigIntLiteral) {
      tokens.push('$n');
    } else if (kind >= ts.SyntaxKind.TemplateHead && kind <= ts.SyntaxKind.TemplateTail) {
      tokens.push('$t');
    } else if (kind === ts.SyntaxKind.JsxText || kind === ts.SyntaxKind.JsxTextAllWhiteSpaces) {
      if ((leaf as ts.JsxText).text.trim()) tokens.push('$x');
    } else if (kind !== ts.SyntaxKind.EndOfFileToken) {
      tokens.push(String(kind));
    }
  };
  const visit = (n: ts.Node): void => {
    const children = n.getChildren(sf);
    if (children.length === 0) emit(n);
    else for (const c of children) visit(c);
  };
  visit(node);
  return tokens;
}

function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

export function fingerprint(tokens: string[]): StructuralFingerprint {
  const joined = tokens.join(' ');
  const grams: number[] = [];
  for (let i = 0; i + SHINGLE_K <= tokens.length; i++) grams.push(hash32(tokens.slice(i, i + SHINGLE_K).join(' ')));
  const selected = new Set<number>();
  if (grams.length <= WINNOW_W) grams.forEach((g) => selected.add(g));
  for (let i = 0; i + WINNOW_W <= grams.length; i++) {
    let min = grams[i]!;
    for (let j = 1; j < WINNOW_W; j++) min = Math.min(min, grams[i + j]!);
    selected.add(min);
  }
  return { hash: hashString(joined), tokenCount: tokens.length, shingles: [...selected].sort((a, b) => a - b) };
}

export function jaccard(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const sa = new Set(a);
  let inter = 0;
  for (const x of b) if (sa.has(x)) inter++;
  return inter / (sa.size + b.length - inter);
}

// ---------------------------------------------------------------------------------------------
// Complexity
// ---------------------------------------------------------------------------------------------

export interface ComplexityMetrics {
  cyclomatic: number;
  maxNesting: number;
  lines: number;
  params: number;
}

const NESTING_KINDS = new Set([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.SwitchStatement,
  ts.SyntaxKind.TryStatement,
  ts.SyntaxKind.CatchClause,
]);

export function complexity(fn: FunctionLike, sf: ts.SourceFile): ComplexityMetrics {
  let cyclomatic = 1;
  let maxNesting = 0;
  const visit = (n: ts.Node, depth: number): void => {
    if (n !== fn && isFunctionLike(n)) return; // nested functions are measured separately
    let d = depth;
    switch (n.kind) {
      case ts.SyntaxKind.IfStatement:
      case ts.SyntaxKind.ConditionalExpression:
      case ts.SyntaxKind.ForStatement:
      case ts.SyntaxKind.ForInStatement:
      case ts.SyntaxKind.ForOfStatement:
      case ts.SyntaxKind.WhileStatement:
      case ts.SyntaxKind.DoStatement:
      case ts.SyntaxKind.CatchClause:
      case ts.SyntaxKind.CaseClause:
        cyclomatic++;
        break;
      case ts.SyntaxKind.BinaryExpression: {
        const op = (n as ts.BinaryExpression).operatorToken.kind;
        if (
          op === ts.SyntaxKind.AmpersandAmpersandToken ||
          op === ts.SyntaxKind.BarBarToken ||
          op === ts.SyntaxKind.QuestionQuestionToken ||
          op === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
          op === ts.SyntaxKind.BarBarEqualsToken ||
          op === ts.SyntaxKind.QuestionQuestionEqualsToken
        )
          cyclomatic++;
        break;
      }
    }
    // `else if` chains count as one nesting level, like most linters.
    const isElseIf = ts.isIfStatement(n) && ts.isIfStatement(n.parent) && n.parent.elseStatement === n;
    if (NESTING_KINDS.has(n.kind) && !isElseIf && !ts.isCatchClause(n)) {
      d = depth + 1;
      maxNesting = Math.max(maxNesting, d);
    }
    ts.forEachChild(n, (c) => visit(c, d));
  };
  if (fn.body) visit(fn.body, 0);
  return {
    cyclomatic,
    maxNesting,
    lines: endLine(fn, sf) - startLine(fn, sf) + 1,
    params: fn.parameters.length,
  };
}

/** Name for any function-like node, best effort (used in messages). */
export function functionName(fn: FunctionLike): string {
  if ((ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)) && fn.name) return fn.name.text;
  if (ts.isMethodDeclaration(fn) || ts.isGetAccessorDeclaration(fn) || ts.isSetAccessorDeclaration(fn)) return fn.name.getText();
  if (ts.isConstructorDeclaration(fn)) return 'constructor';
  let p: ts.Node | undefined = fn.parent;
  for (let i = 0; p && i < 4; i++, p = p.parent) {
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
    if (ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) return p.name.getText();
    if (ts.isCallExpression(p) && !COMPONENT_WRAPPERS.has(p.expression.getText())) break;
  }
  return '<anonymous>';
}

/** All function-like nodes in a file. */
export function allFunctions(sf: ts.SourceFile): FunctionLike[] {
  const out: FunctionLike[] = [];
  walk(sf, (n) => {
    if (isFunctionLike(n) && n.body) out.push(n);
  });
  return out;
}

/**
 * Names a function refers to without declaring them: its collaborators. Two functions with the same
 * shape but different collaborators repeat a pattern; with the same collaborators they duplicate logic.
 */
export function externalNames(fn: FunctionLike): string[] {
  const declared = new Set<string>();
  const used = new Set<string>();
  const declare = (name: ts.BindingName) => {
    if (ts.isIdentifier(name)) declared.add(name.text);
    else for (const el of name.elements) if (!ts.isOmittedExpression(el)) declare(el.name);
  };
  walk(fn, (n) => {
    if (ts.isParameter(n) || ts.isVariableDeclaration(n) || ts.isBindingElement(n)) declare(n.name);
    else if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name) declared.add(n.name.text);
    else if (ts.isCatchClause(n) && n.variableDeclaration) declare(n.variableDeclaration.name);
    else if (ts.isIdentifier(n)) {
      const p = n.parent;
      const isMember =
        (ts.isPropertyAccessExpression(p) && p.name === n) ||
        ((ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p)) && p.name === n) ||
        ts.isJsxAttribute(p) ||
        (ts.isQualifiedName(p) && p.right === n);
      if (!isMember) used.add(n.text);
    }
  });
  if ((ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)) && fn.name) declared.add(fn.name.text);
  return [...used]
    .filter((u) => !declared.has(u))
    .sort()
    .slice(0, 60);
}

/** Does a [start,end] line range intersect the set of added lines? */
export function touches(addedLines: Set<number>, start: number, end: number): boolean {
  for (let l = start; l <= end; l++) if (addedLines.has(l)) return true;
  return false;
}
