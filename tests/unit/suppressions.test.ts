import { describe, expect, it } from 'vitest';
import { resolveConfig, parseConfigText } from '../../src/core/config.js';
import { applySuppressions, parseSuppressions } from '../../src/core/suppressions.js';
import type { Finding } from '../../src/core/types.js';

const finding = (over: Partial<Finding>): Finding => ({
  ruleId: 'FS003',
  ruleName: 'inline-styles',
  category: 'styling',
  severity: 'error',
  confidence: 'high',
  advisory: false,
  file: 'src/a.tsx',
  line: 3,
  message: 'm',
  evidence: [],
  fingerprint: 'fp',
  ...over,
});

describe('inline suppressions', () => {
  it('parses rules, reason and expiry', () => {
    const [s] = parseSuppressions('// feshield-disable-next-line FS003, FS006 -- third-party widget needs it [until 2030-01-01]\n<div style={{}} />');
    expect(s).toMatchObject({ kind: 'next-line', rules: ['FS003', 'FS006'], reason: 'third-party widget needs it', until: '2030-01-01', target: 2 });
    expect(s!.problem).toBeUndefined();
  });

  it('flags suppressions without a reason or with unknown rules', () => {
    expect(parseSuppressions('// feshield-disable-line FS003')[0]!.problem).toMatch(/no reason/);
    expect(parseSuppressions('// feshield-disable-file FSXXX -- why')[0]!.problem).toMatch(/unknown rule/);
  });

  it('suppresses only valid, unexpired, matching suppressions', () => {
    const { config } = resolveConfig(undefined, []);
    const content = 'a\n// feshield-disable-next-line FS003 -- legacy embed\nx\n// feshield-disable-next-line FS003\ny\n';
    const res = applySuppressions(
      [finding({ line: 3, fingerprint: '1' }), finding({ line: 5, fingerprint: '2' }), finding({ line: 3, ruleId: 'FS006', fingerprint: '3' })],
      config,
      new Map([['src/a.tsx', content]]),
      '2026-01-01',
    );
    expect(res.suppressed.map((f) => f.fingerprint)).toEqual(['1']);
    expect(res.kept.map((f) => f.fingerprint)).toEqual(['2', '3']);
  });

  it('never lets inline comments silence secrets or policy findings', () => {
    const { config } = resolveConfig(undefined, []);
    const res = applySuppressions(
      [finding({ ruleId: 'FS019', line: 2 })],
      config,
      new Map([['src/a.tsx', '// feshield-disable-next-line FS019 -- it is fine\nkey']]),
    );
    expect(res.kept).toHaveLength(1);
  });

  it('applies configured exceptions until they expire', () => {
    const { config } = resolveConfig(undefined, [
      { source: 'c', raw: parseConfigText("version: 1\nexceptions:\n  - { rule: FS003, files: 'src/**', reason: migration, expires: 2026-06-30 }\n", 'c') },
    ]);
    expect(applySuppressions([finding({})], config, new Map(), '2026-06-01').suppressed).toHaveLength(1);
    const later = applySuppressions([finding({})], config, new Map(), '2026-07-01');
    expect(later.kept).toHaveLength(1);
    expect(later.notes[0]).toMatch(/expired/);
  });
});
