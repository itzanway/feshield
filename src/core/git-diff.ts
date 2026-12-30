import type { ChangeStatus, ChangedFile } from './types.js';
import { git, listWorktree } from './git.js';

interface NameStatus {
  status: ChangeStatus;
  path: string;
  oldPath?: string;
}

const STATUS: Record<string, ChangeStatus> = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  T: 'type-changed',
};

export function parseNameStatus(out: string): NameStatus[] {
  const parts = out.split('\0');
  const result: NameStatus[] = [];
  for (let i = 0; i < parts.length;) {
    const code = parts[i++];
    if (!code) continue;
    const status = STATUS[code[0]!];
    if (!status) {
      i++;
      continue;
    }
    if (status === 'renamed' || status === 'copied') {
      const oldPath = parts[i++]!;
      const newPath = parts[i++]!;
      result.push({ status, path: newPath, oldPath });
    } else {
      result.push({ status, path: parts[i++]! });
    }
  }
  return result;
}

export interface FileHunks {
  path: string;
  addedLines: Set<number>;
  additions: number;
  deletions: number;
  binary: boolean;
}

/**
 * Parses `git diff -U0` output into the set of head-side line numbers that were added or changed.
 * Paths are taken from the `+++ b/...` header; `/dev/null` means the file was deleted.
 */
export function parseUnifiedDiff(diff: string): Map<string, FileHunks> {
  const files = new Map<string, FileHunks>();
  let current: FileHunks | undefined;
  let headLine = 0;
  let pendingOld: string | undefined;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      current = undefined;
      pendingOld = undefined;
      continue;
    }
    if (line.startsWith('--- ')) {
      pendingOld = line.slice(4);
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4);
      const p = target === '/dev/null' ? stripPrefix(pendingOld ?? '') : stripPrefix(target);
      current = { path: p, addedLines: new Set(), additions: 0, deletions: 0, binary: false };
      files.set(p, current);
      continue;
    }
    if (line.startsWith('Binary files ')) {
      const m = / and (?:b\/)?(.+) differ$/.exec(line);
      if (m && m[1] !== '/dev/null') files.set(m[1]!, { path: m[1]!, addedLines: new Set(), additions: 0, deletions: 0, binary: true });
      continue;
    }
    if (!current) continue;
    if (line.startsWith('@@')) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (m) headLine = Number(m[1]);
      continue;
    }
    if (line.startsWith('+')) {
      current.addedLines.add(headLine++);
      current.additions++;
    } else if (line.startsWith('-')) {
      current.deletions++;
    } else if (line.startsWith(' ')) {
      headLine++;
    }
  }
  return files;
}

function stripPrefix(p: string): string {
  let s = p;
  if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
  return s.replace(/^[ab]\//, '');
}

/** Paths whose diff disappears when whitespace is ignored. */
export function whitespaceOnlyPaths(numstatAll: string, numstatIgnoringWs: string): Set<string> {
  const parse = (out: string) => {
    const m = new Map<string, number>();
    const parts = out.split('\0');
    for (let i = 0; i < parts.length; i++) {
      const rec = parts[i];
      if (!rec) continue;
      const [add, del, p] = rec.split('\t');
      if (p === undefined) continue;
      let filePath = p;
      if (p === '') {
        // rename: the next two NUL-separated fields are old and new paths
        i++;
        filePath = parts[++i] ?? '';
      }
      const n = add === '-' ? -1 : Number(add) + Number(del);
      m.set(filePath, n);
    }
    return m;
  };
  const all = parse(numstatAll);
  const ws = parse(numstatIgnoringWs);
  const out = new Set<string>();
  for (const [p, n] of all) if (n > 0 && (ws.get(p) ?? 0) === 0) out.add(p);
  return out;
}

const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv', '-M'];

/** Computes the change set between the merge base and the head commit (or the working tree). */
export async function computeChangedFiles(root: string, mergeBaseSha: string, head: string | 'WORKTREE'): Promise<ChangedFile[]> {
  const range = head === 'WORKTREE' ? [mergeBaseSha] : [mergeBaseSha, head];
  const statuses = parseNameStatus(git(root, ['diff', ...DIFF_FLAGS, '--name-status', '-z', ...range]));
  const hunks = parseUnifiedDiff(git(root, ['diff', ...DIFF_FLAGS, '-U0', ...range]));
  const wsOnly = whitespaceOnlyPaths(
    git(root, ['diff', ...DIFF_FLAGS, '--numstat', '-z', ...range]),
    git(root, ['diff', ...DIFF_FLAGS, '--numstat', '-z', '-w', '--ignore-blank-lines', ...range]),
  );

  const files: ChangedFile[] = statuses.map((s) => {
    const h = hunks.get(s.path);
    return {
      path: s.path,
      oldPath: s.oldPath,
      status: s.status,
      addedLines: h?.addedLines ?? new Set<number>(),
      additions: h?.additions ?? 0,
      deletions: h?.deletions ?? 0,
      whitespaceOnly: wsOnly.has(s.path),
      binary: h?.binary ?? false,
      ignored: false,
    };
  });

  if (head === 'WORKTREE') {
    // Untracked files are not part of `git diff`; treat them as added.
    const known = new Set(files.map((f) => f.path));
    const untracked = git(root, ['ls-files', '-z', '--others', '--exclude-standard']).split('\0').filter(Boolean);
    const sizes = new Map((await listWorktree(root)).map((e) => [e.path, e.size]));
    for (const p of untracked) {
      if (known.has(p) || !sizes.has(p)) continue;
      files.push({ path: p, status: 'added', addedLines: new Set(), additions: 0, deletions: 0, whitespaceOnly: false, binary: false, ignored: false });
    }
  }
  return files;
}

/** Marks every line of an added file (or of every file in all-files mode) as added. */
export function markAllLinesAdded(file: ChangedFile, content: string): void {
  const count = content.split('\n').length;
  file.addedLines = new Set(Array.from({ length: count }, (_, i) => i + 1));
  if (file.additions === 0) file.additions = count;
}
