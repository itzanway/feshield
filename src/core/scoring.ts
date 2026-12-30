import { categoryWeights, type RepoGuardConfig } from './config.js';
import type { Confidence, Finding, GateResult, Score, Severity } from './types.js';

const SEVERITY_POINTS: Record<Severity, number> = { error: 10, warning: 3, info: 0.5 };
const CONFIDENCE_FACTOR: Record<Confidence, number> = { high: 1, medium: 0.7, low: 0.4 };

/**
 * Informational score: each finding costs points by severity and confidence (advisory findings
 * half), and each category can cost at most its weight. Weights are configurable and uncalibrated.
 */
export function computeScore(findings: Finding[], config: RepoGuardConfig): Score {
  const weights = categoryWeights(config);
  const byCategory: Score['byCategory'] = {};
  for (const [cat, weight] of Object.entries(weights)) byCategory[cat] = { weight, penalty: 0 };
  for (const f of findings) {
    const entry = (byCategory[f.category] ??= { weight: 0, penalty: 0 });
    entry.penalty += SEVERITY_POINTS[f.severity] * CONFIDENCE_FACTOR[f.confidence] * (f.advisory ? 0.5 : 1);
  }
  let total = 100;
  for (const entry of Object.values(byCategory)) {
    entry.penalty = Math.round(Math.min(entry.weight, entry.penalty) * 10) / 10;
    total -= entry.penalty;
  }
  return { total: Math.max(0, Math.round(total)), byCategory, enforced: config.qualityGate.enforceScore };
}

export function evaluateGate(findings: Finding[], score: Score, config: RepoGuardConfig, analysisProblems: string[]): GateResult {
  const gate = config.qualityGate;
  const reasons: string[] = [];
  if (analysisProblems.length && gate.failOnAnalysisError) {
    return { status: 'error', reasons: ['Analysis incomplete:', ...analysisProblems.map((p) => `  ${p}`)] };
  }
  const blocking = findings.filter((f) => !f.advisory);
  const errors = blocking.filter((f) => f.severity === 'error');
  const warnings = blocking.filter((f) => f.severity === 'warning');
  if (gate.failOnError && errors.length) reasons.push(`${errors.length} blocking error${errors.length === 1 ? '' : 's'}`);
  if (gate.failOnWarning && warnings.length) reasons.push(`${warnings.length} warning${warnings.length === 1 ? '' : 's'} (fail-on-warning is enabled)`);
  if (gate.enforceScore && score.total < gate.minimumScore) reasons.push(`score ${score.total} is below the minimum of ${gate.minimumScore}`);
  return { status: reasons.length ? 'fail' : 'pass', reasons };
}
