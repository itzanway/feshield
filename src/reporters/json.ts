import type { Report } from '../core/types.js';

/** Machine-readable report; the schema is the Report type in src/core/types.ts. */
export function formatJson(report: Report): string {
  return JSON.stringify(report, null, 2);
}
