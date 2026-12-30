import { jaccard, type StructuralFingerprint } from '../adapters/typescript/ast.js';
import { effectiveImporters } from '../context/convention-detector.js';
import type { RepoIndex, SymbolKind } from '../context/types.js';
import { setJaccard, splitWords } from '../analyzers/helpers.js';

/**
 * Local, deterministic candidate retrieval for "does something like this already exist?".
 * No code leaves the machine. Scores combine name, props, rendered elements and structure;
 * similarity is evidence for a reviewer, not proof of equivalence.
 */

const GENERIC_WORDS = new Set([
  'custom',
  'new',
  'my',
  'simple',
  'basic',
  'generic',
  'base',
  'common',
  'shared',
  'app',
  'ui',
  'component',
  'wrapper',
  'v2',
  'v3',
  '2',
  '3',
  'improved',
  'better',
  'modern',
  'enhanced',
  'reusable',
  'main',
  'default',
  'core',
  'the',
  'use',
]);

export function contentWords(name: string): string[] {
  return splitWords(name).filter((w) => !GENERIC_WORDS.has(w));
}

export interface SymbolQuery {
  name: string;
  kind: SymbolKind;
  props?: string[];
  jsxTags?: string[];
  fp?: StructuralFingerprint;
  externals?: string[];
  /** Paths to exclude (the file itself, its previous path). */
  exclude: string[];
  /** Local modules the new code already imports: candidates it imports are being reused, not duplicated. */
  importedPaths: Set<string>;
  /** Only consider candidates for which this returns true (e.g. same workspace package). */
  accept?: (path: string) => boolean;
}

export interface Candidate {
  path: string;
  name: string;
  line: number;
  kind: SymbolKind;
  score: number;
  importers: number;
  sharedProps: string[];
  reasons: string[];
}

function headNoun(words: string[]): string | undefined {
  return words.at(-1);
}

export function retrieveSimilar(index: RepoIndex, q: SymbolQuery, limit = 3): Candidate[] {
  const qWords = contentWords(q.name);
  const qHead = headNoun(qWords);
  const out: Candidate[] = [];
  for (const m of Object.values(index.modules)) {
    if (q.exclude.includes(m.path) || q.importedPaths.has(m.path) || m.kind === 'test' || m.kind === 'story' || (q.accept && !q.accept(m.path))) continue;
    for (const s of m.symbols) {
      if (!s.exported || s.kind !== q.kind) continue;
      const words = contentWords(s.name);
      const sameName = s.name.toLowerCase() === q.name.toLowerCase();
      const nameScore = sameName ? 1 : setJaccard(qWords, words);
      const headMatch = !!qHead && qHead === headNoun(words);
      const propsScore = q.props?.length && s.props?.length ? setJaccard(q.props, s.props) : 0;
      const tagScore = q.jsxTags?.length && s.jsxTags?.length ? setJaccard(q.jsxTags, s.jsxTags) : 0;
      let structScore = 0;
      if (q.fp) {
        const fn = m.functions.find((f) => f.name === s.name);
        const collaborators = !q.externals || (!q.externals.length && !fn?.externals.length) || setJaccard(q.externals, fn?.externals ?? []) >= 0.6;
        if (fn && collaborators) structScore = fn.fp.hash === q.fp.hash ? 1 : jaccard(q.fp.shingles, fn.fp.shingles);
      }
      const plausible = sameName || (headMatch && nameScore >= 0.5) || structScore >= 0.6 || (propsScore >= 0.6 && tagScore >= 0.5 && nameScore > 0);
      if (!plausible) continue;
      const score =
        q.kind === 'component'
          ? 0.4 * Math.max(nameScore, headMatch ? 0.6 : 0) + 0.25 * propsScore + 0.15 * tagScore + 0.2 * structScore
          : 0.6 * nameScore + 0.4 * structScore;
      const threshold = q.kind === 'component' ? 0.45 : 0.55;
      if (score < threshold && !sameName) continue;
      const sharedProps = (q.props ?? []).filter((p) => s.props?.includes(p));
      const reasons: string[] = [];
      if (sameName) reasons.push('same name');
      else if (headMatch) reasons.push(`both are "${qHead}" ${q.kind}s`);
      if (sharedProps.length) reasons.push(`shares props ${sharedProps.slice(0, 5).join(', ')} (${sharedProps.length} of ${q.props!.length})`);
      if (tagScore >= 0.5)
        reasons.push(
          `renders similar elements (${(s.jsxTags ?? [])
            .filter((t) => q.jsxTags?.includes(t))
            .slice(0, 4)
            .join(', ')})`,
        );
      if (structScore >= 0.6) reasons.push(`${Math.round(structScore * 100)}% structural overlap`);
      out.push({
        path: m.path,
        name: s.name,
        line: s.line,
        kind: s.kind,
        score: Math.min(1, sameName ? Math.max(score, 0.8) : score),
        importers: effectiveImporters(index, m.path).size,
        sharedProps,
        reasons,
      });
    }
  }
  return out.sort((a, b) => b.score - a.score || b.importers - a.importers).slice(0, limit);
}
