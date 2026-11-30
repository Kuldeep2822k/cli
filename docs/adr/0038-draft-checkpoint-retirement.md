# ADR-0038: Draft Checkpoint Retirement — Session-Scoped, Lock-Guarded, Fingerprint-Versioned

## Status

Accepted (2026-11-29)

## Context

Two defects met in the same code path: the cleanup that retires a draft checkpoint after `session end`, and the retry that decides whether the recovery prompt's "Save as session" answer already saved one.

**Cleanup was unscoped and unlocked.** `session end` called `deleteTopicDrafts(vaultPath, topicId)`, which re-scanned `.palee/sessions/` at delete time and unlinked every draft whose frontmatter named the topic. Its Tier-1 timestamp scan had run earlier in the same command, so the two passes could disagree. Two consequences followed. A draft checkpoint created between the scan and the delete — a concurrent `session draft` on the same topic — was destroyed although the ending session never consumed it, and its owner's next `session end` then found nothing to consume. And the unlink took no lock, so it raced a concurrent `atomicWrite` on the same draft: the writer's temp-write/rename could land after the unlink and resurrect the file, or the unlink could report `EPERM`/`EBUSY` on Windows as the writer held the handle mid-rename.

**Save retries decided provenance by inference.** `recoverDraft(vaultPath, draftPath, 'save')` must answer "did a previous attempt already write this draft's session note?" because a crash can land between `writeSessionNote` and the draft's unlink. Session frontmatter carries no key back to the draft it consumed, and adding one would widen `SessionRecord` — the record every rebuild path casts and the session-schema rule describes. The match was therefore made on bytes a save already leaves behind: the draft's own `# Draft Session: <id>` heading copied verbatim into the note, or, for hand-edited drafts that carry no heading, equal "notes" (heading lines stripped) plus a `started_at` inside a ±60 s window and a note written after the draft. Every one of those signals is a proxy, and each failed in a way that duplicates history rather than losing it: a draft refreshed with only its heading changed looked saved, a draft whose clamped `started_at` shifted between runs looked new, and a user-authored `# Session:` heading inside a draft could be mistaken for the generated envelope.

The two defects are recorded together because one decision answers both: a consumed checkpoint needs a *versioned* identity, and the same version is what a lock-guarded unlink can verify.

## Decision

### Retire only what the session recorded

`deleteTopicDrafts(vaultPath, topicId, draftPaths?, expectedFingerprints?)` deletes from an allow-list. `session end` passes the exact `topicDrafts` its Tier-1 scan held, so a same-topic draft that appeared after that scan is never touched: it belongs to whatever session is holding it. Supplying `expectedFingerprints` also narrows the set — a listed path with no fingerprint is left in place rather than deleted unverified — and every listed path is still checked to be a draft of `topicId` before the unlink. With neither argument the historical behaviour stands, because that is the documented signature and no in-tree caller relies on it.

A listed draft that is already gone counts as deleted, not as an error: a concurrent run removing it reached the state the caller asked for. Other read errors, parse errors and unlink failures stay in `errors[]` as before.

### The unlink takes the target's lock

`deleteSessionNote` now acquires the same per-target lock `atomicWrite` takes, through a new synchronous `Lock.acquireSync()`, and performs the unlink under it. `acquireSync` is the single implementation of acquisition; `acquire` is its `async` wrapper, so the record builder, the `lostLock` reset and the heartbeat timer cannot drift apart between the two entry points.

Contention is not an error. A live holder means another process is actively writing this draft, which is exactly when deleting it is wrong, so `deleteSessionNote` yields — it returns `false` with reason `locked` — following the same policy `clearActiveSession` and `resetHotMemory` apply to hot-memory targets. A conflict that describes the *lock tree itself* — an invalid lock directory, an unremovable entry, or residue that will not clear — is not contention: nobody holds the target, so yielding would report a broken lock directory as an ordinary busy writer and hide it. Those carry a repair marker and are propagated as `Lock repair needed: …` instead. The optional `expectedFingerprint` is verified *under* the lock, after acquisition, so it also catches a refresh that finished just before the lock was taken; a mismatch returns `false` with reason `fingerprint_mismatch`. `ENOENT` returns `true`: the goal state holds.

### A consumed checkpoint carries a versioned marker

`session end` already wrote `Draft checkpoint: <filename>` lines into the completed note's body, listing what it consumed. Those lines now carry the fingerprint of the consumed note:

```
Draft checkpoint: DRAFT-S-1a2b3c4d.md [fingerprint: <sha256>]
```

The marker lives in the body rather than in frontmatter so `SessionRecord` stays exactly the shape the rebuild paths and the session-schema rule describe; the body already held this information, it simply could not distinguish two revisions of the same path. `save` writes the same line shape when it retires a draft, so a checkpoint consumed by either writer is recognizable by the other.

`getConsumedDraftPaths(vaultPath, drafts)` takes the scanned `{ path, fingerprint }` records and answers which of them a completed note records. A versioned line that matches the scanned fingerprint marks the path consumed; a versioned line for that filename with a *different* fingerprint means the note consumed another revision, so the path is not consumed. Versioned evidence outranks legacy evidence **across every confirmed note**, not note by note: a path-only marker is accepted only when no completed note anywhere records a versioned line for that filename, so an older legacy note cannot win merely by being read first. A completed note that carries only the legacy path-only marker, with no versioned line for that filename at all, still marks the path consumed: it cannot prove which revision it saved, and re-saving is the more expensive mistake.

### The recorded revision decides, not the layout

`save` recognises an already-saved draft by finding the marker line that names this draft's exact fingerprint, wherever that line sits. A versioned marker for the same filename carrying a *different* fingerprint means the note consumed another revision, and no weaker signal is consulted for it.

A marker names a revision; it does not prove the notes are in that note. `session end` records consumption markers for checkpoints whose bodies it never copies, so treating its marker as "already saved" would retire a draft on an explicit Save while the learner's writing existed nowhere — a silent loss, where the old inference produced a duplicate. Reuse therefore requires both: the exact revision marker *and* the notes themselves in the note. An `session end` marker fails the second condition and Save writes a new session, which is the duplicate INV-49 says it prefers.

Only the writer's own leading `# Session: <id>` envelope line is removed before that check — one line, matched by position — so a learner-authored line that happens to be identical (a heading copied out of a session note into the draft) stays part of the notes and cannot turn an unchanged retry into a duplicate.

Matching the line rather than its position is what lets one rule cover both writers — `save` appends its marker as a trailing line, `session end` writes it among its summary lines — and both edits a learner makes to a note afterwards. A position-based parse of the trailing form read an edited note (a blank line inserted before the marker) as a *different* snapshot, skipped the marker-line check, and let a later Save write a duplicate session.

Legacy completed notes carry no versioned marker, so their identity has to be proven from what they do record. Two shapes qualified before this change and both still do: the same `# Draft Session: <id>` heading with a byte-identical body, or — for hand-edited drafts that carry no heading — a byte-identical body with a note written after the draft. Either way the start time must agree too, unless this run derived it from "now" (a clamp, or a draft whose `started_at` is unusable): a derived instant is not stable across runs, so those keep the ±60 s window as their evidence. The start clause exists because a body-only match cannot see a metadata refresh — a draft whose `started_at` moved keeps its body byte-equal, so matching on bytes alone retired the refresh and stored the old start time.

Only the generated `# Session: <session_id>` envelope is peeled off before the legacy body comparisons — and only that exact envelope, so a user-authored `# Session:` or `# Draft Session:` heading inside the draft remains part of the compared body and can never make a different draft look saved. The versioned marker scan runs on the raw body, so an edit above the heading does not blind it.

Empty drafts keep the old conservative rule: an empty body cannot identify a note, so it is never treated as already saved. The worst case stays a duplicate session, never a lost draft.

### Only a confirmed session proves consumption

`getConsumedDraftPaths` accepts a completed note as evidence only when it is a *confirmed* session — supported `palee_schema`, non-draft `session_id` — which is the same eligibility rule recovery and the derived views apply. A note this build does not claim as canonical history cannot be the reason a draft is treated as consumed, nor the reason a draft-only `session end` reports "no active session".

The helper keeps its path-only overload. It is part of the published storage surface (`src/storage/index.ts` re-exported from `src/index.ts`), so narrowing it to records alone would break TypeScript consumers of a released API and send JavaScript callers into `path.basename(undefined)`. A path-only caller has no revision to compare, so any marker naming that file counts as consumed, exactly as before.

### Recovery refuses to start on top of a draft it could not retire

A `discard` or `save` whose unlink was skipped leaves the draft on disk. `recoverDraft` now returns `true`/`false` rather than `void`, and an unresolved draft keeps the interactive run at exit `2`, naming the reason — a held lock, a draft changed during save, or stdin closed — instead of starting a session as though the choice had been applied. The three reasons are tracked separately because they call for different user action.

`session end` takes the other half of the same decision. A draft its cleanup skipped is reported as retained and left in place, and the reason travels with it — held lock, changed bytes, unverifiable, or no longer a checkpoint of the topic — so the notice never asserts a cause the cleanup did not observe. The session itself is recorded, so this is a notice and never a change to the exit code. Reporting it matters because the alternative — silence — reads as "the cleanup succeeded" while a checkpoint the session has just recorded as consumed is still on disk. `session end` performs no interactive recovery, so the refusal path above does not apply to it.

### The Tier-1 scan and the consumed-marker agree

Because a lock-skipped cleanup leaves a consumed checkpoint on disk past its own marker, `session end` excluded *all* consumed drafts from its Tier-1 timestamp scan and refused whenever any existed, which made a retained checkpoint unfinishable. The scan now excludes only the drafts a completed note consumed, and the "already ended" refusal fires only when every scanned draft is consumed *and* no active session names this topic. A retained consumed checkpoint alongside a newer unconsumed one is a real, endable session: it is consumed into its own note.

## Consequences

### Positive

- The destructive half of the race is gone: `session end` cannot delete a checkpoint it never consumed, and the unlink cannot land in the middle of another writer's rename.
- An explicit "Save as session" can no longer delete the only copy of a learner's notes: a consumption marker written by `session end` is not accepted as proof the notes were stored.
- An interrupted cleanup is visible. `session start` exits `2` naming the draft and the reason; `session end` prints a `⚠` line naming the draft and why it was kept — lock, changed bytes, unverifiable, or no longer a checkpoint — and keeps exit `0`.
- The marker is auditable in the vault. A reader of a session note can see exactly which draft revisions that session consumed.

### Negative / Tradeoffs

- **Session note bodies now carry a hash line.** That is a user-visible change to a canonical artifact, and a hand-edited marker can only be *more* conservative (an exact versioned revision, or a heading-and-body match for legacy notes, is still required before a save is considered done), never less.
- **A held lock now costs a bounded wait per draft.** A live lock answers `ECONFLICT` immediately, and the Windows transient-handle retries cap at five attempts with 50→300 ms backoff, so the worst case per draft is under two seconds — paid synchronously, on the thread, with no progress output. The alternative (blocking until release) was rejected below.
- **`getConsumedDraftPaths` scans every completed session note on each call**, from the `session end` path that uses it. That is one pass over a directory whose size is bounded by the learner's own history.

### Accepted duplicate outcomes

A retry writes a **new** session — rather than reusing one — in exactly these cases. Each is deliberate: the alternative is retiring a draft whose current contents are not stored anywhere, and a duplicate is recoverable where a lost draft is not.

| Situation | Why reuse is refused |
|---|---|
| The note records a *different revision* of this draft | The checkpoint on disk is newer than what the note saved; it must be stored. |
| The note records the matching revision but does **not** carry the notes (an `session end` marker) | The marker proves which revision was consumed, not that its body was copied; reusing it would delete the learner's writing. |
| A legacy note, and the draft's body differs from the note's | A legacy note carries no revision marker, so body equality *is* its identity proof; without it nothing establishes that this note saved this draft. |
| A legacy note, and the draft's `started_at` differs from the instant the note recorded | The draft was refreshed after the save; reusing the note would keep the old start time. |
| A legacy note, and the start was derived from "now" (clamped, or an unusable `started_at`) while the note is **not strictly newer** than the draft's last write — equal timestamps included — or either mtime is unreadable | There is no identity proof left: the instant is not stable across runs, and equal or missing timestamps establish nothing about which write came last, so write order cannot vouch for the match. |

Every other retry reuses its note. Legacy notes are transitional: a versioned marker removes all four ambiguities except the second, which is a property of `session end` rather than of the format.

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
