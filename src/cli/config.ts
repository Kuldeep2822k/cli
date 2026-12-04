/**
 * Config Command Handler
 * Manages PALEE configuration
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import readline from 'readline';
import { PaleeConfig, NodeError } from '../types';
import { ExitCode, exitCodeFor } from './exit-codes';
import { isJsonOutput, emitError } from './onboarding';
import { getConfigPath } from './config-path';
import { privacyNoticeStamp, privacyNoticeText, shouldShowPrivacyNotice } from './privacy-notice';
import { probeProvider } from './provider-probe';
import { isAffirmativeEnvFlag } from './env-flag';
import { API_KEY_ENV, describeForeignText, isSendable, normalizeProviderEndpoint, resolveProviderSettings } from '../ai';

/**
 * The directories a Windows user's own files live under — the roots a
 * credential-bearing config may safely sit inside. Env-reading is kept here, at
 * the edge, so {@link isConfigDirStorableForKey} stays a pure function the tests
 * can drive with fixture roots.
 */
function profileRoots(): string[] {
  const roots = [process.env.USERPROFILE ?? os.homedir(), process.env.LOCALAPPDATA];
  return roots.filter((r): r is string => Boolean(r));
}

/**
 * Decides whether a key may be stored in `dir` on Windows, where `fs` modes are a
 * no-op and NTFS access is inherited from the directory's ACL. The accurate test
 * is a Win32 security API, which needs a native dependency; this is the
 * dependency-free, no-spawn stand-in: a directory inside the user's own profile
 * roots inherits an owner-only ACL, one outside (a share, a synced folder, a
 * clone on `D:`) may not. Location, not the ACL itself — hence the override.
 *
 * @param dir - The resolved config directory the key would be written into.
 * @param roots - The profile roots to accept, from {@link profileRoots}.
 * @returns `true` when `dir` is one of, or nested within, a root.
 *
 * @remarks
 * Uses `path.win32` so the decision is identical on any OS the test runs on, and
 * `path.win32.relative` so case folds and `C:\\Users\\bob` does not swallow
 * `C:\\Users\\bobby`. Empty roots means the location cannot be verified, so it
 * refuses rather than assuming safety.
 */
function isConfigDirStorableForKey(dir: string, roots: string[]): boolean {
  if (roots.length === 0) return false;
  const resolvedDir = realpathIfExists(dir);
  for (const root of roots) {
    const resolvedRoot = realpathIfExists(root);
    const rel = path.win32.relative(resolvedRoot, resolvedDir);
    if (rel === '') return true;
    if (!rel.startsWith('..') && !path.win32.isAbsolute(rel)) return true;
  }
  return false;
}

/**
 * Decides whether the Windows profile-location refusal is overridden.
 *
 * @param value - The raw `PALEE_ALLOW_INSECURE_CONFIG_DIR` value.
 * @returns `true` only for `1` and `true` (trimmed, case-insensitive).
 *
 * @remarks
 * Truthiness used to be the whole test, so `=0` and `=false` — the conventional
 * false spellings — disarmed the guard and stored the key outside the profile.
 * Only `1` and `true` opt in; every other value, including an empty one, keeps
 * the refusal active.
 */
function isInsecureConfigDirAllowed(value: string | undefined): boolean {
  return isAffirmativeEnvFlag(value, { trim: true });
}

/**
 * Canonicalizes a path for the containment check: collapses 8.3 short names
 * (`RUNNER~1` → `runneradmin`) and symlinks. Only `fs.realpathSync.native`
 * (GetFinalPathNameByHandle) does this — the JS `fs.realpathSync` preserves the
 * input's short-name spelling, which would make the dir and the profile root fail
 * to match even when one genuinely contains the other.
 *
 * The config dir usually does not exist yet (`saveConfig` creates it on first
 * write), so we canonicalize the nearest existing ancestor and rejoin the
 * not-yet-created tail; a path with no existing ancestor falls back to a lexical
 * resolve so the check still has an absolute path to compare.
 */
function realpathIfExists(p: string): string {
  const resolved = path.win32.resolve(p);
  let existing = resolved;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(existing);
      return tail.length ? path.win32.join(real, ...tail) : real;
    } catch {
      const parent = path.win32.dirname(existing);
      if (parent === existing) return resolved;
      tail.unshift(path.win32.basename(existing));
      existing = parent;
    }
  }
}

/**
 * Loads and parses the stored PALEE configuration from disk.
 *
 * @returns The parsed PaleeConfig object, or an empty object if no config file exists or content is malformed.
 *
 * @remarks
 * Returns empty defaults on `ENOENT` or invalid JSON syntax without throwing unhandled exceptions.
 *
 * @example
 * ```typescript
 * const config = loadConfig();
 * console.log(config.vaultPath);
 * ```
 */
function loadConfig(): PaleeConfig {
  const configPath = getConfigPath();
  try {
    const data = fs.readFileSync(configPath, 'utf8');
    if (!data.trim()) {
      return {};
    }
    const parsed = JSON.parse(data);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.error(`Warning: Invalid configuration format at ${configPath}. Falling back to default configuration.`);
      return {};
    }
    // Captured to locals first: `typeof` narrowing does not apply through a
    // type assertion, so narrowing the property access directly would leave
    // `string | undefined` and trip `exactOptionalPropertyTypes`.
    const parsedConfig = parsed as PaleeConfig;
    const vaultPath = parsedConfig.vaultPath;
    const aiProvider = parsedConfig.aiProvider;
    const model = parsedConfig.model;
    const baseUrl = parsedConfig.baseUrl;
    const apiKey = parsedConfig.apiKey;
    const aiPrivacyNoticeSeen = parsedConfig.aiPrivacyNoticeSeen;
    const aiPrivacyNoticeOrigin = parsedConfig.aiPrivacyNoticeOrigin;
    const validConfig: PaleeConfig = {};
    if (typeof vaultPath === 'string') validConfig.vaultPath = vaultPath;
    if (typeof aiProvider === 'string') validConfig.aiProvider = aiProvider;
    if (typeof model === 'string') validConfig.model = model;
    if (typeof baseUrl === 'string') validConfig.baseUrl = baseUrl;
    if (typeof apiKey === 'string') validConfig.apiKey = apiKey;
    // Without these two, a saved consent stamp is dropped on read and then erased by
    // the next write: the notice would re-prompt forever and the file would silently
    // forget that it had ever been acknowledged.
    if (typeof aiPrivacyNoticeSeen === 'boolean') {
      validConfig.aiPrivacyNoticeSeen = aiPrivacyNoticeSeen;
    }
    if (typeof aiPrivacyNoticeOrigin === 'string') {
      validConfig.aiPrivacyNoticeOrigin = aiPrivacyNoticeOrigin;
    }
    return validConfig;
  } catch (e: unknown) {
    const err = e as NodeError;
    if (err.code === 'ENOENT') {
      return {}; // No config file yet
    }
    if (e instanceof SyntaxError) {
      console.error(`Warning: Corrupted configuration at ${configPath}. Falling back to default configuration.`);
      return {};
    }
    throw err;
  }
}

/**
 * Persists the given PALEE configuration object to disk as JSON atomically.
 *
 * @param config - The updated configuration object to write.
 * @returns Void
 *
 * @remarks
 * Writes configuration to a unique temporary file, fsyncs data, and atomically renames.
 * The file holds a provider credential, so it is created `0600` inside a `0700`
 * directory: the mode is set when the temp file is opened, before a byte of the
 * payload exists, and `renameSync` carries it onto the config path. Windows
 * ignores the mode argument and resolves access through the directory's ACL.
 *
 * The rename makes one write atomic, not a read-modify-write cycle: a caller
 * that loads, mutates and saves must hold the config lock ({@link withConfigLock})
 * across the cycle, or two concurrent commands can each save a snapshot that
 * predates the other's field (#565).
 *
 * @example
 * ```typescript
 * saveConfig({ vaultPath: '/vault', aiProvider: 'gemini' });
 * ```
 */
function saveConfig(config: PaleeConfig): void {
  const configPath = getConfigPath();
  const dir = path.dirname(configPath);

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  // `pid + Date.now()` is not a unique name: two processes that fork from the
  // same parent inside the same millisecond share both, and the second `open(w)`
  // truncates the first one's temp file mid-write. `atomicWrite` already pays for
  // entropy here, so the config writer has no reason to be weaker than the note
  // writer.
  const tempPath = `${configPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const payload = JSON.stringify(config, null, 2);

  let fd: number | null = null;
  let created = false;
  let success = false;
  try {
    // `wx` fails if `tempPath` already exists, so a pre-placed file or symlink at
    // the temp name cannot be followed and written through — the random suffix
    // makes a genuine collision near-impossible, and a collision that does happen
    // is a signal, not something to overwrite.
    fd = fs.openSync(tempPath, 'wx', 0o600);
    created = true;
    // The byte count is the only evidence the payload is complete. A short write
    // that makes progress is completed by the loop; zero progress aborts before
    // fsync/close/rename, so a torn file can never replace a valid config.
    const bytes = Buffer.from(payload, 'utf8');
    let offset = 0;
    while (offset < bytes.length) {
      const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) {
        throw new Error(`config write stalled at byte ${offset} of ${bytes.length}`);
      }
      offset += written;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tempPath, configPath);
    success = true;
    // Durability of the rename itself: without fsyncing the directory the entry
    // can be lost on power loss even though the data fd was synced. Best-effort —
    // a platform that refuses a directory fsync (some Windows configurations) is
    // no worse off than before.
    try {
      const dirFd = fs.openSync(dir, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch {}
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    // Only a temp name this call created is this call's to remove: a `wx`
    // collision belongs to whoever placed the entry and is left untouched.
    if (created && !success) {
      try { fs.unlinkSync(tempPath); } catch {}
    }
  }
}

/**
 * The lock file that serializes a config read-modify-write cycle, created next
 * to `config.json`. Nothing scans the config directory, so the name only has to
 * stay out of `config.json`'s own namespace.
 */
const CONFIG_LOCK_FILENAME = 'config.lock';

/**
 * How long a config lock may sit untouched before it counts as abandoned. The
 * critical section is a read, a one-field mutation and a rename — milliseconds —
 * so anything older is a crashed or killed holder, not a slow one. Far above any
 * legitimate hold and far below {@link CONFIG_LOCK_TIMEOUT_MS}, so a dead holder
 * is always stolen before a waiter gives up.
 */
const CONFIG_LOCK_STALE_MS = 10_000;

/**
 * How long a config command waits for its turn on the lock before failing. Only
 * pathological contention (or a paused holder whose lock keeps being stolen and
 * re-created) can reach this; the error carries `code = 'ECONFLICT'`, so the
 * handler's `exitCodeFor` reports the documented lock-conflict exit (4) rather
 * than the unexpected-exception class.
 */
const CONFIG_LOCK_TIMEOUT_MS = 30_000;

/**
 * How long an exclusive recovery token (`config.lock.recovery`) may sit untouched
 * before counting as abandoned by a crashed process.
 */
const CONFIG_LOCK_RECOVERY_STALE_MS = 5_000;

/** What a lock file carries: who holds it, and the token its release checks. */
interface ConfigLockPayload {
  pid: number;
  /** Random token written once at acquisition; `release` unlinks only on a match. */
  nonce: string;
  acquired_at: string;
}

/** An acquired config lock. `release` is safe to call exactly once. */
interface ConfigLock {
  release(): void;
}

/**
 * A lock entry's contents, keeping a confirmed absence distinct from a read that
 * failed for any other reason. Recovery treats the two differently: a vanished
 * entry is a released lock, while an entry it cannot read is not evidence that
 * the holder is gone.
 */
type LockEntryRead =
  | { status: 'read'; text: string }
  | { status: 'missing' }
  | { status: 'unreadable' };

/**
 * Reads a file only when `p` is a regular file. The lock and token names are
 * predictable and live in a directory another local principal may write, so a
 * FIFO or device placed at one of them would block a plain `readFileSync`
 * forever — including on the conflict path, which must return a timeout error.
 *
 * On POSIX the entry is opened non-blocking and without following a symlink, and
 * the descriptor is verified with `fstat` before a byte is read, so it cannot be
 * swapped for another object between the check and the read. Windows has neither
 * flag; there `lstat` (which also does not follow) gates the read.
 */
function readLockEntry(p: string): LockEntryRead {
  try {
    // Windows has neither `O_NOFOLLOW` nor `O_NONBLOCK`, and NTFS has no FIFOs,
    // but the pathname can still be swapped between a check and a read, so the
    // same shape is used there: refuse a non-regular entry, open it, verify the
    // descriptor, and read from that descriptor rather than from the path.
    if (process.platform === 'win32' && !fs.lstatSync(p).isFile()) return { status: 'unreadable' };
    const flags =
      process.platform === 'win32'
        ? 'r'
        : fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(p, flags);
    try {
      if (!fs.fstatSync(fd).isFile()) return { status: 'unreadable' };
      return { status: 'read', text: fs.readFileSync(fd, 'utf8') };
    } finally {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  } catch (e: unknown) {
    return (e as NodeError).code === 'ENOENT' ? { status: 'missing' } : { status: 'unreadable' };
  }
}

/** The entry's text, or `null` when it could not be read for any reason. */
function readRegularFile(p: string): string | null {
  const entry = readLockEntry(p);
  return entry.status === 'read' ? entry.text : null;
}

/** Parses a lock payload, or `null` when the text is not the shape we write. */
function parseConfigLockPayload(text: string): ConfigLockPayload | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const candidate = parsed as ConfigLockPayload;
    if (typeof candidate.nonce !== 'string') return null;
    return {
      pid: typeof candidate.pid === 'number' && candidate.pid > 0 ? candidate.pid : -1,
      nonce: candidate.nonce,
      acquired_at: typeof candidate.acquired_at === 'string' ? candidate.acquired_at : '',
    };
  } catch {
    return null;
  }
}

/**
 * Reads a lock file's payload with the read outcome preserved, so recovery can
 * tell a released lock (`missing`) from one it simply cannot read (`unreadable`)
 * and from a successful read whose payload is absent or malformed (`read` with a
 * `null` payload).
 */
function readConfigLockPayloadState(
  lockPath: string
): { status: 'read'; payload: ConfigLockPayload | null } | { status: 'missing' } | { status: 'unreadable' } {
  const entry = readLockEntry(lockPath);
  if (entry.status !== 'read') return entry;
  return { status: 'read', payload: parseConfigLockPayload(entry.text) };
}

/**
 * Reads a lock file's payload, or `null` when it is missing, empty, or not the
 * JSON shape an acquisition writes. Callers that must distinguish an unreadable
 * entry from an absent payload use {@link readConfigLockPayloadState}.
 */
function readConfigLockPayload(lockPath: string): ConfigLockPayload | null {
  const read = readConfigLockPayloadState(lockPath);
  return read.status === 'read' ? read.payload : null;
}

/** Whether a directory entry exists at `p`, without following a symlink. */
function entryExistsWithoutFollowing(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Whether the recovery token still carries `nonce`, i.e. this attempt owns it. */
function recoveryTokenIsOwned(recoveryPath: string, nonce: string): boolean {
  return readRegularFile(recoveryPath) === nonce;
}

/**
 * Whether a lock's recorded holder can still publish.
 *
 * A process that is gone cannot write again, so its lock is genuinely abandoned.
 * A live one is never displaced however long it has been quiet — that is what
 * stops a resumed command from publishing a snapshot the reclaimer already
 * superseded, instead of compensating after the fact. A payload with no usable
 * pid counts as abandoned: this writer always records one, so its absence is a
 * torn write from a process that died mid-initialization.
 */
/**
 * Nonces this process currently holds. A lock carrying our own pid counts as
 * live only while its nonce is in here: an entry left behind by a failed
 * acquisition, or by a holder that already released, is abandoned and must stay
 * recoverable — otherwise a crashed initialization of our own pid would block
 * this process until the entry went stale.
 */
const heldLockNonces = new Set<string>();

/**
 * Whether a lock's recorded holder can still publish.
 *
 * A process that is gone cannot write again, so its lock is genuinely abandoned.
 * A live one is never displaced however long it has been quiet — that is what
 * stops a resumed command from publishing a snapshot the reclaimer already
 * superseded, instead of compensating after the fact. A payload with no usable
 * pid counts as abandoned: this writer always records one, so its absence is a
 * torn write from a process that died mid-initialization.
 */
function holderIsGone(pid: number, nonce: string): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  if (pid === process.pid) return !heldLockNonces.has(nonce);
  try {
    process.kill(pid, 0);
    return false;
  } catch (e: unknown) {
    // `ESRCH` means no such process; a permission error means it still exists.
    return (e as NodeError).code === 'ESRCH';
  }
}

/** The documented lock-conflict error: `ECONFLICT`, which `exitCodeFor` maps to exit 4. */
function configLockTimeout(lockPath: string): NodeError {
  const holderPid = readConfigLockPayload(lockPath)?.pid ?? null;
  const holder = holderPid === null || holderPid <= 0 ? '' : ` (held by pid ${holderPid})`;
  const timeoutErr = new Error(
    `timed out waiting for the configuration lock at ${lockPath}${holder}; ` +
      'another palee config command may be stuck — if no other command is running, remove the lock file and re-run'
  ) as NodeError;
  timeoutErr.code = 'ECONFLICT';
  return timeoutErr;
}

/** Resolves after `ms` milliseconds; the acquisition loop's backoff step. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Acquires the config lock, waiting out any other holder.
 *
 * @param timeoutMs - Total time to wait before giving up; defaults to {@link CONFIG_LOCK_TIMEOUT_MS}.
 * @param staleMs - Age at which a foreign lock counts as abandoned; defaults to {@link CONFIG_LOCK_STALE_MS}.
 * @returns The acquired lock; call `release` when the read-modify-write is done.
 * @throws {NodeError} `code: 'ECONFLICT'` when no turn comes within `timeoutMs`,
 * so the documented lock-conflict exit (4) applies instead of exit 5.
 *
 * @remarks
 * The file is created `wx` so exactly one waiter wins, with `0600` in the same
 * `0700` directory `saveConfig` uses — the payload names the holder but is not a
 * secret, so the mode only matches house style. A lock older than `staleMs` is
 * stolen by renaming it aside (quarantined for diagnosis, never blind-deleted,
 * like the vault lock's recovery) and retried immediately; the thief-vs-stale-
 * holder race is narrowed by re-statting right before the rename, in one
 * synchronous step. A holder paused longer than `staleMs` can therefore see its
 * lock taken; its `release` checks the nonce first and leaves the thief's lock
 * alone. With `ms`-scale critical sections a 10s pause is the only way to get
 * there, and the interleaving it permits is the same last-writer-wins the lock
 * exists to prevent — survivable, and strictly narrower than the vault lock's
 * 60s/120s stale windows, which back much longer critical sections.
 *
 * Reclaiming a stale lock cannot revoke a write that is already in progress: a
 * holder that resumes after being displaced may still publish the snapshot it
 * loaded, as may a resumed process whose `release` correctly declined to unlink
 * the thief's entry. Recovery narrows that last-writer-wins window; it does not
 * close it. What this lock guarantees is serialization of ordinary contention,
 * not exclusion of a suspended process — the same guarantee the vault lock makes.
 */
/** Preserves an original Error (and its code) while satisfying only-throw-error. */
function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

async function acquireConfigLock(
  timeoutMs: number = CONFIG_LOCK_TIMEOUT_MS,
  staleMs: number = CONFIG_LOCK_STALE_MS
): Promise<ConfigLock> {
  const configPath = getConfigPath();
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const lockPath = path.join(dir, CONFIG_LOCK_FILENAME);
  const payload: ConfigLockPayload = {
    pid: process.pid,
    nonce: crypto.randomBytes(8).toString('hex'),
    acquired_at: new Date().toISOString(),
  };
  // The wait budget is measured on the monotonic clock. `Date.now()` follows the
  // wall clock, so a system-time change during the wait would end it early or
  // stretch it past `timeoutMs`. The stale-age checks below stay on `Date.now()`
  // because they compare against file `mtimeMs`, which is wall-clock time.
  const waitStartNs = process.hrtime.bigint();
  const waitBudgetNs = BigInt(Math.ceil(timeoutMs)) * 1_000_000n;
  let backoffMs = 10;
  let firstAttempt = true;

  for (;;) {
    // Re-test the budget before every retry, so a create that would succeed after
    // the wait expired is never attempted: the first try stays immediate, and
    // every later one is bounded by the documented deadline.
    if (!firstAttempt && process.hrtime.bigint() - waitStartNs >= waitBudgetNs) {
      throw configLockTimeout(lockPath);
    }
    firstAttempt = false;
    let fd: number | null = null;
    let transientCreateDenial = false;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (e: unknown) {
      const code = (e as NodeError).code;
      // Windows reports a lock entry whose handle another process still holds —
      // an unlink in flight, an AV or indexer touch — as EPERM/EBUSY on create,
      // not the EEXIST that means "someone holds the lock". `Lock` classifies
      // the same codes as transient handle contention (src/storage/lock.ts),
      // and treating them as fatal here turned a lost race into exit 5 (#620).
      // The classification is confined to creation: once this call owns a
      // descriptor, a payload-write or close failure is that operation's own
      // error and must not be retried as contention or wait on this call's own
      // lock. On POSIX these codes mean a permission or mount problem, so they
      // are rethrown untouched. A persistent creation denial still ends at the
      // deadline as ECONFLICT (exit 4).
      transientCreateDenial = process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY');
      if (code !== 'EEXIST' && !transientCreateDenial) throw e;
    }

    if (fd !== null) {
      // Register the nonce before the payload is written: a payload-less lock is
      // exactly the state a paused initialization leaves, and this process must
      // still recognise its own in-flight acquisition as live.
      heldLockNonces.add(payload.nonce);
      // Complete the payload before the callback can run: a short write that
      // makes progress is completed by the loop; zero progress, a throw, or a
      // close failure is an acquisition failure, never acquisition. The first
      // error wins so a close failure cannot mask the write error. A lock left
      // behind by a failed initialization is handled by stale recovery; this
      // call does not unlink it, because a creation flag is not current
      // ownership of the pathname.
      let writeErr: unknown;
      try {
        const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
        let offset = 0;
        while (offset < bytes.length) {
          const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
          if (written <= 0) {
            throw new Error(`config lock payload write stalled at byte ${offset} of ${bytes.length}`);
          }
          offset += written;
        }
      } catch (e: unknown) {
        writeErr = e;
      }
      let closeErr: unknown;
      try {
        fs.closeSync(fd);
      } catch (e: unknown) {
        closeErr = e;
      }
      if (writeErr !== undefined) {
        heldLockNonces.delete(payload.nonce);
        throw asError(writeErr);
      }
      if (closeErr !== undefined) {
        heldLockNonces.delete(payload.nonce);
        throw asError(closeErr);
      }
      return {
        release(): void {
          heldLockNonces.delete(payload.nonce);
          // Unlink only while the file still carries our nonce: if this holder
          // was paused past the stale window, the lock already belongs to the
          // process that stole it, and deleting that would open the gate while
          // the thief still believes it holds the lock.
          //
          // The read and the unlink are two calls, and `fs` offers no
          // identity-checked unlink, so a steal landing between them removes the
          // thief's entry. That window is reachable only when this holder is
          // paused across two adjacent synchronous calls — the same pause that
          // already let it be reclaimed — and the outcome is the lost update the
          // lock exists to narrow, never a torn or partial file.
          if (readConfigLockPayload(lockPath)?.nonce !== payload.nonce) return;
          try {
            fs.unlinkSync(lockPath);
          } catch {}
        },
      };
    }

    // Someone else holds it. Give up once the wait is exhausted — checked here,
    // before anything else in the iteration, so no stat/rename quirk below can
    // turn the loop into a spin that never re-tests the deadline. A lock that
    // could not be taken is the OCC/lock-conflict class the vault lock already
    // reports, not an unexpected failure, so the error carries `ECONFLICT`.
    if (process.hrtime.bigint() - waitStartNs >= waitBudgetNs) {
      throw configLockTimeout(lockPath);
    }

    // Otherwise read the holder's age and decide: wait, or steal.
    let ageMs: number;
    try {
      ageMs = Math.max(0, Date.now() - fs.statSync(lockPath).mtimeMs);
    } catch (e: unknown) {
      // `ENOENT` is the expected race — the holder released between our failed
      // create and this stat — so go straight back to the create attempt. A
      // transient creation denial has no entry to stat and must back off:
      // retrying it in a tight loop would burn the whole budget at full CPU.
      // Anything else (a permission or mount problem) cannot clear by waiting,
      // so it is rethrown instead of spun on until the deadline.
      const code = (e as NodeError).code;
      if (code !== 'ENOENT') {
        const transientPathDenial = process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY');
        if (!transientPathDenial) throw e;
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 100);
      } else if (transientCreateDenial || entryExistsWithoutFollowing(lockPath)) {
        // Back off before retrying. A transient creation denial has no entry to
        // stat, and a dangling symlink at the lock pathname makes `wx` refuse with
        // `EEXIST` while this `statSync` follows the link and reports `ENOENT`:
        // both leave an entry in place, so retrying without a pause would spin at
        // full CPU for the whole budget.
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 100);
      }
      continue;
    }
    if (ageMs >= staleMs) {
      // Multiple commands observing the same stale lock must not race on
      // renameSync: if command A's stat precedes command B's rename, B could
      // create a fresh lock and start writing just before A's renameSync
      // displaces B's fresh lock.
      //
      // To prevent displacing a fresh lock, recovery takes an exclusive
      // recovery token (`config.lock.recovery`) whose content is the taker's
      // nonce. Under that token it re-verifies that `lockPath` is still older
      // than `staleMs`, that it still owns the token, and — after the rename —
      // that what it moved was still stale, handing a fresh entry back if not.
      // The token itself is only ever cleared by quarantine, and a quarantine
      // that turns out to hold someone else's re-created token is undone. Both
      // destructive steps are therefore attributable and reversible; plain path
      // checks alone would leave an unconditional rename/unlink racing them.
      const recoveryPath = `${lockPath}.recovery`;
      let recoveryFd: number;
      try {
        recoveryFd = fs.openSync(recoveryPath, 'wx', 0o600);
      } catch (recErr: unknown) {
        const recCode = (recErr as NodeError).code;
        // A held token reports `EEXIST`. On Windows a handle another process is
        // still closing — or an AV/indexer touch — reports `EPERM`/`EBUSY` for
        // the same condition, exactly as on the lock itself above, so treating
        // it as fatal would turn a lost recovery race into exit 5. On POSIX
        // these codes mean a real permission or mount problem and are rethrown.
        const recContention =
          recCode === 'EEXIST' || (process.platform === 'win32' && (recCode === 'EPERM' || recCode === 'EBUSY'));
        if (!recContention) throw recErr;
        // Another command is currently performing recovery. If that recovery
        // token is itself abandoned, clear it — by quarantine, not by unlink.
        // A delete is a check-then-act on a pathname with no identity check: two
        // waiters that both observed the same abandoned token can lift the name
        // in either order, and the slower one would then delete the token the
        // winner has just re-created, admitting two recoverers at once. Reading
        // the nonce, moving the entry aside and re-reading it makes the move
        // attributable, and a name that turns out to hold a different token by
        // then is put back so its owner keeps the claim.
        const recoveryStaleMs = Math.min(CONFIG_LOCK_RECOVERY_STALE_MS, staleMs);
        try {
          const recMtime = fs.statSync(recoveryPath).mtimeMs;
          // A non-regular entry is left alone: the token is only cleared when its
          // contents can be read, so a planted FIFO cannot make this path block.
          const observedToken =
            Date.now() - recMtime >= recoveryStaleMs ? readRegularFile(recoveryPath) : null;
          if (observedToken !== null) {
            const quarantinedToken = `${recoveryPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
            fs.renameSync(recoveryPath, quarantinedToken);
            if (readRegularFile(quarantinedToken) !== observedToken) {
              try {
                // `link` refuses an occupied name, so a token re-created meanwhile
                // is never clobbered by the restore either.
                fs.linkSync(quarantinedToken, recoveryPath);
                fs.unlinkSync(quarantinedToken);
              } catch {}
            }
          }
        } catch {}
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 100);
        continue;
      }

      // Stamp the token with this attempt's nonce so cleanup can prove that the
      // entry it removes is the one it created: a token this attempt opened,
      // lost to another command's stale clear, and then re-created by a third
      // process must not be unlinked by us.
      try {
        const nonceBytes = Buffer.from(payload.nonce, 'utf8');
        let offset = 0;
        while (offset < nonceBytes.length) {
          const written = fs.writeSync(recoveryFd, nonceBytes, offset, nonceBytes.length - offset);
          // Zero progress is an initialization failure, never acquisition: a
          // token with no nonce cannot prove ownership at cleanup.
          if (written <= 0) {
            throw new Error(`config recovery token write stalled at byte ${offset} of ${nonceBytes.length}`);
          }
          offset += written;
        }
      } catch (tokenErr: unknown) {
        try {
          fs.closeSync(recoveryFd);
        } catch {}
        // Leave the entry in place. The nonce that would prove ownership never
        // landed, so a token this attempt opened and then lost to a stale clear
        // may already belong to another command, and unlinking by name would
        // delete theirs. An abandoned token is cleared by the recovery-stale path.
        throw asError(tokenErr);
      }

      let renewed = false;
      let retryAfterBackoff = false;
      try {
        const observedMtimeMs = fs.statSync(lockPath).mtimeMs;
        const holderEntry = readConfigLockPayloadState(lockPath);
        const holderPid = holderEntry.status === 'read' ? (holderEntry.payload?.pid ?? -1) : -1;
        const holderNonce = holderEntry.status === 'read' ? (holderEntry.payload?.nonce ?? '') : '';
        if (Date.now() - observedMtimeMs < staleMs) {
          // Renewed or re-created with a fresh mtime; do not steal.
          renewed = true;
        } else if (holderEntry.status === 'unreadable') {
          // An entry this call cannot read is not evidence that its holder is
          // gone, so it is never reclaimed: back off and let the budget end the
          // wait rather than displace a holder whose state is unknown.
          retryAfterBackoff = true;
        } else if (holderEntry.status === 'missing') {
          // Released (or already reclaimed) between the stat and this read.
          retryAfterBackoff = true;
        } else if (holderEntry.payload === null && heldLockNonces.size > 0) {
          // A payload-less entry, while this process has an acquisition in
          // flight, is most likely that acquisition's own: a paused
          // initialization leaves exactly this state.
          renewed = true;
        } else if (!holderIsGone(holderPid, holderNonce)) {
          // A live holder is never displaced, because it can still publish the
          // snapshot it loaded.
          renewed = true;
        } else if (!recoveryTokenIsOwned(recoveryPath, payload.nonce)) {
          // This attempt's token was cleared as abandoned by another waiter,
          // which is now in recovery itself; renaming the lock would race it.
          retryAfterBackoff = true;
        } else {
          // Decide again by identity rather than age: `observedMtimeMs` is the
          // entry already judged stale, so a wall-clock step cannot shorten that
          // judgement, and a changed mtime means a replacement lock is in place.
          const quarantinedLock = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
          if (fs.statSync(lockPath).mtimeMs !== observedMtimeMs) {
            retryAfterBackoff = true;
          } else {
            fs.renameSync(lockPath, quarantinedLock);
            // The rename carries no identity, so verify what it actually moved
            // and hand a replacement back rather than leave it without a lock.
            let movedReplacement = false;
            try {
              movedReplacement = fs.statSync(quarantinedLock).mtimeMs !== observedMtimeMs;
            } catch {}
            if (movedReplacement) {
              try {
                // `link` refuses an occupied name, so a third lock that appeared
                // meanwhile is never clobbered.
                fs.linkSync(quarantinedLock, lockPath);
                fs.unlinkSync(quarantinedLock);
              } catch {}
              retryAfterBackoff = true;
            }
          }
        }
      } catch (freshErr: unknown) {
        // `ENOENT` is the expected race — released or stolen before our rename.
        // A Windows handle denial is transient and earns a backoff; anything else
        // cannot clear by retrying, so it is rethrown rather than spun on.
        const freshCode = (freshErr as NodeError).code;
        const freshTransient = process.platform === 'win32' && (freshCode === 'EPERM' || freshCode === 'EBUSY');
        if (freshCode !== 'ENOENT' && !freshTransient) throw asError(freshErr);
        retryAfterBackoff = freshTransient;
      } finally {
        try {
          fs.closeSync(recoveryFd);
        } catch {}
        const tokenPayload = readRegularFile(recoveryPath);
        // Remove only the token this attempt created, and never open a
        // non-regular entry that could block this cleanup.
        if (tokenPayload === payload.nonce) {
          try {
            fs.unlinkSync(recoveryPath);
          } catch {}
        }
      }
      if (renewed || retryAfterBackoff) {
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 100);
      }
      continue;
    }
    await sleep(backoffMs);
    backoffMs = Math.min(backoffMs * 2, 100);
  }
}

/**
 * Runs `fn` while holding the config lock.
 *
 * @param fn - The read-modify-write to serialize: its load and its save both
 * happen inside the lock, so a concurrent command waits instead of writing a
 * snapshot that predates the other's field.
 * @param timing - Internal test seam to shorten the timeout/stale windows.
 * @returns Whatever `fn` returns.
 * @throws {NodeError} `code: 'ECONFLICT'` when the lock cannot be acquired in
 * time; `fn`'s own errors pass through after the lock is released.
 */
/**
 * Shows the first-run privacy notice, then records that it was shown.
 *
 * @remarks
 * Written to stderr so `--json` keeps a single document on stdout. Stamping at *show*
 * time — not at an accept time that does not exist — is what stops the next consumer
 * from re-prompting in the same session. The write takes the config lock because a
 * concurrent `config set-*` would otherwise save a snapshot without the stamp.
 */
async function announcePrivacyNoticeIfNeeded(
  config: PaleeConfig,
  json: boolean,
  settings: { baseUrl: string }
): Promise<void> {
  const decision = shouldShowPrivacyNotice({ ...config, baseUrl: settings.baseUrl });
  if (!decision.show) return;

  const displayed = { ...config, baseUrl: settings.baseUrl };
  const text = privacyNoticeText(displayed);
  console.error(json ? JSON.stringify({ notice: text, reason: decision.reason }) : text);

  // Stamp the origin that was actually displayed. If another process repoints the
  // client mid-run, recording the new origin would mark a disclosure nobody saw; the
  // safe direction is to stamp the shown one, which re-prompts next time.
  const stamp = privacyNoticeStamp(displayed);
  await withConfigLock(() => {
    // Merged into the freshly-locked read, so a concurrent `config set-*` that landed
    // while the notice printed is not clobbered. The corrupt-file case is already
    // handled upstream: settings are resolved before this runs, so an unreadable config
    // never reaches here and its file is never overwritten.
    saveConfig({ ...loadConfig(), ...stamp });
  });
}

async function withConfigLock<T>(
  fn: () => T | Promise<T>,
  timing: { timeoutMs?: number; staleMs?: number } = {}
): Promise<T> {
  const lock = await acquireConfigLock(timing.timeoutMs, timing.staleMs);
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

/**
 * Reads the API key a `set-api-key` should store.
 *
 * @param fromEnv - Optional environment variable name to read it from.
 * @param options - Output-format options, so a refusal under `--json` is a JSON object
 * and the hidden prompt stays off stdout.
 * @returns The trimmed key, or `null` when nothing usable was obtained.
 *
 * @remarks
 * The key never arrives as a command-line argument: `argv` is readable by every
 * process on the machine (`ps`, `/proc/<pid>/cmdline`) and lands in shell history.
 * Precedence is `--from-env`, then a piped stdin, then an interactive prompt that
 * does not echo the key and keeps it out of line history. Each failure says why on
 * `stderr`. In JSON mode the prompt is written to `stderr` too, so stdout carries
 * only the emitted document.
 */
async function readApiKey(
  fromEnv?: string,
  options?: { json?: boolean }
): Promise<string | null> {
  if (fromEnv) {
    const stored = process.env[fromEnv];
    if (!stored || !stored.trim()) {
      emitError(`environment variable ${fromEnv} is not set`, options);
      return null;
    }
    return stored.trim();
  }

  if (!process.stdin.isTTY) {
    process.stdin.setEncoding('utf8');
    let piped = '';
    for await (const chunk of process.stdin) piped += chunk;
    piped = piped.trim();
    if (!piped) {
      emitError('no API key read from stdin', options);
      return null;
    }
    return piped;
  }

  const typed = await promptHidden('API key: ', isJsonOutput(options) ? process.stderr : process.stdout);
  if (!typed.trim()) {
    emitError('no API key entered', options);
    return null;
  }
  return typed.trim();
}

/**
 * Prompts on a TTY for a secret without echoing it. The prompt text is written,
 * then every keystroke is swallowed, so the key never reaches terminal scrollback
 * or a session recording; `historySize: 0` keeps it out of line-editing history.
 *
 * @param query - Prompt text to show before the hidden input.
 * @param output - Stream receiving the prompt and its trailing newline. JSON mode
 * passes `stderr`, keeping stdout free for the emitted document.
 * @returns The text the user typed.
 *
 * @remarks
 * EOF closes the readline interface without invoking the question callback, which
 * would leave the caller waiting on a promise that cannot settle. The close
 * handler answers the same way an empty keystroke does — no text — so
 * {@link readApiKey} refuses and nothing is stored.
 */
function promptHidden(query: string, output: NodeJS.WritableStream = process.stdout): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output,
      terminal: true,
      historySize: 0,
    });
    let muted = false;
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
      if (!muted) output.write(s);
    };
    let answered = false;
    rl.once('close', () => {
      if (answered) return;
      answered = true;
      output.write('\n');
      resolve('');
    });
    rl.question(query, (answer) => {
      answered = true;
      output.write('\n');
      rl.close();
      resolve(answer);
    });
    muted = true;
  });
}

/**
 * Returns the origin of a stored base URL, or `null` when it cannot be parsed.
 *
 * @param raw - A value from `PaleeConfig.baseUrl`
 * @returns `URL.origin` (scheme, host and port), or `null` for an absent or invalid value
 *
 * @remarks
 * `set-base-url` validates the value it is about to write, but the value already
 * on disk may have been hand-edited. An unparseable previous value is treated as
 * a change: there is no origin to compare the stored key against, so the safe
 * reading is that saving would send it somewhere new.
 */
function originOf(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/**
 * Decides how `set-base-url` may write when a stored key would move to a
 * different origin.
 *
 * @param config - The configuration read before any prompt; the decision input
 * and, for the recheck outcome, the baseline the caller compares against
 * @param endpoint - The validated endpoint about to be written
 * @param json - Whether machine-readable output is selected
 * @param keepKey - Whether the caller passed `--keep-key`
 * @param promptOutput - Stream receiving the confirmation prompt; defaults to stdout
 * @returns `'write-current'` when no confirmation was needed and the caller may
 * write directly, `'recheck'` when a prompt was answered with a keep and the
 * caller must re-read under the config lock and re-run the drift guard before
 * writing, or `null` when the caller must stop
 *
 * @remarks
 * The config has one key and one endpoint with no origin binding between them.
 * Replacing the endpoint re-targets the key to whatever host the new URL names,
 * so an origin change asks first. A path-only change stays same-origin. A
 * non-interactive or JSON run refuses rather than prompting, and `--keep-key`
 * is the explicit opt-in. A previous URL that cannot be parsed is treated as a
 * change because there is no origin to compare. An empty stored value is treated
 * as unset, matching `resolveProviderSettings`.
 *
 * Returns `null` for a refusal or a declined prompt; only the refusal sets
 * `process.exitCode = 2`. A declined prompt writes nothing and keeps the exit
 * code untouched. The post-prompt drift guard lives in the caller, inside the
 * config lock: the prompt can stay open indefinitely, so the lock is taken only
 * after it closes, and the guard and the save then run as one serialized step.
 */
async function confirmCredentialRetarget(
  config: PaleeConfig,
  endpoint: URL,
  json: boolean,
  keepKey?: boolean,
  promptOutput: NodeJS.WritableStream = process.stdout
): Promise<'write-current' | 'recheck' | null> {
  const previousOrigin = originOf(config.baseUrl);
  const retargetsKey =
    Boolean(config.apiKey) &&
    Boolean(config.baseUrl) &&
    previousOrigin !== endpoint.origin;

  if (!retargetsKey || keepKey) return 'write-current';

  if (!process.stdin.isTTY || !process.stdout.isTTY || json) {
    const why = previousOrigin
      ? `refusing to change the provider origin from ${previousOrigin} to ${endpoint.origin} while a stored API key is configured`
      : `refusing to change the provider origin to ${endpoint.origin} while a stored API key is configured because the previous base URL cannot be parsed`;
    const how = 'Re-run with --keep-key to keep the stored key, or run `palee config unset-api-key` first';
    if (json) console.error(JSON.stringify({ error: why, remedy: how }));
    else { console.error(`Error: ${why}`); console.error(how); }
    process.exitCode = ExitCode.Usage;
    return null;
  }

  console.log(`New provider origin: ${endpoint.origin}`);
  console.log('An API key is configured.');
  console.log(`Previous provider origin: ${previousOrigin ?? '(unparseable)'}`);
  console.log('Saving this endpoint would send the stored key to the new origin.');
  const keep = await promptConfirmation('Keep the stored API key and save? (y/N): ', promptOutput);
  if (!keep) {
    console.log('Aborted.');
    return null;
  }

  // The prompt can stay open indefinitely, so a concurrent `unset-api-key` (or
  // a new key/endpoint) must not be reverted by writing the snapshot taken
  // before the wait. The caller re-reads under the config lock and refuses when
  // the credential fields moved while the prompt was open.
  return 'recheck';
}

/**
 * Prompts on a TTY for a yes/no answer. Unlike {@link promptHidden}, the answer
 * is ordinary input: only origins are discussed, never the key.
 *
 * @param query - Prompt text shown before the answer
 * @param output - Stream receiving the prompt and its trailing newline; defaults to stdout
 * @returns `true` only for `y` or `yes` (case-insensitive)
 *
 * @remarks
 * Ctrl+C or EOF closes the readline interface without invoking the question
 * callback. That is treated as a "No", so the caller never waits on a promise
 * that cannot settle and the command exits cleanly with nothing written.
 */
async function promptConfirmation(
  query: string,
  output: NodeJS.WritableStream = process.stdout
): Promise<boolean> {
  const rl = readline.createInterface({
    input: process.stdin,
    output,
  });

  return new Promise((resolve) => {
    let answered = false;
    rl.once('SIGINT', () => rl.close());
    rl.once('close', () => {
      if (answered) return;
      answered = true;
      output.write('\n');
      resolve(false);
    });
    rl.question(query, (answer) => {
      answered = true;
      rl.close();
      const normalized = answer.trim().toLowerCase();
      resolve(normalized === 'y' || normalized === 'yes');
    });
  });
}

/**
 * Reports the outcome of a config write in the format the caller asked for.
 *
 * @param json - Whether JSON output is selected for this run
 * @param human - The exact human-readable line the command has always printed
 * @param payload - The machine-readable equivalent of the same fact
 * @returns void
 *
 * @remarks
 * `config show` already had a JSON shape; the mutating actions did not, so under
 * `--json` they returned prose on a zero exit and a automation had to scrape a
 * sentence to learn whether the write happened (`#45`). Both arms say the same
 * thing — the text arm is unchanged, so no existing output moves.
 */
function emitStatus(json: boolean, human: string, payload: Record<string, unknown>): void {
  if (json) console.log(JSON.stringify(payload));
  else console.log(human);
}

/**
 * CLI command handler for managing configuration.
 *
 * @param action - Optional action: show, set-vault, set-provider, set-base-url, set-api-key,
 * unset-api-key, test-connection, set-model.
 * @param value - Value for the actions that take one. `set-api-key` deliberately takes none.
 * @param options - Command options; `fromEnv` names the variable `set-api-key` reads,
 * `json` selects machine-readable output for every action, not just `show`,
 * `keepKey` opts `set-base-url` into carrying a stored key across an origin change,
 * and `promptOutput` is an internal seam for tests that need to capture the prompt.
 * @returns Promise resolving when the command finishes.
 * @remarks Sets process.exitCode = 2 on missing/invalid arguments or unknown actions,
 * and process.exitCode = 5 on unexpected exceptions. Under `--json` both arms are JSON:
 * a write answers `{status, <field>}` and a refusal answers `{error}` (plus `remedy`
 * where the text form printed a second guidance line). `show` reports whether a key is
 * stored (`api_key_set`) and never the key itself — no arm echoes a credential, and
 * `set-api-key`'s hidden prompt moves to `stderr` so stdout stays a single document.
 * Every mutating action holds a lock file (`<config dir>/config.lock`) across its
 * load-mutate-save cycle, so concurrent config commands serialize instead of
 * saving snapshots that drop each other's fields (#565); `set-base-url` takes
 * that lock only after its confirmation prompt closes.
 *
 * @example
 * ```typescript
 * await configCommand('set-vault', '/Users/alex/Vault');
 * ```
 */
async function configCommand(
  action?: string,
  value?: string,
  options?: {
    fromEnv?: string;
    json?: boolean;
    keepKey?: boolean;
    /** @internal test seam; the CLI leaves this unset so the prompt uses stdout. */
    promptOutput?: NodeJS.WritableStream;
  }
): Promise<void> {
  // Resolved once and used by every arm below, so no path can answer a run that
  // asked for JSON with a sentence.
  const json = isJsonOutput(options);
  try {
    if (!action || action === 'show') {
      const config = loadConfig();
      if (json) {
        console.log(JSON.stringify({
          vault_path: config.vaultPath ?? null,
          ai_provider: config.aiProvider ?? null,
          base_url: config.baseUrl ?? null,
          model: config.model ?? null,
          api_key_set: Boolean(config.apiKey),
        }));
        return;
      }
      console.log('PALEE Configuration:');
      console.log(`  Vault Path: ${config.vaultPath || '(not set)'}`);
      console.log(`  AI Provider: ${config.aiProvider || '(not set)'}`);
      console.log(`  Base URL: ${config.baseUrl || '(not set)'}`);
      console.log(`  API Key: ${config.apiKey ? '••••••••' : '(not set)'}`);
      console.log(`  Model: ${config.model || '(not set)'}`);
      return;
    }

    if (action === 'set-vault') {
      if (!value) {
        emitError('vault path required', options);
        process.exitCode = ExitCode.Usage;
        return;
      }

      const absolutePath = path.resolve(value);
      if (!fs.existsSync(absolutePath)) {
        emitError(`vault path does not exist: ${absolutePath}`, options);
        process.exitCode = ExitCode.Usage;
        return;
      }
      if (!fs.statSync(absolutePath).isDirectory()) {
        emitError(`vault path is not a directory: ${absolutePath}`, options);
        process.exitCode = ExitCode.Usage;
        return;
      }

      // Revalidate inside the lock: the directory can be removed or replaced
      // between the pre-check above and this write, and storing a vault path that
      // no longer names a directory would be persisted without a second look.
      const stored = await withConfigLock((): string | null => {
        if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isDirectory()) return null;
        const config = loadConfig();
        config.vaultPath = absolutePath;
        saveConfig(config);
        return absolutePath;
      });
      if (stored === null) {
        emitError(`vault path no longer exists or is not a directory: ${absolutePath}`, options);
        process.exitCode = ExitCode.Usage;
        return;
      }
      emitStatus(json, `Vault path set to: ${absolutePath}`, { status: 'set', vault_path: absolutePath });
      return;
    }

    if (action === 'set-provider') {
      if (!value) {
        emitError('provider name required', options);
        process.exitCode = ExitCode.Usage;
        return;
      }

      await withConfigLock(() => {
        const config = loadConfig();
        config.aiProvider = value;
        saveConfig(config);
      });
      emitStatus(json, `AI provider set to: ${value}`, { status: 'set', ai_provider: value });
      return;
    }

    if (action === 'set-base-url') {
      if (!value) {
        emitError('base URL required', options);
        process.exitCode = ExitCode.Usage;
        return;
      }

      // The same rule the provider applies when it calls out. Validating here with a
      // different rule set would let a user store an endpoint that every later command
      // refuses with a different message — and a `?token=` in the value would be stored
      // and then folded into the middle of the request path.
      let endpoint: URL;
      try {
        endpoint = normalizeProviderEndpoint(value);
      } catch (err: unknown) {
        emitError(err, options);
        process.exitCode = exitCodeFor(err);
        return;
      }
      // A key can also ride in the query or fragment (…/v1?api_key=sk-…); that is
      // stored and printed by `config show` just the same, so refuse it too — and
      // without echoing the value. A provider endpoint has no use for either.
      if (endpoint.search || endpoint.hash) {
        emitError('base URL must not carry a query or fragment; set the credential with set-api-key', options);
        process.exitCode = ExitCode.Usage;
        return;
      }

      // The retarget decision is made against a pre-prompt snapshot, but the
      // write is not: the prompt can sit on a human for minutes, so the config
      // lock is taken only after it closes. The locked write re-reads what is
      // on disk now — keeping a concurrent model/vault/provider change — and a
      // `recheck` outcome re-runs the drift guard inside the same lock, so the
      // refuse-or-save step is atomic against other config commands.
      const snapshot = loadConfig();
      const retarget = await confirmCredentialRetarget(
        snapshot,
        endpoint,
        json,
        options?.keepKey,
        options?.promptOutput
      );
      if (retarget === null) return;
      const written = await withConfigLock((): string | null => {
        const config = loadConfig();
        const currentOrigin = originOf(config.baseUrl);
        const drift =
          retarget === 'recheck'
            ? config.apiKey !== snapshot.apiKey || config.baseUrl !== snapshot.baseUrl
            : !options?.keepKey &&
              Boolean(config.apiKey) &&
              Boolean(config.baseUrl) &&
              currentOrigin !== endpoint.origin;

        if (drift) {
          emitError('the configuration changed while waiting for confirmation; re-run the command', options);
          process.exitCode = ExitCode.Usage;
          return null;
        }
        config.baseUrl = endpoint.origin + endpoint.pathname.replace(/\/+$/, '');
        saveConfig(config);
        return config.baseUrl;
      });
      if (written === null) return;
      emitStatus(json, `AI base URL set to: ${written}`, { status: 'set', base_url: written });
      return;
    }

    if (action === 'set-api-key') {
      if (value) {
        const why = 'the API key cannot be an argument — argv is readable by other processes and lands in shell history';
        const how = 'Run with --from-env VAR, pipe the key on stdin, or run with no input to be prompted';
        if (json) console.error(JSON.stringify({ error: why, remedy: how }));
        else { console.error(`Error: ${why}`); console.error(how); }
        process.exitCode = ExitCode.Usage;
        return;
      }

      const key = await readApiKey(options?.fromEnv, options);
      if (key === null) {
        process.exitCode = ExitCode.Usage;
        return;
      }

      // The provider refuses a key with a non-printable character at call time, because it
      // cannot go into an Authorization header. Catch it here instead so a key that can
      // never work is rejected on the way in rather than stored and failing on first use.
      // The key is never echoed, so the message names the fault, not the value.
      if (!isSendable(key)) {
        emitError('the API key contains a non-printable character and cannot be sent in an HTTP header; check for a stray control character or newline', options);
        process.exitCode = ExitCode.Usage;
        return;
      }

      // On Windows the 0600/0700 modes saveConfig sets are ignored, so a config
      // directory outside the user's profile can inherit a readable ACL. Refuse
      // to write the key there rather than store it where another principal can
      // read it (#316). The override is for a directory the user has secured by
      // other means, which this location heuristic cannot see.
      if (process.platform === 'win32' && !isInsecureConfigDirAllowed(process.env.PALEE_ALLOW_INSECURE_CONFIG_DIR)) {
        const dir = path.dirname(getConfigPath());
        const roots = profileRoots();
        if (!isConfigDirStorableForKey(dir, roots)) {
          const why = `refusing to store the API key in ${dir}: it is outside your user profile (${roots.join(', ')}), where its file permissions cannot be guaranteed on Windows.`;
          const how = 'Use PALEE_API_KEY at runtime instead, point PALEE_CONFIG_DIR under %LOCALAPPDATA% or %USERPROFILE%, or set PALEE_ALLOW_INSECURE_CONFIG_DIR=1 to override.';
          if (json) console.error(JSON.stringify({ error: why, remedy: how }));
          else { console.error(`Error: ${why}`); console.error(how); }
          process.exitCode = ExitCode.Usage;
          return;
        }
      }

      await withConfigLock(() => {
        const config = loadConfig();
        config.apiKey = key;
        saveConfig(config);
      });
      emitStatus(json, 'API key stored. `palee config show` does not print it.', { status: 'set', api_key_set: true });
      return;
    }

    if (action === 'unset-api-key') {
      // Reporting `absent` serializes nothing, so it must not need the lock: on a
      // machine where another config command is wedged, a read-only answer would
      // otherwise fail with a lock timeout. Only a key that is actually present
      // needs the locked reload, and the delete applies to the key found there.
      if (loadConfig().apiKey === undefined) {
        emitStatus(json, 'No API key is stored.', { status: 'absent', api_key_set: false });
        return;
      }

      await withConfigLock(() => {
        const config = loadConfig();
        if (config.apiKey === undefined) {
          emitStatus(json, 'No API key is stored.', { status: 'absent', api_key_set: false });
          return;
        }

        delete config.apiKey;
        saveConfig(config);
        emitStatus(json, 'API key removed.', { status: 'unset', api_key_set: false });
      });
      return;
    }

    if (action === 'test-connection') {
      if (value) {
        emitError('test-connection takes no argument', options);
        process.exitCode = ExitCode.Usage;
        return;
      }
      // The one place a stored credential can prove itself. It sends the shortest
      // possible prompt and reports reachability, the URL actually called, which key
      // source won, and what came back — because a Phase-2 feature spending real tokens
      // to discover a bad base URL is the expensive way to learn the same thing.
      //
      // The default timeout is kept rather than shortened: a local server cold-loading a
      // model can take tens of seconds, and failing that early would report a working
      // provider as broken.
      try {
        const config = loadConfig();
        // Resolved before the notice, not after: validation sends nothing, and a config
        // that fails it must not be stamped — writing the stamp would replace a file the
        // user could still repair with a one-key object.
        const settings = resolveProviderSettings(config);
        // Ordering is the whole point of the notice: preflight and this probe both send
        // a real request, so showing it afterwards would be a disclosure after the fact.
        await announcePrivacyNoticeIfNeeded(config, json, settings);
        // The cancellation scope, the provider and the single call live together in
        // probeProvider: the adapter binds its signal at construction, so one instance
        // serves exactly one request and is disposed with it.
        const started = process.hrtime.bigint();
        const { reply, endpoint, model } = await probeProvider(settings);
        const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
        const keyLabel =
          settings.keySource === 'env' ? `from $${API_KEY_ENV}`
            : settings.keySource === 'config' ? 'from the config file'
              : 'none configured';
        const replyText = describeForeignText(settings.apiKey, reply.text);
        if (json) {
          console.log(JSON.stringify({
            status: 'ok',
            reachable: true,
            endpoint,
            model,
            key_source: settings.keySource,
            reply: replyText,
            latency_ms: Math.round(elapsed),
            tokens: reply.usage
              ? { prompt: reply.usage.promptTokens, completion: reply.usage.completionTokens }
              : null,
          }));
          return;
        }
        console.log('✓ Provider reachable');
        console.log(`  Endpoint: ${endpoint}`);
        console.log(`  Model:    ${model}`);
        console.log(`  Key:      ${keyLabel}`);
        console.log(`  Reply:    ${replyText} (${elapsed.toFixed(0)} ms)`);
        if (reply.usage) {
          console.log(`  Tokens:   ${reply.usage.promptTokens} in / ${reply.usage.completionTokens} out`);
        }
        return;
      } catch (err: unknown) {
        emitError(err, options);
        process.exitCode = exitCodeFor(err);
        return;
      }
    }

    if (action === 'set-model') {
      if (!value) {
        emitError('model name required', options);
        process.exitCode = ExitCode.Usage;
        return;
      }

      await withConfigLock(() => {
        const config = loadConfig();
        config.model = value;
        saveConfig(config);
      });
      emitStatus(json, `Model set to: ${value}`, { status: 'set', model: value });
      return;
    }

    const validActions = ['show', 'set-vault', 'set-provider', 'set-base-url', 'set-api-key', 'unset-api-key', 'test-connection', 'set-model'];
    if (json) {
      console.error(JSON.stringify({ error: `unknown action '${action}'`, valid_actions: validActions }));
    } else {
      console.error(`Error: unknown action '${action}'`);
      console.error(`Valid actions: ${validActions.join(', ')}`);
    }
    process.exitCode = ExitCode.Usage;
    return;

  } catch (e: unknown) {
    emitError(e, options);
    process.exitCode = exitCodeFor(e);
    return;
  }
}

// `withConfigLock` is exported for the lock's own tests; command handlers reach
// it through the mutating arms of {@link configCommand}.
export { loadConfig, saveConfig, isConfigDirStorableForKey, isInsecureConfigDirAllowed, getConfigPath, withConfigLock };
export default configCommand;
