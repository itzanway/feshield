import path from 'node:path/posix';
import { isScriptFile } from '../adapters/typescript/ast.js';
import { libraryFamily, STATE_LIBRARY_GROUPS } from '../context/convention-detector.js';
import { parsePackageJson } from '../context/repository-indexer.js';
import type { PackageRecord } from '../context/types.js';
import type { ChangedFile, RawFinding, Rule, RuleContext } from '../core/types.js';
import { RULE_CATALOG } from '../rules/catalog.js';
import { plural } from './helpers.js';

/** Packages that solve the same problem; adding a second one is usually accidental. */
export const PACKAGE_CATEGORIES: Record<string, string[]> = {
  'HTTP client': ['axios', 'ky', 'got', 'superagent', 'node-fetch', 'ofetch', 'cross-fetch', 'isomorphic-fetch', 'redaxios', 'wretch'],
  'date library': ['moment', 'dayjs', 'date-fns', 'luxon', '@js-joda/core'],
  'utility library': ['lodash', 'lodash-es', 'underscore', 'ramda', 'remeda'],
  'class name helper': ['classnames', 'clsx', 'classcat'],
  'ID generator': ['uuid', 'nanoid', 'cuid', '@paralleldrive/cuid2', 'shortid', 'ulid'],
  'schema validation': ['yup', 'zod', 'joi', 'superstruct', 'valibot', 'io-ts', '@sinclair/typebox'],
  'form library': ['formik', 'react-hook-form', 'final-form', 'react-final-form', '@tanstack/react-form'],
  'CSS-in-JS library': ['styled-components', '@emotion/styled', '@emotion/react', '@stitches/react', 'goober', '@vanilla-extract/css'],
  'test runner': ['jest', 'vitest', 'mocha', 'ava', 'jasmine'],
  'icon set': [
    'react-icons',
    '@heroicons/react',
    'lucide-react',
    '@fortawesome/react-fontawesome',
    '@mui/icons-material',
    '@tabler/icons-react',
    'react-feather',
    '@phosphor-icons/react',
  ],
  'chart library': [
    'chart.js',
    'react-chartjs-2',
    'recharts',
    'victory',
    '@nivo/core',
    'highcharts',
    'echarts',
    'echarts-for-react',
    'apexcharts',
    'react-apexcharts',
    '@visx/visx',
  ],
  'component library': [
    '@mui/material',
    'antd',
    '@chakra-ui/react',
    '@mantine/core',
    'react-bootstrap',
    'semantic-ui-react',
    '@blueprintjs/core',
    'primereact',
    '@fluentui/react-components',
  ],
  router: ['react-router-dom', 'react-router', '@tanstack/react-router', 'wouter', '@reach/router'],
  'i18n library': ['i18next', 'react-i18next', 'react-intl', '@lingui/react', '@lingui/core'],
  'animation library': ['framer-motion', 'motion', 'react-spring', '@react-spring/web', 'react-transition-group', 'gsap'],
  'toast library': ['react-toastify', 'react-hot-toast', 'sonner', 'notistack'],
  'deep equality helper': ['fast-deep-equal', 'deep-equal', 'lodash.isequal', 'dequal', 'react-fast-compare'],
  'query-string parser': ['qs', 'query-string'],
  'immutability helper': ['immer', 'immutable', 'use-immer'],
  'markdown renderer': ['marked', 'markdown-it', 'react-markdown', 'remark', 'showdown'],
  ...STATE_LIBRARY_GROUPS,
};

/** Same-vendor packages that are used together, not alternatives. */
const COMPANIONS: string[][] = [
  ['lodash', 'lodash-es'],
  ['@emotion/styled', '@emotion/react'],
  ['chart.js', 'react-chartjs-2'],
  ['echarts', 'echarts-for-react'],
  ['apexcharts', 'react-apexcharts'],
  ['i18next', 'react-i18next'],
  ['@lingui/react', '@lingui/core'],
  ['react-router-dom', 'react-router'],
  ['final-form', 'react-final-form'],
  ['immer', 'use-immer'],
  ['framer-motion', 'motion'],
  ['react-spring', '@react-spring/web'],
  ['markdown-it', 'react-markdown', 'remark'],
];

function sameFamily(a: string, b: string): boolean {
  if (libraryFamily(a) === libraryFamily(b)) return true;
  return COMPANIONS.some((g) => g.includes(a) && g.includes(b));
}

/** Packages typically used by tooling rather than imported from source. */
const TOOLING =
  /^(@types\/|eslint|@eslint|prettier|typescript$|ts-node|tsx$|vite|@vitejs|webpack|babel|@babel|jest|vitest|@vitest|@testing-library|postcss|autoprefixer|sass$|sass-embedded|tailwindcss|husky|lint-staged|nodemon|concurrently|rimraf|cross-env|npm-run-all|storybook|@storybook|stylelint|@commitlint|commitizen|semantic-release|@changesets|rollup|@rollup|esbuild|tsup|turbo|nx$|@nx|lerna|cypress|playwright|@playwright|msw|dotenv|identity-obj-proxy|jsdom|happy-dom|@swc|swc|ts-jest|knip|depcheck|serve|http-server|patch-package|typedoc|size-limit|@size-limit|wait-on|start-server-and-test|chromatic|@typescript-eslint|tslib|core-js|regenerator-runtime|@next|next$|react-scripts|craco|@craco|repoguard)/;

const SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;

function allDeps(pkg: PackageRecord | undefined): Map<string, string> {
  const m = new Map<string, string>();
  if (!pkg) return m;
  for (const s of SECTIONS) for (const name of Object.keys(pkg[s])) if (!m.has(name)) m.set(name, s);
  return m;
}

function lineOfKey(content: string, name: string): number {
  const idx = content.split('\n').findIndex((l) => l.includes(`"${name}"`));
  return idx >= 0 ? idx + 1 : 1;
}

function headImportedPackages(ctx: RuleContext): Set<string> {
  const used = new Set(Object.keys(ctx.index.packageUsage));
  for (const m of Object.values(ctx.headModules)) for (const i of m.imports) if (i.pkg) used.add(i.pkg);
  return used;
}

function checkManifest(file: ChangedFile, ctx: RuleContext): RawFinding[] {
  const head = parsePackageJson(file.path, file.headContent ?? '');
  if (!head) return [];
  const base = file.baseContent ? parsePackageJson(file.oldPath ?? file.path, file.baseContent) : undefined;
  const headDeps = allDeps(head);
  const baseDeps = allDeps(base);
  const out: RawFinding[] = [];
  const content = file.headContent ?? '';
  // Packages declared after this change: other manifests from the base branch plus this manifest's head
  // version (so replacing one library with another in the same change is not reported).
  const repoDeps = new Map<string, string>();
  const changedManifests = new Set(ctx.change.files.map((f) => f.oldPath ?? f.path));
  for (const p of ctx.index.packages) {
    if (p.path === (file.oldPath ?? file.path) || changedManifests.has(p.path)) continue;
    for (const [name] of allDeps(p)) repoDeps.set(name, p.path);
  }
  for (const [name] of headDeps) repoDeps.set(name, file.path);
  const imported = headImportedPackages(ctx);
  const scripts = content.match(/"scripts"\s*:\s*\{[^}]*\}/)?.[0] ?? '';

  for (const [name, section] of headDeps) {
    if (baseDeps.has(name)) continue;
    const line = lineOfKey(content, name);
    const at = { file: file.path, line, scope: 'change' as const };
    // Declared in more than one section.
    const sections = SECTIONS.filter((s) => name in head[s]);
    if (sections.includes('dependencies') && sections.includes('devDependencies')) {
      out.push({
        ...at,
        message: `${name} is declared in both dependencies and devDependencies.`,
        suggestion: 'Keep it in one section.',
        confidence: 'high',
        key: `twice:${name}`,
      });
    }
    // Competes with an existing package for the same job.
    for (const [category, members] of Object.entries(PACKAGE_CATEGORIES)) {
      if (!members.includes(name)) continue;
      const existing = [...repoDeps.keys()].filter((d) => d !== name && members.includes(d) && !sameFamily(d, name));
      if (!existing.length) continue;
      out.push({
        ...at,
        message: `Adds ${name} as a ${category}${category.endsWith('state') ? ' library' : ''}, but the repository already uses ${existing.join(', ')}.`,
        evidence: existing.map(
          (r) => `${r} is declared in ${repoDeps.get(r)}${ctx.index.packageUsage[r] ? ` and imported by ${plural(ctx.index.packageUsage[r]!, 'module')}` : ''}`,
        ),
        suggestion: `Use ${existing[0]} unless there is a documented reason to migrate.`,
        confidence: 'high',
        key: `rival:${name}`,
      });
      break;
    }
    // Not imported anywhere.
    if (section !== 'peerDependencies' && !TOOLING.test(name) && !imported.has(name) && !scripts.includes(name)) {
      out.push({
        ...at,
        message: `${name} is added but not imported by any module.`,
        suggestion: 'Remove it, or import it where it is needed.',
        confidence: 'medium',
        key: `unused:${name}`,
      });
    }
  }
  return out;
}

const dependencies: Rule = {
  meta: RULE_CATALOG.RG010,
  checkChange(ctx) {
    if (ctx.mode === 'all-files') return [];
    const out: RawFinding[] = [];
    for (const f of ctx.change.files) {
      if (path.basename(f.path) !== 'package.json' || f.status === 'deleted' || f.ignored || f.headContent === undefined) continue;
      out.push(...checkManifest(f, ctx));
    }
    return out;
  },
};

// ---------------------------------------------------------------------------------------------
// RG012: state management
// ---------------------------------------------------------------------------------------------

const stateManagement: Rule = {
  meta: RULE_CATALOG.RG012,
  appliesTo: (p) => isScriptFile(p),
  checkFile(file, ctx) {
    if (file.isBaseline) return [];
    const rec = ctx.headModules[file.path];
    if (!rec || rec.kind === 'test' || rec.kind === 'story') return [];
    const allowed = ctx.config.stateManagement.allowed;
    const usage = ctx.index.conventions.stateLibraries;
    const out: RawFinding[] = [];
    for (const imp of rec.imports) {
      if (!imp.pkg || !file.changed.addedLines.has(imp.line)) continue;
      const group = Object.entries(STATE_LIBRARY_GROUPS).find(([, members]) => members.includes(imp.pkg!));
      if (!group) continue;
      const [concern, members] = group;
      const family = libraryFamily(imp.pkg);
      const at = { file: file.path, line: imp.line, scope: 'line' as const, key: `state:${imp.pkg}` };
      if (allowed.length) {
        if (allowed.some((a) => libraryFamily(a) === family)) continue;
        out.push({
          ...at,
          message: `${imp.pkg} is not an approved ${concern} library.`,
          evidence: [`state-management.allowed: ${allowed.join(', ')}`],
          suggestion: `Use ${allowed[0]}.`,
          confidence: 'high',
        });
        continue;
      }
      const familyUse = members.filter((m) => libraryFamily(m) === family).reduce((s, m) => s + (usage[m] ?? 0), 0);
      if (familyUse > 0) continue;
      const others = members.filter((m) => libraryFamily(m) !== family && (usage[m] ?? 0) > 0);
      if (!others.length) continue;
      const total = others.reduce((s, m) => s + usage[m]!, 0);
      out.push({
        ...at,
        message: `Introduces ${imp.pkg} for ${concern}; the repository already manages ${concern} with ${others.join(', ')}.`,
        evidence: others.map((m) => `${m} is imported by ${usage[m]} module${usage[m] === 1 ? '' : 's'} in the base branch`),
        suggestion: `Use ${others[0]} so ${concern} lives in one place, or record the migration decision in state-management.allowed.`,
        confidence: total >= 3 ? 'high' : 'medium',
      });
    }
    return out;
  },
};

export const dependencyRules: Rule[] = [dependencies, stateManagement];
