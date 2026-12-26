# Pre-release checklist

This checklist must be reviewed before tagging a new dysflow release. It exists
to make manual maintenance decisions auditable and visible in CI.

## Automation

Materialize `docs/releases/<tag>/release-notes.md` in the release PR, using the
[v4.5.10 reader-oriented model](./releases/v4.5.10/release-notes.md). Cover the range from the
previous **published** release, not the nearest failed/unpublished Git tag.
Account for every merged PR, direct commit and linked closing issue; distinguish
already shipped integration history from new functionality. Include before/after/
where descriptions, provenance, verification, upgrade/rollback and unresolved work.

`scripts/check-release-notes.mjs` checks the tag title and required structure before
the release build; the publisher passes that exact file through `body_path`.
This structural check does not replace exhaustive range/closure coverage review.
The current-version CI anchor also prevents a version bump without its notes file.

Run `node scripts/check-release-notes.mjs <version-tag>` from the repository root
to check the title and required sections; `--help` prints its usage. Missing,
empty or mismatched files and unexpected arguments fail without modifying notes.

The canonical release workflow is `scripts/release-prepare.ps1`, and it runs in
two phases because `main` is protected.

**Phase 1 — prepare (`-Bump` or `-Version`).** The script:

  1. Refuses to start on a dirty working tree (so the release commit cannot
     bundle unrelated work).
  2. Refuses if local `main` is ahead of `origin/main` (so no un-CI'd commits
     land in the release).
  3. Bumps `package.json` and `plugin/pi/package.json`, updates the release
     stamps, and prepends a `## [vX.Y.Z] - YYYY-MM-DD` block to `CHANGELOG.md`.
     Release-owned files are staged together, and pre-commit failure restores
     their original bytes.
  4. Runs `test/quality-gates/changelog-release-entry-format.test.ts` locally
     against the generated file. A malformed entry aborts before `git add`,
     commit, or push.
  5. Creates the `chore(release): prepare vX.Y.Z` commit and **stops**. It does
     not push `main`: branch protection rejects a direct push. The script prints
     the pull-request delivery steps (branch, `gh pr create`, wait for the
     required `CI` check, merge, then return to `main`).

**Phase 2 — resume (`-Resume -Version X.Y.Z`), after that pull request merges.**
The script:

  6. Re-verifies the prepared state against `origin/main`, requires HEAD to equal
     `origin/main`, and confirms the tag and GitHub Release are still absent.
  7. **Polls `gh run list --workflow ci.yml` for the release commit's exact
     SHA** — not the latest run — and refuses to tag unless exact-SHA `main` CI
     succeeds.
  8. On CI green, creates and pushes an annotated `vX.Y.Z` tag. That tag starts
     `.github/workflows/release.yml`, whose `e2e-validation` job runs
     `pnpm test:e2e:mcp:release` on the self-hosted Access runner.
  9. The release job stamps the root and Pi package to the tag version and
     builds the signed archive, which carries the Pi facade in `plugin/pi`.
  10. The GitHub Release is published only after `build`, `quality-authority`,
     and `e2e-validation` succeed; the publication job declares all three in
     `needs`. Nothing is published to a package registry; the Pi package ships
     inside the archive.

Behavioral Pester tests in `scripts/tests/release-prepare.Tests.ps1` pin this contract.

They cover a generated entry that passes the real Vitest quality gate and a
deliberately collapsed entry that aborts before release Git writes.

Run them with:

    pwsh -NoProfile -Command "Invoke-Pester -Path scripts/tests/release-prepare.Tests.ps1"

**Operator workflow**:

Point `$audit` at the current candidate-bound semantic report, then choose the bump:

```text
$audit = "C:\audit\semantic-audit.json"
pwsh -File scripts/release-prepare.ps1 -Bump patch -SemanticAuditEvidencePath $audit
pwsh -File scripts/release-prepare.ps1 -Bump minor -SemanticAuditEvidencePath $audit
pwsh -File scripts/release-prepare.ps1 -Version 1.11.2 -SemanticAuditEvidencePath $audit
```

If a release commit was already prepared but exact-SHA CI prevented the tag, fix the blocker through the normal issue/PR path.

After that PR is merged and `main` is clean and synchronized, resume the prepared version without another bump or release commit:

    git fetch origin --tags
    git switch main
    git pull --ff-only origin main
    pwsh -File scripts/release-prepare.ps1 -Resume -Version 4.0.5

Recovery fails closed unless all of these hold:

- the explicit version equals `package.json`;
- HEAD equals `origin/main`;
- the changelog and both stamps already name that version;
- the tag and GitHub Release are absent;
- exact-SHA CI is green.

It does not modify or stage release files and does not push `main`; it only creates and pushes the annotated tag after those checks pass.

The script exits with a non-zero status if any step fails, including the CI
gate. Watch progress with `gh run watch <id>`.

Review the non-merge commit subjects since the previous tag as consumer-facing release text before running the script.

The script turns them into `### Changes` notes and preserves one physical bullet per commit, but the operator still owns wording and grouping.

## Semantic-audit evidence (required by `release-prepare`)

A non-resume `release-prepare` run (`-Bump` or `-Version`) requires a JSON report
for the commit you are releasing.

The report is produced by
`skills/dysflow-codegraph-update/assets/scripts/Invoke-DysflowSemanticAudit.ps1`.

Without it the script stops before changing any file.

1. Start from a clean working tree on the commit to release. The report is bound to
   that HEAD and to a clean repository, so any later commit makes it stale; generate it
   again.
2. Generate the report with two paths **outside the repository**, for example:

       pwsh -NoProfile -File skills/dysflow-codegraph-update/assets/scripts/Invoke-DysflowSemanticAudit.ps1 -Refresh -CapturesDir C:\audit\captures -OutputJson C:\audit\semantic-audit.json

   `-Refresh` re-captures the runtime through the MCP (it needs a working dysflow
   runtime). `-CapturesDir` keeps the captures out of the tree; without it they go to
   `%TEMP%\dysflow-semantic-audit`.

   `-OutputJson` writes the report. `-FailOnRuntimeGap` makes a runtime gap exit with
   code 2. Exit code 1 means drift.
3. Check the report before using it: `repositoryHead` equals `git rev-parse HEAD`,
   `repositoryClean` is `true`, and `DRIFT` and `findings` are empty.
4. Pass the report to the preparation run:

       pwsh -File scripts/release-prepare.ps1 -Bump patch -SemanticAuditEvidencePath C:\audit\semantic-audit.json

   `-Resume` does not take the report: it only verifies CI and publishes the tag.

## Pi facade packaging (no package registry)

The full ownership, reconciliation, retry, and rollback contract lives in the
[Pi-native integration guide](./pi-native-integration.md#release-contract).

Before pushing a tag:

- [ ] `package.json` and `plugin/pi/package.json` have matching versions.
- [ ] `plugin/pi/pnpm-lock.yaml` matches `plugin/pi/package.json`.
- [ ] The focused Pi tests pass in sandbox paths.

The Pi facade is **not published to a package registry** (#1754).

The GitHub Release is the only distribution channel. The tag workflow stamps the
root and Pi manifests to the tag version.

It then bundles `plugin/pi` and its lockfile into the signed
`dysflow-<tag>.tar.gz`.

There is no registry credential and no `npm publish`.

Nothing verifies a published package afterwards, so there is no
post-publication step to retry: a failed run is retried forward as a whole
workflow.

Immutable release assets are never replaced.

`test/quality-gates/release-package-version.test.ts` pins that contract.

It fails if the workflow regains `npm publish`, `npm pack`, `NPM_TOKEN`,
`NODE_AUTH_TOKEN`, `registry.npmjs.org`, or `id-token: write`.

### Fresh-Pi visual acceptance

Complete final acceptance from a completely new Pi process and session, after the
tag workflow has published the matching archive:

- [ ] Run `dysflow install --agents pi --no-tui`; do not install from a local path.
- [ ] Start another fresh Pi session after installation.
- [ ] Call `dysflow({ tool: "bootstrap", args: {} })`.
- [ ] Verify the collapsed call/result visibly use package-owned `⚡ Dysflow` chrome
      comparable to Engram, and the expanded result exposes structured payload.
- [ ] Record the installed runtime/package version and visual verdict on issue #1723.

A `/reload` inside the implementation session is not final acceptance evidence.

If the tag workflow did not publish the archive, stop; do not bypass the
canonical owner-aware installer.

## MCP protocol compatibility

Dysflow's MCP server runs on the official `@modelcontextprotocol/sdk`, which
owns the `initialize` handshake and protocol-version negotiation.

`MCP_PROTOCOL_VERSION` in `src/adapters/mcp/stdio.ts` is **derived** from the
SDK's `DEFAULT_NEGOTIATED_PROTOCOL_VERSION`.

It is not hand-pinned, so it cannot drift from what the server actually
negotiates.

On any release that upgrades the SDK, revalidate:

- [ ] `MCP_PROTOCOL_VERSION` / `MCP_PROTOCOL_VERSION_LATEST_SUPPORTED` still
  reflect the SDK's negotiated/latest versions after the bump. Cross-check
  against <https://modelcontextprotocol.io/specification>.
- [ ] `MCP_PROTOCOL_VERSION_REVIEW` in `src/adapters/mcp/stdio.ts` was updated
  in the same commit as any SDK/protocol change:
  - `version` equals `MCP_PROTOCOL_VERSION`
  - `reviewedAt` reflects the date of the last cross-check
  - `specRef` cites the upstream MCP spec revision
- [ ] Any new MCP capabilities introduced by the spec revision are reflected in
  the `capabilities` object exposed during `initialize`.
- [ ] The runtime still satisfies the JSON-RPC guards listed in
  `docs/testing/mcp-protocol-maintenance.md` (numeric/string ids, notifications
  with no `id`, explicit `id: null`, `-32601` for unsupported methods).

Reference: `docs/testing/mcp-protocol-maintenance.md`.

## Tests

- [ ] `pnpm test` passes locally.
- [ ] Integration/E2E (`vitest.integration.config.ts`) passes locally where the
  host platform supports it.
- [ ] The optional-presence guard passes:
  `node scripts/check-optional-presence-guards.mjs`.
- [ ] `biome check src/ test/` passes.

The tag-triggered `e2e-validation` job is the sole heavy release E2E authority.
It runs `pnpm test:e2e:mcp:release` against a safe, run-scoped build and blocks
publication on failure.

Agents must not run it locally as a pre-tag gate.

Every pull request and every push to `main` runs only the cheap `CI` job.

It runs `pnpm lint`, `pnpm build`, `pnpm mcp:context-budget` and `pnpm test`.
The Access E2E battery runs automatically only on the release tag.

On demand it runs through the manual `Access E2E (manual)` workflow
(`.github/workflows/access-e2e-manual.yml`), which gates nothing.

### Cheap e2e-suite contract tests (run in <100ms total, in CI)

The mcp-e2e suite's structural invariants are pinned by cheap vitest tests
so the heavy E2E never has to catch a regression that could have been caught
in 100ms:

- `test/quality-gates/mcp-e2e-suite-contracts.test.ts` — pins `verify_code`
  timeout (≥180s), `tools/list` ordering, sandbox isolation, PID/zombie gates,
  release telemetry friction paths, privacy sentinels, and opt-out byte identity.
- `test/quality-gates/mcp-e2e-tool-existence.test.ts` (3 tests) — pins that
  every `record(area, tool, …)` call in `mcp-e2e.mjs` references a tool
  that exists in `createDysflowMcpTools()` (catches renames, removals,
  moves to the hidden registry).
- feat-759-no-compile (v1.19.0) — the compile_vba mojibake pin was
  removed; the suite no longer asserts the mojibake expectation.

If any of these cheap tests fail, fix them BEFORE running the heavy E2E.

If they pass and the heavy E2E still fails, the regression is in a runtime
contract these tests don't yet pin — extend the cheap tests, fix the
regression, then re-run.

### E2E waiver

Only the owner can waive the battery, for one release and by explicit request.

1. State in the release notes that the battery did not run.
2. Push the tag, then cancel the run it starts.
3. Dispatch the workflow on the tag:

       gh workflow run release.yml --ref vX.Y.Z -f skip_e2e=true

The input defaults to `false` and a tag push ignores it. Quality checks, checksums and signing still apply.

## Release hygiene

The [archive builder](../.github/scripts/create-release-archive.mjs) excludes local `.atl/`
registries and rejects archives that still contain them. The
[skill reference check](../test/docs/bundled-skill-references-1964.test.ts) skips the same
directories. Published Markdown, including nested skill references, is still checked.

Local release packaging writes `SHA256SUMS` and `dysflow-v*.tar.gz` to the
repository root. Git ignores these generated root files.

Matching names under fixture or documentation directories remain visible and
trackable.

- [ ] GitHub release **title equals the tag name exactly** (e.g. tag `v1.2.23`
  → title `v1.2.23`).
- [ ] Release notes mention the MCP adapter cleanup work and any
  compatibility/deprecation decisions made since the previous release.
- [ ] No secrets, raw passwords, or environment-specific paths are included in
  the tarball or release notes.
