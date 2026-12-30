import type { Finding, Report } from '../core/types.js';

const colorEnabled = () => process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string) => (s: string) => (colorEnabled() ? `\u001b[${code}m${s}\u001b[0m` : s);
const red = paint('31');
const yellow = paint('33');
const cyan = paint('36');
const dim = paint('2');
const bold = paint('1');
const green = paint('32');

function label(f: Finding): string {
  const sev = f.severity.toUpperCase();
  const coloured = f.severity === 'error' ? red(sev) : f.severity === 'warning' ? yellow(sev) : cyan(sev);
  return `${bold(f.ruleId)} ${coloured}${f.advisory ? dim(' (advisory)') : ''}`;
}

export function formatConsole(report: Report, opts: { verbose?: boolean } = {}): string {
  const out: string[] = [];
  const header =
    report.mode === 'all-files'
      ? `RepoGuard ${report.tool.version}: auditing all files at ${report.head.slice(0, 12)}`
      : `RepoGuard ${report.tool.version}: ${report.mergeBase.slice(0, 12)}..${report.head === 'WORKTREE' ? 'working tree' : report.head.slice(0, 12)}`;
  out.push(bold(header), '');
  for (const f of report.findings) {
    out.push(`${label(f)} ${f.file}:${f.line}${f.endLine ? `-${f.endLine}` : ''} ${dim(`[${f.ruleName}, ${f.confidence} confidence]`)}`);
    out.push(`  ${f.message}`);
    for (const e of f.evidence) out.push(dim(`  Evidence: ${e}`));
    if (f.suggestion) out.push(`  ${green('Suggestion:')} ${f.suggestion}`);
    out.push('');
  }
  if (opts.verbose && report.suppressed.length) {
    out.push(bold('Suppressed findings'));
    for (const s of report.suppressed) out.push(dim(`  ${s.ruleId} ${s.file}:${s.line} ${s.message} — ${s.suppression}`));
    out.push('');
  }
  if (report.skipped.length) {
    const shown = opts.verbose ? report.skipped : report.skipped.slice(0, 10);
    out.push(bold(`Skipped checks (${report.skipped.length})`));
    for (const s of shown) out.push(dim(`  ${[s.ruleId, s.file].filter(Boolean).join(' ')}${s.ruleId || s.file ? ': ' : ''}${s.reason}`));
    if (shown.length < report.skipped.length) out.push(dim(`  … ${report.skipped.length - shown.length} more (use --verbose)`));
    out.push('');
  }
  for (const n of report.notes) out.push(dim(`Note: ${n}`));
  if (report.notes.length) out.push('');

  const blocking = report.findings.filter((f) => !f.advisory);
  const count = (sev: string, list: Finding[]) => list.filter((f) => f.severity === sev).length;
  out.push(
    `${report.findings.length} finding(s): ${count('error', blocking)} error, ${count('warning', blocking)} warning, ${count('info', blocking)} info, ` +
      `${report.findings.length - blocking.length} advisory; ${report.suppressed.length} suppressed. ${report.filesAnalyzed} file(s) analysed in ${(report.durationMs / 1000).toFixed(1)}s.`,
  );
  out.push(`Consistency score: ${report.score.total}/100${report.score.enforced ? '' : ' (informational)'}`);
  const status = report.gate.status === 'pass' ? green('PASS') : report.gate.status === 'fail' ? red('FAIL') : red('ERROR');
  out.push(`${bold('Quality gate:')} ${status}${report.gate.reasons.length ? ` — ${report.gate.reasons.join('\n')}` : ''}`);
  if (report.incomplete && report.gate.status !== 'error') out.push(yellow('Warning: analysis was incomplete; see skipped checks.'));
  return out.join('\n');
}
