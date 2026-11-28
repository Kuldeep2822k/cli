# ADR-0038: Draft Checkpoint Retirement — Session-Scoped, Lock-Guarded, Fingerprint-Versioned

## Status

Accepted (2026-11-29)

## Context

Two defects met in the same code path: the cleanup that retires a draft checkpoint after `session end`, and the retry that decides whether `session save` already saved one.

**Cleanup was unscoped and unlocked.** `session end` called `deleteTopicDrafts(vaultPath, topicId)`, which re-scanned `.palee/sessions/` at delete time and unlinked every draft whose frontmatter named the topic. Its Tier-1 timestamp scan had run earlier in the same command, so the two passes could disagree. Two consequences followed. A draft checkpoint created between the scan and the delete — a concurrent `session draft` on the same topic — was destroyed although the ending session never consumed it, and its owner's next `session end` then found nothing to consume. And the unlink took no lock, so it raced a concurrent `atomicWrite` on the same draft: the writer's temp-write/rename could land after the unlink and resurrect the file, or the unlink could report `EPERM`/`EBUSY` on Windows as the writer held the handle mid-rename.

**Save retries decided provenance by inference.** `recoverDraft(vaultPath, draftPath, 'save')` must answer "did a previous attempt already write this draft's session note?" because a crash can land between `writeSessionNote` and the draft's unlink. Session frontmatter carries no key back to the draft it consumed, and adding one would widen `SessionRecord` — the record every rebuild path casts and the session-schema rule describes. The match was therefore made on bytes a save already leaves behind: the draft's own `# Draft Session: <id>` heading copied verbatim into the note, or, for hand-edited drafts that carry no heading, equal "notes" (heading lines stripped) plus a `started_at` inside a ±60 s window and a note written after the draft. Every one of those signals is a proxy, and each failed in a way that duplicates history rather than losing it: a draft refreshed with only its heading changed looked saved, a draft whose clamped `started_at` shifted between runs looked new, and a user-authored `# Session:` heading inside a draft could be mistaken for the generated envelope.

The two defects are recorded together because one decision answers both: a consumed checkpoint needs a *versioned* identity, and the same version is what a lock-guarded unlink can verify.

## Decision

### Retire only what the session recorded

`deleteTopicDrafts(vaultPath, topicId, draftPaths?, expectedFingerprints?)` deletes from an allow-list. `session end` passes the exact `topicDrafts` its Tier-1 scan held, so a same-topic draft that appeared after that scan is never touched: it belongs to whatever session is holding it. Supplying `expectedFingerprints` also narrows the set — a listed path with no fingerprint is left in place rather than deleted unverified — and every listed path is still checked to be a draft of `topicId` before the unlink. With neither argument the historical behaviour stands, because that is the documented signature and no in-tree caller relies on it.

A listed draft that is already gone counts as deleted, not as an error: a concurrent run removing it reached the state the caller asked for. Other read errors, parse errors and unlink failures stay in `errors[]` as before.

### The unlink takes the target's lock

`deleteSessionNote` now acquires the same per-target lock `atomicWrite` takes, through a new synchronous `Lock.acquireSync()`, and performs the unlink under it. `acquireSync` is the single implementation of acquisition; `acquire` is its `async` wrapper, so the record builder, the `lostLock` reset and the heartbeat timer cannot drift apart between the two entry points.

Contention is not an error. A live holder means another process is actively writing this draft, which is exactly when deleting it is wrong, so `deleteSessionNote` yields — it returns `false` with reason `locked` — following the same policy `clearActiveSession` and `resetHotMemory` apply to hot-memory targets. The optional `expectedFingerprint` is verified *under* the lock, after acquisition, so it also catches a refresh that finished just before the lock was taken; a mismatch returns `false` with reason `fingerprint_mismatch`. `ENOENT` returns `true`: the goal state holds.

### A consumed checkpoint carries a versioned marker

`session end` already wrote `Draft checkpoint: <filename>` lines into the completed note's body, listing what it consumed. Those lines now carry the fingerprint of the consumed note:

```
Draft checkpoint: DRAFT-S-1a2b3c4d.md [fingerprint: <sha256>]
```

The marker lives in the body rather than in frontmatter so `SessionRecord` stays exactly the shape the rebuild paths and the session-schema rule describe; the body already held this information, it simply could not distinguish two revisions of the same path. `save` writes the same line shape when it retires a draft, so a checkpoint consumed by either writer is recognizable by the other.

`getConsumedDraftPaths(vaultPath, drafts)` takes the scanned `{ path, fingerprint }` records and answers which of them a completed note records. A versioned line that matches the scanned fingerprint marks the path consumed; a versioned line for that filename with a *different* fingerprint means the note consumed another revision, so the path is not consumed and no weaker signal is consulted — a versioned marker is authoritative. A completed note that carries only the legacy path-only marker, with no versioned line for that filename at all, still marks the path consumed: it cannot prove which revision it saved, and re-saving is the more expensive mistake.

### `save` compares the snapshot, not the notes

The retry compares the draft body *and* its fingerprint against the completed note's recorded snapshot, so a heading-only refresh, a notes-only refresh and a metadata-only `started_at` refresh are all correctly "changed". Only the generated `# Session: <session_id>` envelope is peeled off before the comparison — and only that exact envelope, so a user-authored `# Session:` or `# Draft Session:` heading inside the draft remains part of the compared body and can never make a different draft look saved.

Empty drafts keep the old conservative rule: an empty body cannot identify a note, so it is never treated as already saved. The worst case stays a duplicate session, never a lost draft.

### Recovery refuses to start on top of a draft it could not retire

A `discard` or `save` whose unlink was skipped leaves the draft on disk. `recoverDraft` now returns `true`/`false` rather than `void`, and an unresolved draft keeps the interactive run at exit `2`, naming the reason — a held lock, a draft changed during save, or stdin closed — instead of starting a session as though the choice had been applied. The three reasons are tracked separately because they call for different user action.

### The Tier-1 scan and the consumed-marker agree

Because a lock-skipped cleanup leaves a consumed checkpoint on disk past its own marker, `session end` excluded *all* consumed drafts from its Tier-1 timestamp scan and refused whenever any existed, which made a retained checkpoint unfinishable. The scan now excludes only the drafts a completed note consumed, and the "already ended" refusal fires only when every scanned draft is consumed *and* no active session names this topic. A retained consumed checkpoint alongside a newer unconsumed one is a real, endable session: it is consumed into its own note.

## Consequences

### Positive

- The destructive half of the race is gone: `session end` cannot delete a checkpoint it never consumed, and the unlink cannot land in the middle of another writer's rename.
- `save` and `end` converge on one session in every refresh combination the tests enumerate, rather than depending on which proxy signal happens to match.
- The refusal is honest: a draft left on disk is reported with its reason and keeps its checkpoint, instead of silently starting a session that contradicts the answer just given.
- The marker is auditable in the vault. A reader of a session note can see exactly which draft revisions that session consumed.

### Negative / Tradeoffs

- **Session note bodies now carry a hash line.** That is a user-visible change to a canonical artifact, and a hand-edited marker can only be *more* conservative (the exact body must also match before a save is considered done), never less.
- **The marker has two parsers.** `save`-written notes place it as a trailing snapshot (`parseTrailingSnapshot`), `end`-written notes place it among the note paragraphs (the line scan in `getConsumedDraftPaths`). Both shapes must parse; unifying the writers' layout is a follow-up, not a reason to hold the fix.
- **A held lock now costs a bounded wait per draft.** A live lock answers `ECONFLICT` immediately, and the Windows transient-handle retries cap at five attempts with 50→300 ms backoff, so the worst case per draft is under two seconds — paid synchronously, on the thread, with no progress output. The alternative (blocking until release) was rejected below.
- **`getConsumedDraftPaths` scans every completed session note on each call**, and is now called by both `session start` and `session end`. It already did this on the start path; the end path adds one pass over a directory whose size is bounded by the learner's own history.

## Alternatives Considered

1. **Record the consumed draft in session frontmatter (`consumed_drafts: [...]`).**
   - *Why Rejected*: it widens `SessionRecord`, the shape the rebuild paths cast and the schema rule documents, for provenance the body can carry just as well. The rule tolerates unknown keys, so this is feasible — it is simply a larger blast radius (types, rule, docs, a second live format) than the decision requires.
2. **Keep re-scanning at delete time, filtered by mtime.**
   - *Why Rejected*: an mtime belongs to whoever wrote last, not to the session that consumed the draft. A concurrent `session draft` refreshes exactly the mtime that would have protected it.
3. **Delete without the lock and rely on `atomicWrite`'s rename being atomic.**
   - *Why Rejected*: that is the race. The rename is atomic with respect to the *target*, but an unlink interleaved between the temp write and the rename is not ordered against either, and on Windows it surfaces as `EPERM`/`EBUSY` rather than a clean conflict.
4. **Block on the lock until it is released, then delete.**
   - *Why Rejected*: it turns "someone else is writing this draft" into an indefinite CLI hang, and a draft held by a live writer is precisely the case where the correct answer is to leave it for its holder.
5. **Keep the heading/notes-equality heuristic for `save`.**
   - *Why Rejected*: it is the defect. A heading-only refresh and a shifted `started_at` both produced duplicate sessions, and no tightening of the proxies distinguishes them from a genuine retry without the version.
6. **Write the provenance into the draft instead of the session (a `consumed_by: S-…` key).**
   - *Why Rejected*: the draft is what may be gone by the time the question is asked. A crash between `writeSessionNote` and the unlink is exactly the state the retry must read, and at that point the draft cannot be trusted to carry a record of its own consumption.
