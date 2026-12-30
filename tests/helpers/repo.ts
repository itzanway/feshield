import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, type RunOptions } from '../../src/core/runner.js';
import type { Finding, Report } from '../../src/core/types.js';

export const FIXTURES = fileURLToPath(new URL('../fixtures', import.meta.url));

export function sh(cwd: string, cmd: string, args: string[]): string {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' },
  });
}

export interface TempRepo {
  dir: string;
  base: string;
  head: string;
  write(files: Record<string, string>): void;
  remove(paths: string[]): void;
  commit(message: string): string;
  cleanup(): void;
}

/** Creates a git repository whose first commit (on main) is the given files or fixture directory. */
export function createRepo(base: Record<string, string> | string): TempRepo {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'repoguard-test-'));
  sh(dir, 'git', ['init', '-q', '-b', 'main']);
  sh(dir, 'git', ['config', 'commit.gpgsign', 'false']);
  const repo: TempRepo = {
    dir,
    base: '',
    head: '',
    write(files) {
      for (const [p, content] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
        writeFileSync(path.join(dir, p), content);
      }
    },
    remove(paths) {
      for (const p of paths) rmSync(path.join(dir, p), { force: true });
    },
    commit(message) {
      sh(dir, 'git', ['add', '-A']);
      sh(dir, 'git', ['commit', '-q', '--allow-empty', '-m', message]);
      repo.head = sh(dir, 'git', ['rev-parse', 'HEAD']).trim();
      return repo.head;
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
  if (typeof base === 'string') cpSync(base, dir, { recursive: true });
  else repo.write(base);
  repo.base = repo.commit('base');
  sh(dir, 'git', ['checkout', '-q', '-b', 'feature']);
  return repo;
}

/** Applies a fixture overlay directory on top of the working tree. */
export function overlay(repo: TempRepo, dir: string): void {
  cpSync(dir, repo.dir, { recursive: true });
}

/**
 * Commits `base` on main, applies `change` on a feature branch (null deletes a file),
 * runs RepoGuard against main, and cleans up.
 */
export async function check(
  base: Record<string, string> | string,
  change: Record<string, string | null> | ((repo: TempRepo) => void),
  opts: Partial<RunOptions> = {},
): Promise<Report> {
  const repo = createRepo(base);
  try {
    if (typeof change === 'function') change(repo);
    else {
      const deletions = Object.entries(change)
        .filter(([, v]) => v === null)
        .map(([k]) => k);
      repo.remove(deletions);
      repo.write(Object.fromEntries(Object.entries(change).filter(([, v]) => v !== null)) as Record<string, string>);
    }
    repo.commit('change');
    return await run({ cwd: repo.dir, base: 'main', noCache: true, ...opts });
  } finally {
    repo.cleanup();
  }
}

export function byRule(report: Report, id: string): Finding[] {
  return report.findings.filter((f) => f.ruleId === id);
}

export function ruleIds(report: Report): string[] {
  return [...new Set(report.findings.map((f) => f.ruleId))].sort();
}
