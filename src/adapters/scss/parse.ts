import postcss, { type AtRule, type ChildNode, type Container, type Declaration, type Root, type Rule } from 'postcss';
import scssSyntax from 'postcss-scss';

export const STYLE_EXTENSIONS = ['.scss', '.sass', '.css', '.less'];

export function isStyleFile(p: string): boolean {
  return STYLE_EXTENSIONS.some((e) => p.endsWith(e));
}

export function parseStyles(p: string, content: string): Root | undefined {
  try {
    if (p.endsWith('.sass') || p.endsWith('.less')) return undefined; // indented syntax / less not supported
    return p.endsWith('.css') ? postcss.parse(content, { from: p }) : (scssSyntax.parse(content, { from: p }) as Root);
  } catch {
    return undefined;
  }
}

export interface TokenDefinition {
  name: string;
  value: string;
  line: number;
}

export interface StyleRuleInfo {
  /** Selector including parent selectors and enclosing at-rules, e.g. `@media (x) .a .b`. */
  context: string;
  selector: string;
  line: number;
  endLine: number;
  declarations: Array<{ prop: string; value: string; line: number }>;
}

export interface StyleSummary {
  variables: TokenDefinition[];
  customProperties: TokenDefinition[];
  rules: StyleRuleInfo[];
  declarations: Array<{ prop: string; value: string; line: number; inTokenDefinition: boolean }>;
}

function contextOf(node: ChildNode): string {
  const parts: string[] = [];
  let p: Container | undefined = node.parent as Container | undefined;
  while (p && p.type !== 'root') {
    if (p.type === 'rule') parts.unshift((p as Rule).selector.replace(/\s+/g, ' ').trim());
    else if (p.type === 'atrule') parts.unshift(`@${(p as AtRule).name} ${(p as AtRule).params}`.trim());
    p = p.parent as Container | undefined;
  }
  return parts.join(' » ');
}

export function summariseStyles(root: Root): StyleSummary {
  const summary: StyleSummary = { variables: [], customProperties: [], rules: [], declarations: [] };
  root.walk((node) => {
    if (node.type === 'decl') {
      const decl = node as Declaration;
      const line = decl.source?.start?.line ?? 0;
      const isScssVar = decl.prop.startsWith('$');
      const isCustom = decl.prop.startsWith('--');
      const topLevel = decl.parent?.type === 'root' || (decl.parent?.type === 'rule' && /^(:root|html)$/.test((decl.parent as Rule).selector.trim()));
      if (isScssVar && decl.parent?.type === 'root') summary.variables.push({ name: decl.prop, value: cleanValue(decl.value), line });
      else if (isCustom && topLevel) summary.customProperties.push({ name: decl.prop, value: cleanValue(decl.value), line });
      summary.declarations.push({ prop: decl.prop, value: decl.value, line, inTokenDefinition: isScssVar || isCustom });
    } else if (node.type === 'rule') {
      const rule = node as Rule;
      summary.rules.push({
        context: contextOf(rule),
        selector: rule.selector.replace(/\s+/g, ' ').trim(),
        line: rule.source?.start?.line ?? 0,
        endLine: rule.source?.end?.line ?? 0,
        declarations: (rule.nodes ?? [])
          .filter((n): n is Declaration => n.type === 'decl')
          .map((d) => ({ prop: d.prop, value: d.value, line: d.source?.start?.line ?? 0 })),
      });
    }
  });
  return summary;
}

function cleanValue(v: string): string {
  return v
    .replace(/\s*!default\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------------------------
// Value classification shared by the style and JSX analyzers
// ---------------------------------------------------------------------------------------------

export const COLOR_RE =
  /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b|\b(?:rgba?|hsla?)\(\s*[\d.]+%?\s*,?\s*[\d.]+%?\s*,?\s*[\d.]+%?(?:\s*[,/]\s*[\d.]+%?)?\s*\)/g;

/** Canonical form of a colour literal so `#FFF` and `#ffffff` compare equal. */
export function normaliseColor(c: string): string {
  const s = c.trim().toLowerCase().replace(/\s+/g, '');
  const m = /^#([0-9a-f]{3,4})$/.exec(s);
  if (m) return '#' + [...m[1]!].map((ch) => ch + ch).join('');
  if (/^#[0-9a-f]{8}$/.test(s) && s.endsWith('ff')) return s.slice(0, 7);
  return s;
}

export function findColors(value: string): string[] {
  return [...value.matchAll(COLOR_RE)].map((m) => m[0]);
}

export const SPACING_PROPS = /^(margin|padding|gap|row-gap|column-gap|top|right|bottom|left|inset)(-|$)/;

/** Pixel/rem lengths other than 0 and 1px (hairlines are rarely tokens). */
export function findLengths(value: string): string[] {
  return [...value.matchAll(/(?<![\w$#-])(-?\d*\.?\d+)(px|rem|em)\b/g)]
    .map((m) => m[0])
    .filter((v) => !/^-?0+(\.0+)?(px|rem|em)$/.test(v) && v !== '1px' && v !== '-1px');
}

/** Values that are variables, functions of variables or keywords, i.e. not hardcoded. */
export function usesToken(value: string): boolean {
  return /\$[\w-]+|var\(--|theme\(|map-get\(|tokens?\./.test(value);
}
