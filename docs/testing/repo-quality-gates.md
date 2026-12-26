# Repository Quality Gates

Owner: repo-engineering-hardening

## Current gates

- `pnpm test` — Vitest unit suite (fast, no Access/PowerShell).
- `pnpm test:integration` — Vitest integration suite (requires Access/PowerShell).
- `pnpm test:e2e:mcp` — MCP E2E battery (`node E2E_testing/mcp-e2e.mjs`).
- `pnpm test:ps1` — PowerShell/Pester contracts (`scripts/tests/Invoke-OfflinePester.ps1`). The run refuses real Access and real process kills; see [offline Pester tests](../../scripts/tests/README.md).
- `pnpm build` — TypeScript compile.
- `typescript` is the native compiler that runs `tsc`. Its package no longer exposes the JavaScript
  compiler API, so the architecture scripts import `typescript-js-api`, an alias of TypeScript 6.
- `pnpm lint` — three-stage check:
  1. `node scripts/check-core-adapter-boundary.mjs` — `src/core` must not import `src/adapters`.
  2. `node scripts/check-optional-presence-guards.mjs` — no unchecked `in` / `hasOwnProperty` on optional config/params fields.
  3. `tsc -p tsconfig.json --noEmit && tsc -p tsconfig.test.json --noEmit && biome check src/ test/ scripts/ E2E_testing/`.
     Biome lint covers `src/`, `test/`, `scripts/*.mjs`, and all of `E2E_testing/*.mjs`.

     The battery is in scope with `noUndeclaredVariables` as an error.

     A name used without an import is a ReferenceError that would otherwise
     surface only in the 30-minute release run.

     Its formatter and unused-symbol rules stay off.
  - `pnpm format` / `pnpm format:check` — auto-format / verify formatting.
- `pnpm coverage` — Vitest coverage for `src/**/*.ts`.

## CI and release authority

Every pull request and push to `main` runs two hosted jobs in
[`ci.yml`](../../.github/workflows/ci.yml) with Node 26 and a frozen pnpm install:

- Linux: `pnpm lint`, `pnpm build`, `pnpm mcp:context-budget` (shrink-only
  budget of the advertised MCP surface), then `pnpm coverage`. This replaces
  the separate `pnpm test` step, not the unit suite.
- Windows: `pnpm build` for the CLI transport tests, then `pnpm test:ps1`
  with PowerShell Core and Pester 5.7.1 or later. No Access installation,
  production runtime or database credentials are required.

The required check `CI` aggregates both results. Only two successes pass;
a failed, skipped or cancelled dependency cannot produce a passing check.

Pull requests prove adapter-level contracts through the in-process MCP protocol
E2E tests listed in `UNIT_E2E_TESTS` (`test/e2e-suite-authority.ts`), which run
inside both `pnpm test` and `pnpm coverage`.

The Access E2E battery runs automatically only when a release tag is pushed.
`.github/workflows/release.yml` repeats lint, build, and test in its
`quality-authority` job and runs `pnpm test:e2e:mcp:release` in its
`e2e-validation` job on the self-hosted `dysflow-e2e` runner. The GitHub Release
requires successful quality checks and either successful E2E validation or
a verified receipt from `release-e2e-authority.yml` for the skipped E2E job.

The owner can waive E2E for one release with the manual `skip_e2e` input, described in the
[release checklist](../release-checklist.md#e2e-waiver).

The `e2e-validation` job uses pre-staged fixture copies, `ACCESS_VBA_PASSWORD`, and a
repository-local `test-runtime`; it never falls back to the production runtime.
Configure `DYSFLOW_FIXTURES_SOURCE` with the runner-owned fixture directory
outside every Git checkout (currently `C:\actions-runner\_fixtures\dysflow`).

On demand, the same battery runs through the manual workflow
`.github/workflows/access-e2e-manual.yml` ("Access E2E (manual)",
`workflow_dispatch` only) on any branch, and is never a required check.

It builds from source and records the #1918 COM shutdown trace and Access crash
events by default. It can also run the nightly Access Vitest subset.

CodeQL runs weekly and on `workflow_dispatch` (`.github/workflows/codeql.yml`),
not on pull requests.

## Manual Access suites

`test/e2e-suite-authority.ts` classifies every E2E/integration Vitest file
exactly once; `test/quality-gates/e2e-suite-authority.test.ts` pins that.

- `UNIT_E2E_TESTS` — in-process tests included in `pnpm test`.
- `PR_SMOKE_TESTS` — Windows smoke tests without real Access. The name is
  historical: no pull-request job runs them any more.
- `NIGHTLY_ACCESS_TESTS` — real-Access tests; run only this subset with
  `vitest run -c vitest.nightly-access.config.ts`, or through the manual
  workflow's `include_access_vitest` input. The name is historical: nothing
  schedules them.
- `E2E_EXEMPTIONS` — the manual template-clone benchmark, which needs a
  gitignored fixture.

**Gap (#2089, A18):** no workflow runs the full `pnpm test:integration`
selection in `vitest.integration.config.ts`. The manual subset is not a
substitute. Use an isolated Windows host with Access COM, PowerShell,
Node 26, pinned dependencies, a built test runtime, disposable fixtures,
an authorized `ACCESS_VBA_PASSWORD` and sandbox backend links. Never point
these tests at production data or the installed runtime.

## Coverage thresholds

> Coverage is a **regression floor and a diagnostic, not a target.** See
> [`testing-philosophy.md`](./testing-philosophy.md) for what a good test is. Never add an
> implementation-coupled test just to raise a number.

Thresholds are set at measured baseline minus a safety margin (ADR-6). Current floors:

| Metric     | Floor   |
|------------|---------|
| statements | 82%     |
| branches   | **80%** |
| functions  | 85%     |
| lines      | 84%     |

> **Coverage runs on Linux in CI and locally with `pnpm coverage`.** Vitest uses two independent concurrency
> controls: `maxWorkers: 1` serializes test execution for Windows spawn stability, while
> `coverage.processingConcurrency: 1` serializes V8 coverage-result processing so the result does
> not depend on host CPU availability. Measure on Windows, the platform that hosts Microsoft
> Access and PowerShell in production.

Windows baseline at `80921ac4` (#2089, A28): the unfiltered V8 run passed
659 files (6,942 tests passed, one skipped, one todo). Statements: 90.49%;
branches: 82.71%; functions: 94.21%; lines: 93.04%. These are measurements,
not thresholds. Platform-specific tests can change the Linux result.

> Raise thresholds only after sustained coverage improvements.

## PowerShell test quality rule

Tests for PowerShell runner behavior (scripts in `scripts/dysflow-access-runner.ps1`,
`scripts/dysflow-vba-manager.ps1`, and `scripts/lib/dysflow-access-com.ps1`) have a
single evidence rule.

They MUST assert observable behavior through a port-level Vitest contract or a Pester
behavior contract.

**Prohibited**: tests that read `.ps1` files and assert internal variable names, function-body
text, dispatcher-arm source snippets, or any source layout.

These assertions fail on behavior-preserving refactors (variable renames, code
reorganization) and violate the [testing philosophy](./testing-philosophy.md) north star.

**Required for PowerShell contracts**:

- Use Pester in `scripts/tests/*.Tests.ps1`, loading functions via AST extraction (not
  `readFileSync`/`toContain`). AST extraction is a *loader* only — never assert extracted
  function body text.
- Assert observable outputs: return values, emitted JSON/status, thrown error messages,
  and effects on mocked I/O seams (fake COM objects, fake filesystem, fake process spawn).
- For TS↔PowerShell runner contracts (command arguments, stdout/stderr, result JSON,
  diagnostics, cleanup), use `AccessPowerShellRunner` Vitest port tests with an injected
  `PowerShellExecutor` — no `.ps1` file reads.

**Gate**: run `pnpm test:ps1` when Pester coverage for PowerShell contracts changes.

To reproduce the Windows CI job locally, run `pnpm build` and then
`pnpm test:ps1` with Pester **5.7.1** or later. The guarded entry point
exits nonzero unless Pester reports `Passed`.

Call out skipped Pester execution with an explicit reason, such as no `pwsh` on the host.
