# RepoGuard

RepoGuard is a quality gate for React, TypeScript and SCSS pull requests. It checks changes against the repository's
own conventions, architecture and reusable code. It learns those conventions from the **base branch**, so a pull
request cannot teach it new ones. It reports only problems the pull request **introduces or makes worse**.

It catches the kind of drift that linters miss:
- a second dropdown component when the design system already has one;
- `axios` called directly when the repository has an `apiClient` wrapper;
- a new state library;
- a copy of an existing helper;
- hardcoded colours where tokens exist;
- code that weakens the checks, such as `strict: false`, `lint || true` or a new `eslint-disable`.

Each finding includes evidence from the repository, such as the existing component's path, the matching token or
how many modules use the wrapper.

> RepoGuard measures consistency with a repository. It does **not** detect whether code was written by a person or an
> AI tool, and its reports never claim to.

## Quick start

```bash
npm ci && npm run build

# In the repository to check:
node /path/to/repo-guard/dist/cli.js init                  # writes an example .repoguard.yml
node /path/to/repo-guard/dist/cli.js conventions           # shows what was inferred from the repository
node /path/to/repo-guard/dist/cli.js check --base main     # checks HEAD against main
node /path/to/repo-guard/dist/cli.js check --head WORKTREE # checks uncommitted changes
node /path/to/repo-guard/dist/cli.js audit                 # reviews every file (existing debt)
```

Requirements: Node 20+, and git with enough history to contain the merge base (`fetch-depth: 0` in Actions).

## GitHub Actions

**Easiest:** open the [setup page](https://itzanway.github.io/ci-guard/), enter your repository and click
**Create on GitHub**. GitHub opens with the workflow file filled in, so you only have to commit it.

Or add it by hand:

Copy [docs/examples/repoguard.yml](docs/examples/repoguard.yml) to `.github/workflows/repoguard.yml`:

```yaml
on: pull_request
permissions:
  contents: read
jobs:
  repoguard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0, persist-credentials: false }
      - uses: itzanway/ci-guard@v1   # pin to a reviewed commit SHA
        with:
          base-sha: ${{ github.event.pull_request.base.sha }}
          head-sha: ${{ github.event.pull_request.head.sha }}
          fail-on-findings: 'false'      # warning-only rollout; see below
```

The action writes annotations on the diff, a job summary, and `repoguard-report/` (JSON, SARIF and Markdown). It sets
the outputs `status`, `score`, `errors`, `warnings`, `advisory`, `report-dir` and `sarif-file`. To apply one policy to
many repositories, call [the reusable workflow](.github/workflows/repoguard-reusable.yml) and make it a required status
check. It also uploads SARIF to code scanning from a separate job, which is the only job with write permission.

The action runs the committed bundle `dist/action.js`. Nothing is installed at run time and no network access is needed.

### Rolling out
1. **Calibrate.** Run `repoguard audit` and `repoguard conventions` on the default branch. Fix wrong inferences in
   `.repoguard.yml`, for example layers, placement or shared modules.
2. **Warning-only.** Add the workflow with `fail-on-findings: 'false'`. Findings are annotated, nothing blocks, and
   analysis errors still fail the job.
3. **Enforce errors.** Switch to `fail-on-findings: 'true'` (default gate: errors fail, warnings do not).
4. **Tighten.** Raise rules to `error`, set `approved: true` on the advisory rules you trust, and optionally set
   `fail-on-warning` or `enforce-score`.

## What it checks

24 rules in eight groups. See [docs/rules.md](docs/rules.md) for each rule's behaviour and options.

| Group | Rules |
|---|---|
| Architecture | RG001 placement · RG005 layers, forbidden imports and cycles · RG012 state management · RG021 bypassed shared modules |
| Reuse | RG002 similar components · RG004 duplicated logic · RG022 needless wrappers |
| Styling | RG003 inline styles · RG006 hardcoded colours, spacing and URLs · RG020 SCSS duplication |
| Naming and readability | RG007 naming · RG008 comment quality · RG009 required docs · RG014 complexity · RG017 dead code |
| Correctness | RG010 dependencies · RG011 error handling · RG015 unsafe types · RG016 missing tests · RG018 debug artifacts |
| Accessibility | RG024 accessibility and shared UI components |
| Security | RG019 secrets and unsafe operations |
| Policy | RG013 change scope · RG023 weakened checks and protected files |

`repoguard rules` prints the effective severity and mode of every rule in the current repository.

### How changes are compared
- The base branch is indexed: files, imports, exported symbols, function fingerprints, design tokens and inferred
  conventions. The index is cached per base commit in `.repoguard-cache/`.
- Each changed file is analysed. In `changed-files` mode, a line finding counts only if it is on an added line. The
  base version of the file is analysed too, and only findings beyond what the base already had are reported. Existing
  debt does not block unrelated pull requests.
- A finding's fingerprint is a hash of rule, file, key and occurrence. Fingerprints are stable across runs, so
  findings can be tracked in code scanning.
- Generated files, vendored code, binaries and files over `max-file-size-kb` are skipped. The report lists what was
  skipped.

### Advisory and blocking findings
Rules based on inferred conventions or similarity (RG001, RG002, RG013, RG016, RG021, RG022) are **advisory**. They are
shown as notices and never block. A conventions file, an explicit rule (`shared-modules`, `structure.placement`) or
`approved: true` makes them blocking.

## Configuration

`.repoguard.yml` (or `.repoguard.yaml`) at the repository root. In CI the file is read **from the base commit**, so a
pull request cannot relax its own checks. Changes to it take effect after merge, and RG023 flags them for review.
`--config-from-head` exists only for local experiments.

```yaml
version: 1
extends: config/repoguard-base.yml # optional; read from the same commit

analysis:
  scope: changed-files # or all-files
  ignore: ['src/legacy/**']
  max-file-size-kb: 512
  timeout-seconds: 600

rules:
  RG003: error
  RG005: { severity: error }
  RG001: { approved: true } # inferred placement findings now block
  RG014: { options: { maxComplexity: 15 } }
  RG009: off

exceptions: # scoped, with a reason and an optional expiry
  - rule: [RG003, RG006]
    files: ['src/legacy/**']
    reason: Legacy widgets are being migrated (JIRA-123)
    expires: 2027-06-30

structure:
  root-depth: 2
  placement:
    - files: 'src/**/use*.ts'
      allowed: ['src/hooks/**', 'src/features/*/hooks/**']
  forbidden: ['src/misc/**']

architecture:
  layers:
    - { name: components, files: 'src/components/**', may-import: [hooks, utils] }
    - { name: hooks, files: 'src/hooks/**', may-import: [services, utils] }
    - { name: services, files: 'src/services/**', may-import: [utils] }
    - { name: utils, files: 'src/utils/**' }
  forbidden-imports:
    - { from: 'src/**', import: 'lodash', message: 'Use lodash-es' }
  aliases: { '@app': 'src' } # tsconfig paths are read automatically

naming: { component-files: PascalCase, hook-files: inferred } # also style-files and utility-files
tokens: { files: ['src/styles/tokens/**'] }
shared-modules:
  - { name: API client, module: src/services/apiClient.ts, replaces: [axios, fetch], allow-in: ['src/services/**'] }
ui-components: { button: src/components/Button/Button.tsx, select: src/components/Select/Select.tsx }
state-management: { allowed: ['@reduxjs/toolkit', 'react-redux'] }
documentation:
  require: [{ files: 'src/lib/**', symbols: [function, component] }]

quality-gate:
  fail-on-error: true
  fail-on-warning: false
  minimum-score: 80
  enforce-score: false # the score is informational unless enabled
  fail-on-analysis-error: true

protected-files: ['.repoguard.yml', '.github/workflows/**', 'CODEOWNERS']
```

Validate with `repoguard validate-config`. Unknown keys, unknown rule IDs and missing exception reasons are errors.

### Organization policy
`--org-config <file>` or `$REPOGUARD_ORG_CONFIG` loads organization defaults beneath the repository's file.
`locked-rules` in that file prevents a repository from disabling or downgrading those rules:

```yaml
version: 1
locked-rules: [RG019, RG023]
rules:
  RG019: error
```

### Inline suppressions
Use these sparingly. Each suppression needs a reason, and an expiry is optional:

```ts
// repoguard-disable-next-line RG003 -- position is computed from the anchor element [until 2027-03-31]
<div style={{ position: 'absolute', top: 4 }} />
```

The forms are `repoguard-disable-next-line`, `-line` and `-file`, in any comment syntax. Suppressions without a reason
or with an unknown rule are not applied and are reported. Only real comments count; text inside strings is ignored.
**RG019 and RG023 cannot be suppressed inline**, because that would let a pull request approve itself. Use a
reviewed `exceptions` entry in the base configuration instead. Expired exceptions stop applying and are noted in the
report.

## Output

| Format | Use |
|---|---|
| `console` | Grouped, coloured terminal output (respects `NO_COLOR`) |
| `github` | Workflow annotations, job summary and step outputs |
| `sarif` | Code scanning (SARIF 2.1.0, stable `partialFingerprints`) |
| `json` | Machine-readable report: findings, suppressed findings, skipped checks, score and gate |
| `markdown` | PR comment or summary |

Exit codes: **0** pass, **1** quality gate failed, **2** analysis or configuration error. An incomplete analysis,
such as a crashed rule, a timeout or a missing merge base, is reported as an error. It never shows up as a clean result.

## Security model

- **Read-only.** RepoGuard reads git objects and never runs repository code: no installs, no build scripts, no
  configuration evaluated as code. Git runs with hooks, fsmonitor, pagers, text conversion and external diff drivers disabled. Worktree reads
  stay inside the repository root.
- **Policy from the protected base.** Configuration, conventions and the index come from the base commit.
- **Repository text is data.** Comments, names and strings are analysed, never interpreted as instructions, and
  never sent anywhere.
- **No external services.** Everything runs locally. Similarity is computed with local structural and lexical
  retrieval. There is no LLM call and no telemetry.
- **Secrets are redacted** in every report format.
- **Workflow permissions.** The example workflows use `contents: read` and `persist-credentials: false`, and run on
  `pull_request` (not `pull_request_target`). Only the SARIF upload job gets `security-events: write`, and it never
  checks out pull request code.
- **Evidence is verified.** Every path, token and symbol in a finding comes from the indexed base or the diff.

## Limitations

- **Heuristics, not proofs.** Similarity (RG002, RG004), inferred conventions and comment checks can be wrong. They are
  calibrated to be quiet, the uncertain ones are advisory, and every finding shows its evidence. On a
  well-maintained open-source React app (~500 files) an initial `audit` produced 45 findings, most of them `any`,
  debug logging and advisory similarity notes.
- **Single-file type analysis.** Dead-code and type checks use TypeScript per file, not a full program, so
  cross-module type errors are left to `tsc`.
- **Languages.** TypeScript, JavaScript (JSX/TSX), SCSS and CSS. `.sass` and `.less` are skipped, and the report says so.
- **No semantic review.** Plan items that need an LLM, such as explaining intent or judging naming quality, are not
  implemented. A reviewer of that kind would need explicit approval before any code leaves the runner.
- **Monorepos.** Package boundaries come from `package.json` files. Each package's conventions are inferred from the
  whole repository index, with similarity scoped to the same package.

## Development

```bash
npm ci
npm run check # typecheck, prettier, tests, build
npm test      # unit and integration tests (real git repositories created in temp dirs)
npm run build # bundles dist/cli.js and dist/action.js
```

`tests/fixtures/react-app/base` is a consistent React application. `tests/fixtures/react-app/pr` overlays a pull
request that breaks most rules. The end-to-end tests check both the findings and the absence of false positives on a
clean change. Commit `dist/` together with the source change, since CI fails if the bundle is stale.
