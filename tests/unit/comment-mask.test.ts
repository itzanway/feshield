import { describe, expect, it } from 'vitest';
import { commentMask } from '../../src/adapters/comment-mask.js';
import { parseSuppressions } from '../../src/core/suppressions.js';

describe('comment mask', () => {
  it('keeps comments and blanks code, preserving line positions', () => {
    const src = "const a = 1; // keep me\nconst b = '// not a comment';\n/* block */ const c = /\\/\\/ regex/;\n";
    const masked = commentMask('a.ts', src);
    expect(masked.length).toBe(src.length);
    expect(masked.split('\n').map((l) => l.trim())).toEqual(['// keep me', '', '/* block */', '']);
  });

  it('finds comments inside JSX expressions but not JSX text', () => {
    const src = 'export const X = () => (\n  <div>\n    {/* real */}\n    // just text\n  <b>// also text</b></div>\n);\n';
    const lines = commentMask('a.tsx', src)
      .split('\n')
      .map((l) => l.trim());
    expect(lines[2]).toBe('/* real */');
    expect(lines[3]).toBe('');
    expect(lines[4]).toBe('');
  });

  it('handles template literals and SCSS', () => {
    expect(commentMask('a.ts', 'const t = `// ${x} /* y */`;\n').trim()).toBe('');
    const scss = '.a {\n  // inline\n  content: "// no";\n}\n';
    expect(commentMask('a.scss', scss).split('\n')[1]!.trim()).toBe('// inline');
    expect(commentMask('a.scss', scss).split('\n')[2]!.trim()).toBe('');
  });
});

describe('suppressions only count in comments', () => {
  it('ignores directives quoted in strings', () => {
    const src = "const s = '// repoguard-disable-line RG003 -- why';\n// repoguard-disable-next-line RG006 -- design token pending\nconst c = 1;\n";
    const found = parseSuppressions(src, 'a.ts');
    expect(found.map((s) => s.rules)).toEqual([['RG006']]);
    expect(found[0]!.target).toBe(3);
  });
});
