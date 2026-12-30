import ts from 'typescript';
import { isStyleFile, parseStyles } from './scss/parse.js';
import { isScriptFile, parse } from './typescript/ast.js';

/**
 * The file text with everything outside comments blanked out (newlines kept, so line numbers and
 * columns are unchanged). Directive scanners (suppressions, lint disables) run on this, so the same
 * text inside a string, template or regex literal is never mistaken for a directive.
 * Files without a known comment syntax are returned unchanged.
 */
export function commentMask(p: string, content: string): string {
  if (isScriptFile(p)) return scriptMask(p, content);
  if (isStyleFile(p)) return styleMask(p, content);
  return content;
}

function blankExcept(content: string, ranges: Array<[number, number]>): string {
  const out = content.replace(/[^\n]/g, ' ').split('');
  for (const [start, end] of ranges) for (let i = start; i < end; i++) out[i] = content[i]!;
  return out.join('');
}

function scriptMask(p: string, content: string): string {
  const sf = parse(p, content);
  const text = sf.getFullText();
  const ranges: Array<[number, number]> = [];
  const jsxText: Array<[number, number]> = [];
  // Comments only ever live in the trivia around tokens, so visiting every leaf token finds all of them.
  const visit = (node: ts.Node) => {
    if (node.kind === ts.SyntaxKind.JsxText) {
      jsxText.push([node.pos, node.end]); // "// x" inside JSX text is rendered text, not a comment
      return;
    }
    const kids = node.getChildren(sf);
    if (kids.length) {
      kids.forEach(visit);
      return;
    }
    // Same-line comments are "trailing" trivia of the previous token; leading ranges skip them unless at offset 0.
    ts.forEachLeadingCommentRange(text, node.pos, add);
    ts.forEachTrailingCommentRange(text, node.end, add);
  };
  const seen = new Set<number>();
  const add = (pos: number, end: number) => {
    if (seen.has(pos)) return;
    seen.add(pos);
    ranges.push([pos, end]);
  };
  visit(sf);
  return blankExcept(
    content,
    ranges.filter(([s, e]) => !jsxText.some(([js, je]) => s < je && e > js)),
  );
}

function styleMask(p: string, content: string): string {
  const root = parseStyles(p, content);
  if (!root) return content; // unparseable: fall back to the raw text rather than miss directives
  const lines = content.split('\n');
  const keep = new Set<number>();
  root.walkComments((c) => {
    const start = c.source?.start?.line;
    const end = c.source?.end?.line ?? start;
    if (start) for (let l = start; l <= (end ?? start); l++) keep.add(l);
  });
  return lines.map((l, i) => (keep.has(i + 1) ? l : ' '.repeat(l.length))).join('\n');
}
