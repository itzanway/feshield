import { spawn, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export class GitError extends Error {
  constructor(
    message: string,
    readonly stderr = '',
  ) {
    super(stderr ? `${message}: ${stderr.trim()}` : message);
    this.name = 'GitError';
  }
}

const MAX_BUFFER = 1024 * 1024 * 1024;

/** Environment for git subprocesses: no pager, no prompts, no user hooks or external diff drivers. */
const GIT_ENV = {
  ...process.env,
  GIT_PAGER: 'cat',
  GIT_TERMINAL_PROMPT: '0',
  GIT_EXTERNAL_DIFF: '',
  GIT_CONFIG_NOSYSTEM: '1',
  LC_ALL: 'C',
};

/** Per-invocation config: stable output, and no repository-configured programs (hooks, fsmonitor). */
const GIT_SAFE_CONFIG = ['-c', 'core.quotepath=off', '-c', 'diff.noprefix=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

export function git(cwd: string, args: string[], allowFailure = false): string {
  const res = spawnSync('git', [...GIT_SAFE_CONFIG, ...args], {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
  });
  if (res.error) throw new GitError(`git ${args[0]} failed to start (${res.error.message})`);
  if (res.status !== 0) {
    if (allowFailure) return '';
    throw new GitError(`git ${args.join(' ')} exited with ${res.status}`, res.stderr);
  }
  return res.stdout;
}

export function repoRoot(cwd: string): string {
  const out = git(cwd, ['rev-parse', '--show-toplevel'], true).trim();
  if (!out) throw new GitError(`${cwd} is not inside a git repository`);
  return out;
}

export function isShallow(root: string): boolean {
  return git(root, ['rev-parse', '--is-shallow-repository'], true).trim() === 'true';
}

/** Resolves a ref to a commit SHA, with an explanation when the commit is not available locally. */
export function resolveCommit(root: string, ref: string): string {
  const sha = git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], true).trim();
  if (sha) return sha;
  const hint = isShallow(root)
    ? ' The clone is shallow: fetch more history (actions/checkout with fetch-depth: 0) or fetch the base commit explicitly.'
    : ' Fetch the ref first (e.g. git fetch origin <branch>).';
  throw new GitError(`commit "${ref}" is not available in this clone.${hint}`);
}

export function mergeBase(root: string, a: string, b: string): string {
  const out = git(root, ['merge-base', a, b], true).trim();
  if (out) return out;
  const hint = isShallow(root) ? ' The clone is shallow; fetch full history (fetch-depth: 0).' : '';
  throw new GitError(`no merge base between ${a.slice(0, 12)} and ${b.slice(0, 12)}.${hint}`);
}

/** Picks a sensible default base for local runs: the upstream default branch, else HEAD. */
export function defaultBaseRef(root: string): string {
  const candidates = ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'];
  for (const c of candidates) {
    if (git(root, ['rev-parse', '--verify', '--quiet', `${c}^{commit}`], true).trim()) return c;
  }
  return 'HEAD';
}

export interface TreeEntry {
  path: string;
  size: number;
}

/** Lists regular files (no symlinks, no submodules) in a commit. */
export function listTree(root: string, sha: string): TreeEntry[] {
  const out = git(root, ['ls-tree', '-r', '-z', '-l', '--full-tree', sha]);
  const entries: TreeEntry[] = [];
  for (const record of out.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const [mode, type, , size] = record.slice(0, tab).split(/\s+/);
    if (type !== 'blob') continue;
    if (mode !== '100644' && mode !== '100755') continue;
    entries.push({ path: record.slice(tab + 1), size: Number(size) || 0 });
  }
  return entries;
}

/** Lists files in the working tree (tracked plus untracked, honouring .gitignore), skipping symlinks. */
export async function listWorktree(root: string): Promise<TreeEntry[]> {
  const out = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  const paths = [...new Set(out.split('\0').filter(Boolean))];
  const entries: TreeEntry[] = [];
  await Promise.all(
    paths.map(async (p) => {
      try {
        const st = await fs.lstat(path.join(root, p));
        if (st.isFile()) entries.push({ path: p, size: st.size });
      } catch {
        // deleted in the worktree but still in the index
      }
    }),
  );
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

/** Reads many blobs from one commit with a single `git cat-file --batch` process. */
export function readBlobs(root: string, sha: string, paths: string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (paths.length === 0) return Promise.resolve(result);
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...GIT_SAFE_CONFIG, 'cat-file', '--batch'], { cwd: root, env: GIT_ENV });
    const chunks: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    child.on('error', (e) => reject(new GitError(`git cat-file failed to start (${e.message})`)));
    child.on('close', (code) => {
      if (code !== 0) return reject(new GitError(`git cat-file exited with ${code}`, stderr));
      const buf = Buffer.concat(chunks);
      let offset = 0;
      for (const p of paths) {
        const nl = buf.indexOf(0x0a, offset);
        if (nl < 0) break;
        const header = buf.toString('utf8', offset, nl);
        offset = nl + 1;
        if (header.endsWith(' missing') || header.endsWith(' ambiguous')) continue;
        const size = Number(header.split(' ')[2]);
        const content = buf.subarray(offset, offset + size);
        offset += size + 1;
        if (!content.includes(0)) result.set(p, content.toString('utf8'));
      }
      resolve(result);
    });
    // Paths containing newlines cannot be requested through the batch protocol.
    const request = paths.map((p) => (p.includes('\n') ? 'invalid\n' : `${sha}:${p}\n`)).join('');
    child.stdin.end(request);
  });
}

/** Reads files from the working tree, refusing anything that resolves outside the repository. */
export async function readWorktreeFiles(root: string, paths: string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const realRoot = await fs.realpath(root);
  await Promise.all(
    paths.map(async (p) => {
      const abs = path.join(root, p);
      try {
        const st = await fs.lstat(abs);
        if (!st.isFile()) return;
        const real = await fs.realpath(abs);
        if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return;
        const buf = await fs.readFile(real);
        if (!buf.includes(0)) result.set(p, buf.toString('utf8'));
      } catch {
        // unreadable files are reported as skipped by the caller
      }
    }),
  );
  return result;
}

export function readBlob(root: string, sha: string, p: string): string | undefined {
  const res = spawnSync('git', [...GIT_SAFE_CONFIG, 'show', `${sha}:${p}`], { cwd: root, env: GIT_ENV, maxBuffer: MAX_BUFFER });
  if (res.status !== 0 || !res.stdout) return undefined;
  const buf = res.stdout as Buffer;
  return buf.includes(0) ? undefined : buf.toString('utf8');
}
