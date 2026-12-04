# ADR-0039: A Persistent Lock Handle Is a Conflict, Not an Unexpected Error

## Status

Accepted

## Context

INV-09 promises that five transient Windows lock failures are retried and that a
persistent lock returns exit code `4`. The retry budget existed, but its exhausted
branch rethrew the raw `EPERM`/`EBUSY`, which `exitCodeFor` classifies as exit `5`.
ADR-0036 named the gap and deliberately left it alone: changing the escape hatch's
error class while fixing the `ENOTEMPTY` spin would have bundled two contracts into
one change, and one test pinned `code === 'EPERM'` on purpose.

The overnight audit (WS4-001) re-probed the gap at the CLI boundary: a held lock
directory produced exit `5`, not `4`. The same audit found the containment guards
returning plain `Error` (exit `5`) where `ECONTAINMENT` (exit `3`) was intended, so
the escape-hatch classes were diverging at exactly the layer that is supposed to
make them predictable.

## Decision

When the transient-handle retry budget is exhausted, `createLock` throws
`lockConflict(...)` instead of rethrowing the raw filesystem error. The error
carries `code = 'ECONFLICT'`, the standard `Lock conflict:` prefix, and the original
`EPERM`/`EBUSY` code in its message for diagnosis. `exitCodeFor` therefore maps it
to `4`.

Containment refusals are built by one `containmentError` constructor in
`src/storage/containment.ts`, and the session unlink guard uses the same
`assertWithinDirectory` leaf as `atomicWrite`. Every containment refusal now exits
`3`, and `ensureVaultDirectory` no longer carries a second lexical check that threw
a plain `Error`.

## Consequences

**Positive**

- INV-09 is true at the CLI boundary: a persistent lock is a retryable conflict
  (exit `4`), not an unexpected crash (exit `5`).
- One error class per condition across storage, and one containment constructor.
- The storage test now pins `ECONFLICT` after the retry budget, so a refactor that
  reverts to the raw error reddens.

**Negative / Tradeoffs**

- On Windows, a persistent `EPERM`/`EBUSY` (an AV/indexer/other process holding the
  lock directory) is reported as exit `4` after the retry budget. On POSIX,
  `isTransientHandleCode` is false, so `createLock` rethrows the original `EPERM`
  immediately and it remains exit `5`; a read-only mount or ownership failure
  therefore keeps its real error code.
- Windows scripts that treated exit `5` from this one path as a crash must treat
  `4` as retryable. That is the behaviour INV-09 already promised.

## Alternatives Considered

- **Keep exit `5` and amend INV-09.** Rejected: the storage layer already reports
  every other contention as `4`, and a caller cannot distinguish a held lock from
  a genuine crash. The invariant is the contract; the code was the defect.
- **Map `EPERM` to `ECONFLICT` in `exitCodeFor` globally.** Rejected: `EPERM` is
  also raised by read-only mounts, permission failures and Windows ACLs, where
  retrying is wrong. The conversion belongs at the one place that has just spent
  the retry budget and knows the failure is lock contention.
- **Keep the raw error but set `code = 'ECONFLICT'` on it.** Rejected: it would
  mutate the original error object, lose the `Lock conflict:` prefix that
  `isConflictError` also recognises, and make the message depend on the platform's
  wording.
