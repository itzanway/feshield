import { promises as fs } from 'node:fs';
import type { Report, Severity } from '../core/types.js';
import { formatMarkdown } from './markdown.js';

const COMMAND: Record<Severity, string> = { error: 'error', warning: 'warning', info: 'notice' };
/** GitHub shows at most 10 annotations of each level per step; keep the most important ones. */
const MAX_ANNOTATIONS = 50;

function escapeData(s: string): string {
  return s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function escapeProperty(s: string): string {
  return escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

/** GitHub Actions workflow commands that annotate the PR diff. */
export function formatGithubAnnotations(report: Report): string {
  const lines: string[] = [];
  for (const f of report.findings.slice(0, MAX_ANNOTATIONS)) {
    const level = f.advisory ? 'notice' : COMMAND[f.severity];
    const props = [
      `file=${escapeProperty(f.file)}`,
      `line=${f.line}`,
      f.endLine ? `endLine=${f.endLine}` : '',
      `title=${escapeProperty(`${f.ruleId} ${f.ruleName}${f.advisory ? ' (advisory)' : ''}`)}`,
    ]
      .filter(Boolean)
      .join(',');
    const body = [f.message, ...f.evidence.map((e) => `Evidence: ${e}`), f.suggestion ? `Suggestion: ${f.suggestion}` : ''].filter(Boolean).join('\n');
    lines.push(`::${level} ${props}::${escapeData(body)}`);
  }
  if (report.findings.length > MAX_ANNOTATIONS)
    lines.push(`::notice::${report.findings.length - MAX_ANNOTATIONS} more RepoGuard findings are in the job summary and reports.`);
  return lines.join('\n');
}

export async function writeGithubOutputs(report: Report): Promise<void> {
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) await fs.appendFile(summary, formatMarkdown(report) + '\n');
  const output = process.env.GITHUB_OUTPUT;
  if (output) {
    const blocking = report.findings.filter((f) => !f.advisory);
    const kv = {
      status: report.gate.status,
      score: String(report.score.total),
      errors: String(blocking.filter((f) => f.severity === 'error').length),
      warnings: String(blocking.filter((f) => f.severity === 'warning').length),
      advisory: String(report.findings.length - blocking.length),
    };
    await fs.appendFile(
      output,
      Object.entries(kv)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n') + '\n',
    );
  }
}
