# Repository agent instructions

## Project context and scoped guidance

- The solution targets .NET 11 (`Devices.slnx`); frontends use React, TypeScript, Material UI, Vite, and Three.js. See `package.json` and CI for supported tools.
- Read relevant sections of `docs/plans/plan.md` before broad feature changes. Current source and tests take precedence over superseded proposals.
- Load only applicable guidance below, including when following dependencies beyond the initial diff. Clients supporting path-scoped instructions can load these files automatically; otherwise read the relevant files explicitly. Do not load every guide for every task.

| Work being inspected or changed | Guidance |
|---|---|
| .NET, shared contracts, API/state/configuration | [Runtime rules](.github/instructions/runtime.instructions.md) |
| PostgreSQL schemas, SQL migrations, and persistence queries | [Database rules](.github/instructions/database.instructions.md) |
| Either frontend, browser behavior/tests, recording helpers | [Browser rules](.github/instructions/browser.instructions.md) |
| Changed executable behavior or tests | [Testing rules](.github/instructions/testing.instructions.md) |
| Markdown, diagrams, or documentation updates | [Documentation rules](.github/instructions/documentation.instructions.md) |

## Implementation standards

- Make surgical changes; preserve behavior and public contracts unless intentionally changed and documented. Follow existing naming, structure, helpers, and dependency boundaries.
- Prefer small, single-purpose methods and clear types. Avoid speculative abstractions, duplicate logic, unnecessary dependencies/casts, and unrelated cleanup.
- Never log or commit secrets, credentials, personal data, or sensitive payloads. Surface failures explicitly; do not hide errors with success-shaped fallbacks.
- Keep configuration in existing mechanisms; do not silently hide missing required settings. Remove temporary files and diagnostic-only code.
- Update directly affected documentation with behavior, API, configuration, protocol, source-tree, workflow, and UX changes.

## Parallel work

- Use at most three concurrent background agents for independent work within a task. Delegate only when the work warrants it; keep required reviews independent.
- Assign clear, non-overlapping file ownership for concurrent edits. Coordinate shared files centrally and preserve existing worktree changes.
- Run at most one resource-heavy build or test suite for the task at a time; coordinate with other task agents before starting one.
- Reduce concurrency when observed CPU or memory pressure affects progress. Do not stop or change other users' processes or resources.
- These are workflow guidelines, not automatic system-wide limits; existing agents and unrelated sessions are outside the coordinator's control.

## Agent investigation and review handoffs

- Start from the task diff: use the agreed PR base for branch changes and include task-related staged, unstaged, and untracked files. Preserve unrelated worktree changes.
- Inspect changed code plus affected callers, contracts, tests, and documentation. Expand for concrete dependency, regression, or security evidence; state why expansion is needed. Changed paths are not an access allowlist.
- Avoid generated `bin/`, `obj/`, `node_modules/`, bundles, coverage dumps, databases, and lockfile dumps unless relevant; dependency changes still require targeted manifest/lockfile inspection.
- Handoffs must include objective, comparison base/reviewed revision, changed paths, behavior and risk summary, relevant guidance, exact validation results, and available coverage/browser evidence.
- Reuse supplied evidence if it covers the current revision and scope. Do not repeat discovery, builds, coverage collection, or browser setup merely to reproduce valid evidence.
- Collect and triage independent review findings together. Fix related actionable findings as a batch, then request one incremental re-review from each affected reviewer rather than reviewing each fix separately.
- Report unresolved findings and risks; never silently waive them or claim completion.
- All agents may inspect relevant files anywhere in the repository. Reviewers remain read-only and independent of implementation. Tool permissions still apply; these instructions do not grant access.

## Required implementation workflow

1. Inspect affected code, tests, and relevant specifications before editing.
2. Implement and add focused regression/behavior tests following the scoped testing rules.
3. Run the smallest applicable checks while iterating and one final applicable validation set per completed task or independently delivered milestone. Executable changes require solution build/tests before completion; documentation/instruction-only changes require link/configuration checks, not application builds. Reuse valid evidence rather than repeating full suites for each fix or internal phase.
4. Request independent `code-reviewer` review after implementation, including behavioral documentation/instruction changes. Typographical corrections with no behavioral impact need no agent review.
5. Request `ux-reviewer` for user-visible UI changes or documentation describing changed UI behavior. Inspect desktop and narrow-mobile UI when browser tools are available; designate one evidence owner and share captures/results.
6. Request `security-reviewer` for changes to external inputs, API endpoints, authentication/authorization, sensitive data handling, security controls, dependencies, or security workflows. Otherwise record not applicable with a reason.
7. Batch actionable findings, rerun affected checks, and re-review the combined incremental fix diff and impacted dependencies with affected reviewers. Broaden or repeat full validation only when fixes invalidate earlier evidence.
8. Report changed files, exact command results/counts, review outcomes, and limitations. Never claim an unperformed check passed.

Use `build-review-rebuild` when a feature/fix should demonstrate the full agent workflow; otherwise avoid an extra coordinator layer. It must preserve independent reviews and evidence.

## Pull request handoff

- For an agreed end-to-end task that includes publishing, create a draft PR after implementation, applicable validation, and reviews; update an existing task PR instead of creating a duplicate. Do not infer permission to commit, push, or open a PR from a request to change code alone. Respect explicit user instructions and permission prompts; if publishing is blocked, report the limitation.
- For both explicitly requested PR creation or updates and authorized end-to-end publishing, use the PR template. Summarize decisions and trade-offs, alternatives considered, and remaining risks or limitations; use inline comments only where a specific change needs additional context. Reuse valid evidence and record actual validation and review results, including missing checks.
- A human reviews the diff and decides when the PR is ready and whether to merge. Agent reviews and passing checks do not replace human review or configured GitHub requirements; never merge automatically.

## Merge requirements

- Merge through a PR, not directly to the protected default branch. Required CI checks and approvals must pass; full CI remains unchanged by local task scoping.
- Record code-review results and applicable UX/security reviews in the PR; mark inapplicable checks with reasons.
- Instructions and checklists guide contributors; only configured repository rules enforce merge gates.
