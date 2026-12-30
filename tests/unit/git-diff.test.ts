import { describe, expect, it } from 'vitest';
import { parseNameStatus, parseUnifiedDiff, whitespaceOnlyPaths } from '../../src/core/git-diff.js';

describe('parseUnifiedDiff', () => {
  it('maps added and modified lines to head line numbers', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -2,0 +3,2 @@',
      '+const x = 1;',
      '+const y = 2;',
      '@@ -10 +12 @@',
      '-old',
      '+new',
      'diff --git a/src/gone.ts b/src/gone.ts',
      '--- a/src/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
    ].join('\n');
    const files = parseUnifiedDiff(diff);
    expect([...files.get('src/a.ts')!.addedLines]).toEqual([3, 4, 12]);
    expect(files.get('src/a.ts')!.additions).toBe(3);
    expect(files.get('src/a.ts')!.deletions).toBe(1);
    expect(files.get('src/gone.ts')!.addedLines.size).toBe(0);
  });

  it('marks binary files', () => {
    const files = parseUnifiedDiff('diff --git a/x.png b/x.png\nBinary files a/x.png and b/x.png differ\n');
    expect(files.get('x.png')!.binary).toBe(true);
  });
});

describe('parseNameStatus', () => {
  it('parses renames and plain statuses from -z output', () => {
    const out = ['M', 'src/a.ts', 'R087', 'src/old.ts', 'src/new.ts', 'A', 'src/b.ts', 'D', 'src/c.ts', ''].join('\0');
    expect(parseNameStatus(out)).toEqual([
      { status: 'modified', path: 'src/a.ts' },
      { status: 'renamed', path: 'src/new.ts', oldPath: 'src/old.ts' },
      { status: 'added', path: 'src/b.ts' },
      { status: 'deleted', path: 'src/c.ts' },
    ]);
  });
});

describe('whitespaceOnlyPaths', () => {
  it('finds files whose diff disappears when whitespace is ignored', () => {
    const all = ['3\t3\tsrc/a.ts', '1\t0\tsrc/b.ts', ''].join('\0');
    const ws = ['1\t0\tsrc/b.ts', ''].join('\0');
    expect([...whitespaceOnlyPaths(all, ws)]).toEqual(['src/a.ts']);
  });
});
