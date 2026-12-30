import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { parseConfigText, validateConfig } from '../../src/core/config.js';
import { configYaml, newFileUrl, parseRepo, validBranch, workflowYaml, type Mode } from '../../site/generator.js';

const modes: Mode[] = ['warn', 'errors', 'strict'];
const flags = [false, true];

describe('setup page generator', () => {
  it('parses repository input', () => {
    expect(parseRepo('octo/app')).toBe('octo/app');
    expect(parseRepo('https://github.com/octo/app.git')).toBe('octo/app');
    expect(parseRepo('https://github.com/octo/app/tree/main/src')).toBe('octo/app');
    expect(parseRepo('git@github.com:octo/my.app.git')).toBe('octo/my.app');
    expect(parseRepo('not a repo')).toBeUndefined();
    expect(parseRepo('')).toBeUndefined();
    expect(validBranch('release/2.x')).toBe(true);
    expect(validBranch('a..b')).toBe(false);
  });

  it('produces a valid workflow for every option combination', () => {
    for (const mode of modes)
      for (const cache of flags)
        for (const keepReports of flags)
          for (const codeScanning of flags) {
            const wf = parse(workflowYaml({ mode, cache, keepReports, codeScanning }));
            expect(wf.permissions).toEqual({ contents: 'read' });
            const steps = wf.jobs.repoguard.steps as Array<Record<string, any>>;
            const guard = steps.find((s) => String(s.uses).startsWith('itzanway/ci-guard@'))!;
            expect(guard.with['fail-on-findings']).toBe(mode === 'warn' ? 'false' : 'true');
            expect(steps[0]!.with['fetch-depth']).toBe(0);
            expect(Boolean(wf.jobs['code-scanning'])).toBe(codeScanning);
            if (codeScanning) expect(steps.some((s) => s.uses === 'actions/upload-artifact@v4')).toBe(true);
          }
  });

  it('produces a configuration RepoGuard accepts', () => {
    for (const mode of modes)
      for (const layers of flags) {
        const text = configYaml({
          mode,
          layers,
          ignore: "src/legacy/**, src/it's/**",
          tokens: 'src/styles/tokens/**',
          apiClient: 'src/services/apiClient.ts',
        });
        const config = validateConfig(parseConfigText(text, 'gen'), 'gen');
        expect(config.qualityGate.failOnWarning).toBe(mode === 'strict');
        expect(config.analysis.ignore).toEqual(['src/legacy/**', "src/it's/**"]);
        expect(config.sharedModules[0]!.allowIn).toEqual(['src/services/**']);
        expect(config.architecture.layers.length).toBe(layers ? 4 : 0);
      }
    expect(validateConfig(parseConfigText(configYaml({ mode: 'warn' }), 'min'), 'min').version).toBe(1);
  });

  it('builds a GitHub new-file link that round-trips the content', () => {
    const content = workflowYaml({ mode: 'warn', cache: true });
    const url = new URL(newFileUrl('octo/app', 'release/2.x', '.github/workflows/repoguard.yml', content));
    expect(url.pathname).toBe('/octo/app/new/release/2.x');
    expect(url.searchParams.get('filename')).toBe('.github/workflows/repoguard.yml');
    expect(url.searchParams.get('value')).toBe(content);
  });
});
