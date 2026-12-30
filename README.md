# FeShield

**A pull request check for React, TypeScript and SCSS projects.**

FeShield learns how your repository is built and comments on pull requests that don't follow it. For example:

- a new dropdown component when one already exists
- calling `axios` directly instead of your API client
- copied helper functions
- hardcoded colours instead of design tokens
- a new state library, `any` types, leftover `console.log`
- committed secrets, or checks being switched off (`strict: false`, `lint || true`)

It reports only problems that the pull request **adds**, so old code never blocks new work.

## Add it to your repository

**Easiest:** open the **[setup page](https://itzanway.github.io/feshield/)**, enter your repository and click
**Create on GitHub**, then commit the file.

**Or by hand:** create `.github/workflows/feshield.yml`:

```yaml
name: FeShield
on: pull_request
permissions:
  contents: read
jobs:
  feshield:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0, persist-credentials: false }
      - uses: itzanway/feshield@v1
        with:
          base-sha: ${{ github.event.pull_request.base.sha }}
          head-sha: ${{ github.event.pull_request.head.sha }}
          fail-on-findings: 'false' # 'true' to block merging
```

Open a pull request and the findings appear on the changed lines.

## Good to know

- **Start with warnings.** Keep `fail-on-findings: 'false'` until the findings look right, then switch to `'true'`.
- **Languages:** `.ts .tsx .js .jsx .mjs .cjs .scss .css`, plus `package.json`, `tsconfig` and lint config. Every file is scanned for secrets.
- **Private and free:** it runs inside GitHub Actions with read-only access. No code is sent anywhere.
- **Not an AI detector:** it checks consistency with your repository, not who wrote the code.

## Customise (optional)

Add a `.feshield.yml` file to your default branch:

```yaml
version: 1
analysis:
  ignore: ['src/legacy/**']
rules:
  FS003: error # inline styles now block
  FS009: off
```

To silence a single line, add a comment with a reason:

```ts
// feshield-disable-next-line FS003 -- position is calculated at runtime
```

## Learn more

- [All 24 rules](docs/rules.md)
- [Full guide](docs/guide.md): configuration, rollout, organization policy, output formats, security and limitations

## Run it locally

```bash
npm ci && npm run build
node dist/cli.js check --base main   # check your branch against main
node dist/cli.js audit               # check the whole repository
```

## License

MIT © Anway Durge
