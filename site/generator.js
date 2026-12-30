// Builds the files a repository needs to run RepoGuard. Pure functions, shared by the page and its tests.

export const ACTION_REF = 'itzanway/ci-guard@v1';
export const WORKFLOW_PATH = '.github/workflows/repoguard.yml';
export const CONFIG_PATH = '.repoguard.yml';

/** Accepts "owner/repo" or a GitHub URL; returns "owner/repo" or undefined. */
export function parseRepo(input) {
  const s = String(input ?? '')
    .trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  const m = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})(\/.*)?$/.exec(s);
  return m ? `${m[1]}/${m[2]}` : undefined;
}

export function validBranch(b) {
  return /^[A-Za-z0-9._\/-]{1,200}$/.test(b) && !b.includes('..') && !b.startsWith('/') && !b.endsWith('/');
}

/** YAML single-quoted scalar. */
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

const lines = (text) =>
  String(text ?? '')
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * opts: { mode: 'warn' | 'errors' | 'strict', cache: boolean, keepReports: boolean, codeScanning: boolean }
 */
export function workflowYaml(opts) {
  const block = opts.mode !== 'warn';
  const out = [
    '# RepoGuard: flags pull request changes that are inconsistent with this repository.',
    '# Docs: https://github.com/itzanway/ci-guard',
    'name: RepoGuard',
    '',
    'on:',
    '  pull_request:',
    '    types: [opened, synchronize, reopened]',
    '',
    'permissions:',
    '  contents: read',
    '',
    'jobs:',
    '  repoguard:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 15',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '        with:',
    '          fetch-depth: 0 # the merge base must be available',
    '          persist-credentials: false',
  ];
  if (opts.cache) {
    out.push(
      '      - uses: actions/cache@v4',
      '        with:',
      '          path: .repoguard-cache',
      '          key: repoguard-${{ github.event.pull_request.base.sha }}',
      '          restore-keys: repoguard-',
    );
  }
  out.push(
    `      - uses: ${ACTION_REF}`,
    '        with:',
    '          base-sha: ${{ github.event.pull_request.base.sha }}',
    '          head-sha: ${{ github.event.pull_request.head.sha }}',
    `          fail-on-findings: '${block}'${block ? '' : " # warning-only: change to 'true' to block merges"}`,
  );
  if (opts.keepReports || opts.codeScanning) {
    out.push(
      '      - name: Keep reports',
      '        if: always()',
      '        uses: actions/upload-artifact@v4',
      '        with:',
      '          name: repoguard-report',
      '          path: repoguard-report/',
      '          retention-days: 14',
    );
  }
  if (opts.codeScanning) {
    out.push(
      '',
      '  # Separate job: the only one with write access, and it never runs pull request code.',
      '  code-scanning:',
      '    needs: repoguard',
      '    if: always()',
      '    runs-on: ubuntu-latest',
      '    permissions:',
      '      security-events: write',
      '      actions: read',
      '      contents: read',
      '    steps:',
      '      - uses: actions/download-artifact@v4',
      '        with:',
      '          name: repoguard-report',
      '          path: repoguard-report',
      '      - uses: github/codeql-action/upload-sarif@v3',
      '        with:',
      '          sarif_file: repoguard-report/repoguard.sarif',
      '          category: repoguard',
    );
  }
  return out.join('\n') + '\n';
}

/**
 * opts: { mode, ignore: string, tokens: string, apiClient: string, layers: boolean }
 */
export function configYaml(opts) {
  const out = [
    '# RepoGuard configuration: https://github.com/itzanway/ci-guard#configuration',
    '# CI reads this file from the base branch, so edits take effect after they are merged.',
    'version: 1',
  ];
  const ignore = lines(opts.ignore);
  if (ignore.length) out.push('', 'analysis:', '  ignore:', ...ignore.map((g) => `    - ${q(g)}`));

  const tokens = lines(opts.tokens);
  if (tokens.length) out.push('', 'tokens:', '  files:', ...tokens.map((g) => `    - ${q(g)}`));

  const api = String(opts.apiClient ?? '').trim();
  if (api) {
    const dir = api.includes('/') ? api.slice(0, api.lastIndexOf('/')) : '';
    out.push(
      '',
      'shared-modules:',
      '  - name: API client',
      `    module: ${q(api)}`,
      '    replaces: [axios, fetch]',
      `    allow-in: [${q(dir ? `${dir}/**` : api)}]`,
    );
  }

  if (opts.layers) {
    out.push(
      '',
      '# Example layering. Adjust the paths to your project, or delete this block.',
      'architecture:',
      '  layers:',
      "    - { name: components, files: 'src/components/**', may-import: [hooks, utils] }",
      "    - { name: hooks, files: 'src/hooks/**', may-import: [services, utils] }",
      "    - { name: services, files: 'src/services/**', may-import: [utils] }",
      "    - { name: utils, files: 'src/utils/**' }",
    );
  }

  out.push(
    '',
    'quality-gate:',
    '  fail-on-error: true',
    `  fail-on-warning: ${opts.mode === 'strict'}`,
    '  fail-on-analysis-error: true',
  );
  return out.join('\n') + '\n';
}

/** Link that opens GitHub's "create new file" editor with the file pre-filled. */
export function newFileUrl(repo, branch, filename, content) {
  const ref = branch.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/${repo}/new/${ref}?filename=${encodeURIComponent(filename)}&value=${encodeURIComponent(content)}`;
}
