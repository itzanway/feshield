# Rule reference

Every finding carries a rule ID, a severity, a confidence level, evidence from the repository, and usually a suggestion.
**Advisory** rules are based on inferred conventions or similarity. They are reported but never block a merge until
maintainers set `approved: true` for the rule (see [Configuration](../README.md#configuration)).

Options are set per rule:

```yaml
rules:
  RG014:
    severity: error
    options: { maxComplexity: 15, maxLines: 120 }
```

In `changed-files` mode (the default) a finding is reported only if it is new in the pull request. Line findings must
be on an added line, and repeated findings in a file are reported only for the surplus over the base branch.

| ID | Name | Default | Mode |
|---|---|---|---|
| RG001 | file-placement | warning | advisory |
| RG002 | component-reuse | warning | advisory |
| RG003 | inline-styles | warning | blocking |
| RG004 | duplicate-logic | warning | blocking |
| RG005 | layer-violation | error | blocking |
| RG006 | hardcoded-values | warning | blocking |
| RG007 | naming-conventions | warning | blocking |
| RG008 | comment-quality | warning | blocking |
| RG009 | required-docs | off | blocking |
| RG010 | dependencies | warning | blocking |
| RG011 | error-handling | warning | blocking |
| RG012 | state-management | warning | blocking |
| RG013 | change-scope | warning | advisory |
| RG014 | complexity | warning | blocking |
| RG015 | unsafe-types | warning | blocking |
| RG016 | missing-tests | warning | advisory |
| RG017 | dead-code | warning | blocking |
| RG018 | debug-artifacts | warning | blocking |
| RG019 | secrets-and-unsafe-operations | error | blocking |
| RG020 | scss-duplication | warning | blocking |
| RG021 | bypassed-shared-modules | warning | advisory |
| RG022 | needless-abstraction | warning | advisory |
| RG023 | weakened-policy | error | blocking |
| RG024 | accessibility-and-ui-consistency | warning | blocking |

`blocking` means findings count towards the gate at their severity. With the default gate (`fail-on-error: true`,
`fail-on-warning: false`), only errors fail the check.

---

## Architecture and structure

### RG001 file-placement (advisory)
Flags a new file placed away from where files of the same kind live, for example a hook in `src/components/` when
every other hook is in `src/hooks/`. Configured `structure.placement` and `structure.forbidden` rules are always
blocking. Inferred placement needs at least `minSamples` (default 5) files of that kind in the base branch.
Next.js/Remix route folders, `index`, `main` and `App` files are exempt.

### RG005 layer-violation
Imports that break `architecture.layers` (`may-import`) or `architecture.forbidden-imports`. New import cycles between
modules are reported as warnings (`options.cycles: false` to disable). Imports are resolved through tsconfig `paths`,
`baseUrl`, `architecture.aliases`, ESM `.js` → `.ts` mapping, index files and SCSS partials.

### RG012 state-management
A new state library (zustand, jotai, mobx, recoil, valtio, Redux, XState, …) in a repository that uses a different one.
`state-management.allowed` lists libraries that are always accepted.

### RG021 bypassed-shared-modules (advisory)
Direct use of something the repository wraps, for example `axios` or `fetch` when the base branch has an
`apiClient` that wraps it and at least `minImporters` (default 3) modules use the wrapper. Configured
`shared-modules` entries are blocking. `allow-in` lists the files that may use the library directly, such as the
wrapper itself.

## Reuse and duplication

### RG002 component-reuse (advisory)
A new component that resembles an existing one in the same package by name, props, rendered elements and collaborators.
Scored with local retrieval only. Nothing is sent to an external service. `options.minScore` (default 0.5).

### RG004 duplicate-logic
A new or changed function whose structure (AST token shingles with identifiers normalised) matches an existing function
at `similarity` ≥ 0.85 and that calls the same collaborators. Functions shorter than `minTokens` (60), framework-mandated
exports (`getServerSideProps`, `loader`, route handlers) and test files (`includeTests: false`) are skipped.

### RG022 needless-abstraction (advisory)
Components that only render another component with the same props, and functions that only forward their arguments.
Components used by at least `minComponentImporters` (5) modules are treated as deliberate API surface.

### RG024 accessibility-and-ui-consistency
`<img>` without `alt`, clickable non-interactive elements without a role and keyboard support, `<a>` used as a button
(no real `href`), form controls without a label, positive `tabIndex`, and a raw `<button>`/`<input>`/`<select>` where the package has a shared component for it
(`ui-components` maps element → component path; otherwise inferred).

## Styling

### RG003 inline-styles
Static `style={{…}}` objects in repositories where components use stylesheets. Dynamic values (computed from props
or state) are allowed unless `allowDynamic: false`. `allowedProperties` lists properties that may be inline.

### RG006 hardcoded-values
Hex, rgb and hsl colours and spacing lengths where the repository defines design tokens. The finding suggests the
matching token when one has the same value. Hardcoded URLs and hosts are flagged outside configuration and tooling
files. Options: `colors`, `spacing`, `urls`, `minColorTokens` (3) and `minSpacingTokens` (3). Token files
(`tokens.files`) are exempt.

### RG020 scss-duplication
Duplicate selectors and declarations within a stylesheet, and a token defined again under another name in another file.

## Naming and readability

### RG007 naming-conventions
Component files and names not in PascalCase, hooks not named `use*`, functions named `use*` that call no hooks, and
file names that do not match the dominant case for their kind. Set per kind in `naming` (`inferred` by default).

### RG008 comment-quality
Commented-out code, comments that narrate the change ("Added X", "as requested", "the old implementation") and comments
that only restate the next line. License headers, directives and JSDoc are ignored.

### RG009 required-docs (off by default)
Exported symbols without JSDoc in files matched by `documentation.require`.

### RG013 change-scope (advisory)
Formatting-only edits to files, lockfile changes without a manifest change, and pull requests that exceed
`maxChangedFiles` (40), `maxChangedLines` (1000) or `maxAreas` (6 top-level areas).

### RG014 complexity
Functions above `maxComplexity` (cyclomatic, 20), `maxNesting` (4), `maxLines` (150) or `maxParams` (5). For an existing
function the finding appears only if the change makes it worse.

### RG017 dead-code
Unused imports, locals, parameters and private functions (TypeScript's own diagnostics on a single file), and statements
after `return`/`throw`.

### RG018 debug-artifacts
`console.log`/`debug`, `debugger`, focused or skipped tests (`it.only`, `fit`, `it.skip`, `xit`), temporary-code
markers ("remove before merge"), and temporary or editor files (`*.tmp`, `*.bak`, `*.orig`, `.DS_Store`).
Console output is allowed in `allowConsoleIn` (scripts, tooling and config files by default).

## Correctness and type safety

### RG010 dependencies
A new dependency that does the same job as an existing one (two date or HTTP libraries, for example), a dependency
no source file imports, and a package declared in both dependencies and devDependencies. A migration that adds the
new library and removes the old one is not flagged.

### RG011 error-handling
Empty `catch` blocks, catches that only log, `async` functions passed to `useEffect`, promise chains without a rejection
handler, and `throw` of non-Error values.

### RG015 unsafe-types
`any`, `as unknown as T` double assertions, `@ts-ignore`, `@ts-nocheck` and `@ts-expect-error` without a description.
Non-null assertions are counted only with `nonNullAssertions: true`. `allowAnyInTests` defaults to true.

### RG016 missing-tests (advisory)
A new source module without a test, in a repository where at least `minTestedRatio` (30%) of comparable modules have one
and the module adds at least `minAddedLines` (20) lines. A large edit to a tested module whose test is not updated is
also reported. The finding suggests a test path that follows the repository's
convention (colocated, `__tests__`, or a `tests/` tree).

## Security and policy

### RG019 secrets-and-unsafe-operations (cannot be suppressed inline)
Committed credentials: cloud keys, tokens, private keys, credentials in connection strings, high-entropy values assigned
to secret-like names, and sensitive files such as `.env` and `*.pem`. Values are always redacted in reports.
Placeholders (`your-api-key`, `xxx`, `${VAR}`) are ignored. `eval`, `new Function`, `dangerouslySetInnerHTML` and
`innerHTML =` are reported as warnings (`unsafeOperations: false` to disable).

### RG023 weakened-policy (cannot be suppressed inline)
Changes that make the checks themselves weaker:
- lint suppressions without a reason, and file-wide `eslint-disable`;
- invalid `repoguard-disable` comments;
- `strict` or other compiler flags turned off, `skipLibCheck` turned on;
- lint rules turned off or lowered to warnings, a larger lint ignore list;
- lowered coverage thresholds;
- `|| true` in check scripts;
- workflow steps that can no longer fail (`continue-on-error`, `if: false`, `--no-verify`) and a removed RepoGuard step;
- a "generated" header added to a reviewed file;
- edits to protected files (`protected-files`, by default `.repoguard.yml`, workflows and CODEOWNERS).
