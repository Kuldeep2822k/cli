---
description: "This directory records significant architectural and design decisions for PALEE."
---


# Architectural Decision Records (ADRs)

This directory records significant architectural and design decisions for PALEE.

## Status vocabulary

Use one of `Proposed`, `Accepted`, or `Superseded by ADR-nnnn`. If a later ADR changes part of a decision without replacing the whole record, add an `Amended by ADR-nnnn` line and a short note at the affected decision.

```markdown
## Status

Accepted (YYYY-MM-DD)

Amended by ADR-nnnn: one-line scope of the change.
```

Page titles and content headings use Title Case. ADR titles follow the same convention; ADR section headings use the standard template headings (`Status`, `Context`, `Decision`, `Consequences`). Keep one convention within a page rather than mixing them.

## Index

- [ADR-0001: SuperMemo SM-2 Spaced Repetition Algorithm](./0001-supermemo-sm2-algorithm.md)
- [ADR-0002: Atomic File Locking and Optimistic Concurrency Control](./0002-atomic-file-locking-and-occ.md)
- [ADR-0003: Non-Destructive Frontmatter Updates via YAML Document API](./0003-concrete-syntax-tree-yaml-frontmatter.md)
- [ADR-0004: Four-Pillar Pedagogical Assessment Model](./0004-four-pillar-pedagogical-mastery.md)
- [ADR-0005: Concurrency-Hardened Storage and Automated Schema Migration](./0005-concurrency-storage-and-schema-migration.md)
- [ADR-0006: Phase 1 Concurrency Resilience, Storage Layer Isolation & Session Duration Tracking](./0006-phase-1-concurrency-resilience-and-storage-isolation.md)
- [ADR-0007: Hot-Memory Read-State Contract](./0007-hot-memory-read-state-contract.md)
- [ADR-0008: Validation Rule Framework — Architecture and Product Decisions](./0008-validation-framework-decisions.md)
- [ADR-0009: The Gating Model — What May Lock a Note](./0009-gating-model-depends-on-source.md)
- [ADR-0010: Tier-0 Hygiene Classification for Batch Adoption](./0010-tier0-hygiene-classification.md)
- [ADR-0011: Tiered Auto-Chain — strict | full](./0011-tiered-auto-chain.md)
- [ADR-0012: Declared Prerequisites — Reading a Note's Own Text](./0012-declared-prerequisites.md)
- [ADR-0013: Per-Edge Blocking Policy and OR-Groups](./0013-per-edge-blocking-policy.md)
- [ADR-0014: Atomic-Write Durability and Vault Containment](./0014-atomic-write-durability-and-containment.md)
- [ADR-0015: Identity Preservation — An Identity on Disk Is Not a Command's to Invent](./0015-identity-preservation.md)
- [ADR-0016: Frontmatter Byte Fidelity and Unicode Fold Discipline](./0016-frontmatter-fidelity-and-unicode-fold.md)
- [ADR-0017: Roadmap Import Safety](./0017-roadmap-import-safety.md)
- [ADR-0018: Note Read Path, Caching, and Locking](./0018-read-path-caching-and-locking.md)
- [ADR-0019: Session-Memory Lifecycle and Staleness Clamps](./0019-session-memory-lifecycle.md)
- [ADR-0020: Readiness and Scheduling Contracts](./0020-readiness-and-scheduling-contracts.md)
- [ADR-0021: The Assessment Surface](./0021-assessment-surface.md)
- [ADR-0022: Adoption — Non-Destructive, Reversible, Honest About Filters](./0022-adoption-contracts.md)
- [ADR-0023: `migrate --relabel-ties` as the Migration Surface](./0023-migrate-relabel-ties.md)
- [ADR-0024: Exit Codes and the Machine-Readable Error Contract](./0024-exit-codes-and-error-contract.md)
- [ADR-0025: The Application Layer and the CLI Boundary](./0025-application-layer.md)
- [ADR-0026: Test Discipline — Falsifiability Over Ceremony](./0026-test-discipline.md)
- [ADR-0027: The AI Provider Adapter and Its Network Boundary](./0027-ai-provider-boundary.md)
- [ADR-0028: Phase-2 Design Directions](./0028-phase-2-design-directions.md)
- [ADR-0029: Test-Time CLI Launch Policy](./0029-test-cli-launch-policy.md)
- [ADR-0030: Installed-Artifact CI Evidence](./0030-installed-artifact-ci-evidence.md)
- [ADR-0031: Documentation Truth - Current-State Docs, Labeled History](./0031-documentation-truth.md)
- [ADR-0032: Direct Spawn Bounding — What ADR-0029 Claimed, and the Check That Pins It](./0032-direct-spawn-bounding.md)
- [ADR-0033: The Update Command and Its npm Child Process](./0033-update-command-and-npm-child-process-boundary.md)
- [ADR-0034: Reclaiming a Killed Writer's Temporary File](./0034-abandoned-temp-file-reclaim.md)
- [ADR-0035: `--fix` Mastery Repair and Partial Pillar Eligibility](./0035-validate-fix-partial-pillar-eligibility.md)
- [ADR-0036: Bounded Lock Acquisition — A Non-Empty Lockdir Is Not a Retry Signal](./0036-bounded-lock-acquisition.md)
- [ADR-0037: Manifest Values Reach the Shell as Data, Never as Interpolation](./0037-manifest-values-are-data.md)
- [ADR-0038: Draft Checkpoint Retirement — Session-Scoped, Lock-Guarded, Fingerprint-Versioned](./0038-draft-checkpoint-retirement.md)
- [ADR-0039: A Persistent Lock Handle Is a Conflict, Not an Unexpected Error](./0039-lock-conflict-exit-code.md)
