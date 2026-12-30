import picomatch from 'picomatch';
import { commentMask } from '../adapters/comment-mask.js';
import { isRuleId } from '../rules/catalog.js';
import type { RepoGuardConfig } from './config.js';
import type { Finding, RuleId } from './types.js';

/**
 * Inline suppressions, in any comment syntax:
 *   repoguard-disable-next-line RG003 -- reason [until 2027-06-30]
 *   repoguard-disable-line RG006, RG003 -- reason
 *   repoguard-disable-file RG001 -- reason
 * A reason is mandatory; suppressions without one are ignored and reported by RG023.
 */
const SUPPRESSION_RE = /repoguard-disable(-next-line|-line|-file)\b([^\n]*)/;

export interface InlineSuppression {
  kind: 'next-line' | 'line' | 'file';
  rules: RuleId[];
  reason?: string;
  until?: string;
  /** Line the comment is on. */
  line: number;
  /** Lines the suppression covers (empty for file-wide). */
  target?: number;
  problem?: string;
}

/** With a path, only directives inside real comments count (not ones quoted in strings or regexes). */
export function parseSuppressions(content: string, path?: string): InlineSuppression[] {
  const out: InlineSuppression[] = [];
  const lines = content.split('\n');
  const scanned = path ? commentMask(path, content).split('\n') : lines;
  scanned.forEach((text, i) => {
    const m = SUPPRESSION_RE.exec(text);
    if (!m) return;
    const kind = m[1]!.slice(1) as InlineSuppression['kind'];
    const rest = m[2]!.replace(/\*\/\s*\}?\s*$|-->\s*$/, '').trim();
    const [ruleText, ...reasonParts] = rest.split(/\s--\s|^--\s?/);
    const reasonRaw = reasonParts.join(' -- ').trim();
    const untilMatch = /\[?until (\d{4}-\d{2}-\d{2})\]?/.exec(reasonRaw);
    const reason = reasonRaw.replace(/\[?until \d{4}-\d{2}-\d{2}\]?/, '').trim() || undefined;
    const ids = (ruleText ?? '').split(/[\s,]+/).filter(Boolean);
    const rules = ids.filter(isRuleId);
    let problem: string | undefined;
    if (!ids.length) problem = 'names no rule';
    else if (rules.length !== ids.length) problem = `names unknown rule(s): ${ids.filter((x) => !isRuleId(x)).join(', ')}`;
    else if (!reason || reason.length < 3) problem = 'has no reason (add "-- why this is acceptable")';
    out.push({
      kind,
      rules,
      reason,
      until: untilMatch?.[1],
      line: i + 1,
      target: kind === 'file' ? undefined : kind === 'line' ? i + 1 : nextCodeLine(lines, i + 1),
      problem,
    });
  });
  return out;
}

function nextCodeLine(lines: string[], from: number): number {
  for (let i = from; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (t && !t.startsWith('//') && !t.startsWith('/*') && !t.startsWith('*') && !t.startsWith('{/*')) return i + 1;
  }
  return from + 1;
}

function expired(until: string | undefined, today: string): boolean {
  return !!until && until < today;
}

export interface SuppressionResult {
  kept: Finding[];
  suppressed: Array<Finding & { suppression: string }>;
  notes: string[];
}

/** Applies configured exceptions and valid inline suppressions to findings. */
export function applySuppressions(
  findings: Finding[],
  config: RepoGuardConfig,
  headContents: Map<string, string>,
  today = new Date().toISOString().slice(0, 10),
): SuppressionResult {
  const notes: string[] = [];
  const exceptions = config.exceptions.map((e) => ({ ...e, match: picomatch(e.files, { dot: true }) }));
  for (const e of config.exceptions) {
    if (expired(e.expires, today)) notes.push(`Exception for ${e.rule.join(', ')} on ${e.files.join(', ')} expired on ${e.expires}; it is no longer applied.`);
  }
  const inline = new Map<string, InlineSuppression[]>();
  const kept: Finding[] = [];
  const suppressed: SuppressionResult['suppressed'] = [];
  for (const f of findings) {
    const ex = exceptions.find((e) => e.rule.includes(f.ruleId) && e.match(f.file) && !expired(e.expires, today));
    if (ex) {
      suppressed.push({ ...f, suppression: `configuration exception: ${ex.reason}${ex.expires ? ` (until ${ex.expires})` : ''}` });
      continue;
    }
    // Policy-weakening findings cannot be silenced inline: that would let a change approve itself.
    if (f.ruleId !== 'RG023' && f.ruleId !== 'RG019') {
      let list = inline.get(f.file);
      if (!list) {
        const content = headContents.get(f.file);
        list = content ? parseSuppressions(content, f.file) : [];
        inline.set(f.file, list);
      }
      const hit = list.find(
        (s) =>
          !s.problem &&
          !expired(s.until, today) &&
          s.rules.includes(f.ruleId) &&
          (s.kind === 'file' || (s.target !== undefined && s.target >= f.line && s.target <= (f.endLine ?? f.line)) || s.target === f.line),
      );
      if (hit) {
        suppressed.push({ ...f, suppression: `inline (${f.file}:${hit.line}): ${hit.reason}${hit.until ? ` (until ${hit.until})` : ''}` });
        continue;
      }
    }
    kept.push(f);
  }
  return { kept, suppressed, notes };
}
