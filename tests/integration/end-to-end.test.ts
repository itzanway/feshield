import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../src/cli.js';
import { GitError } from '../../src/core/git.js';
import { run } from '../../src/core/runner.js';
import { byRule, check, createRepo, FIXTURES, overlay, ruleIds, sh } from '../helpers/repo.js';

const BASE = path.join(FIXTURES, 'react-app/base');
const PR = path.join(FIXTURES, 'react-app/pr');

describe('vibe-coded pull request against a well-structured repository', () => {
  it('reports the expected problems with evidence and fails the gate', async () => {
    const report = await check(BASE, (repo) => overlay(repo, PR));
    expect(ruleIds(report)).toEqual(
      expect.arrayContaining([
        'RG002',
        'RG003',
        'RG004',
        'RG006',
        'RG008',
        'RG010',
        'RG011',
        'RG012',
        'RG015',
        'RG016',
        'RG017',
        'RG018',
        'RG019',
        'RG020',
        'RG021',
        'RG023',
        'RG024',
      ]),
    );
    expect(report.gate.status).toBe('fail');
    expect(report.incomplete).toBe(false);
    // Findings derived from the repository cite real baseline files.
    const reuse = byRule(report, 'RG002')[0]!;
    expect(reuse.message).toContain('src/components/Dropdown/Dropdown.tsx');
    const dup = byRule(report, 'RG004')[0]!;
    expect(dup.file).toBe('src/lib/money.ts');
    expect(dup.message).toContain('formatCurrency (src/utils/formatCurrency.ts:1)');
    for (const f of report.findings) {
      for (const e of f.evidence) {
        for (const cited of e.match(/src\/[\w/.-]+\.(?:tsx?|scss)/g) ?? []) {
          expect(readFileSync(path.join(BASE, cited), 'utf8').length, `${f.ruleId} cites ${cited}`).toBeGreaterThan(0);
        }
      }
    }
    // Advisory findings never block.
    expect(report.findings.filter((f) => f.advisory).every((f) => f.severity !== 'error')).toBe(true);
    // Every finding sits in a file the change touched.
    const changed = new Set([
      'src/components/CustomDropdown/CustomDropdown.tsx',
      'src/features/orders/OrdersDashboard.tsx',
      'src/lib/money.ts',
      'src/components/Button/Button.module.scss',
      'src/components/Button/Button.tsx',
      'src/utils/config.ts',
      'package.json',
      'tsconfig.json',
      '.eslintrc.json',
      'notes.tmp',
    ]);
    for (const f of report.findings) expect(changed.has(f.file), f.file).toBe(true);
  });

  it('produces stable fingerprints when unrelated lines move', async () => {
    const first = await check(BASE, (repo) => overlay(repo, PR));
    const second = await check(BASE, (repo) => {
      overlay(repo, PR);
      const p = path.join(repo.dir, 'src/features/orders/OrdersDashboard.tsx');
      writeFileSync(p, '// Orders overview for support staff.\n\n' + readFileSync(p, 'utf8'));
    });
    const key = (r: typeof first) =>
      r.findings
        .filter((f) => f.file === 'src/features/orders/OrdersDashboard.tsx' && f.ruleId !== 'RG008')
        .map((f) => f.fingerprint)
        .sort();
    expect(key(second)).toEqual(key(first));
  });

  it('passes a clean change', async () => {
    const report = await check(BASE, {
      'src/hooks/useOnlineStatus.ts':
        "import { useEffect, useState } from 'react';\n\nexport function useOnlineStatus(): boolean {\n  const [online, setOnline] = useState(navigator.onLine);\n  useEffect(() => {\n    const update = () => setOnline(navigator.onLine);\n    window.addEventListener('online', update);\n    window.addEventListener('offline', update);\n    return () => {\n      window.removeEventListener('online', update);\n      window.removeEventListener('offline', update);\n    };\n  }, []);\n  return online;\n}\n",
      'src/hooks/useOnlineStatus.test.ts':
        "import { useOnlineStatus } from './useOnlineStatus';\n\nit('exists', () => {\n  expect(useOnlineStatus).toBeDefined();\n});\n",
    });
    expect(report.findings).toEqual([]);
    expect(report.gate.status).toBe('pass');
    expect(report.score.total).toBe(100);
  });
});

describe('modes and failure handling', () => {
  it('audits every file in all-files mode without change-level rules', async () => {
    const repo = createRepo(BASE);
    try {
      const report = await run({ cwd: repo.dir, mode: 'all-files', noCache: true });
      expect(report.mode).toBe('all-files');
      const inline = byRule(report, 'RG003');
      expect(inline.map((f) => f.file)).toEqual(['src/legacy/LegacyBanner.tsx']);
      expect(byRule(report, 'RG014').map((f) => f.file)).toEqual(['src/legacy/LegacyBanner.tsx']);
      expect(byRule(report, 'RG010')).toEqual([]);
      expect(byRule(report, 'RG013')).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  it('checks uncommitted work with --head WORKTREE', async () => {
    const repo = createRepo(BASE);
    try {
      writeFileSync(path.join(repo.dir, 'src/utils/debug.ts'), "export const trace = () => console.log('x');\n");
      const report = await run({ cwd: repo.dir, base: 'main', head: 'WORKTREE', noCache: true });
      expect(byRule(report, 'RG018').map((f) => f.file)).toEqual(['src/utils/debug.ts']);
    } finally {
      repo.cleanup();
    }
  });

  it('explains a missing base commit instead of reporting a clean result', async () => {
    const repo = createRepo(BASE);
    try {
      await expect(run({ cwd: repo.dir, base: 'origin/does-not-exist', noCache: true })).rejects.toThrow(GitError);
      await expect(run({ cwd: repo.dir, base: 'origin/does-not-exist', noCache: true })).rejects.toThrow(/not available in this clone/);
    } finally {
      repo.cleanup();
    }
  });

  it('skips ignored paths', async () => {
    const report = await check(BASE, { 'src/generated/api.tsx': "export const X = () => <div style={{ color: 'red' }} />;\nconsole.log(1);\n" });
    expect(report.findings.filter((f) => f.file.startsWith('src/generated/'))).toEqual([]);
  });

  it('uses the index cache on a second run with identical results', async () => {
    const repo = createRepo(BASE);
    try {
      overlay(repo, PR);
      repo.commit('pr');
      const a = await run({ cwd: repo.dir, base: 'main' });
      const b = await run({ cwd: repo.dir, base: 'main' });
      expect(b.findings.map((f) => f.fingerprint)).toEqual(a.findings.map((f) => f.fingerprint));
      expect(sh(repo.dir, 'ls', ['.repoguard-cache']).trim()).toMatch(/^index-[0-9a-f]{40}-[0-9a-f]{16}\.json$/);
    } finally {
      repo.cleanup();
    }
  });
});

describe('command line', () => {
  let out: string;
  let cwd: string;
  let repoCleanup: () => void;
  const stdout: string[] = [];
  beforeEach(() => {
    out = mkdtempSync(path.join(os.tmpdir(), 'repoguard-out-'));
    const repo = createRepo(BASE);
    overlay(repo, PR);
    repo.commit('pr');
    cwd = process.cwd();
    process.chdir(repo.dir);
    repoCleanup = () => repo.cleanup();
    stdout.length = 0;
    vi.spyOn(process.stdout, 'write').mockImplementation((s: string | Uint8Array) => (stdout.push(String(s)), true));
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(cwd);
    repoCleanup();
    rmSync(out, { recursive: true, force: true });
  });

  it('exits 1 on a failed gate and writes JSON, SARIF and Markdown', async () => {
    const code = await main(['check', '--base', 'main', '--no-cache', '--format', 'json,sarif,markdown', '--output-dir', out]);
    expect(code).toBe(1);
    const json = JSON.parse(readFileSync(path.join(out, 'repoguard.json'), 'utf8'));
    expect(json.gate.status).toBe('fail');
    const sarif = JSON.parse(readFileSync(path.join(out, 'repoguard.sarif'), 'utf8'));
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs[0].tool.driver.rules).toHaveLength(24);
    expect(sarif.runs[0].results.length).toBe(json.findings.length);
    expect(sarif.runs[0].results[0].partialFingerprints['repoguard/v1']).toMatch(/^[0-9a-f]{20}$/);
    expect(readFileSync(path.join(out, 'repoguard.md'), 'utf8')).toMatch(/RepoGuard: FAIL/);
  });

  it('emits GitHub annotations', async () => {
    await main(['check', '--base', 'main', '--no-cache', '--format', 'github', '-q']);
    expect(stdout.join('')).toMatch(/^::error file=src\/components\/CustomDropdown\/CustomDropdown\.tsx,line=8,title=RG003 inline-styles::/m);
  });

  it('exits 2 for configuration errors and unknown rules', async () => {
    expect(await main(['check', '--base', 'main', '--only', 'RG999'])).toBe(2);
    writeFileSync(path.join(out, 'bad.yml'), 'version: 1\nrules:\n  RG003: loud\n');
    expect(await main(['check', '--base', 'main', '--config', path.join(out, 'bad.yml')])).toBe(2);
  });

  it('exits 0 when only advisory findings remain', async () => {
    expect(await main(['check', '--base', 'main', '--no-cache', '--only', 'RG002,RG016', '-q'])).toBe(0);
  });
});
