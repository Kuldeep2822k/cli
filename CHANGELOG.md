# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **AI prompt templates** ([#642](https://github.com/Kuldeep2822k/cli/issues/642)): `src/ai/prompts.ts` holds the Socratic tutor and session-summary templates as plain data, one shared prompt-injection guard, and `wrapUntrusted`, which escapes fence markers found in learner material.
- **A documented package surface**: `package.json` now has an `exports` map with one root entry and wildcard deep-import patterns, and the root barrel is pinned by a checked-in API report (`test/fixtures/public-api.golden.json`). Existing `dist/src/**` imports keep resolving. The contract is described in the new Library API page.

### Changed

- **One JSON contract**: every command-error diagnostic is `{status: "error", error, …}` on `stderr` (fatal exceptions included, no longer on `stdout`); `palee validate --json` keeps its `valid`/`errors[]` report on `stdout` and exits `3`, and Commander parse-time usage rejections stay text on `stderr` with exit `2`. A topic-level score is emitted as `mastery` with `topic_mastery` kept as a deprecated alias; and `due_at` is always an ISO 8601 string or `null` at the boundary, while both date-only and ISO spellings are accepted on read.
- **One implementation per helper**: score normalization lives in `src/scoring.ts`, the local calendar formatter in `src/calendar-day.ts`, and the UTC id stamp in `src/utc-stamp.ts`; the loader, mastery engine, progress read model and the three id builders wrap them instead of carrying copies.

### Fixed

- **The invariant register has a status column**: every ID is implemented, deferred, or a known defect, and `test/invariants-register-status.test.ts` fails when an ID is unowned or a deferred clause is cited as coverage.

## [1.2.1] - 2026-12-01

### Added

- **Contributor path**: `AGENTS.md` points new contributors at the actual clone-to-green steps, and the README shows the CLI in a demo GIF ([#627](https://github.com/Kuldeep2822k/cli/pull/627), [#633](https://github.com/Kuldeep2822k/cli/pull/633)).

### Changed

- **Safer config and update writes**: config read-modify-write runs behind a lock file, and the update-check cache is written to an exclusive temp file before rename ([#620](https://github.com/Kuldeep2822k/cli/pull/620), [#621](https://github.com/Kuldeep2822k/cli/pull/621)).
- **Less redundant reading**: read-only commands use a metadata-only load path, and `validate` reuses the loader's scan instead of walking the vault twice ([#612](https://github.com/Kuldeep2822k/cli/pull/612), [#613](https://github.com/Kuldeep2822k/cli/pull/613)).
- **Consolidated internals**: the god modules are split behind stable barrels, and the topic scaffold, pillar keys and adopt batch predicate each have one owner ([#614](https://github.com/Kuldeep2822k/cli/pull/614), [#615](https://github.com/Kuldeep2822k/cli/pull/615), [#616](https://github.com/Kuldeep2822k/cli/pull/616), [#617](https://github.com/Kuldeep2822k/cli/pull/617), [#619](https://github.com/Kuldeep2822k/cli/pull/619)).
- **Provider errors no longer echo key material**, including the JSON-escaped spelling ([#622](https://github.com/Kuldeep2822k/cli/pull/622)).

### Fixed

- **Draft retirement is safe**: `session` retires only the drafts it consumed, under lock, with versioned checkpoint markers ([#611](https://github.com/Kuldeep2822k/cli/pull/611)).
- **`adopt` treats a non-string `palee_id` consistently** via `isValidPaleeId` ([#618](https://github.com/Kuldeep2822k/cli/pull/618)).
- **Release and CI plumbing**: tarball assertions run on the local publish path, the docs build is pinned to Node 24, `test:unit` covers the application and validation suites, and the issue labeler no longer guesses labels from free-text bodies ([#624](https://github.com/Kuldeep2822k/cli/pull/624), [#625](https://github.com/Kuldeep2822k/cli/pull/625), [#626](https://github.com/Kuldeep2822k/cli/pull/626), [#648](https://github.com/Kuldeep2822k/cli/pull/648)).
- **Security audit green again** ([#656](https://github.com/Kuldeep2822k/cli/pull/656)): cross-spawn moves to 7.1.2 and glob to 14.0.7 via an override, clearing the advisories that turned the audit job on `main` red.
- **Lint harness keeps pace with eslint 10.16** ([#658](https://github.com/Kuldeep2822k/cli/pull/658)): the exit-code guard test asserts the resolved config exists before reading its rules, so the lockfile bump no longer fails typecheck.

## [1.2.0] - 2026-11-12

### Added

- **Document and pin read-path trade-offs** ([#427](https://github.com/Kuldeep2822k/cli/issues/427), [#582](https://github.com/Kuldeep2822k/cli/pull/582)): ADR-0018 and storage docs explicitly document accepted limitations on the unclosed-frontmatter heuristic and the 512 KiB silent note-skip limit, pinned with regression tests.
- **Product validation loop documentation** ([#592](https://github.com/Kuldeep2822k/cli/pull/592)): Added core guidelines and verification workflow for product validation.
- **ADR lifecycle policy in agent guidelines** ([#585](https://github.com/Kuldeep2822k/cli/pull/585)): Documented requirements and lifecycle stages for ADR modifications in `agent.md`.

### Changed

- **Lazy-load CLI command handlers** ([#600](https://github.com/Kuldeep2822k/cli/pull/600)): Dynamically imports command handlers inside `.action` callbacks, reducing CLI startup time for lightweight invocations like `--version` and `--help`.
- **Single quarantine pass in `palee plan`** ([#597](https://github.com/Kuldeep2822k/cli/pull/597)): Computes dependency graph quarantine once and reuses the acyclic subgraph across prerequisite gates and plan lists.
- **Scan sessions directory once per rebuild** ([#598](https://github.com/Kuldeep2822k/cli/pull/598)): Unified `scanSessions` pass supplies both `hot.md` and `index.md` rebuilds, eliminating redundant directory walks and YAML parses.

### Fixed

- **Cap SM-2 intervals at 100 years** ([#571](https://github.com/Kuldeep2822k/cli/pull/571)): Prevents `due_at` from overflowing JavaScript's `Date` range on repeated high-quality reviews by clamping interval growth to 36,500 days.
- **Batch adoption preflight re-checks `palee_id`** ([#567](https://github.com/Kuldeep2822k/cli/pull/567), [#538](https://github.com/Kuldeep2822k/cli/issues/538)): Verifies fresh bytes before writing in `adopt --all`, aborting with exit 4 on concurrent adoptions to prevent overwriting IDs and stranding dependency edges.
- **Undo rollback verifies written fingerprints** ([#566](https://github.com/Kuldeep2822k/cli/pull/566), [#537](https://github.com/Kuldeep2822k/cli/issues/537)): Journals written fingerprints and enforces `{ expectExists: true }` during rollback, preventing overwriting notes modified after the initial write.
- **Apply schema version gate to `hot.md` session selection** ([#569](https://github.com/Kuldeep2822k/cli/pull/569)): Filters sessions with `palee_schema === SUPPORTED_SCHEMA_VERSION` in `rebuildHotAndIndex`, matching `index.md` eligibility and avoiding schema drift.
- **Normalize trailing root dots in provider host refusal** ([#573](https://github.com/Kuldeep2822k/cli/pull/573)): Strips trailing root-label dots from hostnames before testing `.internal` and metadata host refusals, enforcing network boundary restrictions.
- **Fold lock keys on case-insensitive platforms** ([#574](https://github.com/Kuldeep2822k/cli/pull/574)): Normalizes vault-relative lock paths with `foldIdentity` (lowercase + NFC) on Windows and macOS before hashing, preventing race conditions across case variations.
- **Roadmap creation guards against existing targets** ([#579](https://github.com/Kuldeep2822k/cli/pull/579)): Specifies `{ expectExists: false }` during first-creation atomic writes, preventing lost updates if a target file is created concurrently.
- **Anchor slash-containing patterns to vault root** ([#575](https://github.com/Kuldeep2822k/cli/pull/575)): Restricts non-wildcard patterns with `/` to exact match or directory prefixes anchored at the vault root instead of matching arbitrary subpaths.
- **Enforce 512 KiB note read cap across write paths** ([#580](https://github.com/Kuldeep2822k/cli/pull/580)): Applies pre-read size checks and post-write size projections in `adopt`, `adopt --undo`, and `roadmap`, refusing oversized notes and severing dangling edges.
- **Verify due-date calculation across timezones** ([#578](https://github.com/Kuldeep2822k/cli/pull/578)): Timezone test matrix proves local-calendar due dates under foreign zones (`America/Los_Angeles` and `Asia/Kolkata`).
- **Correct README documentation contradictions** ([#576](https://github.com/Kuldeep2822k/cli/pull/576)): Fixed discrepancies in README regarding AI tutor behavior in `session start` and repair scope in `validate --fix`.
- **Settle confirmation prompts on EOF** ([#587](https://github.com/Kuldeep2822k/cli/pull/587)): Handlers in `adopt`, `adopt --undo`, `roadmap`, and `config` resolve on readline `'close'`/EOF, preventing processes from hanging on Ctrl+D.
- **Prevent reusing completed session IDs on `session start`** ([#588](https://github.com/Kuldeep2822k/cli/pull/588)): Verifies with `hasCompletedSession` before reusing an active marker ID, generating a fresh ID when the marker's session was already completed.
- **Refuse symlinked per-target lock directories during recovery** ([#589](https://github.com/Kuldeep2822k/cli/pull/589)): Validates that lock directories are genuine directories before listing or unlinking entries during stale lock cleanup.
- **Parse `PALEE_ALLOW_INSECURE_CONFIG_DIR` as an affirmative flag** ([#593](https://github.com/Kuldeep2822k/cli/pull/593)): Accepts only `1` and `true` (trimmed, case-insensitive) as affirmative overrides, preventing `0` or `false` from bypassing the Windows config directory guard.
- **Sanitize vault- and config-derived text at output boundary** ([#599](https://github.com/Kuldeep2822k/cli/pull/599), [#601](https://github.com/Kuldeep2822k/cli/pull/601), [#603](https://github.com/Kuldeep2822k/cli/pull/603), [#609](https://github.com/Kuldeep2822k/cli/pull/609)): Strips ANSI, OSC, and C0/C1 control sequences from vault-derived titles, identifiers, and paths in human-readable terminal output.
- **Adopt README files whose body is the lesson** ([#577](https://github.com/Kuldeep2822k/cli/pull/577)): Allows adopting a `README.md` when its content serves as the lesson topic rather than generic repo metadata.
- **Map refused `--fix` write to write failure exit** ([#572](https://github.com/Kuldeep2822k/cli/pull/572)): Emits write failure exit code instead of schema error when a `--fix` write is refused.
- **Render progress stored dates on local calendar day** ([#570](https://github.com/Kuldeep2822k/cli/pull/570)): Displays review history timestamps formatted according to the learner's local date.
- **Rank non-`.md` basenames by stem in `tocLessonRank`** ([#586](https://github.com/Kuldeep2822k/cli/pull/586)): Corrected stem ranking calculation for non-markdown lesson names in TOC ordering.
- **Bounded lock-directory removal retries** ([#539](https://github.com/Kuldeep2822k/cli/issues/539)): Added exponential backoff and retry bounds when clearing lock directories, preventing 100% CPU spinning.

### Security

- **Strip `PALEE_API_KEY` from npm child environment** ([#590](https://github.com/Kuldeep2822k/cli/pull/590)): Removes sensitive API credentials from the environment inherited by child npm processes during global updates.
- **Harden release and CI workflows against shell interpolation** ([#581](https://github.com/Kuldeep2822k/cli/pull/581)): Passes manifest-derived values via quoted environment variables and validates package metadata with `scripts/release-manifest.js` (ADR-0037).
- **Scope Pages and OIDC permissions to deploy job** ([#594](https://github.com/Kuldeep2822k/cli/pull/594)): Restricts `pages: write` and `id-token: write` permissions exclusively to the deploy job in `deploy-docs.yml`.

### Quality & Reliability (Internal)

- **Assert Windows directory-fsync attempt** ([#596](https://github.com/Kuldeep2822k/cli/pull/596)): Verifies the durability fallback attempt during post-rename directory open/fsync on Windows platforms.
- **Test cache eviction on same-size mtime changes** ([#595](https://github.com/Kuldeep2822k/cli/pull/595)): Pinned cache re-hash and eviction behavior when mtime changes outside the unsettled horizon for same-size files.

## [1.1.0] - 2026-10-23

### Added

- **`palee assess --dry-run`** ([#269](https://github.com/Kuldeep2822k/cli/issues/269)): previews an assessment exactly as a recording run would — checking each stored pillar for every omitted score, re-reading the note, comparing fingerprints — without taking a lock or writing a byte. A preview exiting `2` or `4` predicts precisely what the real call will do. `--force` silences the warning about lowering mastery and hiding dependent notes, and records anyway.
- **`palee adopt --undo`** ([#299](https://github.com/Kuldeep2822k/cli/issues/299)): reverses an adoption by stripping only the frontmatter keys adoption writes, leaving every other key byte-for-byte. Previewable with `--dry-run`.
- **`palee update`** ([#253](https://github.com/Kuldeep2822k/cli/issues/253)): upgrades the global install by delegating to the user's own `npm`. An interactive run prints one notice on `stderr` when a newer version is published (at most once per 24 hours and once per version), silenced by `PALEE_NO_UPDATE_CHECK` and never seen by piped, `--json`, or failed runs. PALEE opens no socket; npm performs the network access.
- **`--json` coverage for `config` and `session`** ([#45](https://github.com/Kuldeep2822k/cli/issues/45), [#357](https://github.com/Kuldeep2822k/cli/issues/357)): every arm of both commands now answers JSON when selected — `{status, field}` on success, `{error}` with `remedy`/`valid_actions` on refusal, `warnings` inline. Human output is byte-for-byte unchanged.
- **Every mutating command names its target vault** ([#311](https://github.com/Kuldeep2822k/cli/issues/311)).
- **ADR-0009 through ADR-0034**: 26 architecture decision records covering the gating model, storage-layer contracts, command-surface contracts, the AI provider boundary, Phase-2 design directions, test-discipline policy, direct spawn bounding, the update command's npm child-process boundary, and abandoned-temp-file reclaim. Full entries in `docs/adr/`.
- **Post-publish smoke test** ([#451](https://github.com/Kuldeep2822k/cli/issues/451)): `scripts/smoke-installed.js` runs the PATH-resolved `palee next --json` against an isolated temporary vault, in CI's cross-platform `smoke-install` job and post-release. Recorded as ADR-0030.

### Changed

- **Exit-code contract is now ESLint-enforced** ([#207](https://github.com/Kuldeep2822k/cli/issues/207)): ESLint config arms `no-empty`, `@typescript-eslint/no-unused-vars`, `eqeqeq`, `prefer-const`, `@typescript-eslint/no-floating-promises`, and a `no-restricted-syntax` pattern rejecting `process.exitCode = <numeric literal>`. All 44 handler sites import `ExitCode` as a constant. `npm run lint:fix` added.
- **TypeScript strictness raised** ([#381](https://github.com/Kuldeep2822k/cli/issues/381)): `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` enabled. Indexed reads are captured-and-guarded; optional properties omit the key when absent.
- **Auto-chain tiers simplified**: the redundant `toc` alias was removed; `full` adds advisory TOC enumeration to the numbered plan.
- **Piped/redirected output no longer forces JSON** ([#357](https://github.com/Kuldeep2822k/cli/issues/357)): JSON is now selected only by the explicit `--json` flag or `PALEE_JSON=1`. `palee plan > out.txt` and `palee dashboard | less` keep human-readable output.
- **`ValidationError` is a discriminated union** and **`TopicNode` drops its catch-all index signature** ([#337](https://github.com/Kuldeep2822k/cli/issues/337)).
- **`prepublishOnly` rebuilds `dist/` on publish** ([#336](https://github.com/Kuldeep2822k/cli/issues/336)) so a manual `npm publish` cannot ship a stale build.
- **README no longer advertises unimplemented commands** ([#321](https://github.com/Kuldeep2822k/cli/issues/321)).

### Quality & Reliability (Internal)

- **Exit-code contract is ESLint-enforced**: `test/eslint-exit-code-guard.test.ts` reads the selector from the live config, so deleting the pattern reddens the suite instead of silently un-pinning `src/cli/exit-codes.ts` ([#207](https://github.com/Kuldeep2822k/cli/issues/207)).
- **`npm test` and `test:coverage` both cap concurrency at 4** — prevents 86 spurious failures and OOM on multi-core dev boxes ([#451](https://github.com/Kuldeep2822k/cli/issues/451)).
- **More direct CLI spawns in tests carry the same 120 s budget as `runPalee`** — `test/cli-spawn-timeouts.test.ts` guards against new unbounded direct spawns outside a shrink-only allow-list of 21 files still to migrate ([#451](https://github.com/Kuldeep2822k/cli/issues/451)).
- **Quarantine builds the adjacency and its SCC decomposition once** instead of twice per `plan`/`next` — a 400-graph differential run is byte-identical ([#345](https://github.com/Kuldeep2822k/cli/issues/345)).
- **The `migrate --relabel-ties` fault-injection tests now assert their captured output** instead of letting refusal lines stream into the test console ([#237](https://github.com/Kuldeep2822k/cli/issues/237)).
- **Every platform is tested before any release ships** — `ci.yml` and `release.yml` share an identical 7-job matrix (Ubuntu on Node 22/24/26; Windows and macOS on Node 22/24) cross-checked by `test/ci-workflow-matrix.test.ts` ([#451](https://github.com/Kuldeep2822k/cli/issues/451)).
- **ADR-0032 corrects ADR-0029's spawn-bounding claim** ([#451](https://github.com/Kuldeep2822k/cli/issues/451)): scopes the "every spawn is bounded" claim to the helper path, names `test/cli-spawn-timeouts.test.ts` as the direct-path check, and withdraws the "by design" remainder.

### Fixed

- **Process-level rejections exit 5, not 1** ([#480](https://github.com/Kuldeep2822k/cli/issues/480)): `unhandledRejection` and `uncaughtException` backstops route through one fatal reporter that emits exit `5` with the proper JSON or bare-message payload. Stack traces suppressed unless `PALEE_DEBUG=1`.
- **A killed writer's temp file is reclaimed by its next write** ([#481](https://github.com/Kuldeep2822k/cli/issues/481)): `atomicWrite` now sweeps sibling `.tmp.*` files inside the lock and after the OCC check, deleting only those whose owner PID is absent from the host and older than 30 seconds. Recorded as ADR-0034.
- **`config set-base-url` no longer re-targets a stored API key silently** ([#482](https://github.com/Kuldeep2822k/cli/issues/482)): changing the endpoint origin prompts on a terminal unless `--keep-key` is passed; non-interactive or `--json` runs refuse with exit `2`.
- **Default config path corrected**: `palee --help` and `PaleeConfig` now document per-user defaults (`%LOCALAPPDATA%\palee` on Windows, `~/.config/palee` elsewhere).
- **Non-numeric SM-2 fields are refused, not scheduled** ([#342](https://github.com/Kuldeep2822k/cli/issues/342)): `interval_days: soon` is rejected and can be repaired with `validate --fix`. Repetition counts at or above `Number.MAX_SAFE_INTEGER` are also rejected.
- **Root folder links chain onto the vault README** ([#344](https://github.com/Kuldeep2822k/cli/issues/344)): `[Home](/)` no longer folds to an empty path.
- **`## Requirements` heading declares its prerequisites** ([#340](https://github.com/Kuldeep2822k/cli/issues/340)): previously the scan only accepted `## Prerequisites`/`## Requires`/`## Required knowledge`/`## Depends on`.
- **HTML-comment blanking is linear** ([#385](https://github.com/Kuldeep2822k/cli/issues/385)): `stripUnfollowableMarkup` now scans with successive `indexOf` calls instead of a quadratic lazy regex.
- **Draft recovery rebuilds before retiring**: keeps `hot.md` `started_at`, never dedupes on empty notes body, ends a session whose note was deleted mid-flight ([#328](https://github.com/Kuldeep2822k/cli/issues/328), [#329](https://github.com/Kuldeep2822k/cli/issues/329), [#302](https://github.com/Kuldeep2822k/cli/issues/302), [#313](https://github.com/Kuldeep2822k/cli/issues/313)).
- **Concurrent writes cannot silently clobber**: first-creation writes and lost locks are now detectable ([#327](https://github.com/Kuldeep2822k/cli/issues/327), [#334](https://github.com/Kuldeep2822k/cli/issues/334)).
- **Documentation drift corrected** ([#451](https://github.com/Kuldeep2822k/cli/issues/451)): c8 thresholds, CI test-launch policy, config path, README command coverage, and the Node floor are all aligned to shipped behavior. ADR-0031 records the truth policy.

### Security

- **`config set-base-url` no longer re-targets a stored API key silently** ([#482](https://github.com/Kuldeep2822k/cli/issues/482)).
- **`ensureVaultDirectory` is contained before it creates** ([#335](https://github.com/Kuldeep2822k/cli/issues/335)): target checked against vault root before any `mkdir`, blocking symlink escapes.
- **Docs toolchain audit pins** ([#459](https://github.com/Kuldeep2822k/cli/issues/459)): `overrides` pin `katex 0.18.11` and `@xmldom/xmldom 0.9.12`, bringing `npm audit --audit-level=high` to 0.
- **The docs logo no longer carries a generated SVG wrapper** ([#459](https://github.com/Kuldeep2822k/cli/issues/459)): removed `scripts/sync-svg.js` and 2.6 MB of base64 SVG; PNG favicon and theme logo unchanged.
- **IPv6 translation prefixes are unwrapped before the reserved-address check** ([#483](https://github.com/Kuldeep2822k/cli/issues/483)).

## [1.0.0] - 2026-10-11

First stable release. 1.0.0 marks API stability for the deterministic core — SM-2 scheduling, the dependency graph, and the storage/atomic-write (OCC) layer — and ships the AI provider foundation. No breaking changes from 0.6.0: the AI additions are additive, and the 0.6.0 prerequisite-label migration below still applies to vaults built under 0.5.x. Higher-level AI features (Feynman testing, tutoring) ship in later releases.

### Added

- **Provider endpoint and credential configuration** ([#82](https://github.com/Kuldeep2822k/cli/issues/82)): `palee config` gains `set-base-url`, `set-api-key` and `unset-api-key` (with `baseUrl`/`apiKey` in `PaleeConfig`); the key is accepted only via `--from-env <VAR>`, a pipe or a prompt, masked by `config show`, and stored `0600` in a `0700` directory.
- **`palee config test-connection` and an OpenAI-compatible provider adapter** ([#24](https://github.com/Kuldeep2822k/cli/issues/24), on top of [#82](https://github.com/Kuldeep2822k/cli/issues/82)): the only network caller in `src/` (INV-29), with endpoint/credential hardening — redaction, loopback-only HTTP, reserved-address refusal, a 256 KiB response bound, request deadlines and strict one-retry JSON — covered by 48 tests.

### Security

- **`set-api-key` refuses an insecure config directory on Windows** ([#316](https://github.com/Kuldeep2822k/cli/issues/316)): where the `0600` mode is a no-op on NTFS, the key is written only when the config directory resolves under the user's profile roots (`%USERPROFILE%` / `%LOCALAPPDATA%`), else `PALEE_API_KEY` or `PALEE_ALLOW_INSECURE_CONFIG_DIR=1` is required.

### Fixed

- **`migrate --relabel-ties` now reports the candidates it declines** ([#237](https://github.com/Kuldeep2822k/cli/issues/237)) instead of exiting `0` in silence over a note it leaves gated; no label is written and no exit code moves.
- **Three identity comparisons now fold case *and* Unicode** ([#269](https://github.com/Kuldeep2822k/cli/issues/269)): `adopt --auto-chain`'s prerequisite index, the section-scan dedupe key and `matchesPattern`'s `excludeDirs` check all fold through `foldIdentity`, so a decomposed stored name matches a composed link on NTFS and ext4 too.
- **`roadmap --from` resolves cycles against what unreadable notes actually hold before writing** ([#267](https://github.com/Kuldeep2822k/cli/issues/267)), refusing a would-be-cyclic import (exit `3`, zero writes, INV-46) instead of leaving the vault in a cycle the validator rejects.
- **Links inside HTML comments and inline code spans no longer author chain edges** ([#284](https://github.com/Kuldeep2822k/cli/issues/284)): a single shared `stripUnfollowableMarkup`, used by both the TOC and `## Prerequisites` scanners, blanks them so a commented-out Contents entry stops gating.
- **The angle-bracket link-destination walk is now bounded** ([#287](https://github.com/Kuldeep2822k/cli/issues/287)) by two suffix tables built once per scan, so a README of stray `<` no longer stalls `adopt --auto-chain`; a 16-shape differential corpus pins the parse.
- **`atomicWrite` refuses a destination that resolves outside the vault** ([#264](https://github.com/Kuldeep2822k/cli/issues/264)) before taking the lock and again before each write, so a planted link cannot redirect a note out of the vault (exit `3`, zero writes); the lock tree and all write paths inherit the guard.
- **A hedged or negated `## Prerequisites` item no longer authors a gate** ([#261](https://github.com/Kuldeep2822k/cli/issues/261)): `does not require [[x]]`, `requires [[x]] or [[y]]` and `is a prerequisite for [[x]]` contribute nothing, while an unambiguous bullet still writes its `declared` edge.
- **`withWalkedCasing` folds both sides of its path comparison the same way** ([#269](https://github.com/Kuldeep2822k/cli/issues/269)), so an APFS-decomposed note name resolves to a real path instead of one no directory listing contains.
- **The README link scan is no longer quadratic on a stray `]` or unbalanced `(`** ([#263](https://github.com/Kuldeep2822k/cli/issues/263)): label and destination closure are answered from balance passes, and a TOC document over 512 KiB is declined as `oversized`.
- **Same-rank `assignment`/`quiz` and `README`/`SUMMARY` pairs are labelled advisory `tie`, not gating `numbered`** ([#255](https://github.com/Kuldeep2822k/cli/issues/255)), the warning counts them, and `migrate --relabel-ties` can retire the ones v0.6.0 wrote.
- **`palee migrate --relabel-ties` demotes only edges the chain could have written** ([#251](https://github.com/Kuldeep2822k/cli/issues/251)): a stored `numbered` edge that steps over a same-rank sibling still in the directory keeps gating, while the nearest *surviving* sibling still demotes — so deleting the middle note never strands the vault behind a false gate.
- **A TOC destination no longer resolves onto a note nobody named** ([#262](https://github.com/Kuldeep2822k/cli/issues/262)): the anchor is split before percent-decoding, an unescaped space is refused rather than truncated, and a backslash escapes exactly CommonMark's ASCII punctuation class (bare and `<angle>` forms alike).
- **`palee assess` names `--feynman` when a sub-threshold score supplied none** ([#260](https://github.com/Kuldeep2822k/cli/issues/260)): the other three pillars cap at `0.60`, so the hint names the double-weighted Feynman pillar instead of reading as "your score was too low".

## [0.6.0] - 2026-10-01

### Migration

0.6.0 changes which `depends_on` edges gate a note, and nothing rewrites an already-adopted note, so a vault built under 0.5.x needs one explicit step to feel the fix. `palee plan` names the victims under `Blocked by prerequisites`.

- **Notes that carry a label.** Run `palee migrate --relabel-ties --dry-run` to list every candidate, then `palee migrate --relabel-ties` to demote the stale `depends_on_source: numbered` ties to `tie`. Only the label is written.
- **Notes with no label, which is what the 0.5.x auto-chain wrote.** An absent `depends_on_source` means "the learner typed this list", so these keep gating and `--relabel-ties` alone neither touches nor mentions them ([#266](https://github.com/Kuldeep2822k/cli/issues/266)). Once you have confirmed the unlabeled notes are chained lessons rather than prerequisites you authored, run `palee migrate --relabel-ties --include-unlabeled-ties --dry-run`, read the whole list, then repeat without `--dry-run`. Notes that are not a single backward edge onto a same-rank sibling — a multi-entry list, an edge into another directory, an edge over a surviving sibling, a note also carrying the legacy `dependencies` key — are refused and stay gated.
- **Nothing else.** No upgrade path, no `palee migrate` run without flags, and no `--dry-run` writes anything; `palee_schema` stays at `1`.

### Added

- **`palee adopt --auto-chain`**: derives each note's `depends_on` from numbered directory/file prefixes, bridges modules and already-adopted notes, and validates the planned graph for cycles before any write (exit `3`, zero writes on failure); conflicts with `--depends-on` and single-file mode (exit `2`). ([#73](https://github.com/Kuldeep2822k/cli/issues/73))
- **`palee roadmap --auto-chain`**: chains roadmap topics by their `order` field; explicit non-empty `depends_on` always wins; an edge that would close a cycle against an authored dependency is skipped with a warning. ([#73](https://github.com/Kuldeep2822k/cli/issues/73))
- **Wikilink roadmap format**: a Markdown roadmap that sets `palee_roadmap: true` in frontmatter chains headings + `[[links]]` per section; links resolve by exact path then unique basename, and ambiguous or unresolvable links fail closed (exit `3`, zero writes). ([#73](https://github.com/Kuldeep2822k/cli/issues/73))
- **Tier-0 hygiene filters** ([PAL-205-B](https://github.com/Kuldeep2822k/cli/issues/205)): before chaining, notes are classified `backbone`/`leaf`/`excluded` — repo-meta files, translation copies, templates, and phase-directory contents (`solution/`, `answers/`, …) never become prerequisites; the report prints backbone, leaf, and per-rule skip counts.
- **`--chain-tier <strict|toc|full>`** ([PAL-205-C](https://github.com/Kuldeep2822k/cli/issues/73)): `strict` (default) chains the numbered tree only; `toc`/`full` additionally chain the repo's `README`/`SUMMARY` enumeration in document order, fail-closed on unresolvable links; unknown tier values are a usage error (exit `2`).
- **A note's own prerequisites author its edges** ([PAL-205](https://github.com/Kuldeep2822k/cli/issues/205)): a `## Prerequisites` section's wikilinks and markdown links become `depends_on` with `depends_on_source: declared`, replacing the inferred edge — prose sentences are not parsed.
- **`palee assess <topic>`** ([#227](https://github.com/Kuldeep2822k/cli/issues/227)): records the four assessment pillars and recomputes `topic_mastery` with the existing weighting; scores outside `0–1` are rejected, not clamped.
- **`palee validate --fix` now repairs invalid SM-2 fields** ([#210](https://github.com/Kuldeep2822k/cli/pull/210)).
- **The auto-chain report counts the notes it leaves ungated** ([#205](https://github.com/Kuldeep2822k/cli/issues/205), [#245](https://github.com/Kuldeep2822k/cli/pull/245)): a plan that opens chains prints an `Unchained:` line so chain heads are visible instead of silent.

### Fixed

- `--include`/`--exclude`/`--tag` filters now apply before the already-adopted check, so an excluded note can no longer enter the chain. ([#73](https://github.com/Kuldeep2822k/cli/issues/73))
- Fenced code blocks are stripped with a CommonMark-correct line-based parser, so examples can no longer rewrite a roadmap or mint a title. ([#73](https://github.com/Kuldeep2822k/cli/issues/73))
- Resolved paths are re-spelled from the vault index, so a differently-cased wikilink can no longer overwrite an adopted note's `palee_id`. ([#73](https://github.com/Kuldeep2822k/cli/issues/73))
- Escaped `\[[links]]` are treated as literal text, not links. ([#73](https://github.com/Kuldeep2822k/cli/issues/73))
- The alphabetical-order warning now counts the notes it actually describes. ([PAL-205-B](https://github.com/Kuldeep2822k/cli/issues/205))
- The adopt summary reports the edges actually written per tier instead of claiming every note was chained by prefix order. ([#73](https://github.com/Kuldeep2822k/cli/issues/73))
- `adopt --auto-chain <path>` works again: the tier moved to `--chain-tier` and the flag is a plain boolean. ([#73](https://github.com/Kuldeep2822k/cli/issues/73))
- The TOC tier no longer misreports its own enumeration order as alphabetical. ([#73](https://github.com/Kuldeep2822k/cli/issues/73))
- The vault root no longer trips the unnumbered-directory warning. ([PAL-205-B](https://github.com/Kuldeep2822k/cli/issues/205))
- Directory comparison only consults the level that decides the order. ([PAL-205-B](https://github.com/Kuldeep2822k/cli/issues/205))
- **`palee plan` names the notes it holds back** ([#219](https://github.com/Kuldeep2822k/cli/issues/219), [#220](https://github.com/Kuldeep2822k/cli/pull/220)): a new `Blocked by prerequisites` section (plus a `blocked` array in `--json`) distinguishes unmet prerequisites from ids missing from the vault, and `palee roadmap --from` reports edges to ids that were never written.
- **A valueless `--chain-tier` is a usage error, not the widest tier** ([#247](https://github.com/Kuldeep2822k/cli/pull/247)): it now returns `null`, which the CLI turns into a usage error instead of silently selecting `full`.
- **Draft recovery exits 2 when input runs out** ([#202](https://github.com/Kuldeep2822k/cli/pull/202)).
- **Commander usage errors follow the exit-code contract**: help, `--version`, and bare invocation exit 0; all other usage errors exit 2. ([#197](https://github.com/Kuldeep2822k/cli/pull/197))
- **Roadmap import no longer mints zero-valued pillar scores** ([#196](https://github.com/Kuldeep2822k/cli/pull/196)).
- **Hot-memory rebuild keeps sessions with unparseable timestamps** ([#211](https://github.com/Kuldeep2822k/cli/pull/211)).
- **Stale draft timestamps clamped to 24h** ([#208](https://github.com/Kuldeep2822k/cli/pull/208)).
- **Roadmap import no longer reads through a symlinked note path** ([#217](https://github.com/Kuldeep2822k/cli/issues/217), [#218](https://github.com/Kuldeep2822k/cli/pull/218)).

### Changed

- **Enumeration order no longer gates** ([#205](https://github.com/Kuldeep2822k/cli/issues/205)): `depends_on_source: toc` and `tie` edges are advisory — they rank and take part in cycle detection but never hide a note from the ready list.
- **`palee adopt --auto-chain` now defaults to `--chain-tier strict`**; chaining a `README`/`SUMMARY` enumeration requires `--chain-tier toc` or `--chain-tier full`.
- **A same-number tie is reported, labelled `tie`, and no longer gates**: the dry-run names the tied pair instead of ordering them by filename. ([#234](https://github.com/Kuldeep2822k/cli/pull/234))
- **Stored ties can be relabelled without touching the edges** ([#237](https://github.com/Kuldeep2822k/cli/issues/237), [#239](https://github.com/Kuldeep2822k/cli/pull/239)): `palee migrate --relabel-ties` rewrites stale `numbered` labels to `tie`, putting those notes back on the ready list. As shipped that reached only notes carrying the label, which is not every note it advertised — the 0.5.x auto-chain left its edges with no `depends_on_source` key at all, and those need the `--include-unlabeled-ties` opt-in ([#266](https://github.com/Kuldeep2822k/cli/issues/266)).
- **Homework no longer opens the next module**: cross-module bridges attach to the last non-homework backbone note, so a lesson is never gated behind another module's assignment.
- **An enumeration that chains nothing is a refusal, not a success**: a README with no chainable order prints `0 edges …` with a pointer (`palee roadmap` or `--chain-tier toc`) instead of a success line.
- **Wikilink roadmap detection requires `palee_roadmap: true`** ([#73](https://github.com/Kuldeep2822k/cli/issues/73)): `palee roadmap --from` rejects unmarked Markdown documents with exit 2 and zero writes.
- **Documentation refresh**: site refresh ([#189](https://github.com/Kuldeep2822k/cli/pull/189)); INV-46/47 restated with auto-chain docs aligned to shipped behavior ([PAL-205-D](https://github.com/Kuldeep2822k/cli/issues/205)).
- **Docs corrected to the shipped gating model**: `strict` default and four-value `depends_on_source` ([#238](https://github.com/Kuldeep2822k/cli/issues/238), [#246](https://github.com/Kuldeep2822k/cli/pull/246)); new `architecture/` views with stated drift ([#249](https://github.com/Kuldeep2822k/cli/pull/249)).
- **Dependency updates**: `duriantaco/skylos` 4.36.1 → 4.39.2, `yaml` 2.9.0 → 2.9.1. ([#203](https://github.com/Kuldeep2822k/cli/pull/203), [#174](https://github.com/Kuldeep2822k/cli/pull/174), [#229](https://github.com/Kuldeep2822k/cli/pull/229))



---

## [0.5.2] - 2026-09-19

### Fixed

- **Frontmatter parser robustness**: detects body text swallowed into frontmatter by unclosed fences; supports quoted keys with colons and unquoted keys with spaces, slashes, or non-ASCII characters; preserves `raw`/`body` for whitespace-only fenced blocks. ([#171](https://github.com/Kuldeep2822k/cli/issues/171), [#188](https://github.com/Kuldeep2822k/cli/pull/188))
- **Validation rule runner is exception-safe**: rule crashes now surface as structured findings instead of exit-5 crashes. ([#171](https://github.com/Kuldeep2822k/cli/issues/171), [#188](https://github.com/Kuldeep2822k/cli/pull/188))
- **Validation barrel export order aligned** with rule registration order. ([#171](https://github.com/Kuldeep2822k/cli/issues/171), [#188](https://github.com/Kuldeep2822k/cli/pull/188))
- **`valid-dependency-list` covers the legacy `dependencies` alias** with an advisory warning to migrate to `depends_on`. ([#171](https://github.com/Kuldeep2822k/cli/issues/171), [#181](https://github.com/Kuldeep2822k/cli/issues/181), [#187](https://github.com/Kuldeep2822k/cli/pull/187))

### Changed

- **Documented the legacy `dependencies` alias advisory** in rule metadata, docs, and Mermaid diagrams. ([#187](https://github.com/Kuldeep2822k/cli/pull/187))

---

## [0.5.1] - 2026-09-18

### Fixed

- **`no-dependency-cycle` reports every cycle**, not just the first (bounded at 1000, with a truncation finding). ([#171](https://github.com/Kuldeep2822k/cli/issues/171), [#184](https://github.com/Kuldeep2822k/cli/pull/184))
- **Derived-view rebuilds never delete canonical sessions**; draft sessions are excluded from the hot-memory rebuild. ([#171](https://github.com/Kuldeep2822k/cli/issues/171), [#185](https://github.com/Kuldeep2822k/cli/pull/185))
- **Numeric `assessed_at` values normalize to ISO 8601** through the adopt/loader round-trip. ([#171](https://github.com/Kuldeep2822k/cli/issues/171), [#186](https://github.com/Kuldeep2822k/cli/pull/186))
- **Leading BOM stripped** so frontmatter parses for files saved by Windows editors. ([#171](https://github.com/Kuldeep2822k/cli/issues/171), [#183](https://github.com/Kuldeep2822k/cli/pull/183))

### Changed

- **ADR-0008 review clarifications**; v0.5.0 entries moved out of `[Unreleased]`. ([#182](https://github.com/Kuldeep2822k/cli/pull/182))
- **Dependency updates**: `duriantaco/skylos` 4.35.0 → 4.36.1. ([#175](https://github.com/Kuldeep2822k/cli/pull/175))

---

## [0.5.0] - 2026-09-15

### Added

- **Validation rule framework**: single-read vault collector, deterministic runner, human/JSON formatters; duplicate-ID, missing-dependency, and cycle checks ported as pure rules. ([#25](https://github.com/Kuldeep2822k/cli/issues/25), [#26](https://github.com/Kuldeep2822k/cli/issues/26), [#30](https://github.com/Kuldeep2822k/cli/issues/30), [#158](https://github.com/Kuldeep2822k/cli/pull/158))
- **Validation rules for schema, topic IDs, and status**: `palee_schema: 1` enforcement, `T-` kebab-case topic ID policy, four-state `status` validation; `adopt` generates compliant IDs. ([#28](https://github.com/Kuldeep2822k/cli/issues/28), [#29](https://github.com/Kuldeep2822k/cli/issues/29), [#31](https://github.com/Kuldeep2822k/cli/issues/31), [#159](https://github.com/Kuldeep2822k/cli/pull/159))
- **`validate --strict` warning escalation** and a `src/validation/` public barrel with census test. ([#25](https://github.com/Kuldeep2822k/cli/issues/25), [#162](https://github.com/Kuldeep2822k/cli/pull/162))
- **Assessment and mastery validation rules** (`valid-assessment-fields`, `valid-topic-mastery`); #40 enforced as command-level regression tests. ([#36](https://github.com/Kuldeep2822k/cli/issues/36), [#37](https://github.com/Kuldeep2822k/cli/issues/37), [#40](https://github.com/Kuldeep2822k/cli/issues/40), [#163](https://github.com/Kuldeep2822k/cli/pull/163))
- **Review-state, review-dates, and dependency-list validation rules**; `no-missing-dependency` downgraded to warning per ADR-0008. ([#33](https://github.com/Kuldeep2822k/cli/issues/33), [#34](https://github.com/Kuldeep2822k/cli/issues/34), [#38](https://github.com/Kuldeep2822k/cli/issues/38), [#39](https://github.com/Kuldeep2822k/cli/issues/39), [#165](https://github.com/Kuldeep2822k/cli/pull/165))
- **Memory-subsystem validation rules** (`valid-managed-note-kind`, `valid-session-schema`, `no-session-unknown-topic`, `valid-session-index`). ([#27](https://github.com/Kuldeep2822k/cli/issues/27), [#41](https://github.com/Kuldeep2822k/cli/issues/41), [#42](https://github.com/Kuldeep2822k/cli/issues/42), [#44](https://github.com/Kuldeep2822k/cli/issues/44), [#168](https://github.com/Kuldeep2822k/cli/pull/168))
- **Hot-memory and safe-vault-paths validation rules**; shared `displayValue` helper fixes `NaN`/`Infinity` rendering in diagnostics. ([#43](https://github.com/Kuldeep2822k/cli/issues/43), [#45](https://github.com/Kuldeep2822k/cli/issues/45), [#166](https://github.com/Kuldeep2822k/cli/issues/166), [#169](https://github.com/Kuldeep2822k/cli/pull/169))
- **Multi-cycle enumeration and quarantine** in the dependency engine (bounded display with `truncated` flag). ([#79](https://github.com/Kuldeep2822k/cli/issues/79), [#157](https://github.com/Kuldeep2822k/cli/pull/157))

### Changed

- **Parallel test execution**: full suite ~112s → ~38s; added `test:unit`, `test:fast`, `test:e2e`, `test:fuzz` scripts. ([#121](https://github.com/Kuldeep2822k/cli/issues/121))
- **Windows lock-directory stale recovery** with bounded 5-attempt backoff instead of exit-5 crashes. ([#121](https://github.com/Kuldeep2822k/cli/issues/121))
- **Internal refactors**: single shared derivation for roadmap imports, centralized `hot.md` reads and exit-code mapping, injectable `loadTopics` cache. ([#139](https://github.com/Kuldeep2822k/cli/issues/139), [#130](https://github.com/Kuldeep2822k/cli/issues/130), [#129](https://github.com/Kuldeep2822k/cli/issues/129), [#128](https://github.com/Kuldeep2822k/cli/issues/128), [#154](https://github.com/Kuldeep2822k/cli/pull/154), [#145](https://github.com/Kuldeep2822k/cli/pull/145), [#151](https://github.com/Kuldeep2822k/cli/pull/151), [#144](https://github.com/Kuldeep2822k/cli/pull/144))
- **ADR-0008: validation-framework decisions** recorded; dangling planning-doc references fixed. ([#170](https://github.com/Kuldeep2822k/cli/issues/170), [#172](https://github.com/Kuldeep2822k/cli/pull/172))
- **Dependency and workflow updates**: workflow security hardening, GitHub Actions bumps, dead-code detection via Skylos. ([#143](https://github.com/Kuldeep2822k/cli/pull/143), [#148](https://github.com/Kuldeep2822k/cli/pull/148), [#141](https://github.com/Kuldeep2822k/cli/pull/141))

### Fixed

- **Vault-relative paths through symlinked roots** via `realpathSync`. ([#160](https://github.com/Kuldeep2822k/cli/issues/160), [#161](https://github.com/Kuldeep2822k/cli/pull/161))
- **Exit code 4 on OCC conflict** in `palee migrate --fix`. ([#128](https://github.com/Kuldeep2822k/cli/issues/128), [#144](https://github.com/Kuldeep2822k/cli/pull/144))
- **Explicit `0` preserved in SM-2 fields** (`ease_factor`, `interval_days`, `repetition`, `lapses`). ([#127](https://github.com/Kuldeep2822k/cli/issues/127))
- **`depends_on`/`dependencies` aliases normalized consistently** across loader, validator, and roadmap. ([#126](https://github.com/Kuldeep2822k/cli/issues/126))
- **Unsupported `palee_schema` in hot.md triggers rebuild** (ADR-0007). ([#130](https://github.com/Kuldeep2822k/cli/issues/130))
- **npm audit fixes applied**; published package files optimized via `.npmignore`. ([#156](https://github.com/Kuldeep2822k/cli/pull/156), [#173](https://github.com/Kuldeep2822k/cli/pull/173))

### Removed

- **Lock internals pruned from the storage barrel** (`HEARTBEAT_INTERVAL`, `STALE_TIMEOUT`; still in `src/storage/lock.ts`). ([#131](https://github.com/Kuldeep2822k/cli/issues/131))

---

## [0.4.0] - 2026-08-31

### Added

- **Storage layer isolation**: all vault filesystem mutations behind the `src/storage/index.ts` facade. ([#86](https://github.com/Kuldeep2822k/cli/issues/86), [#120](https://github.com/Kuldeep2822k/cli/pull/120))
- **True session durations** persisted to `.palee/hot.md` and draft checkpoints. ([#88](https://github.com/Kuldeep2822k/cli/issues/88), [#120](https://github.com/Kuldeep2822k/cli/pull/120))
- **Resilient roadmap batch ingestion**: per-topic failures no longer block remaining imports. ([#89](https://github.com/Kuldeep2822k/cli/issues/89), [#120](https://github.com/Kuldeep2822k/cli/pull/120))
- **Interactive Mermaid pan-zoom controls** in the docs site. ([#115](https://github.com/Kuldeep2822k/cli/pull/115), [#116](https://github.com/Kuldeep2822k/cli/pull/116))
- **`palee migrate --fix`**: atomically upgrades schema-less notes to `palee_schema: 1`. ([#117](https://github.com/Kuldeep2822k/cli/pull/117))
- **Custom vault traversal exclusions** (`excludeDirs`). ([#117](https://github.com/Kuldeep2822k/cli/pull/117))
- **Session draft checkpoint invariants**: exit code 2 and `drafts_pending` JSON when drafts block `session start`. ([#117](https://github.com/Kuldeep2822k/cli/pull/117))
- **Flexible dependency aliases**: `dependencies` supported alongside `depends_on`. ([#117](https://github.com/Kuldeep2822k/cli/pull/117))

### Fixed

- **Review OCC race eliminated**: target note re-read before atomic write; exit 4 on concurrent modification. ([#87](https://github.com/Kuldeep2822k/cli/issues/87), [#120](https://github.com/Kuldeep2822k/cli/pull/120))
- **Mastery output and dashboard alignment** standardized. ([#91](https://github.com/Kuldeep2822k/cli/issues/91), [#120](https://github.com/Kuldeep2822k/cli/pull/120))
- **Deterministic file-cache operation** (2,000 ms unsettled horizon). ([#90](https://github.com/Kuldeep2822k/cli/issues/90), [#120](https://github.com/Kuldeep2822k/cli/pull/120))
- **macOS canonical path resolution** for symlinked `/var/folders` paths. ([#122](https://github.com/Kuldeep2822k/cli/pull/122))
- **Config resilience**: `SyntaxError` recovery in `loadConfig()` with atomic saves. ([#117](https://github.com/Kuldeep2822k/cli/pull/117))
- **Timezone-safe due-date computation** with 2-digit year guard. ([#117](https://github.com/Kuldeep2822k/cli/pull/117))
- **Atomic write concurrency** via cryptographic entropy in temp filenames. ([#117](https://github.com/Kuldeep2822k/cli/pull/117))
- **Duplicate topic IDs**: dependencies merged for complete graph connectivity. ([#117](https://github.com/Kuldeep2822k/cli/pull/117))
- **Structured JSON errors** on unhandled rejections with `--json`. ([#117](https://github.com/Kuldeep2822k/cli/pull/117))
- **CST frontmatter formatting**: unified `Document` serialization for clean YAML block lists. ([#117](https://github.com/Kuldeep2822k/cli/pull/117))

### Changed

- **npm OIDC trusted publishing** with build provenance attestations. ([#124](https://github.com/Kuldeep2822k/cli/pull/124))

---

## [0.3.1] - 2026-08-23

### Fixed

- **README logo URL** fixed for npm registry rendering.

### Changed

- **GitHub Actions dependencies bumped**. ([#99](https://github.com/Kuldeep2822k/cli/pull/99), [#100](https://github.com/Kuldeep2822k/cli/pull/100), [#101](https://github.com/Kuldeep2822k/cli/pull/101), [#102](https://github.com/Kuldeep2822k/cli/pull/102))

---

## [0.3.0] - 2026-08-20

### Added

- **Batch note adoption (`palee adopt`)** with `--dry-run`, `--yes`, `--tag`, `--include`, `--exclude` filters. ([#50](https://github.com/Kuldeep2822k/cli/pull/50), [#74](https://github.com/Kuldeep2822k/cli/pull/74))
- **Multi-format roadmap parser** (pure YAML, frontmatter YAML, embedded code-fence YAML). ([#112](https://github.com/Kuldeep2822k/cli/pull/112))
- **Technical documentation suite**: 35-chapter VitePress docs with interactive architecture diagrams. ([#108](https://github.com/Kuldeep2822k/cli/pull/108), [#112](https://github.com/Kuldeep2822k/cli/pull/112), [#114](https://github.com/Kuldeep2822k/cli/pull/114))
- **Distinct exit code 4** on OCC and file-lock conflicts. ([#76](https://github.com/Kuldeep2822k/cli/pull/76), [#107](https://github.com/Kuldeep2822k/cli/pull/107))

### Changed

- **Exit-code standardization**: `process.exitCode` replaces `process.exit()` for clean stream flushing. ([#77](https://github.com/Kuldeep2822k/cli/issues/77), [#110](https://github.com/Kuldeep2822k/cli/pull/110))
- **Centralized vault validation** through `validateVaultPath`. ([#78](https://github.com/Kuldeep2822k/cli/issues/78), [#111](https://github.com/Kuldeep2822k/cli/pull/111))
- **Unified storage layer boundary** with in-memory caching and single-pass discovery. ([#98](https://github.com/Kuldeep2822k/cli/pull/98))
- **Shared mastery engine** with extracted `MASTERY_THRESHOLD`. ([#85](https://github.com/Kuldeep2822k/cli/issues/85), [#94](https://github.com/Kuldeep2822k/cli/pull/94), [#95](https://github.com/Kuldeep2822k/cli/pull/95), [#106](https://github.com/Kuldeep2822k/cli/pull/106))

### Fixed

- **Archived topics excluded** from global mastery calculation. ([#97](https://github.com/Kuldeep2822k/cli/pull/97))
- **Invalid-date guard** in progress date parsing. ([#96](https://github.com/Kuldeep2822k/cli/pull/96))

---

## [0.2.0] - 2026-08-14

### Added

- **Machine-readable `--json` output** across reading commands (`next`, `plan`, `progress`, `dashboard`, `validate`, `session list`); non-TTY output defaults to JSON.
- **Structured JSON setup errors** with exit code 2 in JSON/non-TTY mode.
- **Standardized `Difficulty` enum** (`beginner` | `intermediate` | `advanced`) with `normalizeDifficulty()` runtime helper.
- **Empty-vault onboarding guidance** pointing at `palee adopt` and `palee roadmap --from`.
- **`--topic <id>` option** for `palee session` with active-topic fallback.

### Fixed

- **Dashboard division-by-zero guard** against `NaN%` on empty vaults.
- **Vault validation and permissions**: clean returns on empty states plus directory/read-permission checks at the vault root.
- **Phantom topic elimination**: no more default `T-general` topic notes during session operations.

---

## [0.1.0] - 2026-08-12

### Added

- Project setup with `commander`, `yaml`, and Node.js testing.
- Conflict-aware atomic storage layer with file fingerprinting, OCC, and robust file locking.
- Deterministic engine core (SM-2, mastery calculation, dependency graph resolution, cycle detection).
- CLI layer with deterministic commands (`plan`, `next`, `progress`, `review`, `validate`, `roadmap --from`, `adopt`).
- Phase 1 session memory system (`hot.md`, `index.md`, durable session logs, draft recovery).
- Full Windows path and lock-recovery support.
- Interactive draft checkpoint recovery.

### Fixed

- Strict TypeScript enforcement with dead code removed.
- Narrative comments purged to conform to strict code standards.
