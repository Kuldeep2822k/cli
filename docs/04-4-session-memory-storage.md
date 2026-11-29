---
description: "The Session Memory Storage system manages the persistence of learning sessions, working memory, and draft recovery within the .palee/ directory of an Obsidian vault."
---


# Session Memory Storage
::: details Relevant Source Files

- [planning/memory_design.md](https://github.com/Kuldeep2822k/cli/blob/main/planning/memory_design.md?plain=1)
- [src/cli/session.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts)
- [src/storage/cache.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/cache.ts)
- [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts)
- [test/session-cli.test.ts](https://github.com/Kuldeep2822k/cli/blob/main/test/session-cli.test.ts)
- [test/storage-memory.test.ts](https://github.com/Kuldeep2822k/cli/blob/main/test/storage-memory.test.ts)

:::

The Session Memory Storage system manages the persistence of learning sessions, working memory, and draft recovery within the `.palee/` directory of an Obsidian vault. It ensures learning continuity by providing the AI with a concise "hot" context while maintaining a durable, human-readable history of all sessions.

## Storage Layout and Schema

All session-related data is stored in a hidden `.palee/` directory at the vault root. This directory contains canonical session records and derived views.

| File/Directory | Role | Description |
| --- | --- | --- |
| `hot.md` | Working Memory | A derived view containing the most recent context, capped at 250 words. |
| `sessions/` | Canonical History | Directory containing durable Markdown notes for every completed session. |
| `index.md` | Session Index | A derived list of all sessions for human browsing and internal navigation. |

### ID Generation

The system uses unique, immutable identifiers for sessions and drafts to prevent collisions and ensure stable references.

- **Session ID (`S-*)**: Generated using `generateSessionId`with the format`S-YYYYMMDDTHHMMSS-xxxx`(where`xxxx` is a 2-byte hex random suffix) [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts)
- **Draft ID (`DRAFT-S-*)**: Generated using `generateDraftId`with the format`DRAFT-S-xxxxxxxx`(where`xxxxxxxx` is a 4-byte hex random suffix) [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts)

### Hot Memory Contract & Duration Tracking

`hot.md` acts as a singleton (`H-active`) that summarizes the current state of learning [planning/memory_design.md](https://github.com/Kuldeep2822k/cli/blob/main/planning/memory_design.md?plain=1):

- **Word Cap**: The human-readable body is strictly capped at 250 words via `truncateWords` to keep AI prompts efficient [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts).
- **Frontmatter**: Includes `palee_schema: 1`, `memory_id: "H-active"`, `active_topic`, `started_at` (ISO timestamp of active study initiation), `last_session`, and `updated_at` (date only: `YYYY-MM-DD`) [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts).
- **Safe Reset (`resetHotMemory`)**: Safely unlinks `hot.md` during reinitialization or corrupt state recovery [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts).

Sources: [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts)[planning/memory_design.md](https://github.com/Kuldeep2822k/cli/blob/main/planning/memory_design.md?plain=1)

---

## Data Flow: Session Lifecycle

The following diagram maps the CLI actions to the underlying storage implementation functions.

### Session State Transitions

```mermaid
flowchart TD
    HOT_FILE[".palee/hot.md"]
    subgraph subGraph1 ["Storage Space (memory.ts)"]
        RH["rebuildHotAndIndex"]
        WDC["writeDraftCheckpoint"]
        WSN["writeSessionNote"]
        RI["regenerateIndex"]
        UH["updateHotMemory"]
        RHM["resetHotMemory"]
        DTD["deleteTopicDrafts"]
        DSN["deleteSessionNote"]
    end
    subgraph subGraph0 ["CLI Space (session.ts)"]
        START["session start"]
        DRAFT_CMD["session draft"]
        END_CMD["session end"]
    end
    START --> RHM & RH
    DRAFT_CMD --> WDC
    END_CMD --> WSN
    END_CMD --> DTD
    DTD --> DSN
    WSN --> RI
    RI --> UH
    UH --> HOT_FILE
```

Sources: [src/cli/session.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts)[src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts)

---

## Implementation Details

### Derived View Regeneration

`rebuildHotAndIndex` is the primary maintenance function. It scans the `sessions/` directory, identifies the most recent completed session, and triggers a refresh of both `hot.md` and `index.md` [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts):

1. **Scanning**: Reads all `S-*.md` files in `.palee/sessions/`.
2. **Validation**: Skips zero-byte files and safely parses frontmatter to ensure session integrity.
3. **Sorting**: Sessions are sorted newest-first based on `started_at`.
4. **Indexing**: `regenerateIndex` creates a Markdown list with Obsidian-style links (e.g., `[[S-20260808T180000-a1b2c3d4]] - Topic: T-01 (2026-08-08)`).

### Draft Checkpoints & Storage Boundary Functions

During a session, the system captures progress using `writeDraftCheckpoint` [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts). The storage layer provides dedicated helpers:

- **`getTopicDrafts(vaultPath, topicId)`**: Returns matching drafts with their paths, `started_at` timestamps, body text, and fingerprints of the complete scanned notes.
- **`getConsumedDraftPaths(vaultPath, drafts)`**: Scans completed session notes to identify which checkpoints have already been consumed. It takes the scanned `{ path, fingerprint }` records and matches versioned markers (`Draft checkpoint: <filename> [fingerprint: <hash>]`) by line, wherever the line sits in the note body, so a checkpoint refreshed at the same path with new content is treated as unconsumed. Only a confirmed session (supported `palee_schema`, non-draft `session_id`) counts as evidence. A legacy path-only marker counts only when the line is exactly `Draft checkpoint: <filename>` **and** no versioned line exists for that filename: it cannot prove which revision was saved, so it stays conservative, while a marker that fits neither shape is not evidence at all. The path-only form of the argument (`getConsumedDraftPaths(vaultPath, string[])`) is still supported for callers that hold no fingerprints; with no revision to compare, any marker naming the file counts.
- **`deleteTopicDrafts(vaultPath, topicId, draftPaths?, expectedFingerprints?)`**: Deletes matching drafts, limited to `draftPaths` when supplied. With the scanned fingerprint map, refreshed drafts and paths without a supplied fingerprint are preserved. Without either argument, every same-topic draft is eligible. Locked drafts are always left in place.
- **`deleteSessionNote(vaultPath, targetPath, expectedFingerprint?)`**: Safely deletes a session or draft note with strict directory boundary validation preventing unlinks outside `.palee/sessions/`. The unlink and optional fingerprint check run under the target's lock — the same one `atomicWrite` takes. It returns `false` without deleting when a live process holds the lock or the note no longer matches the supplied fingerprint.

The `recoverDraft` function handles four distinct actions [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts):

| Action | Logic |
| --- | --- |
| `resume` | Retains the draft checkpoint note for continued study. |
| `save` | Converts the draft into a completed session note via `writeSessionNote`, recording the saved revision's `Draft checkpoint: <filename> [fingerprint: <hash>]` marker so a retry reuses the note it wrote and retires the draft without duplicating it. Recognition is by the marker line naming that exact fingerprint, wherever it sits, **and** by that note actually carrying the draft's notes: a `session end` marker names the revision but never the notes, so an explicit Save after one writes a new session rather than deleting the only copy. A legacy note with no versioned marker is reused only when its body is identical and, unless this run derived the start from "now", so is `started_at`. It then computes elapsed `duration_minutes`, refreshes views via `rebuildHotAndIndex`, and retires the draft via `deleteSessionNote` guarded by that fingerprint. If the draft is locked or changed after the snapshot read, `deleteSessionNote` preserves the draft and `recoverDraft` returns `false` so the caller keeps it unresolved. |
| `discard` | Permanently and safely deletes the draft file via `deleteSessionNote` (returns `false` if locked). |
| `ignore` | Leaves the draft file in place without taking action. |

Sources: [src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts) · [src/cli/session.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts)

---

## Topic Resolution Logic

When starting or ending a session, the system must determine the `active_topic`. The `resolveSessionTopic` function follows a specific precedence [src/cli/session.ts#91-150](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts#L91-L150):

1. Explicit Flag: If `--topic <id>` is provided, it is used immediately [src/cli/session.ts#96-121](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts#L96-L121)
2. Hot Memory: If no flag is provided, the system parses `.palee/hot.md` and looks for the `active_topic` key in the frontmatter [src/cli/session.ts#123-126](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts#L123-L126)
3. None: If the value is `(none)` or missing, nothing resolves — `start`, `draft`, and `end` each refuse with exit code `2` instead of proceeding, and a refused `start` creates no new active session and prints no success banner (#546) [src/cli/session.ts#123-129](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts#L123-L129)

### Natural Language to Code Mapping

```mermaid
flowchart LR
    subgraph subGraph1 ["Code Entities"]
        E1["resolveSessionTopic()"]
        E2[".palee/sessions/S-*.md"]
        E3["recoverDraft()"]
    end
    subgraph subGraph0 ["Natural Language Concepts"]
        T1["'Which topic are we studying?'"]
        T2["'Where is the session saved?'"]
        T3["'Clean up after crash'"]
    end
    T1 --> E1
    T2 --> E2
    T3 --> E3
```

Sources: [src/cli/session.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/cli/session.ts)[src/storage/memory.ts](https://github.com/Kuldeep2822k/cli/blob/main/src/storage/memory.ts)