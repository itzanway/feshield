import { RULE_CATALOG, ALL_RULE_IDS } from '../rules/catalog.js';
import type { Report, Severity } from '../core/types.js';

const LEVEL: Record<Severity, 'error' | 'warning' | 'note'> = { error: 'error', warning: 'warning', info: 'note' };
/** Set REPOGUARD_DOCS_URL to the published rule documentation to link rules from code scanning. */
const HELP_URI = process.env.REPOGUARD_DOCS_URL;

/** SARIF 2.1.0 for GitHub code scanning and other SARIF consumers. */
export function formatSarif(report: Report): string {
  const ruleIndex = new Map(ALL_RULE_IDS.map((id, i) => [id, i]));
  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'RepoGuard',
            version: report.tool.version,
            ...(HELP_URI ? { informationUri: HELP_URI } : {}),
            rules: ALL_RULE_IDS.map((id) => {
              const m = RULE_CATALOG[id];
              return {
                id,
                name: m.name,
                shortDescription: { text: m.description },
                ...(HELP_URI ? { helpUri: `${HELP_URI}#${id.toLowerCase()}` } : {}),
                defaultConfiguration: { level: LEVEL[m.defaultSeverity] },
                properties: { category: m.category, advisory: m.advisoryByDefault },
              };
            }),
          },
        },
        automationDetails: { id: `repoguard/${report.mode}` },
        ...(report.head !== 'WORKTREE' && process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
          ? { versionControlProvenance: [{ repositoryUri: `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}`, revisionId: report.head }] }
          : {}),
        results: report.findings.map((f) => ({
          ruleId: f.ruleId,
          ruleIndex: ruleIndex.get(f.ruleId),
          level: f.advisory ? 'note' : LEVEL[f.severity],
          message: {
            text: [f.message, ...f.evidence.map((e) => `Evidence: ${e}`), f.suggestion ? `Suggestion: ${f.suggestion}` : ''].filter(Boolean).join('\n'),
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file, uriBaseId: '%SRCROOT%' },
                region: { startLine: Math.max(1, f.line), ...(f.endLine ? { endLine: f.endLine } : {}), ...(f.column ? { startColumn: f.column } : {}) },
              },
            },
          ],
          partialFingerprints: { 'repoguard/v1': f.fingerprint },
          properties: { confidence: f.confidence, advisory: f.advisory, category: f.category },
        })),
        invocations: [
          {
            executionSuccessful: !report.incomplete,
            toolExecutionNotifications: report.skipped.slice(0, 200).map((s) => ({
              level: 'warning',
              message: { text: `${s.ruleId ? `${s.ruleId}: ` : ''}${s.reason}` },
              ...(s.file ? { locations: [{ physicalLocation: { artifactLocation: { uri: s.file } } }] } : {}),
            })),
          },
        ],
      },
    ],
  };
  return JSON.stringify(sarif, null, 2);
}
