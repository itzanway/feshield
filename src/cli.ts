#!/usr/bin/env node
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, EXAMPLE_CONFIG, effectiveRuleSetting, parseConfigText, resolveConfig } from './core/config.js';
import { CONFIG_FILES, loadConfig } from './core/config-loader.js';
import { GitError, repoRoot, resolveCommit } from './core/git.js';
import { AnalysisError, run } from './core/runner.js';
import type { AnalysisMode, Report, RuleId } from './core/types.js';
import { buildIndex } from './context/repository-indexer.js';
import { listTree, readBlobs } from './core/git.js';
import { dominant } from './context/convention-detector.js';
import { ALL_RULE_IDS, RULE_CATALOG, isRuleId } from './rules/catalog.js';
import { formatConsole } from './reporters/console.js';
import { formatGithubAnnotations, writeGithubOutputs } from './reporters/github.js';
import { formatJson } from './reporters/json.js';
import { formatMarkdown } from './reporters/markdown.js';
import { formatSarif } from './reporters/sarif.js';
import { VERSION } from './version.js';

export const EXIT = { pass: 0, fail: 1, error: 2 } as const;

const HELP = `RepoGuard ${VERSION}: repository-aware consistency checks for pull requests.

Usage:
  repoguard check [options]       Check changes between a base and head (default command)
  repoguard audit [options]       Check every file against the repository's own conventions
  repoguard conventions [--ref R] Show conventions inferred from the repository
  repoguard rules                 List the rule catalog and effective settings
  repoguard init                  Write an example .repoguard.yml
  repoguard validate-config [F]   Validate a configuration file

Options for check/audit:
  --base <ref>            Base commit or branch (default: $GITHUB_BASE_REF, origin/HEAD, main, master)
  --head <ref>            Head commit, or WORKTREE for uncommitted changes (default: HEAD)
  --mode <m>              changed-files | all-files
  --config <file>         Read configuration from a local file instead of the base commit
  --config-from-head      Use the head's configuration (local experiments only; never in CI)
  --org-config <file>     Organization defaults (also $REPOGUARD_ORG_CONFIG)
  --only <ids>            Run only these rules, e.g. RG003,RG006
  --format <list>         console,json,sarif,markdown,github (default: console)
  --output-dir <dir>      Where json/sarif/markdown reports are written (default: .)
  --no-cache              Do not read or write the base index cache
  --verbose               Show suppressed findings and all skipped checks
  -q, --quiet             No progress messages

Exit codes: 0 pass, 1 quality gate failed, 2 analysis or configuration error.`;

function logger(quiet: boolean) {
  return (msg: string) => {
    if (!quiet) process.stderr.write(`[repoguard] ${msg}\n`);
  };
}

function parseOnly(value: string | undefined): RuleId[] | undefined {
  if (!value) return undefined;
  const ids = value
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  for (const id of ids) if (!isRuleId(id)) throw new ConfigError(`unknown rule "${id}" in --only`);
  return ids as RuleId[];
}

async function writeReports(report: Report, formats: string[], outputDir: string, verbose: boolean): Promise<void> {
  const write = async (name: string, content: string) => {
    await fs.mkdir(outputDir, { recursive: true });
    const p = path.join(outputDir, name);
    await fs.writeFile(p, content + '\n');
    process.stderr.write(`[repoguard] wrote ${p}\n`);
  };
  for (const format of formats) {
    switch (format) {
      case 'console':
        process.stdout.write(formatConsole(report, { verbose }) + '\n');
        break;
      case 'json':
        await write('repoguard.json', formatJson(report));
        break;
      case 'sarif':
        await write('repoguard.sarif', formatSarif(report));
        break;
      case 'markdown':
        await write('repoguard.md', formatMarkdown(report));
        break;
      case 'github': {
        const annotations = formatGithubAnnotations(report);
        if (annotations) process.stdout.write(annotations + '\n');
        await writeGithubOutputs(report);
        break;
      }
      default:
        throw new ConfigError(`unknown format "${format}" (console, json, sarif, markdown, github)`);
    }
  }
}

async function cmdCheck(argv: string[], forcedMode?: AnalysisMode): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      base: { type: 'string' },
      head: { type: 'string' },
      mode: { type: 'string' },
      config: { type: 'string' },
      'config-from-head': { type: 'boolean' },
      'org-config': { type: 'string' },
      only: { type: 'string' },
      format: { type: 'string', default: 'console' },
      'output-dir': { type: 'string', default: '.' },
      'no-cache': { type: 'boolean' },
      verbose: { type: 'boolean' },
      quiet: { type: 'boolean', short: 'q' },
    },
    allowPositionals: false,
  });
  const mode = (forcedMode ?? values.mode) as AnalysisMode | undefined;
  if (mode && mode !== 'changed-files' && mode !== 'all-files') throw new ConfigError(`--mode must be changed-files or all-files`);
  const report = await run({
    cwd: process.cwd(),
    base: values.base,
    head: values.head,
    mode,
    configPath: values.config,
    configFromHead: values['config-from-head'],
    orgConfigPath: values['org-config'],
    noCache: values['no-cache'],
    only: parseOnly(values.only),
    log: logger(!!values.quiet),
  });
  const formats = values
    .format!.split(',')
    .map((f) => f.trim())
    .filter(Boolean);
  await writeReports(report, formats, values['output-dir']!, !!values.verbose);
  return EXIT[report.gate.status];
}

async function cmdRules(): Promise<number> {
  let config;
  try {
    const root = repoRoot(process.cwd());
    config = (await loadConfig(root, { kind: 'worktree' })).config;
  } catch {
    config = resolveConfig(undefined, []).config;
  }
  const rows = ALL_RULE_IDS.map((id) => {
    const m = RULE_CATALOG[id];
    const s = effectiveRuleSetting(config, id);
    return `${id}  ${(s.enabled ? s.severity : 'off').padEnd(7)} ${(s.advisory ? 'advisory' : 'blocking').padEnd(8)}  ${m.name.padEnd(32)} ${m.description}`;
  });
  process.stdout.write(`ID     SEVERITY MODE      NAME                             DESCRIPTION\n${rows.join('\n')}\n`);
  return 0;
}

async function cmdInit(): Promise<number> {
  const root = repoRoot(process.cwd());
  for (const f of CONFIG_FILES) {
    try {
      await fs.access(path.join(root, f));
      process.stderr.write(`${f} already exists; not overwriting.\n`);
      return EXIT.error;
    } catch {
      // not present
    }
  }
  await fs.writeFile(path.join(root, CONFIG_FILES[0]!), EXAMPLE_CONFIG);
  process.stdout.write(`Wrote ${CONFIG_FILES[0]}. Run "repoguard conventions" to see what RepoGuard infers from this repository.\n`);
  return 0;
}

async function cmdValidate(argv: string[]): Promise<number> {
  const file = argv[0] ?? CONFIG_FILES[0]!;
  const text = await fs.readFile(file, 'utf8');
  resolveConfig(undefined, [{ source: file, raw: parseConfigText(text, file) }]);
  process.stdout.write(`${file} is valid.\n`);
  return 0;
}

async function cmdConventions(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { ref: { type: 'string', default: 'HEAD' }, json: { type: 'boolean' }, quiet: { type: 'boolean', short: 'q' } },
  });
  const root = repoRoot(process.cwd());
  const sha = resolveCommit(root, values.ref!);
  const { config } = await loadConfig(root, { kind: 'commit', sha });
  const { index } = await buildIndex({ id: sha, list: async () => listTree(root, sha), read: (p) => readBlobs(root, sha, p) }, config, logger(!!values.quiet));
  const c = index.conventions;
  if (values.json) {
    process.stdout.write(JSON.stringify(c, null, 2) + '\n');
    return 0;
  }
  const out: string[] = [`Conventions inferred from ${sha.slice(0, 12)} (advisory until approved in .repoguard.yml)`, ''];
  out.push('Where files live:');
  for (const [kind, roots] of Object.entries(c.kindRoots)) {
    const total = Object.values(roots ?? {}).reduce((s, n) => s + n, 0);
    const top = Object.entries(roots ?? {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([r, n]) => `${r}/ (${n})`)
      .join(', ');
    out.push(`  ${kind.padEnd(10)} ${String(total).padStart(5)}  ${top}`);
  }
  out.push('', 'File name casing:');
  for (const [kind, hist] of Object.entries(c.fileNameCase)) {
    const informative = Object.fromEntries(Object.entries(hist ?? {}).filter(([k]) => k !== 'flat' && k !== 'other'));
    const d = dominant(informative as Record<string, number>, 5, 0.8);
    out.push(`  ${kind.padEnd(10)} ${d ? `${d.value} (${d.count}/${d.total})` : 'no dominant convention'}  ${JSON.stringify(hist)}`);
  }
  const t = c.tests;
  out.push(
    '',
    `Tests: ${t.testFiles} test files; ${t.testedSourceFiles}/${t.sourceFiles} source modules have a matching test (colocated ${t.colocated}, __tests__ ${t.dunderTests}, elsewhere ${t.separateRoot}).`,
  );
  out.push(
    `Styling: ${c.styleApproach.scssModules} components import SCSS modules, ${c.styleApproach.plainStyles} plain stylesheets, ${c.styleApproach.cssInJs} CSS-in-JS; ${c.inlineStyleFiles}/${c.componentFiles} use inline styles.`,
  );
  out.push(
    `State management: ${
      Object.entries(c.stateLibraries)
        .map(([k, v]) => `${k} (${v})`)
        .join(', ') || 'none detected'
    }`,
  );
  out.push(
    `Direct API/browser usage: ${
      Object.entries(c.wrappedUsage)
        .map(([k, v]) => `${k} (${v})`)
        .join(', ') || 'none'
    }`,
  );
  out.push(
    `Shared wrappers: ${
      c.wrappers
        .slice(0, 5)
        .map((w) => `${w.path} wraps ${w.wraps.join('/')} (${w.importers} importers)`)
        .join('; ') || 'none'
    }`,
  );
  out.push(
    `Shared UI components: ${
      c.uiComponents
        .slice(0, 8)
        .map((u) => `<${u.intrinsic}> → ${u.component} (${u.path}, ${u.importers} importers)`)
        .join('; ') || 'none'
    }`,
  );
  process.stdout.write(out.join('\n') + '\n');
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [first, ...rest] = argv;
  if (first === '--version' || first === '-v') {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (first === '--help' || first === '-h' || first === 'help') {
    process.stdout.write(HELP + '\n');
    return 0;
  }
  try {
    switch (first) {
      case undefined:
        return await cmdCheck([]);
      case 'check':
        return await cmdCheck(rest);
      case 'audit':
        return await cmdCheck(rest, 'all-files');
      case 'rules':
        return await cmdRules();
      case 'init':
        return await cmdInit();
      case 'validate-config':
        return await cmdValidate(rest);
      case 'conventions':
        return await cmdConventions(rest);
      default:
        if (first.startsWith('-')) return await cmdCheck(argv);
        process.stderr.write(`Unknown command "${first}".\n\n${HELP}\n`);
        return EXIT.error;
    }
  } catch (err) {
    const e = err as Error;
    const known =
      e instanceof ConfigError || e instanceof GitError || e instanceof AnalysisError || (e as NodeJS.ErrnoException).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION';
    process.stderr.write(`repoguard: ${known ? e.message : (e.stack ?? e.message)}\n`);
    return EXIT.error;
  }
}

const isEntry = process.argv[1] && /(^|[\\/])(cli\.(js|ts|mjs)|repoguard)$/.test(process.argv[1]);
if (isEntry) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`repoguard: ${(err as Error).stack}\n`);
      process.exit(EXIT.error);
    },
  );
}
