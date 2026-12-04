/**
 * Atomic File Writer with Optimistic Concurrency Control (OCC)
 *
 * @remarks
 * Implements crash-resilient atomic file overwriting:
 * 1. Asserts the resolved destination lies inside the vault (#264).
 * 2. Acquires target file {@link Lock}.
 * 3. Compares `expectedFingerprint` against disk state (OCC) to detect concurrent modifications.
 * 4. Reclaims this target's own abandoned temporary files, but only those whose owner
 *    process is gone and which are older than the staleness floor (#481).
 * 5. Writes contents to a unique temporary file (`<target>.tmp.<pid>.<entropy>`), restoring
 *    the destination's prior permission mode on the temp fd before rename (#318).
 * 6. Calls `fsyncSync` on the temp fd, flushing the file's data and metadata.
 * 7. Atomically renames temporary file over the destination file.
 * 8. Best-effort `fsyncSync` of the destination's containing directory on POSIX, because there
 *    the rename is not durable until the directory entry is flushed; win32 has no such
 *    primitive exposed and its `fsync` on a directory always raises `EPERM`, so the attempt
 *    is skipped there rather than paid for (#333, WS7-008).
 * 9. Handles Windows filesystem locking (`EPERM`/`EBUSY`) using exponential backoff with jitter.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { computeFingerprint } from './frontmatter';
import { Lock } from './lock';
import { assertContainedInVault, resolveVaultRoot } from './containment';
import { NodeError } from '../types';
import { WINDOWS_RETRY_ATTEMPTS, windowsRetryDelay } from './retry-policy';

/**
 * Minimum age before a stale temporary file of the *current* target is reclaimed.
 *
 * @remarks
 * A write that is still in flight is younger than this, so the floor spares a live
 * writer on another host that shares this vault over a network filesystem — the case
 * the process-table probe below cannot see. Raise it to widen that margin.
 */
const STALE_TEMP_MIN_AGE_MS = 30_000;

/**
 * Matches exactly the spelling {@link atomicWrite} gives its temporary file:
 * `<target>.tmp.<pid>.<8+ hex>`, anchored at end-of-name.
 *
 * @remarks
 * The anchor is load-bearing. A prefix test alone would also match
 * `note.md.tmp.1234.abcd1234.md`, which `walkVault` counts as a real note, so the
 * match is anchored and an unreproducible older spelling is simply left alone: this
 * primitive deletes only what it can prove it wrote.
 */
const TEMP_FILE_PATTERN = /^\.tmp\.(\d+)\.([0-9a-fA-F]{8,})$/;

/**
 * Probes whether a process id exists in this host's process table.
 *
 * @param pid - Process id read from a temporary file's name
 * @returns `true` when the process exists or belongs to another user
 *
 * @remarks
 * `kill(pid, 0)` sends no signal; it only reports reachability. `EPERM` means the
 * process exists but is not ours, which counts as alive — the probe fails safe, and
 * a recycled pid can only ever spare a stray, never condemn a live write.
 */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: unknown) {
    return (e as NodeError).code === 'EPERM';
  }
}

/**
 * Reclaims temporary files this target left behind in an earlier crashed run.
 *
 * @param resolvedTarget - Canonical destination, already inside the vault
 * @param selfTempPath - This call's own temp path, never a candidate
 *
 * @remarks
 * A process killed by a signal between the temp write and the rename leaves
 * `<target>.tmp.<pid>.<entropy>` in the note's own directory: `atomicWrite` unlinks
 * only from the `catch` of a *handled* error, and a signal reaches neither that nor
 * any `finally` (#481). The residue ends in neither `.md` nor a lock name, so no
 * enumerator ever sees it and nothing ever removes it — it surfaces in Obsidian's
 * file picker and in every vault git diff.
 *
 * Runs inside the lock and after the OCC check, so a write that aborts on conflict
 * mutates nothing, and holding the lock means no cooperating local writer can have a
 * temp here. Deletion still requires both guards — the owner pid is gone *and* the
 * file is older than {@link STALE_TEMP_MIN_AGE_MS} — because the lock proves nothing
 * about a second host on a shared vault.
 *
 * Best-effort: a directory it cannot read, or a file another process still holds
 * open, is skipped rather than raised. This primitive does not turn litter into a
 * failed write.
 */
function reapStaleTempsForTarget(resolvedTarget: string, selfTempPath: string): void {
  const directory = path.dirname(resolvedTarget);
  const prefix = path.basename(resolvedTarget);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }

  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith(prefix)) continue;

    const match = TEMP_FILE_PATTERN.exec(entry.name.slice(prefix.length));
    if (match === null) continue;

    const stalePath = path.join(directory, entry.name);
    if (stalePath === selfTempPath) continue;

    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;

    let ageMs: number;
    try {
      // `lstatSync`, not `statSync`: a link swapped in for the stray must not
      // resolve out of the directory this call is allowed to touch.
      ageMs = now - fs.lstatSync(stalePath).mtimeMs;
    } catch {
      continue;
    }
    if (ageMs <= STALE_TEMP_MIN_AGE_MS) continue;
    if (isPidAlive(pid)) continue;

    try {
      fs.unlinkSync(stalePath);
    } catch {
      // A writer on another host, or an antivirus holding the handle: leaving the
      // stray is always safer than raising over it.
    }
  }
}
/**
 * Asynchronously pauses execution before the next write attempt.
 *
 * @param ms - Milliseconds to wait; callers pass {@link windowsRetryDelay}'s
 * already-jittered, already-capped value
 * @returns Promise that resolves after the pause
 *
 * @example
 * ```typescript
 * await sleep(windowsRetryDelay(attempt));
 * ```
 */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

/**
 * Checks whether a given error represents an OCC version conflict or a lock acquisition contention.
 *
 * @param e - Error object or unknown caught value
 * @returns `true` if the error indicates a concurrency conflict (`ECONFLICT`), otherwise `false`
 *
 * @remarks
 * Evaluates both the `code` property (`ECONFLICT`) and message prefix strings (`OCC conflict:` or `Lock conflict:`).
 *
 * @example
 * ```typescript
 * try {
 *   await atomicWrite(vault, path, content, oldFingerprint);
 * } catch (err) {
 *   if (isConflictError(err)) {
 *     console.warn('File was concurrently modified, reloading...');
 *   }
 * }
 * ```
 */
export function isConflictError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const err = e as { code?: string; message?: string };
  if (err.code === 'ECONFLICT') return true;
  if (typeof err.message === 'string') {
    return err.message.startsWith('OCC conflict:') || err.message.startsWith('Lock conflict:');
  }
  return false;
}

/**
 * The expectation a caller states about its destination, alongside the fingerprint.
 *
 * @remarks
 * Both fields exist because "I have no fingerprint" and "the file did not exist when I
 * read it" are different claims, and `expectedFingerprint = null` used to mean the
 * second one (#327). It silently disabled the whole OCC block — including the existence
 * check — so the second of two concurrent creators of `.palee/hot.md` or
 * `.palee/index.md` overwrote the first's brand-new file and nobody could tell.
 * Non-existence is now a statement the guard re-tests instead of an absence of one.
 *
 * @example
 * ```typescript
 * // first creation: fails with ECONFLICT if someone else created the file first
 * await atomicWrite(vault, target, content, null, { expectExists: false });
 * // overwrite: the fingerprint of the content that was read is mandatory
 * await atomicWrite(vault, target, content, fingerprint, { expectExists: true });
 * ```
 */
export interface AtomicWriteOptions {
  /**
   * `false` asserts the destination was absent when the caller looked, and the write
   * must therefore still find it absent; `true` asserts it was there, which makes
   * `expectedFingerprint` mandatory (#334). Omitted makes no claim and keeps the
   * pre-#327 behaviour: a fingerprint is verified when given, nothing otherwise.
   */
  expectExists?: boolean;
}

/**
 * Builds the retryable conflict error every guard in {@link atomicWrite} throws.
 *
 * @param message - Conflict message, prefixed with `OCC conflict:` so
 * {@link isConflictError} recognises it by text as well as by `code`
 * @returns The error to throw, carrying `code = 'ECONFLICT'`
 */
function occConflict(message: string): NodeError {
  const err = new Error(`OCC conflict: ${message}`) as NodeError;
  err.code = 'ECONFLICT';
  return err;
}

/**
 * Whether a directory entry of any kind sits at `target`.
 *
 * @param target - Resolved path to probe
 * @returns `true` for a file, a link (resolvable or not), or any other entry
 * @throws The original error when the probe fails for any reason other than absence
 *
 * @remarks
 * #565 P1-08 review: the existence claims in {@link atomicWrite} were probed with
 * `existsSync`, which follows the link and reports `false` for a *dangling* one. A
 * symlink planted between the caller's inspection and its write therefore looked
 * absent to every claim, and the rename replaced the link instead of reporting
 * the conflict — the #264 check-then-use seam, one level below the roadmap
 * writer that first made it reachable.
 *
 * `lstatSync` answers about the entry itself, which is what "was there a file at
 * this path" actually means here. Only `ENOENT` is absence; anything else is a
 * failure to find out, and guessing "absent" would hand the write the answer it
 * wanted.
 */
function entryExists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch (e: unknown) {
    if ((e as NodeError).code === 'ENOENT') return false;
    throw e;
  }
}

/**
 * Re-tests the caller's read of `target`: the destination must still exist and
 * still carry `expectedFingerprint`.
 *
 * @param target - Resolved destination, already certified inside the vault
 * @param expectedFingerprint - Fingerprint the caller read (or was handed) before the lock
 * @param wording - How the conflict names each failure: `absent` when the
 * destination is gone, `modified` when its content changed
 *
 * @remarks
 * The pre-write check and the post-write re-check (#479) ask the same question
 * about the same file at two moments, so they share this one probe → read →
 * compare path and differ only in the sentence. `ENOENT` from either step is a
 * conflict rather than a propagated `fs` error: the destination held the
 * caller's bytes when it was read, so its disappearance is a lost update, not a
 * missing-file bug in the caller.
 *
 * The probe and the read are both kept because they answer different questions.
 * {@link entryExists} asks about the entry itself — `lstatSync`, so a dangling
 * symlink planted between the caller's read and this check still counts as
 * present rather than as absence — and the read is what produces the bytes to
 * hash. A destination deleted between the two is caught by the read's own
 * `ENOENT`.
 */
function assertUnchangedOnDisk(
  target: string,
  expectedFingerprint: string,
  wording: { absent: string; modified: string }
): void {
  if (!entryExists(target)) {
    throw occConflict(`${target} ${wording.absent}`);
  }
  let content: string;
  try {
    content = fs.readFileSync(target, 'utf8');
  } catch (e: unknown) {
    const readErr = e as NodeError;
    if (readErr.code === 'ENOENT') {
      throw occConflict(`${target} ${wording.absent}`);
    }
    throw readErr;
  }
  if (computeFingerprint(content) !== expectedFingerprint) {
    throw occConflict(`${target} ${wording.modified}`);
  }
}

/**
 * Atomically writes content to a target file within a vault with OCC verification and lock synchronization.
 *
 * @param vaultPath - Absolute path to the Obsidian vault root
 * @param targetPath - Path of the destination file. Absolute, as every in-repo
 * caller passes it; a relative path is resolved against `vaultPath` — the same
 * resolution the containment guard applies — and the resolved path is what gets
 * written, so the guard can never certify a file other than the one written
 * @param newContent - Complete text content to persist
 * @param expectedFingerprint - Optional expected SHA-256 fingerprint; if provided, ensures the file has not changed since last read
 * @param options - The caller's expectation about the destination's existence, stated
 * when it read the destination before taking the lock (`expectExists: false` is what a
 * first creation passes, so a file that appeared meanwhile is a conflict rather than a
 * silent overwrite — #327)
 * @returns Promise that resolves once data is fsync-flushed, renamed, and the containing
 * directory is fsynced on a best-effort basis (the directory flush is skipped where the
 * platform refuses it)
 * @throws {NodeError} If the destination resolves outside the vault (`ECONTAINMENT`, a
 * security refusal — never an `ECONFLICT`, because no retry makes an escaping path safe)
 * @throws {NodeError} If an OCC fingerprint mismatch is detected (`ECONFLICT`) or lock cannot be acquired
 * @throws {NodeError} If a stated expectation is violated — the destination exists on a
 * first-creation write, or an overwrite declares `expectExists: true` with no fingerprint
 * to attribute it with (both `ECONFLICT`, both retryable by re-reading)
 *
 * @remarks
 * Implements crash-resilient atomic file overwriting:
 * 1. Asserts the resolved destination is still inside the vault (#264) and adopts that resolved path.
 * 2. Acquires target file {@link Lock}.
 * 3. Compares `expectedFingerprint` against disk state (OCC) to detect concurrent modifications.
 * 4. Writes contents to a unique temporary file (`<target>.tmp.<pid>.<entropy>`), restoring
 *    the destination's prior permission mode on the temp fd before rename (#318).
 * 5. Calls `fsyncSync` on the temp fd, flushing the file's data and metadata.
 * 6. Atomically renames temporary file over the destination file.
 * 7. Best-effort `fsyncSync` of the destination's containing directory on POSIX, because there
 *    the rename is not durable until the directory entry is flushed; win32 raises `EPERM` on a
 *    directory handle every time, so the attempt is platform-gated off rather than swallowed
 *    (#333, WS7-008).
 * 8. Handles Windows filesystem locking (`EPERM`/`EBUSY`) using exponential backoff with jitter.
 *
 * Two of those steps exist because the rename swaps the destination inode and the
 * directory entry:
 * - `openSync(tempPath, 'w')` creates the temp file with the umask default, so without
 *   a prior `statSync` of the destination and `fchmodSync` on the temp fd, rewriting a
 *   deliberately 0600 file would silently widen it to world-readable (#318). A missing
 *   destination keeps the default mode; this primitive never tightens. The config
 *   writer (`src/cli/config.ts`) has its own `openSync(tempPath, 'wx', 0o600)` path and
 *   does not go through here, so that pin is untouched. On win32 POSIX mode bits are
 *   decorative (NTFS resolves access via the directory ACL) — the preservation is
 *   correct where the bits mean something and harmless where they do not.
 * - fsyncing the file fd does not make the *rename* durable: on POSIX the new directory
 *   entry lives in the directory's own metadata, so a crash right after a "successful"
 *   write could roll the file back. The post-rename directory fsync closes that gap on
 *   platforms that allow it; where they do not, the write still succeeds exactly as
 *   before (#333).
 *
 * The containment assertion guards the destination rather than trusting the
 * spelling: until #264 only the *final* path component was ever questioned, so a
 * junction planted higher up — `vault\.palee\sessions` pointing outside the vault
 * — redirected the whole write, and `.palee` is invisible to `walkVault` so
 * `validate` never noticed. It belongs here, in the one primitive every vault
 * write goes through, so the roadmap / adopt / migrate / review / session paths
 * inherit it instead of each re-implementing it badly.
 *
 * It is the write path's last line, not its only one: the `.palee` tree is asserted
 * where it is created (`getPaleeDir`/`getSessionsDir` in `src/storage/palee-dirs.ts`,
 * `getLockDir` in `src/storage/lock.ts`), because a refusal raised only at the note
 * would still have let `mkdirSync` make a directory outside the vault on the way
 * there. Every site runs the same `assertContainedInVault` → `isWithinVault`
 * predicate, so notes, directories and locks share one refusal surface —
 * `ECONTAINMENT` and exit 3 — instead of three that can disagree.
 *
 * The assertion is re-run on every attempt immediately before the temp file is
 * opened and the destination renamed. Between the first certification and the
 * write sit the `await`s — `lock.acquire()` and its retry sleeps, then the OCC read
 * — and a component of the certified path replaced with a link to outside the
 * vault during that window still spells an in-vault destination to every string
 * this function holds. Re-asserting narrows the exposure from the whole of that
 * window to the syscall that follows it; the last gap is not closable from JS,
 * because Node exposes no relative, no-follow open of an ancestor.
 *
 * @example
 * ```typescript
 * await atomicWrite(
 *   '/vault',
 *   '/vault/notes/topic.md',
 *   '---\npalee_id: t1\n---\n# Topic',
 *   initialFingerprint
 * );
 * ```
 */
async function atomicWrite(
  vaultPath: string,
  targetPath: string,
  newContent: string,
  expectedFingerprint: string | null = null,
  options: AtomicWriteOptions = {}
): Promise<void> {
  // Containment first, before anything is written — including before the `Lock`
  // is constructed: `getLockDir` creates `.palee/locks` the moment it runs, so a
  // refusal raised after acquisition would still have left lock metadata behind
  // for a destination it had just rejected.
  //
  // The canonical path it returns is then used for *every* filesystem operation
  // below (#264 residual). The guard resolves a relative destination against the
  // vault root; `targetPath` passed verbatim to `fs` reaches the filesystem
  // relative to the process cwd, so certifying one spelling and writing another
  // could put bytes somewhere the guard never looked. Resolving once keeps the
  // certified path and the written path identical by construction — which is also
  // what makes the guard's own answer meaningful — and it leaves every absolute
  // caller (all of them today) writing the same file it always wrote.
  //
  // "Resolved", not "reached": a destination whose *final* component is a link is
  // written through the link, because the OCC read below follows it too. Renaming
  // onto the spelled path instead would replace the link with a new regular file,
  // splitting one note across two names — and the fingerprint the caller verified
  // would belong to the file the write then ignored. A link that resolves *out* of
  // the vault is refused here, with the link left intact.
  // The guard resolves the vault root on every call, and this function asks it
  // three times: the destination here, the lock tree inside `Lock`, and the
  // destination again immediately before the rename. Four to five
  // `fs.realpathSync` calls on the *same root string* inside one write measured
  // as the single largest per-write cost (#WS7-001), so the root is resolved
  // once here and handed to each assertion. Every assertion still canonicalises
  // its own destination and still compares it against this root with the one
  // `isWithinVault` predicate — the memo removes repeated work, not a check.
  const resolvedVault = resolveVaultRoot(vaultPath);
  const resolvedTarget = assertContainedInVault(vaultPath, targetPath, resolvedVault);

  // The lock needs the same two paths this function has just certified; handing
  // them over stops `getLockDir` from resolving a root it was already given and
  // a target that is canonical by construction.
  const lock = new Lock(vaultPath, resolvedTarget, {
    vaultRoot: resolvedVault,
    target: resolvedTarget,
  });

  let lockAcquired = false;
  try {
    await lock.acquire();
    lockAcquired = true;

    // OCC: re-test what the caller saw, from inside the lock.
    //
    // #327 — a caller that read the destination as absent passes
    // `{ expectExists: false }` rather than a null fingerprint, so its claim is checked
    // instead of silently disabling this whole block. Absence was the one case the lock
    // could not cover: `createLock` serialises the two writers, so the loser reaches here
    // *after* the winner's rename, and the file it expected to create already holds
    // someone else's bytes. Failing now is what turns that lost update into a retryable
    // conflict. An uncontested first creation still succeeds — nothing raced it.
    if (options.expectExists === false) {
      // `existsSync` is the cheap fast path; `entryExists` is the strict lstat
      // check that also catches a dangling symlink (a directory entry that
      // exists even though the path it names does not).
      if (fs.existsSync(resolvedTarget) || entryExists(resolvedTarget)) {
        throw occConflict(`${resolvedTarget} was created by another process`);
      }

      // A caller that expected absence cannot also hold a fingerprint of it, and one
      // that expected an overwrite cannot be relying on nothing to attribute it with
      // (#334): either combination is a caller bug, and refusing it keeps a guard from
      // degrading back into the silent overwrite the stale-lock rollback used to be.
      if (expectedFingerprint !== null) {
        throw occConflict(`${resolvedTarget} cannot both be absent and carry a fingerprint`);
      }
    } else if (options.expectExists === true && expectedFingerprint === null) {
      throw occConflict(`${resolvedTarget} exists and this overwrite carries no expectedFingerprint`);
    } else if (expectedFingerprint !== null) {
      assertUnchangedOnDisk(resolvedTarget, expectedFingerprint, {
        absent: 'does not exist (was deleted or missing)',
        modified: 'was modified by another process',
      });
    }

    const tempPath = `${resolvedTarget}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;

    // Strays from earlier runs that were killed mid-write are reclaimed here, once
    // the lock is held and the OCC check above has passed (#481). Both matter for
    // ordering: before the lock a sweep would unlink a concurrent writer's in-flight
    // temp, and before the OCC check a write that went on to refuse would still have
    // mutated the directory.
    reapStaleTempsForTarget(resolvedTarget, tempPath);

    for (let attempt = 1; attempt <= WINDOWS_RETRY_ATTEMPTS; attempt++) {
      try {
        // The bound is re-asserted as the last step before the filesystem is
        // touched, on every attempt. The certification above describes the vault as
        // it was *then*; everything between that and this line is `await`s — the
        // whole of `lock.acquire()`, its retry loop if the target is busy, then the
        // OCC read. A component of `resolvedTarget` replaced with a link during that
        // window still spells an in-vault destination, and `openSync`/`renameSync`
        // happily follow it out. Re-checking here costs two `realpathSync` calls and
        // replaces a window that spans a retry loop with one that spans a syscall:
        // the gap before `openSync` is not closable from JS, because no
        // `openat`-style relative, no-follow open is exposed (#264 review).
        //
        // The re-check also has to *bind*, not merely pass. A final-component
        // symlink installed since the first certification resolves to a different
        // in-vault note: the assertion accepts it, while `renameSync` on the path
        // spelled above replaces the link itself — and the OCC read just performed
        // followed that link. Read and write would then address two different
        // files, which is the split the resolve-once design exists to prevent, so a
        // destination that moved is a retryable conflict: the next call re-resolves,
        // locks the path it now resolves to, and re-reads that file's fingerprint.
        // The bound is re-asserted as the last step before the filesystem is
        // touched, on every attempt, against the root resolved at entry: the
        // destination is canonicalised afresh, so a component swapped for a link
        // during the window is still seen, while the root — which no part of this
        // operation can change — is not resolved again.
        if (assertContainedInVault(vaultPath, resolvedTarget, fs.realpathSync(vaultPath)) !== resolvedTarget) {
          throw occConflict(`${resolvedTarget} resolves elsewhere after the lock was taken`);
        }

        // #479: re-check that the lock is still ours between the OCC read and
        // the rename. A stale-takeover heartbeat sets lockLost if another
        // process reclaimed the target's lock dir while this holder was
        // descheduled; renaming over a legitimate takeover's bytes would be a
        // lost update the OCC fingerprint cannot see (the takeover wrote
        // different content, so the fingerprint match is meaningless). Abort
        // with ECONFLICT so the caller retries on fresh state.
        if (lock.lockLost) {
          throw occConflict(`${resolvedTarget} lock was taken over mid-write`);
        }
        let fd: number | null = null;
        // Permission mode of the destination that is about to be replaced (#318).
        // Captured before the temp file is opened because `renameSync` swaps the
        // inode: the temp file's umask default would otherwise become the
        // destination's mode on every rewrite. `null` means no destination yet —
        // a brand-new file keeps the default mode (this primitive preserves, it
        // never tightens; tightening is `saveConfig`'s own job in `src/cli/config.ts`).
        let priorMode: number | null = null;
        try {
          try {
            priorMode = fs.statSync(resolvedTarget).mode & 0o777;
          } catch (e: unknown) {
            const statErr = e as NodeError;
            if (statErr.code !== 'ENOENT') throw statErr;
          }
          fd = fs.openSync(tempPath, 'w');
          fs.writeSync(fd, newContent);
          if (priorMode !== null) {
            // Before the fsync so the flushed metadata already carries the mode;
            // no-op on win32, where NTFS ignores these bits.
            fs.fchmodSync(fd, priorMode);
          }
          fs.fsyncSync(fd);
        } finally {
          if (fd !== null) {
            try { fs.closeSync(fd); } catch {}
          }
        }

        // #479 follow-up: re-verify the target's existence and content haven't
        // changed during the synchronous write/fsync above. The heartbeat cannot
        // fire during synchronous syscalls, so lockLost may still be false even
        // if another process touched the destination. A final check before the
        // rename catches the synchronous takeover window: if the target's
        // existence state or content changed since the OCC read, the rename
        // would be a lost update over the takeover's bytes.
        if (options.expectExists === false && entryExists(resolvedTarget)) {
          throw occConflict(`${resolvedTarget} was created by a concurrent write during the write`);
        }
        if (expectedFingerprint !== null) {
          assertUnchangedOnDisk(resolvedTarget, expectedFingerprint, {
            absent: 'was deleted by a concurrent write during the write',
            modified: 'was modified by a concurrent takeover during the write',
          });
        }

        fs.renameSync(tempPath, resolvedTarget);

        // Durability of the rename itself (#333): on POSIX the directory entry is
        // only on physical storage once the containing directory is fsynced, even
        // though the data fd above was. Best-effort on POSIX — a filesystem that
        // refuses to open a directory or fsync the handle is no worse off than
        // before the flush existed, and the write still succeeds.
        //
        // win32 never even attempts it (WS7-008): opening a directory there can
        // succeed, but `fsyncSync` on the handle raises `EPERM` on every write, so
        // the open + failing fsync + close were three syscalls that could never
        // do anything. The durability guarantee this implements is POSIX-only
        // either way — NTFS has no directory-entry flush primitive exposed here —
        // so the platform gate states that instead of paying for the failure.
        // Same shape and idiom as `saveConfig` in `src/cli/config.ts`.
        if (process.platform !== 'win32') {
          try {
            const dirFd = fs.openSync(path.dirname(resolvedTarget), 'r');
            try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
          } catch {}
        }

        break;
      } catch (e: unknown) {
        const err = e as NodeError;

        // Windows EPERM/EBUSY - retry with exponential backoff
        if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EBUSY')) {
          if (attempt < WINDOWS_RETRY_ATTEMPTS) {
            await sleep(windowsRetryDelay(attempt));
            continue;
          }
        }

        // Other errors or max retries reached - cleanup and throw
        try { fs.unlinkSync(tempPath); } catch { /* ignore cleanup errors */ }
        throw err;
      }
    }

  } finally {
    if (lockAcquired) {
      lock.release();
    }
  }
}

export { atomicWrite };

