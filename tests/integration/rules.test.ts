import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { byRule, check, FIXTURES } from '../helpers/repo.js';

/**
 * Each case starts from the "well-engineered" React fixture on main, applies a small change on a
 * feature branch, and asserts what RepoGuard reports. Every rule has positive and negative cases.
 */
const BASE = path.join(FIXTURES, 'react-app/base');

const read = (p: string) => readFileSync(path.join(BASE, p), 'utf8');

describe('RG001 file placement', () => {
  it('flags a hook outside the directories hooks live in (advisory)', async () => {
    const r = await check(BASE, {
      'src/lib/useCart.ts': "import { useState } from 'react';\nexport function useCart() {\n  return useState<string[]>([]);\n}\n",
    });
    const f = byRule(r, 'RG001');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ file: 'src/lib/useCart.ts', advisory: true });
    expect(f[0]!.evidence.join()).toMatch(/src\/hooks/);
  });

  it('accepts a hook next to the existing hooks', async () => {
    const r = await check(BASE, {
      'src/hooks/useCart.ts': "import { useState } from 'react';\nexport function useCart() {\n  return useState<string[]>([]);\n}\n",
    });
    expect(byRule(r, 'RG001')).toHaveLength(0);
  });

  it('enforces configured placement rules as blocking', async () => {
    const r = await check(
      {
        ...{
          '.repoguard.yml': "version: 1\nrules:\n  RG001: error\nstructure:\n  placement:\n    - files: 'src/**/use*.ts'\n      allowed: ['src/hooks/**']\n",
        },
        'src/hooks/useA.ts': 'export const x = 1;\n',
      },
      { 'src/feature/useB.ts': "import { useState } from 'react';\nexport function useB() { return useState(0); }\n" },
    );
    expect(byRule(r, 'RG001')[0]).toMatchObject({ advisory: false, severity: 'error' });
    expect(r.gate.status).toBe('fail');
  });
});

describe('RG002 component reuse', () => {
  it('cites the existing component a new one resembles', async () => {
    const r = await check(BASE, {
      'src/components/SelectBox/SelectBox.tsx':
        'import { useState } from \'react\';\nexport function CustomDropdown({ options, value, onChange }: { options: { label: string; value: string }[]; value?: string; onChange: (v: string) => void }) {\n  const [open, setOpen] = useState(false);\n  return (\n    <div>\n      <button type="button" onClick={() => setOpen(!open)}>{value}</button>\n      {open && <ul>{options.map((o) => <li key={o.value} onClick={() => onChange(o.value)}>{o.label}</li>)}</ul>}\n    </div>\n  );\n}\n',
    });
    const f = byRule(r, 'RG002');
    expect(f).toHaveLength(1);
    expect(f[0]!.message).toContain('src/components/Dropdown/Dropdown.tsx');
    expect(f[0]!.advisory).toBe(true);
  });

  it('does not flag an unrelated new component', async () => {
    const r = await check(BASE, {
      'src/components/Avatar/Avatar.tsx':
        "import styles from './Avatar.module.scss';\nexport function Avatar({ src, name }: { src: string; name: string }) {\n  return <img className={styles.avatar} src={src} alt={name} />;\n}\n",
    });
    expect(byRule(r, 'RG002')).toHaveLength(0);
  });
});

describe('RG003 inline styles', () => {
  it('flags static inline styles and tolerates dynamic ones', async () => {
    const r = await check(BASE, {
      'src/features/orders/Badge.tsx':
        "export function Badge({ size }: { size: number }) {\n  return (\n    <span>\n      <i style={{ width: size, height: size }} />\n      <b style={{ '--badge-size': `${size}px` } as React.CSSProperties} />\n      <em style={{ color: 'red', fontWeight: 700 }}>!</em>\n    </span>\n  );\n}\n",
    });
    const f = byRule(r, 'RG003');
    expect(f.map((x) => x.line)).toEqual([6]);
    expect(f[0]!.severity).toBe('error'); // configured in the fixture's .repoguard.yml
  });

  it('does not report existing inline styles in a file that was edited elsewhere', async () => {
    const r = await check(BASE, {
      'src/legacy/LegacyBanner.tsx': read('src/legacy/LegacyBanner.tsx').replace(
        'const title = text.toUpperCase();',
        'const title = text.trim().toUpperCase();',
      ),
    });
    expect(byRule(r, 'RG003')).toHaveLength(0);
  });

  it('does not report an existing inline style when its line is edited but not worsened', async () => {
    const r = await check(BASE, {
      'src/legacy/LegacyBanner.tsx': read('src/legacy/LegacyBanner.tsx').replace(
        "<div style={{ padding: '12px', background: '#fafafa' }}>",
        "<div style={{ padding: '12px', background: '#fafafa' }} data-legacy>",
      ),
    });
    expect(byRule(r, 'RG003')).toHaveLength(0);
  });

  it('honours an inline suppression with a reason', async () => {
    const r = await check(BASE, {
      'src/features/orders/Embed.tsx':
        'export function Embed() {\n  // repoguard-disable-next-line RG003 -- third-party widget requires inline sizing\n  return <iframe title="x" style={{ border: 0 }} />;\n}\n',
    });
    expect(byRule(r, 'RG003')).toHaveLength(0);
    expect(r.suppressed.map((s) => s.ruleId)).toContain('RG003');
  });
});

describe('RG004 duplicate logic', () => {
  it('flags a renamed copy of an existing function', async () => {
    const copy = read('src/utils/formatCurrency.ts')
      .replace(/formatCurrency/g, 'toMoney')
      .replace(/amount/g, 'value')
      .replace(/formatter/g, 'fmt');
    const r = await check(BASE, { 'src/features/orders/money.ts': copy });
    const f = byRule(r, 'RG004');
    expect(f).toHaveLength(1);
    expect(f[0]!.message).toMatch(/structurally identical to formatCurrency \(src\/utils\/formatCurrency\.ts:1\)/);
  });

  it('does not flag different logic', async () => {
    const r = await check(BASE, {
      'src/utils/sum.ts': 'export function sum(values: number[]): number {\n  let total = 0;\n  for (const v of values) total += v;\n  return total;\n}\n',
    });
    expect(byRule(r, 'RG004')).toHaveLength(0);
  });
});

describe('RG005 layers and cycles', () => {
  it('blocks an import from a layer that may not be used', async () => {
    const r = await check(BASE, { 'src/utils/label.ts': "import { Button } from '../components/Button';\nexport const label = typeof Button;\n" });
    const f = byRule(r, 'RG005');
    expect(f[0]).toMatchObject({ severity: 'error', file: 'src/utils/label.ts', line: 1 });
    expect(r.gate.status).toBe('fail');
  });

  it('reports a newly created import cycle with the cycle path', async () => {
    const r = await check(
      { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': "import { a } from './a';\nexport const b = a + 1;\n" },
      { 'src/a.ts': "import { b } from './b';\nexport const a = 1;\nexport const c = b;\n" },
    );
    const f = byRule(r, 'RG005');
    expect(f[0]!.evidence[0]).toBe('src/a.ts → src/b.ts → src/a.ts');
    expect(f[0]!.severity).toBe('warning');
  });
});

describe('RG006 hardcoded values', () => {
  it('suggests the matching design token for a hardcoded SCSS colour', async () => {
    const r = await check(BASE, {
      'src/components/Card/Card.module.scss': read('src/components/Card/Card.module.scss') + '\n.title {\n  color: #1A73E8;\n}\n',
    });
    const f = byRule(r, 'RG006');
    expect(f[0]!.suggestion).toContain('$color-primary');
    expect(f[0]!.evidence[0]).toContain('src/styles/_tokens.scss:1');
  });

  it('allows literal values in token files and flags hardcoded API URLs', async () => {
    const r = await check(BASE, {
      'src/styles/_tokens.scss': read('src/styles/_tokens.scss') + '$color-accent: #ff6d00;\n',
      'src/services/searchService.ts':
        "import { get } from './apiClient';\nconst SEARCH_URL = 'https://search.internal.example.io/v2/query';\nexport const search = (q: string) => get(SEARCH_URL + q);\nexport const fallback = () => fetch('http://localhost:8080/api/search');\n",
    });
    const f = byRule(r, 'RG006');
    expect(f.map((x) => x.file)).toEqual(['src/services/searchService.ts']);
    expect(f[0]!.message).toMatch(/localhost/);
  });
});

describe('RG007 naming', () => {
  it('flags file names that break the dominant convention and hook-like functions', async () => {
    const r = await check(BASE, {
      'src/components/order-summary.tsx':
        "import styles from './x.module.scss';\nexport function OrderSummary() {\n  return <p className={styles.x}>Summary</p>;\n}\n",
      'src/hooks/useOnline.ts':
        "import { useState } from 'react';\nexport function onlineStatus() {\n  const [online] = useState(true);\n  return online;\n}\n",
    });
    const f = byRule(r, 'RG007');
    expect(f.find((x) => x.file === 'src/components/order-summary.tsx')).toMatchObject({ advisory: true });
    expect(f.find((x) => x.file === 'src/hooks/useOnline.ts')!.message).toMatch(/calls React hooks but is not named use/);
  });
});

describe('RG008 comment quality', () => {
  it('flags narration, restating comments and commented-out code but keeps explanations', async () => {
    const r = await check(BASE, {
      'src/utils/retry.ts': [
        '// Updated to use the new retry logic',
        'export async function retry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {',
        '  let lastError: unknown;',
        '  for (let i = 0; i < attempts; i++) {',
        '    try {',
        '      return await fn();',
        '    } catch (error) {',
        '      // Set last error',
        '      lastError = error;',
        '    }',
        '  }',
        '  // await sleep(1000);',
        '  // Retries are capped at 3 because the gateway rate-limits bursts.',
        '  throw lastError;',
        '}',
        '',
      ].join('\n'),
    });
    const lines = byRule(r, 'RG008').map((x) => x.line);
    expect(lines).toEqual([1, 8, 12]);
  });
});

describe('RG010 dependencies', () => {
  const pkg = JSON.parse(read('package.json'));
  it('flags a rival library and unused additions', async () => {
    const next = { ...pkg, dependencies: { ...pkg.dependencies, dayjs: '^1.11.0' } };
    const r = await check(BASE, { 'package.json': JSON.stringify(next, null, 2) + '\n' });
    const messages = byRule(r, 'RG010').map((x) => x.message);
    expect(messages).toContain('Adds dayjs as a date library, but the repository already uses date-fns.');
    expect(messages).toContain('dayjs is added but not imported by any module.');
  });

  it('does not treat a migration in the same change as a rival', async () => {
    const deps = { ...pkg.dependencies, dayjs: '^1.11.0' };
    delete deps['date-fns'];
    const r = await check(BASE, {
      'package.json': JSON.stringify({ ...pkg, dependencies: deps }, null, 2) + '\n',
      'src/utils/date.ts': "import dayjs from 'dayjs';\n\nexport function formatDate(date: Date): string {\n  return dayjs(date).format('DD MMM YYYY');\n}\n",
    });
    expect(byRule(r, 'RG010')).toHaveLength(0);
  });
});

describe('RG011 error handling', () => {
  it('flags swallowed errors but not documented ones', async () => {
    const r = await check(BASE, {
      'src/utils/safe.ts': [
        'export function parse(text: string) {',
        '  try {',
        '    return JSON.parse(text);',
        '  } catch {}',
        '  try {',
        '    return JSON.parse(text.trim());',
        '  } catch {',
        '    // invalid input is expected here; callers treat undefined as "no data"',
        '  }',
        "  throw 'unreachable';",
        '}',
        '',
      ].join('\n'),
    });
    expect(byRule(r, 'RG011').map((x) => x.line)).toEqual([4, 10]);
  });
});

describe('RG012 state management', () => {
  it('flags a second client-state library', async () => {
    const r = await check(BASE, {
      'src/features/orders/filters.ts': "import { create } from 'zustand';\nexport const useFilters = create(() => ({ status: 'all' }));\n",
    });
    expect(byRule(r, 'RG012')[0]!.message).toMatch(/zustand.*@reduxjs\/toolkit/);
  });

  it('accepts the library the repository already uses', async () => {
    const r = await check(BASE, {
      'src/store/filtersSlice.ts':
        "import { createSlice } from '@reduxjs/toolkit';\nexport const filters = createSlice({ name: 'f', initialState: {}, reducers: {} });\n",
    });
    expect(byRule(r, 'RG012')).toHaveLength(0);
  });
});

describe('RG013 change scope', () => {
  it('flags formatting-only edits', async () => {
    const r = await check(BASE, {
      'src/utils/date.ts': read('src/utils/date.ts').replace("return format(date, 'dd MMM yyyy');", "return    format(date, 'dd MMM yyyy');"),
    });
    expect(byRule(r, 'RG013').map((x) => x.file)).toEqual(['src/utils/date.ts']);
  });
});

describe('RG014 complexity', () => {
  it('flags a new deeply nested function but not untouched existing debt', async () => {
    const nested =
      'export function deep(a: number[]) {\n  for (const x of a) {\n    if (x > 1) {\n      if (x > 2) {\n        while (x > 3) {\n          if (x > 4) {\n            return x;\n          }\n        }\n      }\n    }\n  }\n  return 0;\n}\n';
    const r = await check(BASE, {
      'src/utils/deep.ts': nested,
      'src/legacy/LegacyBanner.tsx': read('src/legacy/LegacyBanner.tsx').replace('const title', 'const heading').replace('{title}', '{heading}'),
    });
    const f = byRule(r, 'RG014');
    expect(f.map((x) => x.file)).toEqual(['src/utils/deep.ts']);
    expect(f[0]!.message).toMatch(/nesting depth 5 \(limit 4\)/);
  });
});

describe('RG015 unsafe types', () => {
  it('flags any and unexplained suppressions only', async () => {
    const r = await check(BASE, {
      'src/utils/cast.ts': [
        'export function a(x: any) {',
        '  return x;',
        '}',
        '// @ts-ignore',
        'export const b: number = "1";',
        '// @ts-expect-error -- the upstream typings omit this overload',
        'export const c: number = "2";',
        'export const d = (1 as unknown) as string;',
        '',
      ].join('\n'),
    });
    expect(byRule(r, 'RG015').map((x) => x.line)).toEqual([1, 4, 8]);
  });
});

describe('RG016 tests', () => {
  it('asks for a test for a new hook, unless one is added', async () => {
    const hook = "import { useState } from 'react';\nexport function useCounter() {\n  return useState(0);\n}\n";
    const without = await check(BASE, { 'src/hooks/useCounter.ts': hook });
    expect(byRule(without, 'RG016')[0]).toMatchObject({ advisory: true, file: 'src/hooks/useCounter.ts' });
    expect(byRule(without, 'RG016')[0]!.suggestion).toContain('src/hooks/useCounter.test.ts');
    const withTest = await check(BASE, {
      'src/hooks/useCounter.ts': hook,
      'src/hooks/useCounter.test.ts': "import { useCounter } from './useCounter';\nit('works', () => expect(useCounter).toBeDefined());\n",
    });
    expect(byRule(withTest, 'RG016')).toHaveLength(0);
  });
});

describe('RG017 dead code', () => {
  it('flags unused imports and locals, not underscore-prefixed names', async () => {
    const r = await check(BASE, {
      'src/utils/x.ts': "import { format } from 'date-fns';\nexport function x(_unused: number) {\n  const tmp = 1;\n  const _ignored = 2;\n  return 3;\n}\n",
    });
    expect(byRule(r, 'RG017').map((x) => x.message)).toEqual([
      "'format' is declared but its value is never read.",
      "'tmp' is declared but its value is never read.",
    ]);
  });
});

describe('RG018 debug artifacts', () => {
  it('flags debug logging, focused tests and temp files but not error logging', async () => {
    const r = await check(BASE, {
      'src/utils/log.ts': "export function f() {\n  console.log('here');\n  console.error('real problem');\n  debugger;\n}\n",
      'src/utils/log.test.ts': "it.only('focus', () => {});\n",
      'src/utils/log.ts.orig': 'old\n',
    });
    const f = byRule(r, 'RG018');
    expect(f.map((x) => `${x.file}:${x.line}`).sort()).toEqual([
      'src/utils/log.test.ts:1',
      'src/utils/log.ts.orig:1',
      'src/utils/log.ts:2',
      'src/utils/log.ts:4',
    ]);
  });
});

describe('RG019 secrets and unsafe operations', () => {
  const key = 'AKIA' + 'Z7XQ2M4N8P3R5T6V';
  it('blocks committed secrets without echoing them', async () => {
    const r = await check(BASE, { 'src/utils/aws.ts': `export const accessKeyId = '${key}';\n`, '.env': 'API_TOKEN=abc\n' });
    const f = byRule(r, 'RG019');
    expect(f.map((x) => x.file).sort()).toEqual(['.env', 'src/utils/aws.ts']);
    expect(JSON.stringify(r)).not.toContain(key);
    expect(r.gate.status).toBe('fail');
  });

  it('flags dangerouslySetInnerHTML unless the content is sanitised', async () => {
    const r = await check(BASE, {
      'src/features/profile/Bio.tsx':
        "import DOMPurify from 'dompurify';\nexport function Bio({ html }: { html: string }) {\n  return (\n    <>\n      <div dangerouslySetInnerHTML={{ __html: html }} />\n      <div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(html) }} />\n    </>\n  );\n}\n",
    });
    const f = byRule(r, 'RG019');
    expect(f.map((x) => x.line)).toEqual([5]);
    expect(f[0]!.severity).toBe('warning');
  });
});

describe('RG020 SCSS duplication', () => {
  it('flags duplicate selectors and duplicated token values', async () => {
    const r = await check(BASE, {
      'src/components/Card/Card.module.scss': read('src/components/Card/Card.module.scss') + '\n.card {\n  margin: 0;\n}\n',
      'src/styles/_brand.scss': '$brand-blue: #1a73e8;\n',
    });
    const f = byRule(r, 'RG020');
    expect(f.map((x) => x.file).sort()).toEqual(['src/components/Card/Card.module.scss', 'src/styles/_brand.scss']);
    expect(f.find((x) => x.file === 'src/styles/_brand.scss')!.message).toMatch(/duplicates the value of existing token \$color-primary/);
  });
});

describe('RG021 shared modules', () => {
  it('flags direct axios use when a shared client exists', async () => {
    const r = await check(BASE, {
      'src/features/orders/refunds.ts': "import axios from 'axios';\nexport const refund = (id: string) => axios.post(`/refunds/${id}`);\n",
    });
    const f = byRule(r, 'RG021');
    expect(f[0]!.message).toContain('src/services/apiClient.ts');
    expect(f[0]!.advisory).toBe(true);
  });

  it('enforces configured shared modules', async () => {
    const r = await check(
      {
        '.repoguard.yml':
          "version: 1\nshared-modules:\n  - { name: storage helper, module: src/storage.ts, replaces: [localStorage], allow-in: ['src/storage.ts'] }\n",
        'src/storage.ts': 'export const s = 1;\n',
      },
      { 'src/app.ts': "export const token = localStorage.getItem('t');\n" },
    );
    expect(byRule(r, 'RG021')[0]).toMatchObject({ advisory: false, line: 1 });
  });
});

describe('RG022 needless abstraction', () => {
  it('flags a pass-through wrapper component', async () => {
    const r = await check(BASE, {
      'src/components/PrimaryButton.tsx':
        "import { Button, type ButtonProps } from './Button';\nexport function PrimaryButton(props: ButtonProps) {\n  return <Button {...props} />;\n}\n",
    });
    expect(byRule(r, 'RG022')[0]!.message).toBe('PrimaryButton only forwards its props to Button.');
  });
});

describe('RG023 weakened policy', () => {
  it('uses the base configuration even when the change edits it, and flags the edit', async () => {
    const r = await check(BASE, {
      '.repoguard.yml': 'version: 1\nrules:\n  RG003: off\n',
      'src/features/orders/Promo.tsx': "export function Promo() {\n  return <p style={{ color: 'red' }}>Sale</p>;\n}\n",
    });
    expect(byRule(r, 'RG003')).toHaveLength(1);
    expect(byRule(r, 'RG023')[0]).toMatchObject({ file: '.repoguard.yml', severity: 'error' });
  });

  it('flags lint suppressions and weakened compiler options', async () => {
    const tsconfig = JSON.parse(read('tsconfig.json'));
    tsconfig.compilerOptions.strict = false;
    const r = await check(BASE, {
      'tsconfig.json': JSON.stringify(tsconfig, null, 2),
      'src/utils/legacy.ts': '/* eslint-disable */\nexport const x = 1;\n',
    });
    const messages = byRule(r, 'RG023').map((x) => x.message);
    expect(messages).toContain('Compiler option strict weakened (true → false).');
    expect(messages).toContain('Disables lint checks for the whole file.');
  });
});

describe('RG024 accessibility and UI consistency', () => {
  it('flags missing alt text and raw elements that have a shared component', async () => {
    const r = await check(BASE, {
      'src/features/profile/Header.tsx':
        'import styles from \'./Header.module.scss\';\nexport function Header({ onLogout }: { onLogout: () => void }) {\n  return (\n    <header className={styles.header}>\n      <img src="/logo.svg" />\n      <button type="button" onClick={onLogout}>Log out</button>\n    </header>\n  );\n}\n',
    });
    const f = byRule(r, 'RG024');
    expect(f.find((x) => x.line === 5)!.message).toBe('<img> without alt text.');
    expect(f.find((x) => x.line === 6)).toMatchObject({ advisory: true });
    expect(f.find((x) => x.line === 6)!.message).toContain('shared Button component');
  });
});
