import { describe, expect, it } from 'vitest';
import { looksLikeCode } from '../../src/analyzers/comments.js';
import { caseMatches, classifyPath, nameCase, stem } from '../../src/context/classify.js';
import { createResolver } from '../../src/context/resolver.js';
import { baselineFilter } from '../../src/core/runner.js';
import { computeScore, evaluateGate } from '../../src/core/scoring.js';
import { resolveConfig } from '../../src/core/config.js';
import type { ChangedFile, Finding, RawFinding } from '../../src/core/types.js';
import { normaliseColor } from '../../src/adapters/scss/parse.js';

describe('commented-out code detection', () => {
  it.each(['const total = items.reduce((s, i) => s + i.price, 0);', 'setOrders(legacyOrders);', 'if (user) { logout(); }', 'return <Header title={title} />;'])(
    'treats %s as code',
    (body) => {
      expect(looksLikeCode(body, true)).toBe(true);
    },
  );
  it.each([
    'TODO: handle the empty state (see design doc)',
    'We retry three times because the API is flaky.',
    'e.g. foo(bar)',
    'See https://example.com/docs',
    'Header',
  ])('treats %s as prose', (body) => {
    expect(looksLikeCode(body, true)).toBe(false);
  });
});

describe('file classification', () => {
  it('classifies by path', () => {
    expect(classifyPath('src/a/Button.test.tsx')).toBe('test');
    expect(classifyPath('src/__tests__/x.ts')).toBe('test');
    expect(classifyPath('src/Button.stories.tsx')).toBe('story');
    expect(classifyPath('src/styles/_tokens.scss')).toBe('style');
    expect(classifyPath('src/hooks/useThing.ts')).toBe('hook');
    expect(classifyPath('vite.config.ts')).toBe('config');
  });
  it('detects naming styles', () => {
    expect(nameCase('OrderList')).toBe('PascalCase');
    expect(nameCase('orderList')).toBe('camelCase');
    expect(nameCase('order-list')).toBe('kebab-case');
    expect(nameCase('order_list')).toBe('snake_case');
    expect(nameCase('orders')).toBe('flat');
    expect(caseMatches('flat', 'kebab-case')).toBe(true);
    expect(caseMatches('flat', 'PascalCase')).toBe(false);
    expect(stem('src/a/Button.module.scss')).toBe('Button');
    expect(stem('src/a/_tokens.scss')).toBe('tokens');
  });
});

describe('import resolution', () => {
  const files = new Set(['src/a.ts', 'src/b/index.tsx', 'src/c.tsx', 'src/styles/_tokens.scss', 'packages/ui/src/x.ts']);
  const r = createResolver(files, [{ baseDir: '.', baseUrl: '.', paths: { '@/*': ['src/*'] } }], { '~ui/': 'packages/ui/src/' });
  it('resolves relative, index, alias, ESM-style and partial imports', () => {
    expect(r.resolve('src/c.tsx', './a')).toBe('src/a.ts');
    expect(r.resolve('src/c.tsx', './a.js')).toBe('src/a.ts');
    expect(r.resolve('src/c.tsx', './b')).toBe('src/b/index.tsx');
    expect(r.resolve('src/x/y.tsx', '@/c')).toBe('src/c.tsx');
    expect(r.resolve('src/c.tsx', '~ui/x')).toBe('packages/ui/src/x.ts');
    expect(r.resolve('src/c.tsx', './styles/tokens')).toBe('src/styles/_tokens.scss');
    expect(r.resolve('src/c.tsx', 'react')).toBeUndefined();
    expect(r.resolve('src/c.tsx', '../../outside')).toBeUndefined();
  });
});

describe('baseline comparison', () => {
  const file = {
    path: 'a.tsx',
    status: 'modified',
    addedLines: new Set([5]),
    additions: 1,
    deletions: 0,
    whitespaceOnly: false,
    binary: false,
    ignored: false,
  } as ChangedFile;
  const f = (line: number, key: string): RawFinding => ({ file: 'a.tsx', line, key, message: key, scope: 'line' });
  it('drops findings that existed before or are not on changed lines', () => {
    expect(baselineFilter([f(2, 'k'), f(5, 'k')], [f(2, 'k')], file, 'changed-files').map((x) => x.line)).toEqual([5]);
    expect(baselineFilter([f(5, 'k')], [f(9, 'k')], file, 'changed-files')).toEqual([]); // moved, not new
    expect(baselineFilter([f(3, 'other')], [], file, 'changed-files')).toEqual([]); // untouched line
    expect(baselineFilter([{ ...f(1, 'file'), scope: 'file' }], [], file, 'changed-files')).toHaveLength(1);
  });
});

describe('score and gate', () => {
  const { config } = resolveConfig(undefined, []);
  const mk = (over: Partial<Finding>): Finding => ({
    ruleId: 'FS003',
    ruleName: 'x',
    category: 'styling',
    severity: 'warning',
    confidence: 'high',
    advisory: false,
    file: 'a',
    line: 1,
    message: '',
    evidence: [],
    fingerprint: Math.random().toString(),
    ...over,
  });
  it('caps penalties per category', () => {
    const many = Array.from({ length: 50 }, () => mk({ severity: 'error' }));
    expect(computeScore(many, config).byCategory.styling!.penalty).toBe(15);
    expect(computeScore([], config).total).toBe(100);
  });
  it('fails only on blocking errors and reports analysis failures as errors', () => {
    const score = computeScore([], config);
    expect(evaluateGate([mk({ severity: 'error', advisory: true })], score, config, []).status).toBe('pass');
    expect(evaluateGate([mk({ severity: 'error' })], score, config, []).status).toBe('fail');
    expect(evaluateGate([], score, config, ['FS003 failed']).status).toBe('error');
  });
  it('normalises colours', () => {
    expect(normaliseColor('#FFF')).toBe('#ffffff');
    expect(normaliseColor('#ffffffff')).toBe('#ffffff');
  });
});
