import { describe, expect, it } from 'vitest';
import { resolveConfig, parseConfigText } from '../../src/core/config.js';
import { applySuppressions, parseSuppressions } from '../../src/core/suppressions.js';
import type { Finding } from '../../src/core/types.js';

const finding = (over: Partial<Finding>): Finding => ({
  ruleId: 'RG003',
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
    const [s] = parseSuppressions('// repoguard-disable-next-line RG003, RG006 -- third-party widget needs it [until 2030-01-01]\n<div style={{}} />');
    expect(s).toMatchObject({ kind: 'next-line', rules: ['RG003', 'RG006'], reason: 'third-party widget needs it', until: '2030-01-01', target: 2 });
    expect(s!.problem).toBeUndefined();
  });

  it('flags suppressions without a reason or with unknown rules', () => {
    expect(parseSuppressions('// repoguard-disable-line RG003')[0]!.problem).toMatch(/no reason/);
    expect(parseSuppressions('// repoguard-disable-file RGXXX -- why')[0]!.problem).toMatch(/unknown rule/);
  });

  it('suppresses only valid, unexpired, matching suppressions', () => {
    const { config } = resolveConfig(undefined, []);
    const content = 'a\n// repoguard-disable-next-line RG003 -- legacy embed\nx\n// repoguard-disable-next-line RG003\ny\n';
    const res = applySuppressions(
      [finding({ line: 3, fingerprint: '1' }), finding({ line: 5, fingerprint: '2' }), finding({ line: 3, ruleId: 'RG006', fingerprint: '3' })],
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
      [finding({ ruleId: 'RG019', line: 2 })],
      config,
      new Map([['src/a.tsx', '// repoguard-disable-next-line RG019 -- it is fine\nkey']]),
    );
    expect(res.kept).toHaveLength(1);
  });

  it('applies configured exceptions until they expire', () => {
    const { config } = resolveConfig(undefined, [
      { source: 'c', raw: parseConfigText("version: 1\nexceptions:\n  - { rule: RG003, files: 'src/**', reason: migration, expires: 2026-06-30 }\n", 'c') },
    ]);
    expect(applySuppressions([finding({})], config, new Map(), '2026-06-01').suppressed).toHaveLength(1);
    const later = applySuppressions([finding({})], config, new Map(), '2026-07-01');
    expect(later.kept).toHaveLength(1);
    expect(later.notes[0]).toMatch(/expired/);
  });
});
