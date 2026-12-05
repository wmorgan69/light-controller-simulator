# Git workflows

## Table of contents

- [Overview](#overview)
- [From a change to a pull request](#from-a-change-to-a-pull-request)
- [Pull request checks](#pull-request-checks)
  - [CI validation](#ci-validation)
  - [Security scanning](#security-scanning)
- [Review, merge and documentation deployment](#review-merge-and-documentation-deployment)
- [Example pull request status](#example-pull-request-status)

## Overview

Changes are proposed through pull requests. A pull request runs the repository's CI and security workflows; merging also depends on the review and status-check rules configured in GitHub. Those repository settings are separate from workflow files and can change, so verify the required check names on the pull request itself. See [Branch Protection Configuration](../contributing/branch-protection.md) for the documented settings and [Contributor Guide](../contributing/contributor-guide.md) for diff-first implementation, testing and review practices.

```mermaid
flowchart LR
    change[Change on a working branch] --> pr[Open or update pull request]
    pr --> ci[CI validation]
    pr --> security[Security scans]
    ci --> gate{Required checks pass}
    security --> gate
    review[Required reviewer approval] --> gate
    gate --> merge[Merge to main]
    merge --> pages[Publish docs to GitHub Pages]
```

The diagram summarizes the normal pull-request path. GitHub evaluates the required checks and approvals according to the repository's current rules; workflow success alone does not grant permission to merge.

## From a change to a pull request

1. Start from the agreed target branch and create a working branch. Do not assume every task's comparison base is `main`.
2. Make the change and run the relevant local checks. Inspect staged, unstaged and untracked files so that unrelated work is not included.
3. Commit and push the branch, then open a pull request against the agreed target branch. For an agreed end-to-end agent task that includes publishing, the agent creates a draft PR by default, or updates the existing task PR. A request to change code alone does not grant permission to commit, push or open a PR.
4. Review the pull request's checks and address failures. New commits may cause checks to run again and can invalidate stale approvals, depending on repository settings.
5. A human reviews the diff and decides when the PR is ready and whether to merge. Obtain the required review approval, resolve review conversations and satisfy all required status checks before merging; agents do not merge automatically.

For safe diff inspection, base selection and exact local validation practices, follow the [Contributor Guide](../contributing/contributor-guide.md#diff-first-handoffs-and-incremental-re-review) and the [testing instructions](../../.github/instructions/testing.instructions.md).

Use the [PR template](../../.github/PULL_REQUEST_TEMPLATE.md) to record actual validation and review results, decisions, alternatives, compromises and remaining risks. Add inline comments only when a specific change needs context. If publishing or a required review is blocked, report the limitation instead of claiming completion.

## Pull request checks

### CI validation

The [`.NET validation` workflow](../../.github/workflows/ci.yml) runs for pull requests and manual dispatch. It has two main validation jobs:

- **Workflow lint** downloads a pinned `actionlint` release, verifies its SHA-256 checksum and checks the GitHub Actions workflow files. Its optional ShellCheck and Pyflakes integrations are disabled.
- **Build and test** installs Node.js 22 and .NET 11, installs frontend dependencies with `npm ci`, then:
  - Lints the frontends and lint configuration, and tests standalone authentication helpers.
  - Tests Auth0 development setup, Linux credential setup, MQTT TLS provisioning, Docker development startup and Compose layout.
  - Type-checks and builds the simulator, instrumentation and shell frontends, then tests frontend components.
  - Provisions isolated PostgreSQL test databases, restores and format-checks the .NET solution, builds it, and tests the MQTT TLS broker.
  - Runs the .NET solution tests with coverage collection. The coverage gate requires at least 50% line coverage in the first discovered Cobertura report; this is not a combined-solution threshold.
  - Runs browser logic and localization tests and a Docker Compose smoke test. The smoke test exercises the test-only identity provider and gateway, HTTP access controls, MQTT TLS and ACL behavior, and service availability/recovery.
  - Stops the isolated PostgreSQL test container, including when earlier checks fail.

After a successful build-and-test job, **Upload coverage** sends the report to Codecov. The upload is configured not to fail the CI workflow if Codecov reports an error, and it is not a replacement for the CI coverage threshold.

### Security scanning

The [Security scanning workflow](../../.github/workflows/security.yml) runs for pull requests, pushes to `main`, a weekly schedule (Monday at 05:00 UTC), and manual dispatch. It checks:

- **npm dependency audit**: `npm audit --audit-level=moderate`.
- **NuGet dependency audit**: audits direct and transitive dependencies at moderate severity during solution restore; selected NuGet audit warnings are treated as errors.
- **Dependency review**: runs only for pull requests and fails on moderate-or-higher vulnerabilities in runtime, development or unknown dependency scopes.
- **CodeQL**: analyzes C# and JavaScript/TypeScript and reports code-scanning results.

Exact status-check names and whether each scan is required for merging depend on the pull request and GitHub repository configuration. Dependency review does not run on a push or scheduled security scan.

## Review, merge and documentation deployment

Automated checks do not replace human review. The documented branch-protection setup requires a pull request and at least one approval, and recommends requiring current CI status checks; confirm the active rules and required check names in GitHub. A check can pass while the approval gate remains unsatisfied.

When a change is merged to `main`, the security workflow also runs for the push. The [Deploy GitHub Pages workflow](../../.github/workflows/pages.yml) publishes the `docs/` directory when changes are pushed to `main`; it can also be started manually. Pages deployments share a concurrency group, so a newer deployment can cancel one already in progress.

## Example pull request status

This example shows the checks passing while GitHub still requires an approving review. The count and names of checks can vary with workflow triggers, repository configuration and the pull request's changed files.

![Example pull request status: all nine checks passed, but one approving review from a reviewer with write access is still required.](git-workflow-checks.png)
