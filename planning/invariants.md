# PALEE Invariant and Acceptance Test Blueprint

This document turns the architecture into executable tests. A council review is not proof of correctness; these invariants become verified only when the implementation passes them.
Every invariant is addressed by its stable `INV-` ID (for example `INV-11`), never by document line number or bare `#NN`.

## Storage

- **INV-01** — Updating a PALEE field preserves the Markdown body byte-for-byte.
- **INV-02** — Unknown frontmatter keys, comments, ordering, block scalars, aliases, and tags survive an update.
- **INV-03** — A changed fingerprint causes an OCC conflict and leaves the target untouched.
- **INV-04** — A second PALEE writer cannot acquire the target lock and receives exit code `4`.
- **INV-05** — Lock heartbeats occur every 15 seconds for long operations; locks become stale only after 60 seconds without a heartbeat on Windows or 120 seconds on other platforms (see [storage_design.md](storage_design.md) for the platform split and configurable override).
- **INV-06** — Stale-lock recovery quarantines the old lock before creating a new one.
- **INV-07** — Lock release occurs after success, validation failure, conflict, and process interruption.
- **INV-08** — A temporary-file or rename failure never truncates the target.
- **INV-09** — Five transient Windows lock failures are retried; a persistent lock returns exit code `4`.
- **INV-10** — The walker skips excluded directories and symlinks by default.
- **INV-11** — A malformed note produces a validation warning and does not abort a vault scan.

## SM-2

- **INV-12** — `quality` accepts only integers `0..5`; for newly-adopted topics with no review history, `last_quality`, `last_reviewed_at`, and `due_at` are `null` until the first review is recorded.
- **INV-13** — Ease-factor delta is `0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)`.
- **INV-14** — `ease_factor` is always at least `1.30`.
- **INV-15** — Ease factor and intervals use positive decimal half-up rounding.
- **INV-16** — `quality < 3` resets repetition to `0` and interval to `1`.
- **INV-17** — Successful repetitions use intervals `1`, `6`, then `round(previous_interval * ease_factor)`, capped at `MAX_INTERVAL_DAYS` (`36500` days) so the derived `due_at` stays a representable calendar day.
- **INV-18** — Lapses increase only when a previously learned topic is forgotten; initial-learning failures do not increase lapses.
- **INV-19** — No result produces an interval below `1`.
- **INV-20** — Due dates add calendar days in the configured vault timezone.

## Mastery and Graphs

- **INV-21** — Topic mastery is `round((conceptual + practical + debug + (feynman * 2)) / 5, 4)` — feynman is double-weighted.
- **INV-22** — Global mastery excludes archived topics and includes paused topics.
- **INV-23** — With zero active topics, global mastery is `null` with status `no_data`, never numeric zero.
- **INV-24** — Missing dependencies block a topic and produce a warning.
- **INV-25** — Cycles are quarantined with an exact cycle path; acyclic topics remain usable.
- **INV-26** — Unlock scoring never returns a value larger than the number of reachable downstream topics.

## Resolution and CLI

- **INV-27** — Resolution precedence is exact ID, exact title/filename, legacy alias, normalized slug, then token-distance match.
- **INV-28** — Ambiguous matches require interactive selection or return a deterministic non-interactive error.
- **INV-29** — Non-AI commands open no network sockets.
- **INV-30** — `--json`/`PALEE_JSON` output contains no ANSI control sequences.

## Roadmaps

- **INV-31** — `roadmap --from` performs no network or AI calls.
- **INV-32** — A user-provided roadmap is validated before any vault mutation.
- **INV-33** — Guided roadmap generation asks for goal, level, time, deadline, style, and constraints.
- **INV-34** — Guided proposals include dependencies, difficulty, rationale, and assumptions.
- **INV-35** — No roadmap proposal writes topic notes before explicit learner confirmation.
- **INV-36** — Roadmap proposals conform to the schema in `roadmap_design.md`.

## AI and Sessions

- **INV-37** — LLM tool schemas contain no assessment, review, or session-write mutations.
- **INV-38** — A candidate assessment is rejected if its schema or score range is invalid.
- **INV-39** — Unsupported structured output gets at most one retry; only complete schema-valid JSON is accepted.
- **INV-40** — Fenced, repaired, regex-extracted, or inferred JSON is never executed or treated as a valid proposal.
- **INV-41** — An anomalous-score flag fires only on established topics (prior `assessed_at` exists, all four prior scores above `0.10`); first assessments are never flagged regardless of score magnitude.
- **INV-42** — The anomaly flag remains active for ten minutes after `assessed_at`, measured from that timestamp — a session restart during the ten-minute window does not clear the flag.
- **INV-43** — A draft checkpoint survives interruption; on next startup, interactive mode offers Resume, Save as session, Discard, and Ignore — all four paths must behave correctly and non-interactive mode must never auto-discard. If stdin closes before the current prompt is answered, previously answered actions remain committed, every unanswered checkpoint stays on disk, and the command exits `2`.
- **INV-44** — A confirmed session is written before derived views are regenerated.
- **INV-45** — Corrupt or missing `hot.md` is rebuilt from canonical sessions.

## Auto-Chain and Wikilinks

- **INV-46** — `adopt --auto-chain` derives each note's `depends_on` from structure-justified order only — Tier-0 hygiene classifies first, the numbered tree orders what it covers, and the full tier may add the author enumeration for what the numbering does not (the binding rules are the sub-clauses below) — validates the planned graph — merged with existing vault topics — for cycles before any write (exit `3`, zero writes on failure), and never modifies already-adopted notes: the plan spans every note in the scanned scope, including notes already adopted there, and such a note is used as a chain predecessor (keeping the `palee_id` and `depends_on` it has on disk) but is never rewritten. Nothing is ever chained from alphabetical accident, every edge's author tier is recorded, and no note written, demoted or skipped goes unaccounted in the report. The binding rules this clause compresses are recorded in ADR-0009 (`depends_on_source` gating), ADR-0010 (Tier-0 hygiene classification) and ADR-0011 (tiered auto-chain).
  - **Tier-0 hygiene (PAL-205-B).** Before any note is ordered it is classified `backbone` / `leaf` / `excluded` by the fs-free predicates in `src/engine/tier0-hygiene.ts`. `excluded` — repo-meta names, translation copies (a `translations/` path segment, or a locale-suffixed *generic* doc name) and template notes — are neither adopted nor chained and can never gate a real lesson; a template matches as a whole name token and a numbered stem is exempt, so `02-templates.md` and a `04-jinja-templates/` directory are lessons, not scaffolding. `leaf` — phase subtrees (`solution|solutions|your-work|start|sketch|answers`), locale-suffixed non-generic names, unnumbered non-content siblings inside a directory, and notes whose `palee_id` is truthy but not a usable string — may keep a predecessor, but nothing chains off them **within the numbered tier**: the backbone bridges over them, so a leaf never restarts or blocks a chain there. The full tier is the sanctioned exception, and only there — an author's own enumeration makes a leaf the predecessor of the note listed after it, which is order stated rather than order inferred; notes hygiene excludes, and phase-subtree and translation demotions, are never TOC candidates. A stem that parses as a numbered lesson is exempt from the name-based locale arm (`02-es.md` is lesson 2, Elasticsearch); a genuinely translated lesson is excluded by the structural `translations/` arm instead. When the scan knows a note's `palee_id`, the planner re-derives that classification too (the `paleeIdOf` contract): scan-time skip and plan-time demotion can never disagree about what may gate, and any consumer of the planner inherits the same rule. The failure direction is always demote-to-leaf — visible coverage loss in the report — never chain-as-a-lesson — a silent lie. The dry-run and confirmation screens must therefore print backbone count, leaf count, per-rule exclusion counts (meta / translations / template), phase-subtree collapses, the invalid-`palee_id` count, and the excluded total, and must print the block even when nothing survived filtering: those counts are the stop sign telling the learner the vault needs `--exclude`.
  - **Tier composition and precedence (PAL-205-C).** `--auto-chain` is a batch-only boolean whose tier is selected separately with `--chain-tier <strict|full>` (absent means `strict`; any other value is a usage error, exit `2`, never a silent default back to chaining, and `--chain-tier` without `--auto-chain` is a usage error too). The tier is deliberately not an optional value on the flag: an optional-value flag consumes the following token, which would turn the adoption path in `palee adopt --auto-chain MODULES` into a rejected tier and would make a directory named `strict` or `full` indistinguishable from a tier. Precedence is fixed: Tier-0 hygiene sits above both tiers — no TOC ordering may revive an `excluded` note or re-promote a phase-subtree or translation demotion; within the numbered tree a directory leads with its README-class doc, then numeric prefixes, then `deep-dive → lab → exam`, then remaining names, with homework (`assignment|quiz|solution`) last, and the TOC run applies that same rank order (phase index included, so a README listing a lab before its deep dive cannot chain the deep dive onto the lab); and a cross-directory transition gates only when the order between the directories comes from structure — same directory, a nesting relation, or numeric prefixes on both sides of the first differing segment — with exactly one owner-ruled exception (PAL-205-G2): a transition *from the vault root* gates when the target directory carries a numeric prefix at **any** level, because the root README is the document that introduces the curriculum and `MODULES/01-foundations` states exactly the order `01-foundations` does — keying this on the first segment made the ruling unreachable in the layout every example in this project uses; a root note reaching a directory that states no lesson number at any level still refuses, and the root group is hoisted to the front of the hygiene plan's order while the exported `planAutoChain` ordering stays byte-identical. `full` chains the unnumbered remainder from the repo's own `README`/`SUMMARY` markdown-link enumeration in document order (the same-directory rank order above outranks position), resolved fail-closed with links inside fenced code examples excluded and balanced parentheses retained inside a bare destination — ambiguous, missing, escaping or out-of-scope targets are skipped and counted, never fatal. Numbering dominance: endpoints inside the numbered tree never receive TOC edges. For every other covered note the TOC predecessor *replaces* the numbered plan's predecessor rather than adding to it, including a structure-justified same-directory edge; a chain head is the one exception and keeps its justified numbered edge unless walking the merged predecessor chain from that edge reaches the head, in which case keeping it would close a cycle and the head opens the chain instead. The replacement, not the addition, is where the false edges die. Every written edge records who authored it in the additive optional `depends_on_source` frontmatter field on `palee_schema: 1`, whose domain is `numbered`, `toc`, `declared` or `tie`. Old builds parse such files unchanged, but the field is not decorative: `ADVISORY_DEPENDS_ON_SOURCES` names `toc` and `tie`, and `areDependenciesSatisfied` returns early for them, so an advisory edge still ranks a note and still takes part in cycle detection without ever holding it off the ready list. An absent or unrecognized label gates, fail-closed: a list the learner wrote, or one stored before the field existed, keeps the semantics it always had. An equal-rank tie inside one directory (`02-a.md` beside `02-b.md`) is ordered by filename, which is not a prerequisite claim: that edge is labelled `tie` and is advisory, while a differing numeric prefix (`01-a` then `02-b`) is a numbering decision and stays `numbered` and gating. Every edge points strictly backward in its tier's own total order and the merged plan is asserted acyclic in code before any write.
  - **Honest refusal (PAL-205-B/C).** The absence of an order signal is a correct outcome, not a failure. The no-signal claim may only be made when the scope carries no numbered layout, the scoped `README`/`SUMMARY` enumeration resolves no TOC link at all, and the final plan writes zero edges — then the command prints `0 edges (no numbered layout, no chainable order signal) — consider palee roadmap` and exits `0` with zero fabricated edges; a README that does enumerate its notes keeps their justified numbered edges (a TOC chain head never erases a structurally-justified numbered predecessor unless the keep itself would close a cycle), so the refusal can never fire on a real enumeration. `strict` declining a TOC enumeration that does exist is a configuration choice, not the no-signal case, and does not print the roadmap pointer. Likewise an unjustified cross-directory transition makes the note a chain head — subject to the single root-bridge exception above: opening a new honest chain is the refusal path, chaining from alphabetical position never is.
- **INV-47** — `roadmap --auto-chain` chains topics by their `order` field (unordered topics keep file order, appended after ordered ones); an explicit non-empty `depends_on` always wins over the synthesized chain; a synthesized edge that would close a cycle against an authored dependency is skipped with a warning and that topic starts a new chain, so the rest of the roadmap still imports instead of the whole batch failing on an edge the flag itself invented; the summary line `Auto-chain: N chain edge(s) synthesized across M roadmap topics.` prints only after graph validation passes, with `N` counting only the edges actually synthesized — a skipped cycle-closing edge is never counted, and the line claims synthesis, never that every topic was chained; the wikilink format arrives already chained per `## Track` section and is exempt from this pass. A synthesized roadmap edge is authored by the import rather than inferred from a listing, so it is written with no `depends_on_source` label and an absent label gates: the dependent topic stays off `palee plan`'s ready list until its predecessor is mastered. Demoting a synthesized edge to an advisory source would be a behaviour change, not a labelling fix. The absent-label-gates rule and the advisory-source model are recorded in ADR-0009; the roadmap import-safety decisions (cycle-closing edge skipped with a warning, summary line printed only after validation) in ADR-0017.
- **INV-48** — Wikilink roadmap resolution is fail-closed and scoped to roadmap files, where a "roadmap file" is defined: the wikilink format is recognised only in a Markdown document whose frontmatter sets `palee_roadmap: true` (real YAML boolean, not the string `'true'`), and any other `.md` passed to `roadmap --from` — including an ordinary note with a heading and `[[links]]` — is rejected with exit `2` and zero writes. Within a marked roadmap, a chain section opens only at a `##` heading; deeper levels (`###` and below) extend the enclosing section, because every section head is written with `depends_on: []` and extra heads would erase the prerequisites a note already has. Ambiguous `[[Note]]` targets error listing every candidate, unresolvable targets error, `#heading`/`#^block` anchors are stripped, and a note listed twice is rejected (it would depend on itself). The fail-closed wikilink roadmap rules are recorded in ADR-0017.

## Session Draft Retirement

- **INV-49** — `session end` retires exactly the draft checkpoints its own Tier-1 scan consumed, and never a same-topic checkpoint that appeared after that scan or a listed path that is not a `DRAFT-S-*` checkpoint of the topic. Each retirement is an unlink taken under the target's own write lock, with containment re-asserted after acquisition, and verified against the fingerprint that scan recorded. A checkpoint whose lock a live writer holds, whose note changed between the scan and the unlink, whose fingerprint the caller could not supply, or which no longer names the topic is left on disk and reported as retained with that reason: `session end` records the session, prints one `⚠` line per retained draft naming the real cause, and leaves the exit code alone, while interactive `session start` recovery refuses to start on top of a draft it could not retire and exits `2` naming the reason. A conflict that describes the lock tree itself — an invalid lock directory, an unremovable entry, or residue that will not clear — is never reported as contention: it surfaces as a repair-needed error. The completed session note records what it consumed as `Draft checkpoint: <filename> [fingerprint: <sha256>]`, recognised by the marker line wherever it sits in the body, and versioned evidence outranks a legacy path-only marker across every confirmed note rather than note by note. A marker names a revision; it never proves the notes were stored, so `save` reuses a note only when that note also carries the draft's notes — an `session end` marker does not qualify, and a later Save writes a new session instead of deleting the only copy. A versioned marker is authoritative for its filename: a mismatch means another revision was saved, so a checkpoint refreshed at the same path is never treated as already consumed, and only a confirmed session (supported `palee_schema`) can prove consumption at all, while a note carrying only the legacy path-only marker stays conservatively consumed. For a legacy note with no marker, reuse requires an identical body and — unless this run derived the start from "now" (a clamp, or an unusable `started_at`) — the identical start instant, and when the start is derived it additionally requires the note to be strictly newer than the draft's last write — equal modification times establish no order and therefore prove nothing — so a heading-only, notes-only or `started_at`-only refresh writes a new session instead of reusing the old one. A duplicate session is therefore the accepted outcome in exactly five situations — the note records a different revision, it records the revision but carries no notes, a legacy note's body differs from the draft's (a legacy note has no revision marker, so body equality is its identity proof), a legacy note predates a metadata refresh, or a legacy note cannot prove write order — because a duplicate is recoverable while a retired draft is not; losing a draft's contents is never accepted. Recorded in ADR-0038.

## Implementation status

This table is the register's status column and is enforced by `test/invariants-register-status.test.ts`.
Every ID must appear exactly once. `implemented` and `known-defect` rows must name an existing
file under `test/` or `src/` that owns the clause; `deferred` rows name the Phase-2 reason and
must not be cited by a test (a cited deferred clause is a contradiction, not coverage).

Status values: `implemented` — code and a pin exist; `known-defect` — the clause is stated but
the shipped code contradicts it, with the owning audit finding; `deferred` — a Phase-2 clause
with no implementation in this release.

| ID | Status | Evidence | Note |
| --- | --- | --- | --- |
| INV-01 | implemented | `test/storage-frontmatter.test.ts` | Body byte-for-byte on a field update. |
| INV-02 | implemented | `test/storage-frontmatter.test.ts` | Unknown keys, comments, order and tags survive. |
| INV-03 | implemented | `test/storage-atomic-write.test.ts` | Changed fingerprint refuses and leaves the target untouched. |
| INV-04 | implemented | `test/storage-lock.test.ts` | Second writer maps to exit 4. |
| INV-05 | implemented | `test/storage-lock.test.ts` | Heartbeat 15 s; platform stale window owned here. |
| INV-06 | implemented | `test/storage-lock.test.ts` | Stale lock is quarantined by rename before replacement. |
| INV-07 | implemented | `test/storage-lock.test.ts` | Release paths are pinned; SIGKILL interruption is unobservable. |
| INV-08 | implemented | `test/storage-atomic-write.test.ts` | Temp/rename failure leaves the target intact. |
| INV-09 | known-defect | `test/storage-lock.test.ts` | A persistent EPERM exits 5, not 4 (WS4-001; fixed on the PR3 branch). |
| INV-10 | implemented | `test/storage-walker.test.ts` | Excluded directories and symlinks are skipped. |
| INV-11 | implemented | `test/validation-collect-vault.test.ts` | A malformed note warns without aborting the scan. |
| INV-12 | implemented | `test/engine-sm2.test.ts` | Quality range and the null review defaults. |
| INV-13 | implemented | `test/engine-sm2.test.ts` | Ease-factor delta formula. |
| INV-14 | implemented | `test/engine-sm2.test.ts` | Ease-factor floor 1.30. |
| INV-15 | implemented | `test/engine-sm2.test.ts` | Positive decimal half-up rounding. |
| INV-16 | implemented | `test/engine-sm2.test.ts` | Failure resets repetition and interval. |
| INV-17 | implemented | `test/engine-sm2.test.ts` | Intervals 1/6/round, capped at MAX_INTERVAL_DAYS. |
| INV-18 | implemented | `test/engine-sm2.test.ts` | Lapses only after prior repetitions. |
| INV-19 | implemented | `test/engine-sm2.test.ts` | Interval floor of 1. |
| INV-20 | known-defect | `src/application/due-topics.ts` | No vault timezone; date-only due_at is read as a UTC instant (WS4-004; fixed on the PR2 branch). |
| INV-21 | implemented | `test/engine-mastery.test.ts` | Weighted formula with feynman double-weighted. |
| INV-22 | implemented | `test/cli-json-output.test.ts` | Archived topics excluded, paused included. |
| INV-23 | implemented | `test/cli-json-output.test.ts` | Zero active topics yields null + no_data. |
| INV-24 | implemented | `test/application-next-prerequisite-gate.test.ts` | Missing dependencies block and warn. |
| INV-25 | implemented | `test/engine-dependency.test.ts` | Cycles quarantined with exact paths. |
| INV-26 | implemented | `test/application-record-assessment.test.ts` | Unlock score is readyAfter - readyBefore. |
| INV-27 | known-defect | `src/cli/topic-query.ts` | Exact ID then substring only; no exact-title rung (WS4-005; fixed on the PR2 branch). |
| INV-28 | implemented | `test/cli-topic-resolution.test.ts` | Ambiguity is a deterministic non-interactive error. |
| INV-29 | implemented | `test/ai-network-boundary.test.ts` | Only the AI connection path opens a socket. |
| INV-30 | known-defect | `src/cli/display-safety.ts` | JSON string values are not escaped (WS4-002; fixed on the PR2 branch). |
| INV-31 | implemented | `src/cli/roadmap.ts` | The importer performs no network or AI call. |
| INV-32 | implemented | `test/cli-exit-codes.test.ts` | A roadmap is validated before any vault mutation. |
| INV-33 | deferred | `—` | Phase 2 guided roadmap generation; no implementation (WS4-009). |
| INV-34 | deferred | `—` | Phase 2 guided proposals; no implementation (WS4-009). |
| INV-35 | implemented | `test/cli-exit-codes.test.ts` | Roadmap refuses without explicit confirmation. |
| INV-36 | deferred | `—` | Phase 2 proposal generator does not exist; the importer validates its own formats. |
| INV-37 | implemented | `test/ai-provider.test.ts` | Tool schemas carry no mutation. |
| INV-38 | implemented | `test/ai-provider.test.ts` | Invalid candidate assessments are rejected. |
| INV-39 | implemented | `test/ai-provider.test.ts` | At most one retry for unsupported structured output. |
| INV-40 | implemented | `test/ai-provider.test.ts` | Fenced/repaired/extracted JSON is never executed. |
| INV-41 | deferred | `—` | Phase 2 anomalous-score flag; no implementation (WS4-009). |
| INV-42 | deferred | `—` | Phase 2 anomaly persistence; no implementation (WS4-009). |
| INV-43 | implemented | `test/e2e/tier2-boundary-corner.test.ts` | All four recovery choices and the EOF exit-2 path are now pinned. |
| INV-44 | implemented | `test/draft-recovery-transaction.test.ts` | Session note is written before derived views are rebuilt. |
| INV-45 | implemented | `test/session-hot-reads.test.ts` | Corrupt/missing hot.md is rebuilt from canonical sessions. |
| INV-46 | implemented | `test/cli-adopt-autochain.test.ts` | Tier-0 classification, ordering and cycle validation. |
| INV-47 | implemented | `test/cli-roadmap-skip-cycle.test.ts` | Order-based chaining, explicit depends_on wins, cycle edges skipped. |
| INV-48 | implemented | `test/storage-wikilink.test.ts` | Fail-closed wikilink roadmap rules. |
| INV-49 | implemented | `test/draft-cleanup-session-scoped.test.ts` | Only the drafts a session consumed are retired. |
