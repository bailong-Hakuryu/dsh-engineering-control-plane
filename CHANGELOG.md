# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

## [0.3.0] - 2026-12-08

- **Breaking:** The Mission Store moves to SQLite schema 3 and `MissionStore.update`
  now returns a `MissionChange` built with `missionChange(snapshot, consumes)`.
  A Store written for 0.2.2 no longer type-checks, and 0.2.2 cannot open a
  schema 3 Store.
- **Breaking:** Drop the deleted `@deepseek-ai/dsh-invariants` peer dependency
  and bundle patch entry (removed upstream in Harness after `0.2.0-rc.2`). Both
  Control Plane and Security Assurance now install and boot independently or
  jointly in any order without mounting the legacy invariant registry.
- **Harness 0.2.1 / 0.2.2 & Node 24 support:** Add `engines.dsh: ">=0.1.2-alpha.1 <0.3.0-0"`,
  raise `engines.node` to `^22.19.0 || >=24.9.0` (Node 24+ for Harness `0.2.2+`),
  admit Harness `0.2.1-rc.1` through `0.2.1-rc.5` and `0.2.2-rc.1` through
  `0.2.2-rc.5`, support the `0.2.x` `startActivation()` subagent API, and add
  `prepare` for git-source installs.
- Bind the default and ERII dogfood Assurance Provider registrations exactly
  to `dsh-security-assurance@0.1.0-rc.18`.
- **Fix:** Harden security boundaries across verification, Git, subagents,
  persistence, evidence, and CI: verify `package.json` against baseline HEAD
  before running `package_script` verification, restrict verification env
  allowlists and Windows shim metacharacters, isolate Git subprocess config and
  symlink/large-file traversal, scope role permission guards per session, block
  subagents from invoking mutating Control Plane tools, enforce SQLite
  `busy_timeout`, safe `rollbackIfActive`, `0o600` WAL/SHM permissions, atomic
  `O_NOFOLLOW` evidence writes, and pin all GitHub Actions to 40-char commit SHAs.
- **Decision Message consumption (ADR 0098):** a Decision Message can be
  consumed once across the whole Mission Store, not only within one Mission.
  `decide` declares the consumption, and the Store writes it in the same
  transaction as the answer. Reuse for another Mission is refused with
  `decision_authority_denied` without revealing that Mission.
- The Mission Store moves to SQLite schema 3. Opening a schema 1 or 2 Store
  writes its own backup, then backfills one record per answered message under
  the write lock, so hosts that start together open it safely. A message
  answered in two Missions, or answered inconsistently within one Mission,
  counts as corruption: migration rolls back and the plugin stays in Safe
  Mode. The upgrade is one-way; 0.2.2 cannot open a schema 3 Store, and
  restoring the backup discards every change made after the upgrade.
- `MissionStore.update` is now declared as a property whose callback may
  return a `MissionChange` built with `missionChange(snapshot, consumes)`, so
  a Store written for 0.2.2 no longer type-checks. A custom Store must record
  the consumption in the same transaction as the Mission write and return
  `decision_message_consumed` for a message ID it already holds;
  `resolveMissionChange` separates a declared consumption from the snapshot
  and refuses a replacement that changes the Mission or does not advance
  exactly one revision, in every Store.
  A snapshot that merely carries a `consumes` key is still treated as a
  snapshot. The kernel also exports `inspectLedgerDecisionMessages`.
- `dsh-control-plane doctor` compares the consumption records with every
  Design Ledger and reports missing, mismatched, and orphan records. The
  report gains `decisionMessages.consumed`, and issues may carry `messageId`
  and `relatedMissionId`. A message that conflicts within one Ledger is
  reported once, together with any reuse by another Mission. The doctor reads
  a running host's newest commits from the WAL instead of the last checkpoint. Before a schema 1 or 2 Store is migrated, the doctor still
  reports that it requires migration and also names each
  `decision_message_migration_conflict`, or the corruption, that would make
  the migration refuse it.
- Entering read-only Safe Mode now logs its reason at error level: the Store
  error code and message, and only the name of any other error or cause, so
  no Mission content reaches the log.
- Admit DeepSeek Harness `0.2.0-rc.2`, npm `latest` since 2026-09-29, into
  the exact peer disjunction. It ships the same Cordis graph as 0.2.0-rc.1,
  and its matrix lanes failed only the fail-closed version admission.
- Harden Design answer admission (ADR 0097): require the unchanged human
  message claimed from the Harness Inbox in the open turn, using its inbound
  insertion time rather than its later conversation projection. Reject queued
  stale answers after partial resolution, canceled or altered messages, direct
  injection, and historical message replay.
- Return the whole frozen Design Frontier and show option consequences and
  recommendation rationales in Mission cards. New deployments reject Design
  Budgets above 64 rounds, 32 questions per round, and 512 User Decisions.
- Refuse a design-completeness review that claims `complete` while reporting
  a blocking finding, leaving the Mission blocked before planning.
- **Design Protocol (ADR 0096):** new Missions record Protocol Version 2. Before
  planning, a read-only Planner design pass asks the user structured questions
  with options and a recommendation. An independent design-completeness review
  may add missing questions, and after any User Decision the user confirms
  Design Closure. The Kernel refuses to plan until the design is closed. Existing
  Missions stay on Protocol Version 1 and run unchanged.
- New sixth tool `mission_decide`. It accepts only the answers the user typed
  in the current turn (`D1=A D2=B`, or `全部接受` / `accept all`). Each answer is
  bound to the message, the Mission revision, and the questions shown, and can
  be used once. Model-only, plugin-injected, delegated, and altered answers are
  rejected.
- A decision wait releases the Write Lease. The last answer reacquires it, or
  leaves the Mission blocked with `workspace_changed` if the workspace changed
  meanwhile. `mission_resume` cannot answer design questions.
- New `designBudgets` configuration (default 3 rounds, 5 questions per round,
  12 in total), frozen into each Mission's Effective Policy. Exhausting a
  budget blocks the Mission with `design_budget_exhausted`; it can then only be
  cancelled.
- Design rounds, design reviews, and the closed Ledger with every answer's
  provenance are published as Evidence. The v2 Quality Gate requires the
  `design-closure` record, and later Roles receive the answers as a binding
  `designContract`.
- `mission_status` adds `protocolVersion`, the open questions with their reply
  syntax, and the recorded answers. Role runs name their design assignment,
  and the Mission card shows the questions in Chinese and English.
- Role subagent labels name a design assignment (`planner · design · …`).

## [0.2.2] - 2026-09-28

- Admit DeepSeek Harness `0.2.0-rc.1` into the exact peer disjunction
  alongside Security Assurance rc.17. Verified on 0.2.0-rc.1: full suite,
  build, and the packed profile smoke.

- Bind the default and ERII dogfood Assurance Provider registrations exactly
  to `dsh-security-assurance@0.1.0-rc.17`.

- **Fix:** admit DeepSeek Harness `0.1.7-alpha.2`, `0.1.7-rc.1`, and `0.1.7-rc.2`
  into the exact peer disjunction (Security Assurance ADR 0327). `/mission`
  now tags its instructions with its own `dsh-engineering-control-plane`
  source kind, because 0.1.7 removed the shared `plugin` kind, and the type
  check uses the host Harness's schemastery declarations. The 0.2.1 build
  failed to compile against 0.1.7. Verified on 0.1.7-rc.2: full suite, build,
  and the packed profile smoke.

## [0.2.1] - 2026-09-27

- Bind the default and ERII dogfood Assurance Provider registrations exactly
  to `dsh-security-assurance@0.1.0-rc.16`.

- **Fix:** a Mission sent back for Rework can be approved again. Rework
  enters the next attempt at `PLANNING`, skipping the step that records the
  attempt's `context` evidence, and the Gate requires that record for the
  current attempt, so every reworked Mission ended `BLOCKED`
  (`evidence_missing`, `context`) even after the repair passed. Each
  attempt now records its own context, including the Rework instructions,
  before planning. Found in a real Mission whose second attempt passed
  verification and Security Assurance.
- **Fix:** direct-use verification no longer runs the repository's install
  lifecycle scripts (ADR 0094). The default profile ran `pnpm test`, and
  pnpm's pre-run dependency check installed first, which executed the root
  `postinstall` and wrote `node_modules/` and `pnpm-lock.yaml` into the
  worktree. Verification now runs `package.json` scripts through the
  repository's own package manager (`packageManager`, then lockfile, else npm)
  and never installs; pnpm gets `--config.verify-deps-before-run=false`.
  Install dependencies before starting a Mission.
- **Fix:** a repository without `typecheck` or `build` scripts is no longer
  sent back for rework on every attempt. The direct-use profile requires only
  `test`; `typecheck` and `build` count where the repository defines them. The
  new `package_script` verification category mode expresses this; explicit
  `commands` categories are unchanged.
- Name the Provider's own assessment behind each Assurance Result
  (ADR 0095). `mission_status` and the Mission card now show
  `externalAssessmentIds` (for Security Assurance, its `asm-…` ID), so a
  failed security gate can be read with `security_assessment_status` and
  `security_assessment_findings`; before, only the Control Plane's internal
  identity was shown, which the Security tools reject.

## [0.2.0] - 2026-09-27

- Bind the default and ERII dogfood Assurance Provider registrations exactly
  to `dsh-security-assurance@0.1.0-rc.15`.

- **Breaking:** the browser-safe projection cache moved from
  `dsh-engineering-control-plane/client` to
  `dsh-engineering-control-plane/projection`. Harness serves a package's
  `./client` export as its Web client bundle, so that path now carries the
  Mission tool cards (ADR 0093).
- Render the five Mission tools as native Harness Web cards: a one-line title
  and summary with status, gate, and blocked-reason chips, expanding into
  branch, roles, assurance outcomes, and available actions. A dependency-free
  build step transpiles the cards with the project's TypeScript into the
  Harness loader factory format, rejects any import the page cannot provide,
  and the profile smoke asserts the Web boot graph serves it.
- Show `/mission` description, confirmation, usage, and delegated-session
  refusal in Chinese and English, because Harness localizes only its
  built-in commands.
- Admit DeepSeek Harness `0.1.5-rc.3`, the current npm `latest`, into the
  exact verified peer dependency disjunction. Without it a fresh
  `npm install dsh-engineering-control-plane` fails with `ERESOLVE` because
  Harness's own `^0.1.5-rc.2` peer ranges now select rc.3 packages.
- Keep the `/mission` routing test independent of the Harness `Inbox` shape,
  which became a driver-owned interface in `0.1.5-rc.3`.

## [0.1.13] - 2026-09-11

- Bind the default and ERII dogfood Assurance Provider registrations to the
  YAML-parser security hotfix `dsh-security-assurance@0.1.0-rc.14`.

## [0.1.12] - 2026-09-11

- Admit DeepSeek Harness `0.1.5-rc.2` into the exact verified compatibility
  set and peer dependency disjunction, preventing npm's current Harness peer
  resolution from failing with `ERESOLVE`.
- Bind the default and ERII dogfood Assurance Provider registrations to
  `dsh-security-assurance@0.1.0-rc.13`.

## [0.1.11] - 2026-09-09

- Qualify DeepSeek Harness `0.1.3-alpha.2`, `0.1.5-alpha.1`,
  `0.1.5-alpha.2`, and `0.1.5-rc.1` as exact
  supported versions through the Security Assurance-owned dual-plugin matrix,
  and keep the package peer declarations and bilingual support docs aligned.
- Bind the default and ERII dogfood Assurance Provider registrations to
  `dsh-security-assurance@0.1.0-rc.12`.
- Ship a portable, opt-in ERII Python/uv dogfood Profile whose release-package
  contract prevents lifecycle, continuity-review, TypeScript-script, Ruff, and
  Compileall verification scope from being silently truncated.
- Make that Profile's uv environment forwarding platform-safe on Windows and
  POSIX hosts, and document the pre-warmed offline `UV_CACHE_DIR` requirement.
- Make delegated role prompts phase-aware, expose current Kernel-owned
  Assurance facts to independent review, and evaluate Provider submissions
  before review so future Gate artifacts and exact Provider pins cannot become
  false blocking findings.

## [0.1.10] - 2026-09-05

- Bind the direct-use Security Assurance provider to `0.1.0-rc.11`.
- Add DeepSeek Harness `0.1.3-alpha.1` to the exact peer dependency
  disjunction after the Security Assurance-owned dual-plugin semantic matrix
  passed outside its expected closed-version admission failure.
- Declare compatibility with DeepSeek Harness `0.1.2-alpha.2` through
  `0.1.2-rc.1` alongside the primary `0.1.2-alpha.1` target as an exact,
  explicit set in the peer dependency ranges; the set is verified daily by
  the Security Assurance-owned Harness Compatibility dual-plugin matrix
  (ADR 0092).
- Annotate the exported configuration schema constants with their schemastery
  type so declaration emit stays portable against the cosmokit `Dict`
  reference surfaced by Harness `0.1.2-alpha.2` and later.
- Keep the command-routing test fixture's session header compatible across
  the supported Harness window; `0.1.2-alpha.4` added a required `isSeeded`
  header flag.
- Publish versioned, path-free Git workspace and byte-exact produced-change
  fingerprint algorithms, and bind both into Assurance Execution Subjects so
  Providers can independently verify the exact Mission output they assess.
- Add public Linux, macOS, and Windows CI against the qualified Harness
  `0.1.2-alpha.1` source layout, including a fresh packed-profile installation
  and live Web probe.
- Bind the direct-use Security Assurance provider to `0.1.0-rc.10`.

## [0.1.9] - 2026-08-31

- Route top-level natural-language implementation requests through the
  `mission_start` tool while preserving an explicit direct-mode opt-out.
- Add the `/mission <objective>` Web/CLI command, which submits a normalized
  Mission request without exposing the command to delegated Mission roles.
- Bind the direct-use Security Assurance provider to `0.1.0-rc.9`.

## [0.1.8] - 2026-08-31

- Execute resolved Windows `.cmd` and `.bat` package-manager shims through a
  metacharacter-restricted `cmd.exe` compatibility path, allowing the shipped
  `pnpm` verification profile to collect real exit codes on Windows.
- Normalize an empty optional Role Output `question` to omission when the role
  has completed, matching the Harness schema while retaining strict non-empty
  questions for `needs_input` outcomes.
- Add live Windows shim and captured reviewer-output regression coverage.

## [0.1.7] - 2026-08-30

- Keep `mission_resume` legal for REVIEWING input blocks when the block reason
  is `needs_input`, so operators can provide the requested information.
- Bind the direct-use Security Assurance provider to `0.1.0-rc.8`.

## [0.1.6] - 2026-08-30

- Redact and count sensitive assignments even when their values are shorter
  than eight characters before Implementation Evidence is persisted.
- Bind the direct-use Security Assurance provider to `0.1.0-rc.7`.

## [0.1.5] - 2026-08-30

- Durably settle synchronous and asynchronous Assurance Provider execution
  failures as redacted `external_failed` outcomes instead of leaving `begun`
  invocations behind.
- Reject SQLite stores whose indexed Repository root or Mission status
  disagrees with the authoritative snapshot JSON.
- Bind the direct-use Security Assurance provider to `0.1.0-rc.6`.

## [0.1.4] - 2026-08-30

- Bind Assurance evidence validation to the frozen subject of the matching
  attempt, avoiding false positives after repository edits.
- Keep `mission_resume` legal for REVIEWING input blocks unless the Assurance
  Quality Gate itself is blocked.
- Bind the direct-use Security Assurance provider to `0.1.0-rc.5`.

## [0.1.3] - 2026-08-30

- Remove legacy `lsp` and `str_replace_editor` names from the direct-use role
  policies so Harness `0.1.2-alpha.1` can construct Planner and Developer tool
  restrictions.
- Bind the optional Security Assurance policy to `0.1.0-rc.4`.

## [0.1.2] - 2026-08-30

- Bind the direct-use optional Security Assurance policy to
  `dsh/security-assurance@0.1.0-rc.3`, whose startup now fences repository
  registration before invariant admission.

## [0.1.1] - 2026-08-30

- Enable a Node/pnpm direct-use Harness bundle rooted at the launcher cwd.
- Mount the shared invariant registry required by both plugin companions in a
  fresh Harness `0.1.2-alpha.1` Web profile.
- Make Host verification ownership explicit in Planner and Developer contracts.
- Restore `mission_resume` as a legal action for pre-assurance role input blocks.
- Bind optional Security Assurance through a stable Host repository binding ID.
- Qualify the package against DeepSeek Harness `0.1.2-alpha.1`.

## [0.1.0] - 2026-08-29

### Added

- Durable Mission governance with revisioned contracts, design closure,
  fenced execution and repository leases, evidence-backed Quality Gates,
  retry, cancellation, restart recovery, and SQLite migration support.
- Strict model tools, browser-safe projection client, startup invariant, CLI,
  repository adapters, and deterministic scripted-provider release tests.
- Host-startup-only Assurance Provider composition, invocation settlement,
  submission validation, repository binding, and optional Security Assurance
  integration.
- Publishable package metadata, deterministic prepack build, and v0.1 release
  verification command.
