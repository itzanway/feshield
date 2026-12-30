import type { Finding, Report } from '../core/types.js';

function esc(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, ' ');
}

function link(f: Finding): string {
  const server = process.env.GITHUB_SERVER_URL;
  const repo = process.env.GITHUB_REPOSITORY;
  const sha = process.env.REPOGUARD_HEAD_SHA;
  const text = `${f.file}:${f.line}`;
  return server && repo && sha ? `[${esc(text)}](${server}/${repo}/blob/${sha}/${encodeURI(f.file)}#L${f.line})` : `\`${text}\``;
}

/** Markdown summary for the GitHub job summary or a PR comment. */
export function formatMarkdown(report: Report, maxRows = 100): string {
  const icon = report.gate.status === 'pass' ? '✅' : report.gate.status === 'fail' ? '❌' : '⚠️';
  const blocking = report.findings.filter((f) => !f.advisory);
  const advisory = report.findings.filter((f) => f.advisory);
  const out: string[] = [];
  out.push(`## ${icon} RepoGuard: ${report.gate.status.toUpperCase()}`);
  out.push('');
  if (report.gate.reasons.length) out.push(report.gate.reasons.map((r) => `- ${esc(r.trim())}`).join('\n'), '');
  out.push(`| Errors | Warnings | Info | Advisory | Suppressed | Score |`, `|---:|---:|---:|---:|---:|---:|`);
  const n = (sev: string) => blocking.filter((f) => f.severity === sev).length;
  out.push(
    `| ${n('error')} | ${n('warning')} | ${n('info')} | ${advisory.length} | ${report.suppressed.length} | ${report.score.total}/100${report.score.enforced ? '' : ' (informational)'} |`,
    '',
  );
  const table = (title: string, list: Finding[]) => {
    if (!list.length) return;
    out.push(`### ${title}`, '', '| Rule | Severity | Location | Finding |', '|---|---|---|---|');
    for (const f of list.slice(0, maxRows)) {
      const detail = [
        esc(f.message),
        ...f.evidence.slice(0, 2).map((e) => `<br><sub>Evidence: ${esc(e)}</sub>`),
        f.suggestion ? `<br><sub>Suggestion: ${esc(f.suggestion)}</sub>` : '',
      ].join('');
      out.push(`| ${f.ruleId} | ${f.severity} (${f.confidence}) | ${link(f)} | ${detail} |`);
    }
    if (list.length > maxRows) out.push('', `…and ${list.length - maxRows} more. See the SARIF/JSON report for everything.`);
    out.push('');
  };
  table('Findings', blocking);
  table('Advisory findings (inferred conventions and similarity; do not block)', advisory);
  if (report.skipped.length) {
    out.push(`<details><summary>${report.skipped.length} skipped check(s)</summary>`, '');
    for (const s of report.skipped.slice(0, 50))
      out.push(`- ${esc([s.ruleId, s.file].filter(Boolean).join(' '))}${s.ruleId || s.file ? ': ' : ''}${esc(s.reason)}`);
    out.push('', '</details>', '');
  }
  for (const note of report.notes) out.push(`> ${esc(note)}`);
  out.push(
    '',
    `<sub>RepoGuard ${report.tool.version} · ${report.filesAnalyzed} files · ${(report.durationMs / 1000).toFixed(1)}s · findings describe consistency with this repository, not who or what wrote the code.</sub>`,
  );
  return out.join('\n');
}
