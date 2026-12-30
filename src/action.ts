/**
 * GitHub Action entry point. Inputs arrive as INPUT_* environment variables and are passed to the
 * CLI as separate arguments (never through a shell), so PR-controlled values cannot inject commands.
 */
import path from 'node:path';
import { appendFileSync } from 'node:fs';
import { main } from './cli.js';

function input(name: string): string {
  return (process.env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] ?? '').trim();
}

async function runAction(): Promise<number> {
  const workdir = input('working-directory');
  if (workdir) process.chdir(path.resolve(process.env.GITHUB_WORKSPACE ?? process.cwd(), workdir));
  const base = input('base-sha') || (process.env.GITHUB_BASE_REF && `origin/${process.env.GITHUB_BASE_REF}`) || '';
  const head = input('head-sha') || 'HEAD';
  const outputDir = input('output-dir') || 'repoguard-report';
  const args = ['check', '--head', head, '--format', input('format') || 'github,sarif,json,markdown', '--output-dir', outputDir];
  if (base) args.push('--base', base);
  if (input('mode')) args.push('--mode', input('mode'));
  if (input('config')) args.push('--config', input('config'));
  if (input('org-config')) args.push('--org-config', input('org-config'));
  if (input('only')) args.push('--only', input('only'));
  process.env.REPOGUARD_HEAD_SHA = head;
  const code = await main(args);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `report-dir=${path.resolve(outputDir)}\nsarif-file=${path.resolve(outputDir, 'repoguard.sarif')}\n`);
  }
  // Warning-only rollout: report everything, never block, but still fail on analysis errors.
  if (code === 1 && input('fail-on-findings') === 'false') return 0;
  return code;
}

runAction().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`repoguard: ${(err as Error).stack}\n`);
    process.exitCode = 2;
  },
);
