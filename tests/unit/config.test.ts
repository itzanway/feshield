import { describe, expect, it } from 'vitest';
import { camelizeKeys, ConfigError, effectiveRuleSetting, EXAMPLE_CONFIG, parseConfigText, resolveConfig } from '../../src/core/config.js';

const layer = (yaml: string, source = '.feshield.yml') => ({ source, raw: parseConfigText(yaml, source) });

describe('configuration', () => {
  it('applies defaults when nothing is configured', () => {
    const { config } = resolveConfig(undefined, []);
    expect(config.analysis.scope).toBe('changed-files');
    expect(config.qualityGate.failOnError).toBe(true);
    expect(config.qualityGate.enforceScore).toBe(false);
    expect(effectiveRuleSetting(config, 'FS003')).toMatchObject({ enabled: true, severity: 'warning', advisory: false });
    expect(effectiveRuleSetting(config, 'FS009').enabled).toBe(false);
    expect(effectiveRuleSetting(config, 'FS002').advisory).toBe(true);
  });

  it('accepts the example configuration', () => {
    const { config } = resolveConfig(undefined, [layer(EXAMPLE_CONFIG)]);
    expect(effectiveRuleSetting(config, 'FS003').severity).toBe('error');
    expect(effectiveRuleSetting(config, 'FS005').severity).toBe('error');
  });

  it('converts kebab-case keys but keeps user data keys', () => {
    expect(
      camelizeKeys({
        'quality-gate': { 'fail-on-error': true },
        architecture: { aliases: { '@app-root/': 'src/' } },
        scoring: { weights: { 'error-handling': 3 } },
      }),
    ).toEqual({
      qualityGate: { failOnError: true },
      architecture: { aliases: { '@app-root/': 'src/' } },
      scoring: { weights: { 'error-handling': 3 } },
    });
  });

  it('rejects unknown rules, unknown keys and bad layer references with clear messages', () => {
    expect(() => resolveConfig(undefined, [layer('version: 1\nrules:\n  FS999: error\n')])).toThrow(/unknown rule "FS999"/);
    expect(() => resolveConfig(undefined, [layer('version: 1\nanalysis:\n  scopes: all\n')])).toThrow(ConfigError);
    expect(() => resolveConfig(undefined, [layer("version: 1\narchitecture:\n  layers:\n    - { name: ui, files: 'src/**', may-import: [nope] }\n")])).toThrow(
      /unknown layer "nope"/,
    );
    expect(() => resolveConfig(undefined, [layer('version: 2\n')])).toThrow(/version/);
    expect(() => parseConfigText('version: [1', 'x.yml')).toThrow(/invalid YAML/);
  });

  it('requires reasons and valid dates on exceptions', () => {
    expect(() => resolveConfig(undefined, [layer("version: 1\nexceptions:\n  - { rule: FS003, files: 'a/**', reason: '' }\n")])).toThrow(/reason/);
    expect(() => resolveConfig(undefined, [layer("version: 1\nexceptions:\n  - { rule: FS003, files: 'a/**', reason: legacy, expires: soon }\n")])).toThrow(
      /not a date/,
    );
  });

  it('lets organization config lock rules against repository overrides', () => {
    const org = layer('version: 1\nlocked-rules: [FS019, FS023]\nrules:\n  FS019: error\n', 'org.yml');
    const { config, notes } = resolveConfig(org, [layer('version: 1\nrules:\n  FS019: off\n  FS023: warning\n  FS003: error\n')]);
    expect(effectiveRuleSetting(config, 'FS019')).toMatchObject({ enabled: true, severity: 'error' });
    expect(effectiveRuleSetting(config, 'FS023').severity).toBe('error');
    expect(effectiveRuleSetting(config, 'FS003').severity).toBe('error');
    expect(notes.join('\n')).toMatch(/FS019 is locked/);
  });

  it('marks advisory rules as blocking once approved', () => {
    const { config } = resolveConfig(undefined, [layer('version: 1\nrules:\n  FS001: { approved: true, severity: error }\n')]);
    expect(effectiveRuleSetting(config, 'FS001')).toMatchObject({ advisory: false, approved: true, severity: 'error' });
  });
});
