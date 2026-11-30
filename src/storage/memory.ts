/**
 * PALEE Session Memory Storage Manager
 *
 * @remarks
 * Manages study session persistence, hot working memory derivation, index cataloging,
 * and draft crash recovery within the vault's `.palee/` directory.
 *
 * Subsystems:
 * - **Canonical Sessions**: Saved under `.palee/sessions/S-*.md`.
 * - **Working Memory**: `.palee/hot.md` (capped at 250 words of recent active context).
 * - **Session Index**: `.palee/index.md` listing chronological study sessions.
 * - **Draft Recovery**: Manages checkpoint files (`.palee/sessions/DRAFT-S-*.md`).
 * - **Tree Containment**: `getPaleeDir`/`getSessionsDir` refuse a `.palee` that
 *   resolves outside the vault before creating it, so a planted junction cannot
 *   make a directory outside the vault on the way to a refused write (#264).
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { parseFrontmatter, updateFrontmatter, computeFingerprint } from './frontmatter';
import { atomicWrite, isConflictError } from './atomic-write';
import { Lock } from './lock';
import { assertContainedInVault } from './containment';
import { isWithinVault } from './wikilink';
import { SUPPORTED_SCHEMA_VERSION } from '../engine/topic-id';
import { HotMemoryData, ActiveSessionData, SessionRecord, CompletedSessionRecord, DraftRecoveryAction, NodeError } from '../types';

/**
 * Maximum number of words retained in the active working memory (`hot.md`) summary body.
 *
 * @remarks Reserved for valid-hot-memory validation rule (#43) enforcing word count against the 250-word cap.
 */
const MAX_HOT_WORDS = 250;

/** Extracts the session ID stem from a session filename or path. */
const sessionStem = (p: string): string => path.basename(p, '.md');

/**
 * Read outcome for `.palee/hot.md`, distinguishing why frontmatter is unavailable.
 *
 * @remarks
 * - `ok`: parsed frontmatter carries the supported schema version (`palee_schema: 1`).
 * - `schema-invalid`: parsed frontmatter lacks `palee_schema` or carries an unsupported
 *   version (tolerant fields still exposed).
 * - `no-frontmatter`: no parsable frontmatter block (absent or empty fences).
 * - `corrupt`: frontmatter delimiters present but YAML failed to parse.
 * - `missing`: file does not exist (`ENOENT`).
 */
export type HotMemoryReadState =
  | 'ok'
  | 'missing'
  | 'no-frontmatter'
  | 'corrupt'
  | 'schema-invalid';

/**
 * Tolerant read result for `.palee/hot.md`.
 *
 * @remarks
 * Fields are best-effort partial views for legacy/foreign files; callers apply
 * their own session policy. Unknown keys are ignored, never rejected.
 */
export interface HotMemoryRead {
  state: HotMemoryReadState;
  frontmatter: Partial<HotMemoryData> | null;
  body: string;
}

/**
 * Reads and classifies `.palee/hot.md` without applying any session policy.
 *
 * @param vaultPath - Vault root path
 * @returns Tolerant read result with classification state, partial frontmatter, and body
 * @remarks
 * `ENOENT` maps to `missing`; other filesystem errors are thrown so existing
 * callers keep deciding whether to swallow them. Parser errors map to `corrupt`.
 * Does not rebuild files, mutate state, or print output.
 * @example
 * ```typescript
 * const read = readHotMemory('/vault');
 * if (read.state === 'ok') console.log(read.frontmatter?.active_topic);
 * ```
 */
function readHotMemory(vaultPath: string): HotMemoryRead {
  // Direct path join: a read must never create the .palee directory (no getPaleeDir here)
  const hotPath = path.join(vaultPath, '.palee', 'hot.md');
  let content: string;
  try {
    content = fs.readFileSync(hotPath, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { state: 'missing', frontmatter: null, body: '' };
    }
    throw err;
  }

  const { frontmatter, body, error } = parseFrontmatter(content);
  if (error) {
    return { state: 'corrupt', frontmatter: null, body };
  }
  if (!frontmatter) {
    return { state: 'no-frontmatter', frontmatter: null, body };
  }
  if (frontmatter.palee_schema !== 1) {
    return { state: 'schema-invalid', frontmatter: frontmatter as Partial<HotMemoryData>, body };
  }
  return { state: 'ok', frontmatter: frontmatter as Partial<HotMemoryData>, body };
}

/**
 * Resolves the active topic from a hot-memory read.
 *
 * @param read - Result of {@link readHotMemory}
 * @returns Trimmed active topic ID, or null when absent, blank, `(none)`, or unparsable
 * @example
 * ```typescript
 * const topic = resolveActiveTopic(readHotMemory('/vault'));
 * ```
 */
function resolveActiveTopic(read: HotMemoryRead): string | null {
  const fm = read.frontmatter;
  if (fm && typeof fm.active_topic === 'string') {
    const active = fm.active_topic.trim();
    if (active.length > 0 && active.toLowerCase() !== '(none)') {
      return active;
    }
  }
  return null;
}

/**
 * Ensures and returns the `.palee` hidden directory inside the vault.
 *
 * @param vaultPath - Vault root path
 * @returns Path to `.palee` directory
 * @remarks Creates the directory recursively if it does not already exist.
 * @throws {NodeError} If `.palee` resolves outside the vault (`ECONTAINMENT`)
 * @example
 * ```typescript
 * const dir = getPaleeDir('/path/to/vault');
 * ```
 */
function getPaleeDir(vaultPath: string): string {
  // `resolve`, not `join`. With a relative `vaultPath` a joined path is relative
  // too, and `assertContainedInVault` resolves a *relative* destination against
  // the vault root — the check then certified `<cwd>/vault/vault/.palee` while
  // the `mkdirSync` below created `<cwd>/vault/.palee`. Checked and created were
  // two different paths, so a planted link was never inspected and a real
  // directory still appeared outside the vault. One absolute path serves the
  // check, the creation and the returned value (#264 review).
  const dir = path.resolve(vaultPath, '.palee');
  // Containment before the `mkdirSync`, not merely before the note write (#264).
  // `existsSync` follows links, so with `.palee` itself planted as a junction this
  // call saw "already there", walked straight through it, and every `.palee` child
  // was then created *outside* the vault — a real directory made before
  // `atomicWrite` ever got a path it had to refuse. Asserting the tree here is what
  // makes the refusal create nothing.
  //
  // Same refusal surface as the write path, deliberately: `ECONTAINMENT`, the same
  // message and so the same exit 3 from `exitCodeFor`. Creating a directory outside
  // the vault through a planted link is the identical vault-integrity defect as
  // writing a note there and is no more retryable, so it gets one classifier and
  // one handler rather than a second error kind to forget about.
  assertContainedInVault(vaultPath, dir);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Ensures and returns the `.palee/sessions` directory inside the vault.
 *
 * @param vaultPath - Vault root path
 * @returns Path to `.palee/sessions` directory
 * @remarks Creates the directory recursively if it does not already exist.
 * @throws {NodeError} If `.palee/sessions` resolves outside the vault (`ECONTAINMENT`)
 * @example
 * ```typescript
 * const dir = getSessionsDir('/path/to/vault');
 * ```
 */
function getSessionsDir(vaultPath: string): string {
  // Anchored like `getPaleeDir`: a relative `vaultPath` here would certify
  // `<vault>/<vault>/.palee/sessions` and then create `<vault>/.palee/sessions`.
  const dir = path.resolve(vaultPath, '.palee', 'sessions');
  // The sessions tree gets its own assertion rather than relying on `getPaleeDir`,
  // because it does not call it: canonicalising `.palee/sessions` resolves *through*
  // `.palee`, so this one check covers a junction at either level and any planted
  // intermediate component (#264). Runs before the `existsSync` gate, so a link is
  // refused instead of walked through into `mkdirSync` outside the vault; see
  // `getPaleeDir` for why the refusal is the same `ECONTAINMENT` surface as the
  // note write.
  assertContainedInVault(vaultPath, dir);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Generates a unique canonical session identifier with timestamp and random entropy.
 *
 * @returns Session ID string formatted as `S-YYYYMMDDTHHMMSS-XXXXXXXX`
 * @remarks Formats UTC timestamp segments and appends 4 bytes of random hex entropy.
 * The timestamp only carries whole seconds, so the entropy alone separates two
 * sessions started in the same second — and a repeated ID is not cosmetic:
 * `writeSessionNote` takes the OCC fingerprint from the *target* file, so a
 * collision satisfies its own check and `renameSync` silently replaces the
 * earlier session note. `generateDraftId` already draws 4 bytes for the same reason.
 * @example
 * ```typescript
 * const id = generateSessionId(); // "S-20260823T153000-a1b2c3d4"
 * ```
 */
function generateSessionId(): string {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const day = String(now.getUTCDate()).padStart(2, '0');
  const hours = String(now.getUTCHours()).padStart(2, '0');
  const minutes = String(now.getUTCMinutes()).padStart(2, '0');
  const seconds = String(now.getUTCSeconds()).padStart(2, '0');
  const timestamp = `${year}${month}${day}T${hours}${minutes}${seconds}`;
  const random = crypto.randomBytes(4).toString('hex');
  return `S-${timestamp}-${random}`;
}

/**
 * Generates a unique checkpoint identifier for in-progress draft sessions.
 *
 * @returns Draft ID string formatted as `DRAFT-S-XXXXXXXX`
 * @remarks Uses 4 bytes of cryptographic random hex entropy.
 * @example
 * ```typescript
 * const draftId = generateDraftId(); // "DRAFT-S-1a2b3c4d"
 * ```
 */
function generateDraftId(): string {
  const random = crypto.randomBytes(4).toString('hex');
  return `DRAFT-S-${random}`;
}

/**
 * Truncates text to a maximum word count, appending an ellipsis if trimmed.
 *
 * @param text - Input string to truncate
 * @param maxWords - Upper bound on word count (e.g. 250)
 * @returns Truncated string with trailing `...` if truncated
 * @remarks Splits text on whitespace and joins up to maxWords words.
 * Reserved for valid-hot-memory validation rule (#43) enforcing word count against the 250-word cap.
 * @example
 * ```typescript
 * const truncated = truncateWords('One two three four', 2); // "One two..."
 * ```
 */
function truncateWords(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/);
  if (words.length <= maxWords) {
    return text.trim();
  }
  return words.slice(0, maxWords).join(' ') + '...';
}

/**
 * Counts whitespace-delimited words in a string.
 *
 * @param text - Input text
 * @returns Number of words
 * @remarks Returns 0 for empty or whitespace-only input strings.
 * Reserved for valid-hot-memory validation rule (#43) enforcing word count against the 250-word cap.
 * @example
 * ```typescript
 * const count = countWords('Study notes for machine learning'); // 5
 * ```
 */
function countWords(text: string): number {
  if (!text.trim()) return 0;
  return text.trim().split(/\s+/).length;
}

/**
 * Formats a Date object into a local-time date string (`YYYY-MM-DD`).
 *
 * @param date - Date to format
 * @returns Date string formatted as `YYYY-MM-DD` in local timezone
 * @remarks
 * Uses local-time getters (`getFullYear`, `getMonth`, `getDate`) intentionally,
 * as this formats display-oriented fields (`updated_at`) reflecting the user's calendar date.
 * Session IDs use UTC via `generateSessionId` for cross-timezone uniqueness.
 * @example
 * ```typescript
 * const formatted = formatDateOnly(new Date('2026-08-30T10:00:00Z')); // "2026-08-30" (in UTC+0)
 * ```
 */
function formatDateOnly(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Saves a completed study session note with frontmatter metadata to `.palee/sessions/S-*.md`.
 *
 * @param vaultPath - Absolute path to Obsidian vault root
 * @param sessionData - Session metadata (ID, topic ID, timestamps)
 * @param bodyContent - Markdown note body written during study
 * @returns Absolute path to the saved session note
 * @remarks Captures existing note fingerprint for optimistic concurrency control (OCC).
 * @example
 * ```typescript
 * const notePath = await writeSessionNote('/vault', {
 *   session_id: 'S-20260830T100000-abcd1234',
 *   topic_id: 'topic-math',
 *   started_at: '2026-08-30T10:00:00Z',
 *   ended_at: '2026-08-30T10:30:00Z',
 *   duration_minutes: 30,
 * }, 'Note body');
 * ```
 */
async function writeSessionNote(
  vaultPath: string,
  sessionData: Omit<CompletedSessionRecord, 'palee_schema' | 'status'>,
  bodyContent: string
): Promise<string> {
  const sessionsDir = getSessionsDir(vaultPath);
  const filePath = path.join(sessionsDir, `${sessionData.session_id}.md`);

  const fullData: CompletedSessionRecord = {
    palee_schema: 1,
    ...sessionData,
    status: 'completed',
  };

  const frontmatterObj: Record<string, unknown> = {
    palee_schema: fullData.palee_schema,
    session_id: fullData.session_id,
    topic_id: fullData.topic_id,
    started_at: fullData.started_at,
    ended_at: fullData.ended_at,
    status: fullData.status,
  };
  if (fullData.duration_minutes !== undefined) {
    frontmatterObj.duration_minutes = fullData.duration_minutes;
  }
  const content = updateFrontmatter(`# Session: ${fullData.session_id}\n\n${bodyContent.trim()}`, frontmatterObj);
  let expectedFingerprint: string | null = null;
  // Absence is an expectation the write carries, not a null fingerprint: a null
  // fingerprint skipped `atomicWrite`'s whole OCC block, so a concurrent creator's
  // fresh file was overwritten with no conflict (#327).
  let expectExists = true;
  try {
    expectedFingerprint = computeFingerprint(fs.readFileSync(filePath, 'utf8'));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      expectExists = false;
    } else {
      throw err;
    }
  }

  await atomicWrite(vaultPath, filePath, content, expectedFingerprint, { expectExists });
  return filePath;
}

/**
 * Writes or updates the active working memory file (`.palee/hot.md`).
 *
 * @remarks
 * Summary body is capped at 250 words and frontmatter tracks `last_session`, `active_topic`, `started_at`, and `updated_at`.
 *
 * @param vaultPath - Vault root path
 * @param lastSessionId - ID of latest completed session or null
 * @param activeTopicId - ID of currently active topic or null
 * @param summaryBody - Notes text to distill into hot memory
 * @param startedAt - ISO timestamp when the active topic session started or null
 * @returns Absolute path to `hot.md`
 * @example
 * ```typescript
 * const hotPath = await updateHotMemory('/vault', 'S-1', 'topic-1', 'Active study notes', '2026-08-30T10:00:00Z');
 * ```
 */
async function updateHotMemory(
  vaultPath: string,
  lastSessionId: string | null,
  activeTopicId: string | null,
  summaryBody: string,
  startedAt: string | null = null
): Promise<string> {
  const paleeDir = getPaleeDir(vaultPath);
  const hotPath = path.join(paleeDir, 'hot.md');

  const truncatedBody = truncateWords(summaryBody, MAX_HOT_WORDS);

  const hotData: HotMemoryData = {
    palee_schema: 1,
    memory_id: 'H-active',
    last_session: lastSessionId,
    active_topic: activeTopicId,
    started_at: startedAt,
    updated_at: formatDateOnly(new Date()),
  };

  const frontmatterObj: Record<string, unknown> = {
    palee_schema: hotData.palee_schema,
    memory_id: hotData.memory_id,
    last_session: hotData.last_session,
    active_topic: hotData.active_topic,
    started_at: hotData.started_at,
    updated_at: hotData.updated_at,
  };

  const content = updateFrontmatter(truncatedBody, frontmatterObj);
  let expectedFingerprint: string | null = null;
  // Absence is an expectation the write carries, not a null fingerprint — a null
  // fingerprint disabled `atomicWrite`'s OCC block entirely, so two concurrent
  // `session start` invocations each expecting no `hot.md` let the loser silently
  // overwrite the winner's just-created file (#327).
  let expectExists = true;
  try {
    expectedFingerprint = computeFingerprint(fs.readFileSync(hotPath, 'utf8'));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      expectExists = false;
    } else {
      throw err;
    }
  }

  await atomicWrite(vaultPath, hotPath, content, expectedFingerprint, { expectExists });
  return hotPath;
}

/** Reads the canonical in-progress session marker, or null when no session is active. */
function readActiveSession(vaultPath: string): ActiveSessionData | null {
  const statePath = path.join(vaultPath, '.palee', 'active-session.md');
  try {
    const { frontmatter } = parseFrontmatter(fs.readFileSync(statePath, 'utf8'));
    if (!frontmatter || frontmatter.palee_schema !== 1) return null;
    if (
      typeof frontmatter.session_id !== 'string' ||
      typeof frontmatter.topic_id !== 'string' ||
      typeof frontmatter.started_at !== 'string'
    ) return null;
    return {
      palee_schema: 1,
      session_id: frontmatter.session_id,
      topic_id: frontmatter.topic_id,
      started_at: frontmatter.started_at,
      updated_at: typeof frontmatter.updated_at === 'string' ? frontmatter.updated_at : '',
    };
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Writes the canonical in-progress session marker used for active-session recovery. */
async function writeActiveSession(
  vaultPath: string,
  session: Pick<ActiveSessionData, 'session_id' | 'topic_id' | 'started_at'>
): Promise<string> {
  const paleeDir = getPaleeDir(vaultPath);
  const statePath = path.join(paleeDir, 'active-session.md');
  const content = updateFrontmatter('# Active Session\n', {
    palee_schema: 1,
    session_id: session.session_id,
    topic_id: session.topic_id,
    started_at: session.started_at,
    updated_at: formatDateOnly(new Date()),
  });
  let expectedFingerprint: string | null = null;
  let expectExists = true;
  try {
    expectedFingerprint = computeFingerprint(fs.readFileSync(statePath, 'utf8'));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') expectExists = false;
    else throw err;
  }
  await atomicWrite(vaultPath, statePath, content, expectedFingerprint, { expectExists });
  return statePath;
}

/**
 * Removes the canonical in-progress marker after the session is recorded.
 *
 * @remarks
 * The unlink runs under the marker's target lock — the same one
 * `writeActiveSession`'s `atomicWrite` takes. A lock held by a live writer is
 * not an error here: the clear is skipped and a later `session end` re-clears
 * through the already-recorded path.
 */
async function clearActiveSession(vaultPath: string): Promise<void> {
  // `getPaleeDir`, not a bare `path.join` (#544): with `.palee` planted as a
  // junction the unguarded `unlinkSync` deleted the marker outside the vault.
  // The containment assertion runs before the `mkdirSync` and before the `Lock`
  // is constructed, so a planted link is refused without creating anything.
  const paleeDir = getPaleeDir(vaultPath);
  const statePath = path.join(paleeDir, 'active-session.md');

  // The marker is an `atomicWrite` target, so the unlink takes the same target
  // lock (#544): lockless it raced a concurrent `session start` mid-rename —
  // resurrecting the marker after `end` reported success, or surfacing
  // EPERM/EBUSY on Windows. Contentions yield like `resetHotMemory`: a live
  // writer is re-creating the marker, which is exactly when clearing it would
  // be wrong.
  const lock = new Lock(vaultPath, statePath);
  let lockAcquired = false;
  try {
    try {
      await lock.acquire();
      lockAcquired = true;
    } catch (err: unknown) {
      if (isConflictError(err)) return;
      throw err;
    }
    try {
      fs.unlinkSync(statePath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  } finally {
    if (lockAcquired) {
      lock.release();
    }
  }
}

/**
 * Safely resets or deletes the active working memory file (`.palee/hot.md`).
 *
 * @param vaultPath - Vault root path
 * @returns Absolute path to `hot.md`
 * @remarks Deletes `hot.md` if it exists, ignoring missing file errors. The unlink
 * is taken under the same target lock every other `hot.md` mutation goes through,
 * so it cannot pull the file out from under a concurrent `atomicWrite` mid-rename.
 * A lock held by another live process is not an error here: the reset is skipped
 * and the caller's rebuild writes the replacement through that lock.
 * @example
 * ```typescript
 * await resetHotMemory('/vault');
 * ```
 */
async function resetHotMemory(vaultPath: string): Promise<string> {
  const paleeDir = getPaleeDir(vaultPath);
  const hotPath = path.join(paleeDir, 'hot.md');

  // Contention must not escape as `ECONFLICT`: this is the recovery step for a
  // corrupt `hot.md`, and INV-45 requires that path to rebuild rather than fail.
  // A live lock means some other process is maintaining the file right now, which
  // is the healthy case, so the reset yields and `rebuildHotAndIndex` — the only
  // caller's next statement — overwrites it under the same lock. Letting the error
  // through would turn a recoverable vault into exit 4.
  const lock = new Lock(vaultPath, hotPath);
  let lockAcquired = false;
  try {
    try {
      await lock.acquire();
      lockAcquired = true;
    } catch (e: unknown) {
      if (isConflictError(e)) return hotPath;
      throw e;
    }

    if (fs.existsSync(hotPath)) {
      try {
        fs.unlinkSync(hotPath);
      } catch (e: unknown) {
        const err = e as NodeError;
        if (err.code !== 'ENOENT') throw err;
      }
    }
  } finally {
    if (lockAcquired) {
      lock.release();
    }
  }

  return hotPath;
}

/**
 * The draft gate both derived views apply: a session file that carries a
 * `session_id` which is not a `DRAFT-*` placeholder and is not `status: draft`.
 *
 * @remarks
 * Extracted so `regenerateIndex` and `rebuildHotAndIndex` cannot drift apart on
 * what history is (ADR-0019). A note failing this is not a candidate at all, so
 * it is never counted as skipped either: an in-progress draft is not a session
 * the learner lost.
 */
function isSessionCandidate(
  frontmatter: Record<string, unknown> | null
): frontmatter is Record<string, unknown> {
  return (
    frontmatter !== null &&
    Boolean(frontmatter.session_id) &&
    !String(frontmatter.session_id).startsWith('DRAFT-') &&
    frontmatter.status !== 'draft'
  );
}

/**
 * The eligibility predicate both derived views apply to a confirmed session:
 * {@link isSessionCandidate} plus the strict `palee_schema` gate.
 *
 * @remarks
 * `hot.md` and `index.md` are two views of one rebuild pass, so a session the
 * index refuses to list must not be the `last_session` hot memory points at
 * (#542). The schema check mirrors `readHotMemory` (#361): an unknown or missing
 * `palee_schema` is never coerced to 1.
 */
function isConfirmedSession(
  frontmatter: Record<string, unknown> | null
): frontmatter is Record<string, unknown> {
  return isSessionCandidate(frontmatter) && frontmatter.palee_schema === SUPPORTED_SCHEMA_VERSION;
}

/**
 * One read of the sessions directory, shared by both derived views.
 *
 * @remarks
 * `hot.md` needs the newest confirmed session and `index.md` needs every
 * confirmed session's row, and each used to walk `S-*.md` on its own — stat,
 * read and YAML-parse every file twice per rebuild (#565 P2-09). Sessions grow
 * without bound, so `session end`, draft save/discard and `validate --fix` all
 * paid O(2N). A single pass also makes the two files one snapshot of the
 * directory: the index cannot list a session the hot memory never saw.
 */
interface SessionScan {
  /** Confirmed sessions in ascending filename order. */
  sessions: (SessionRecord & { fileStem: string })[];
  /** Confirmed sessions skipped because they were unreadable or unsupported. */
  skippedCount: number;
  /** The newest confirmed session, as `hot.md` selects it, or `null`. */
  newest: { file: string; frontmatter: Record<string, unknown>; body: string } | null;
}

/**
 * Reads every `S-*.md` once and returns what both derived views need.
 *
 * @param sessionsDir - The vault's `.palee/sessions` directory
 * @returns Confirmed-session rows, the skip count, and the newest session
 *
 * @remarks
 * Ascending filename order, as `loadSessions` uses, so two sessions that share
 * a `started_at` resolve to the same one on every OS instead of to whatever
 * order `readdir` returned. The newest-session comparison stays `>=`: an
 * unparseable `started_at` ranks at -Infinity, so under `>` a vault whose
 * sessions all carry unreadable dates would select nothing and erase hot memory
 * (BUG-005). Skip counting matches what `index.md` has always reported: a
 * parse error, an unsupported schema and an unreadable file are each one skip,
 * while a draft is not a candidate and is never counted. Both views apply the
 * same confirmed-session predicate here, schema gate included, so a session the
 * index skips is never `hot.md`'s `last_session` (#542).
 */
function scanSessions(sessionsDir: string): SessionScan {
  const sessions: (SessionRecord & { fileStem: string })[] = [];
  let skippedCount = 0;
  let newest: SessionScan['newest'] = null;
  // Lowest possible rank, so a parseable timestamp of any era (including
  // pre-1970) outranks an unparseable one instead of being filtered out.
  let newestTime = -Infinity;

  if (!fs.existsSync(sessionsDir)) return { sessions, skippedCount, newest };

  const files = fs.readdirSync(sessionsDir).sort();
  for (const file of files) {
    if (!file.startsWith('S-') || !file.endsWith('.md')) continue;
    const filePath = path.join(sessionsDir, file);
    try {
      const stat = fs.statSync(filePath);
      if (stat.size === 0) continue;
      const content = fs.readFileSync(filePath, 'utf8');
      const { frontmatter, body, error } = parseFrontmatter(content);
      // Corrupt frontmatter on a non-empty S- file: a session we cannot read.
      // Count it rather than dropping it silently (#362).
      if (error) {
        skippedCount++;
        continue;
      }
      // An in-progress draft is not a session the learner lost (#361, #362).
      if (!isSessionCandidate(frontmatter)) continue;
      // Strict schema gate mirroring readHotMemory (#361): do not coerce an
      // unknown/missing palee_schema to 1. Skip and count instead.
      if (!isConfirmedSession(frontmatter)) {
        skippedCount++;
        continue;
      }
      sessions.push({
        palee_schema: frontmatter.palee_schema as number,
        session_id: frontmatter.session_id as string,
        topic_id: (frontmatter.topic_id as string) || 'unknown',
        started_at: (frontmatter.started_at as string) || '',
        ended_at: (frontmatter.ended_at as string) || '',
        status: 'completed',
        // The wikilink ref must be the filename stem, not
        // frontmatter.session_id: the session loader derives IDs from the
        // filename (the only reliable signal when the two disagree), and
        // valid-session-index checks refs against that ID space (#359).
        fileStem: sessionStem(file),
      });
      const parsedTime = new Date((frontmatter.started_at as string) || 0).getTime();
      const time = Number.isNaN(parsedTime) ? Number.NEGATIVE_INFINITY : parsedTime;
      if (time >= newestTime) {
        newestTime = time;
        newest = { file: filePath, frontmatter, body };
      }
    } catch {
      // Unreadable session file (IO error). Count it so the total does not
      // silently undercount, but never delete or mutate session files during a
      // rebuild (#362).
      skippedCount++;
    }
  }

  return { sessions, skippedCount, newest };
}

/**
 * Rebuilds `.palee/index.md` listing all confirmed study sessions in reverse chronological order.
 *
 * @param vaultPath - Vault root path
 * @param scanned - The rebuild's shared session scan, when the caller has one
 * @returns Absolute path to `index.md`
 * @remarks Reads all confirmed session files and aggregates them into a markdown index with frontmatter.
 * @example
 * ```typescript
 * const indexPath = await regenerateIndex('/vault');
 * ```
 */
async function regenerateIndex(vaultPath: string, scanned?: SessionScan): Promise<string> {
  const paleeDir = getPaleeDir(vaultPath);
  const indexPath = path.join(paleeDir, 'index.md');
  const { sessions, skippedCount } = scanned ?? scanSessions(getSessionsDir(vaultPath));

  // Sort a copy newest first with NaN protection: `scanned` is shared with the
  // hot-memory view, and the scan's own contract is ascending filename order.
  const sortedSessions = [...sessions].sort((a, b) => {
    const timeA = a.started_at ? new Date(a.started_at).getTime() : 0;
    const timeB = b.started_at ? new Date(b.started_at).getTime() : 0;
    const safeA = Number.isNaN(timeA) ? 0 : timeA;
    const safeB = Number.isNaN(timeB) ? 0 : timeB;
    return safeB - safeA;
  });

  let indexBody = '# PALEE Session Index\n\n';
  if (sortedSessions.length === 0) {
    indexBody += 'No confirmed sessions recorded.\n';
  } else {
    indexBody += `Total Sessions: ${sortedSessions.length}\n\n`;
    for (const s of sortedSessions) {
      const dateStr = s.started_at ? s.started_at.split('T')[0] : 'Unknown date';
      indexBody += `- [[${s.fileStem}]] - Topic: ${s.topic_id} (${dateStr})\n`;
    }
  }
  if (skippedCount > 0) {
    indexBody += `\nSkipped (unreadable or unsupported schema): ${skippedCount}\n`;
  }

  const frontmatterObj: Record<string, unknown> = {
    palee_schema: 1,
    type: 'session_index',
    updated_at: formatDateOnly(new Date()),
  };

  const content = updateFrontmatter(indexBody, frontmatterObj);
  let expectedFingerprint: string | null = null;
  // Same modelling as `updateHotMemory`: a missing `index.md` is an expectation of
  // absence, so a concurrent rebuild that created it in the meantime conflicts
  // instead of being overwritten (#327).
  let expectExists = true;
  try {
    expectedFingerprint = computeFingerprint(fs.readFileSync(indexPath, 'utf8'));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      expectExists = false;
    } else {
      throw err;
    }
  }

  await atomicWrite(vaultPath, indexPath, content, expectedFingerprint, { expectExists });
  return indexPath;
}

/**
 * Re-scans all session files on disk and rebuilds both `hot.md` and `index.md`.
 *
 * @param vaultPath - Vault root path
 * @returns Promise resolving when rebuilding completes
 * @remarks Finds the newest completed session file and generates active hot memory and session index.
 * @example
 * ```typescript
 * await rebuildHotAndIndex('/vault');
 * ```
 */
async function rebuildHotAndIndex(vaultPath: string): Promise<void> {
  // One scan feeds both views (#565 P2-09): its rows go to `index.md` below and
  // its newest confirmed session becomes `hot.md`. Both files describe the same
  // snapshot, so they cannot disagree about which sessions exist.
  const scanned = scanSessions(getSessionsDir(vaultPath));
  const newestSession = scanned.newest;

  const activeSession = readActiveSession(vaultPath);
  if (newestSession) {
    // Derive the id from the filename stem, not frontmatter.session_id: hot.md
    // is validated against the same filename-derived ID space as the index
    // (valid-hot-memory checks fm.last_session there), so a disagreeing
    // session_id would leave a dangling reference (#359).
    const lastSessionId = sessionStem(newestSession.file);
    const activeTopicId = activeSession?.topic_id || null;
    // #329: `hot.md` is derived from this note, so its `started_at` has to agree with
    // the note it came from. Dropping the fifth argument let `updateHotMemory`'s
    // default blank the field on every rebuild. Normalize through `Date` so the
    // session/hot full ISO form (ms + `Z`) is what lands in `hot.md` — never the
    // `YYYY-MM-DD` shape the review/due fields use — and keep an absent or
    // unparseable start as `null` rather than the string "null" (BUG-005: such a
    // note is still selected, so it must still yield a usable working memory).
    const rawStarted = activeSession?.started_at;
    let newestStartMs = Number.NaN;
    if (typeof rawStarted === 'string') {
      newestStartMs = Date.parse(rawStarted.trim());
    }
    const startedAt = Number.isNaN(newestStartMs) ? null : new Date(newestStartMs).toISOString();
    await updateHotMemory(
      vaultPath,
      lastSessionId,
      activeTopicId,
      newestSession.body,
      startedAt
    );
  } else {
    await updateHotMemory(
      vaultPath,
      null,
      activeSession?.topic_id || null,
      activeSession ? 'Active learning session in progress.' : 'No learning history recorded yet.',
      activeSession?.started_at || null
    );
  }

  await regenerateIndex(vaultPath, scanned);
}

/** Maximum retry attempts when writeDraftCheckpoint encounters an OCC conflict (#358). */
const MAX_CHECKPOINT_ATTEMPTS = 3;
const CHECKPOINT_RETRY_BASE_MS = 50;
const CHECKPOINT_RETRY_JITTER = 0.25;
const CHECKPOINT_RETRY_MAX_MS = 300;

/**
 * Writes an intermediate draft checkpoint for an in-progress study session (`.palee/sessions/DRAFT-S-*.md`).
 *
 * @param vaultPath - Vault root path
 * @param draftId - Draft ID (`DRAFT-S-*`)
 * @param sessionData - Session metadata
 * @param bodyContent - Draft notes content
 * @returns Absolute path to the written draft checkpoint file
 * @remarks Draft checkpoints persist temporary learning state to prevent data loss on unexpected exits.
 * @example
 * ```typescript
 * const draftFile = await writeDraftCheckpoint('/vault', 'DRAFT-S-1a2b', { topic_id: 't-1', started_at: '2026-08-30T10:00:00Z' }, 'Draft body');
 * ```
 */
async function writeDraftCheckpoint(
  vaultPath: string,
  draftId: string,
  sessionData: { topic_id: string; started_at: string },
  bodyContent: string
): Promise<string> {
  const sessionsDir = getSessionsDir(vaultPath);
  const filePath = path.join(sessionsDir, `${draftId}.md`);

  const frontmatterObj: Record<string, unknown> = {
    palee_schema: 1,
    session_id: draftId,
    topic_id: sessionData.topic_id,
    started_at: sessionData.started_at,
    ended_at: null,
    status: 'draft',
  };

  const content = updateFrontmatter(`# Draft Session: ${draftId}\n\n${bodyContent.trim()}`, frontmatterObj);

  // A checkpoint's whole purpose is crash recovery, so an OCC conflict must not
  // lose the write: re-read the fingerprint and rewrite instead of propagating
  // ECONFLICT (#358). Bounded retries — a writer that never stops winning means
  // live contention, and spinning forever is worse than surfacing the failure.
  // Note: the retry winner deliberately wins and overwrites with this writer's
  // pre-rendered snapshot (same-session duplicate crash recovery), not a merge.
  let lastConflict: unknown = null;
  for (let attempt = 1; attempt <= MAX_CHECKPOINT_ATTEMPTS; attempt++) {
    let expectedFingerprint: string | null = null;
    // A draft checkpoint is written twice for the same id (first checkpoint, then
    // refresh), so absence is only the first case; stating it keeps the OCC guard on
    // in both (#327).
    let expectExists = true;
    try {
      expectedFingerprint = computeFingerprint(fs.readFileSync(filePath, 'utf8'));
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        expectExists = false;
      } else {
        throw err;
      }
    }

    try {
      await atomicWrite(vaultPath, filePath, content, expectedFingerprint, { expectExists });
      return filePath;
    } catch (err: unknown) {
      if (!isConflictError(err)) {
        throw err;
      }
      lastConflict = err;
      // Back off with jitter before re-contending, so a busy winning writer is not
      // met head-to-head on every re-read/re-write (the atomic-write retry idiom).
      // Never sleep after the final attempt — that path just throws the conflict.
      if (attempt < MAX_CHECKPOINT_ATTEMPTS) {
        const baseDelay = CHECKPOINT_RETRY_BASE_MS * attempt;
        const jittered = baseDelay + (Math.random() * 2 - 1) * baseDelay * CHECKPOINT_RETRY_JITTER;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, Math.max(0, Math.min(jittered, CHECKPOINT_RETRY_MAX_MS)));
        });
      }
    }
  }
  throw lastConflict;
}

/**
 * Discovers all active draft checkpoint files in `.palee/sessions/`.
 *
 * @param vaultPath - Vault root path
 * @returns Array of absolute file paths to active draft notes
 * @remarks Scans the sessions directory for files prefixed with `DRAFT-S-`.
 * @example
 * ```typescript
 * const drafts = getDrafts('/vault');
 * ```
 */
function getDrafts(vaultPath: string): string[] {
  const sessionsDir = getSessionsDir(vaultPath);
  if (!fs.existsSync(sessionsDir)) return [];

  const files = fs.readdirSync(sessionsDir).sort();
  return files
    .filter(f => f.startsWith('DRAFT-S-') && f.endsWith('.md'))
    .map(f => path.join(sessionsDir, f));
}

/**
 * Handles resolution of an unfinished session draft.
 *
 * @param vaultPath - Vault root path
 * @param draftPath - Path to draft checkpoint note
 * @param action - Action to take: `'save'`, `'discard'`, `'resume'`, or `'ignore'`
 * @param onSkip - Optional callback invoked with the skip reason when unlink is skipped
 * @returns Promise resolving to `true` when the draft reached the state the
 *   action asked for — unlinked (`discard`, `save`), or deliberately kept
 *   (`resume`, `ignore`) — and `false` when a requested unlink was skipped
 *   because the target's lock is held by a live writer or the draft changed
 *   before `save` could retire it, leaving the draft in place
 * @remarks If saving, validates draft start recency (clamping timestamps in the future or older than 24h).
 * @example
 * ```typescript
 * await recoverDraft('/vault', '/vault/.palee/sessions/DRAFT-S-1a2b.md', 'save');
 * ```
 */
async function recoverDraft(
  vaultPath: string,
  draftPath: string,
  action: DraftRecoveryAction,
  onSkip?: (reason: 'locked' | 'fingerprint_mismatch') => void
): Promise<boolean> {
  if (!fs.existsSync(draftPath)) return true; // Already gone — the requested end state holds.

  if (action === 'discard') {
    // A `false` here means the target lock is held: the draft stays for its
    // holder, and the caller must treat the choice as not yet applied.
    return deleteSessionNote(vaultPath, draftPath, undefined, onSkip);
  }

  if (action === 'ignore') {
    return true; // Deliberate keep — the draft is resolved by choice.
  }

  if (action === 'save') {
    const content = fs.readFileSync(draftPath, 'utf8');
    const { frontmatter, body } = parseFrontmatter(content);
    const newSessionId = generateSessionId();

    const topicId = frontmatter ? (frontmatter.topic_id as string) || 'unknown' : 'unknown';
    const rawStarted = frontmatter && typeof frontmatter.started_at === 'string' ? frontmatter.started_at.trim() : '';
    const nowIso = new Date().toISOString();
    const nowTime = new Date(nowIso).getTime();
    const draftStart = rawStarted && !Number.isNaN(new Date(rawStarted).getTime()) ? new Date(rawStarted).getTime() : nowTime;
    let parsedStart = draftStart;

    // Clock skew tolerance mirrors src/cli/session.ts: a start timestamp within
    // 60s of now (future or past) is accepted as-is; more than 60s in the
    // future clamps to now, and stale drafts (older than 24h) clamp to
    // now - 24h per the documented recovery rule.
    if (parsedStart > nowTime + 60000) {
      parsedStart = nowTime;
    } else if (nowTime - parsedStart > 24 * 60 * 60 * 1000) {
      parsedStart = nowTime - 24 * 60 * 60 * 1000;
    }

    // A start this run derived from "now" — clamped, or the fallback for a draft
    // with no usable `started_at` — is not stable across runs, so the legacy identity
    // match below must not require it to repeat exactly.
    const startDerivedFromNow =
      parsedStart !== draftStart || !rawStarted || Number.isNaN(new Date(rawStarted).getTime());
    const startedAt = new Date(parsedStart).toISOString();
    const endedAt = nowIso;
    const durationMs = Math.max(0, new Date(endedAt).getTime() - parsedStart);
    const durationMinutes = Number.isFinite(durationMs) ? Math.round(durationMs / 60000) : 0;

    // #328 idempotence. Saving is not one transaction: a pass can die after the
    // session note reaches the vault but before the draft is retired, leaving both
    // files, and the next run then has to tell "already saved" from "not yet saved".
    // The session frontmatter carries no provenance key back to the draft, and adding
    // one would change the pinned session format (and every fingerprint of it), so
    // `save` appends a `Draft checkpoint: <file> [fingerprint: <sha256>]` marker to
    // the session note body (the same marker format `session end` writes). On retry,
    // the marker line naming this exact fingerprint proves that neither notes nor
    // metadata (`started_at`, `topic_id`) changed since the saved snapshot — even
    // when a stale draft's clamped `started_at` shifts between runs, or when a
    // refreshed draft falls inside the ±60s window. Likewise, if a prior `session end`
    // already recorded that exact checkpoint before a lock prevented cleanup, Save
    // reuses that completed note and retires the leftover draft instead of writing a
    // duplicate session. Legacy completed notes without a versioned marker fall back
    // to matching the `# Draft Session: <id>` heading and exact body.
    const draftFileName = path.basename(draftPath);
    const draftFingerprint = computeFingerprint(content);
    const draftHeading = `# Draft Session: ${path.basename(draftPath, '.md')}`;
    const draftBody = body.trim();
    const snapshotMarker = formatCheckpointMarker(draftFileName, draftFingerprint);
    const savedNoteBody = draftBody ? `${draftBody}\n\n${snapshotMarker}` : snapshotMarker;
    // `writeSessionNote` prepends a single `# Session: <session_id>` line to
    // `savedNoteBody`. Peel off only that generated outer envelope so user-authored
    // `# Session:` or `# Draft Session:` headings inside the draft remain part
    // of the comparison and a heading-only refresh is never treated as saved.
    const stripSessionEnvelope = (sessionId: string, candidateBody: string): string | null => {
      const prefix = `# Session: ${sessionId}`;
      if (!candidateBody.startsWith(prefix)) return null;
      const afterPrefix = candidateBody.slice(prefix.length);
      if (afterPrefix !== '' && !afterPrefix.startsWith('\n') && !afterPrefix.startsWith('\r\n')) {
        return null;
      }
      return afterPrefix.replace(/^(?:\r?\n)+/, '').trim();
    };
    // ±60s is the same clock-skew tolerance the clamp above uses. The window spans the
    // draft's own start, this pass's resolution, and the draft's last checkpoint,
    // because a stale or future-dated draft clamps to the *then*-current instant: any
    // earlier pass resolved somewhere inside that span, never outside it.
    let draftMtimeMs = Number.NaN;
    try {
      draftMtimeMs = fs.statSync(draftPath).mtimeMs;
    } catch {
      // The draft vanished between the read and here; fall through to the write, which
      // is today's behaviour and never loses the notes in front of us.
    }
    const acceptedStartLow = Math.min(
      draftStart,
      parsedStart,
      ...(Number.isNaN(draftMtimeMs) ? [] : [draftMtimeMs])
    ) - 60000;
    const acceptedStartHigh = Math.max(draftStart, parsedStart) + 60000;
    let alreadySavedSessionId: string | null = null;
    const sessionsDir = getSessionsDir(vaultPath);
    // Versioned evidence outranks any legacy match, across every confirmed note. If a
    // note records another revision of this draft, a markerless note cannot prove the
    // current revision was saved, however well its body matches — so the legacy
    // fallbacks are disabled entirely. Computed once, before the candidate scan, so
    // filename order cannot decide the outcome.
    let legacyReuseVetoed = false;
    if (fs.existsSync(sessionsDir)) {
      for (const file of fs.readdirSync(sessionsDir).sort()) {
        if (!file.startsWith('S-') || !file.endsWith('.md')) continue;
        try {
          const other = parseFrontmatter(fs.readFileSync(path.join(sessionsDir, file), 'utf8'));
          const otherFm = other.frontmatter;
          if (!isConfirmedSession(otherFm) || otherFm.status !== 'completed') continue;
          if (String(otherFm.topic_id ?? 'unknown') !== topicId) continue;
          const recordsOtherRevision = other.body
            .split(/\r?\n/)
            .map((line) => line.trim())
            .some((line) => isVersionedCheckpointMarker(line, draftFileName) && line !== snapshotMarker);
          if (recordsOtherRevision) {
            legacyReuseVetoed = true;
            break;
          }
        } catch {
          // An unreadable note cannot veto a match.
        }
      }
    }
    if (fs.existsSync(sessionsDir)) {
      // Ascending filename order, as every other scan in this module uses.
      for (const file of fs.readdirSync(sessionsDir).sort()) {
        if (!file.startsWith('S-') || file.startsWith('DRAFT-S-') || !file.endsWith('.md')) continue;
        const candidatePath = path.join(sessionsDir, file);
        try {
          const candidateStat = fs.statSync(candidatePath);
          if (candidateStat.size === 0) continue;
          const candidate = parseFrontmatter(fs.readFileSync(candidatePath, 'utf8'));
          const fm = candidate.frontmatter;
          if (!isConfirmedSession(fm) || typeof fm.session_id !== 'string') continue;
          if (fm.status !== 'completed') continue;
          if (String(fm.topic_id ?? 'unknown') !== topicId) continue;
          // Marker lines are matched on the raw body, so a note the learner edited
          // (a line added above the generated heading, the heading itself removed)
          // still reports which revision it consumed. The generated envelope matters
          // only to the legacy body comparisons below.
          const rawLines = candidate.body.split(/\r?\n/);
          const trimmedLines = rawLines.map((line) => line.trim());
          const versionedMarkerIndexes: number[] = [];
          for (const [index, line] of trimmedLines.entries()) {
            if (isVersionedCheckpointMarker(line, draftFileName)) {
              versionedMarkerIndexes.push(index);
            }
          }
          if (versionedMarkerIndexes.length > 0) {
            const exactIndex = versionedMarkerIndexes.find((index) => trimmedLines[index] === snapshotMarker);
            if (exactIndex === undefined) {
              // A completed session recording another revision of this draft cannot
              // satisfy the refreshed checkpoint on disk, and no weaker signal is
              // consulted — a versioned marker is authoritative.
              continue;
            }
            // A marker names a revision; it does not prove the notes are here.
            // `session end` records consumption markers for checkpoints whose bodies
            // it never copies, so reusing such a note on an explicit Save would
            // delete the draft's notes without storing them anywhere (#565 review).
            // Reuse only when this note actually carries the notes it claims.
            // Line endings belong to the writer, not the learner: normalize both
            // sides, then accept either the exact notes or the notes appearing as the
            // tail of what precedes the marker. `save` writes the notes verbatim, but
            // a learner may have added a preamble above them while editing the saved
            // note; the exact marker already proves the revision, and this check only
            // asks whether the notes are here. A summary that merely precedes the
            // marker still fails, because it does not end with the notes.
            const normalizeEndings = (text: string): string => text.replace(/\r\n?/g, '\n');
            const linesBeforeMarker = rawLines.slice(0, exactIndex);
            const linesAfterMarker = rawLines.slice(exactIndex + 1);
            // `writeSessionNote` prepends exactly one `# Session: <id>` line, so strip
            // that one line and only that one — by position. Filtering every matching
            // line would also remove an identical heading the learner copied into the
            // notes, which then reads as a mismatch and duplicates the session. Blank
            // lines above the envelope are tolerated; it is still the first content line.
            const firstContentIndex = linesBeforeMarker.findIndex((line) => line.trim() !== '');
            const hasEnvelope =
              firstContentIndex !== -1 &&
              linesBeforeMarker[firstContentIndex]?.trim() === `# Session: ${fm.session_id}`;
            const noteLines = hasEnvelope ? linesBeforeMarker.slice(firstContentIndex + 1) : linesBeforeMarker;
            // The notes may sit above or below the marker once a learner has edited the
            // note, so look for them anywhere outside it — line-aligned, with CRLF/CR
            // normalized. A note carrying only the marker (the `session end` shape) has
            // no notes and still does not qualify.
            const noteText = normalizeEndings([...noteLines, ...linesAfterMarker].join('\n').trim());
            const savedNotes = normalizeEndings(draftBody);
            const carriesNotes =
              savedNotes === '' ? noteText === '' : `\n${noteText}\n`.includes(`\n${savedNotes}\n`);
            if (carriesNotes) {
              alreadySavedSessionId = fm.session_id;
              break;
            }
            continue;
          }
          const envelopeBody = stripSessionEnvelope(fm.session_id, candidate.body);
          if (envelopeBody === null) continue;
          const rawCandidateStart = typeof fm.started_at === 'string' ? fm.started_at.trim() : '';
          const candidateStartMs = rawCandidateStart ? new Date(rawCandidateStart).getTime() : Number.NaN;
          if (Number.isNaN(candidateStartMs)) continue;
          if (candidateStartMs < acceptedStartLow || candidateStartMs > acceptedStartHigh) continue;
          // Legacy notes carry no revision marker, so identity has to be proven from
          // what they do record. Two independent signals are available: the start
          // instant, when this run can state it (an exact match proves a genuine
          // retry), and the note's write order relative to the draft's — the note
          // must not predate the draft's last write. A derived start (a clamp, or an
          // unusable `started_at`) cannot supply the first, so the second is required
          // there: a metadata-only refresh makes the draft newer than the note, and
          // retiring it would keep the old start time. With no usable mtime there is
          // no proof at all, so the retry writes a new session rather than retiring
          // anything. Compared as instants, so another legal ISO spelling of the same
          // instant still matches.
          if (!startDerivedFromNow && candidateStartMs !== parsedStart) continue;
          // Strictly later, not "at least as new": equal timestamps cannot separate a
          // genuine retry from a metadata refresh written in the same tick, so the
          // revision is unproven and the retry writes a new session instead of
          // retiring one. Coarse filesystems can therefore cost a duplicate here; a
          // retired draft cannot be recovered.
          if (startDerivedFromNow && !(candidateStat.mtimeMs > draftMtimeMs)) continue;
          if (!legacyReuseVetoed && candidate.body.includes(draftHeading) && envelopeBody === draftBody) {
            alreadySavedSessionId = fm.session_id;
            break;
          }
          // Empty notes carry no identifying signal: an empty `draftBody` would
          // match any no-notes completed session of this topic in the window,
          // so with drafts scanned in filename order (not creation order) an
          // older draft could be read as "already saved" by a newer draft's
          // session and silently dropped (#329). Require non-empty notes here;
          // a no-notes retry is still caught by the draft-id heading match above,
          // and the only cost is a possible duplicate for a hand-edited,
          // headingless, note-less draft — never a lost session.
          if (
            !legacyReuseVetoed &&
            draftBody !== '' &&
            !Number.isNaN(draftMtimeMs) &&
            envelopeBody === draftBody &&
            candidateStat.mtimeMs >= draftMtimeMs
          ) {
            alreadySavedSessionId = fm.session_id;
            break;
          }
        } catch {
          // Unreadable candidate: never block recovery over a note we cannot read.
        }
      }
    }

    if (alreadySavedSessionId === null) {
      await writeSessionNote(vaultPath, {
        session_id: newSessionId,
        topic_id: topicId,
        started_at: startedAt,
        ended_at: endedAt,
        duration_minutes: durationMinutes,
      }, savedNoteBody);
    }

    // #328 ordering. `rebuildHotAndIndex` regenerates `.palee/hot.md` and
    // `.palee/index.md` from the session files, so a throw there costs nothing
    // permanent — the next rebuild reconciles it. Retiring the draft first is what
    // made the failure unrecoverable: it destroyed the only marker that recovery was
    // still pending while leaving the derived views unwritten. The draft is therefore
    // retired last, once the canonical note exists and the views agree with it; if
    // the unlink itself fails the draft survives and the pass above recognises the
    // session it already produced instead of minting a second one.
    await rebuildHotAndIndex(vaultPath);
    return deleteSessionNote(vaultPath, draftPath, draftFingerprint, onSkip);
  }

  if (action === 'resume') {
    // Keep draft for resumption — resolved by choice.
    return true;
  }

  // Unreachable: `DraftRecoveryAction` is a closed union and every member returned
  // above. A new member is a compile error here rather than a silent unresolved
  // draft, which is a stronger guarantee than a fallback statement could give.
  const unhandledAction: never = action;
  throw new Error(`Unhandled draft recovery action: ${String(unhandledAction)}`);
}

/**
 * Retrieves all active draft checkpoints matching a specific topic ID.
 *
 * @param vaultPath - Vault root path
 * @param topicId - Topic ID
 * @returns Array of matching draft records with path, started_at timestamp, body, and full-note fingerprint
 * @remarks Filters all existing draft checkpoints by `topic_id`.
 * @example
 * ```typescript
 * const topicDrafts = getTopicDrafts('/vault', 'topic-123');
 * ```
 */
function getTopicDrafts(vaultPath: string, topicId: string): Array<{ path: string; started_at: string; body: string; fingerprint: string }> {
  const drafts = getDrafts(vaultPath);
  const matches: Array<{ path: string; started_at: string; body: string; fingerprint: string }> = [];
  for (const draftPath of drafts) {
    try {
      const content = fs.readFileSync(draftPath, 'utf8');
      const { frontmatter, body } = parseFrontmatter(content);
      if (frontmatter && frontmatter.topic_id === topicId) {
        matches.push({
          path: draftPath,
          started_at: (frontmatter.started_at as string) || '',
          body,
          fingerprint: computeFingerprint(content),
        });
      }
    } catch {
      // ignore read errors
    }
  }
  return matches;
}

/**
 * Prefix every consumed-checkpoint marker line starts with.
 *
 * @remarks
 * One writer and two readers share this format — `session end` and `save` record it,
 * `recoverDraft`'s retry match and {@link getConsumedDraftPaths} parse it — so the
 * shape lives in one place instead of being spelled at each site.
 */
const CHECKPOINT_MARKER_PREFIX = 'Draft checkpoint: ';

/**
 * Formats the marker line a completed session note records for the draft revision it consumed.
 *
 * @param draftFileName - Basename of the draft checkpoint file
 * @param fingerprint - Full-note fingerprint of the revision that was consumed
 * @returns The marker line, without a trailing newline
 */
function formatCheckpointMarker(draftFileName: string, fingerprint: string): string {
  return `${CHECKPOINT_MARKER_PREFIX}${draftFileName} [fingerprint: ${fingerprint}]`;
}

/** Prefix that begins a versioned marker line for one draft file. */
function checkpointMarkerPrefix(draftFileName: string): string {
  return `${CHECKPOINT_MARKER_PREFIX}${draftFileName} [fingerprint: `;
}

/** A legacy path-only marker line for one draft file, with no revision attached. */
function checkpointMarkerLine(draftFileName: string): string {
  return `${CHECKPOINT_MARKER_PREFIX}${draftFileName}`;
}

/**
 * Whether a trimmed body line is a versioned marker for the supplied draft file.
 *
 * @param line - One trimmed line of a session note body
 * @param draftFileName - Basename of the draft checkpoint the marker should name
 * @returns `true` when the line is the marker prefix followed by lowercase hex and `]`
 */
function isVersionedCheckpointMarker(line: string, draftFileName: string): boolean {
  const prefix = checkpointMarkerPrefix(draftFileName);
  if (!line.startsWith(prefix) || !line.endsWith(']')) return false;
  // A full lowercase SHA-256, nothing shorter: `isHexFingerprint('a')` once accepted a
  // one-character "digest", which let a hand-edited marker pass as revision evidence.
  return /^[a-f0-9]{64}$/.test(line.slice(prefix.length, -1));
}

/**
 * Returns which supplied draft checkpoints a completed session already records as consumed.
 *
 * @param vaultPath - Vault root path
 * @param drafts - Scanned draft records carrying the fingerprint of the note as read,
 *   or, for callers that hold only paths, the paths themselves
 * @returns The subset of the supplied drafts that a completed session records as consumed
 * @remarks
 * Consumed checkpoints are recorded in the session note body as
 * `Draft checkpoint: <filename> [fingerprint: <sha256>]`. A record is consumed when a
 * completed note carries that exact versioned line, so a checkpoint refreshed at the
 * same path with new content counts as unconsumed. Completed notes written before the
 * versioned form carry only `Draft checkpoint: <filename>`, and that path-only marker
 * still counts as consumed only when no confirmed note records a versioned line for
 * the filename at all: it cannot prove which revision was saved, so versioned evidence
 * anywhere in the vault outranks it, and re-saving is the more expensive mistake.
 *
 * Only a confirmed session — supported `palee_schema`, a non-draft `session_id` — can
 * prove consumption, matching the eligibility rule recovery and the derived views
 * apply. A note this build does not claim as canonical session history is not
 * evidence that a draft was saved (#565 review).
 *
 * A caller that supplies paths alone has no revision to compare, so any marker for
 * that filename counts as consumed; that is the contract this helper shipped with,
 * and it stays available because the helper is part of the exported storage surface.
 */
function getConsumedDraftPaths(vaultPath: string, draftPaths: readonly string[]): Set<string>;
function getConsumedDraftPaths(vaultPath: string, drafts: readonly { path: string; fingerprint: string }[]): Set<string>;
function getConsumedDraftPaths(
  vaultPath: string,
  drafts: readonly string[] | readonly { path: string; fingerprint: string }[]
): Set<string> {
  const records = (drafts as readonly (string | { path: string; fingerprint: string })[]).map(
    (draft): { path: string; fingerprint: string | null } =>
      typeof draft === 'string' ? { path: draft, fingerprint: null } : draft
  );
  const draftMarkers = new Map(records.map((draft) => [path.basename(draft.path), draft]));
  const consumed = new Set<string>();
  if (draftMarkers.size === 0) return consumed;
  const sessionsDir = getSessionsDir(vaultPath);
  if (!fs.existsSync(sessionsDir)) return consumed;
  // Versioned evidence is weighed across every confirmed note before a legacy
  // path-only marker is trusted. An older note may carry the path-only line while a
  // newer one records a different revision of the same file; deciding note-by-note
  // would let the older marker win purely by being read first.
  const exactRevision = new Set<string>();
  const anyVersioned = new Set<string>();
  const legacyMarkerSeen = new Set<string>();
  const pathOnlySeen = new Set<string>();
  for (const file of fs.readdirSync(sessionsDir).sort()) {
    if (!file.startsWith('S-') || !file.endsWith('.md')) continue;
    try {
      const content = fs.readFileSync(path.join(sessionsDir, file), 'utf8');
      const { frontmatter, body } = parseFrontmatter(content);
      if (!isConfirmedSession(frontmatter) || frontmatter.status !== 'completed') continue;
      const bodyLines = body.split(/\r?\n/).map((line) => line.trim());
      for (const [name, draft] of draftMarkers) {
        const marker = checkpointMarkerLine(name);
        if (draft.fingerprint === null) {
          // A path-only caller has no revision to match: any marker naming this file
          // counts, which is the behaviour this helper shipped with.
          if (body.includes(marker)) pathOnlySeen.add(draft.path);
          continue;
        }
        if (bodyLines.includes(formatCheckpointMarker(name, draft.fingerprint))) exactRevision.add(draft.path);
        if (bodyLines.some((line) => isVersionedCheckpointMarker(line, name))) anyVersioned.add(draft.path);
        if (bodyLines.includes(marker)) legacyMarkerSeen.add(draft.path);
      }
    } catch {
      // An unreadable completed note cannot prove that this draft was consumed.
    }
  }
  for (const draft of records) {
    if (draft.fingerprint === null) {
      if (pathOnlySeen.has(draft.path)) consumed.add(draft.path);
    } else if (exactRevision.has(draft.path) || (legacyMarkerSeen.has(draft.path) && !anyVersioned.has(draft.path))) {
      consumed.add(draft.path);
    }
  }
  return consumed;
}

/** Returns true when a completed session note with the supplied ID exists. */
function hasCompletedSession(vaultPath: string, sessionId: string): boolean {
  if (!/^S-[\w-]+$/.test(sessionId)) return false;
  const sessionPath = path.join(getSessionsDir(vaultPath), `${sessionId}.md`);
  try {
    const { frontmatter } = parseFrontmatter(fs.readFileSync(sessionPath, 'utf8'));
    return frontmatter?.session_id === sessionId && frontmatter.status === 'completed';
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * Deletes draft checkpoints matching a specific topic ID.
 *
 * @param vaultPath - Vault root path
 * @param topicId - Topic ID
 * @param draftPaths - Optional allow-list of the exact draft paths to delete — the
 *   checkpoints the caller's session recorded as consumed
 * @param expectedFingerprints - Optional scanned fingerprints keyed by draft path
 * @returns `deleted` paths, `errors` for failures, and `retained` entries naming the
 *   drafts left on disk and why: `locked` (a live writer holds the target),
 *   `fingerprint_mismatch` (the note changed after the caller scanned it), or
 *   `not_a_draft` (the listed path no longer names a checkpoint of `topicId`)
 * @remarks
 * When `draftPaths` is supplied, only those files are deleted (#565 P3-02): a
 * same-topic draft that appeared after the caller's scan — a concurrent
 * `session draft` on the topic — was never consumed by the caller's session and
 * must survive for the session that holds it. Without the list the historical
 * behavior stands: every same-topic draft present now is deleted. Each listed
 * path is still verified to be a draft of `topicId` before the unlink — a completed
 * session note named by the caller is retained, never unlinked.
 *
 * A draft whose target lock is held by a live writer is left in place
 * (`deleteSessionNote` yields) and reported in `retained`, never counted as deleted
 * or as an error. With `expectedFingerprints`, the full-note fingerprint is checked
 * under that lock; changed drafts and paths without a supplied fingerprint are
 * retained. A listed draft that is already gone is counted as deleted — the goal
 * state holds — while other read errors (EACCES), parse errors, and unlink errors
 * are captured in the returned `errors` array rather than swallowed silently.
 * @example
 * ```typescript
 * const { deleted, errors } = deleteTopicDrafts('/vault', 'topic-123');
 * if (errors.length > 0) { console.warn('Cleanup warnings:', errors); }
 * ```
 */
function deleteTopicDrafts(
  vaultPath: string,
  topicId: string,
  draftPaths?: readonly string[],
  expectedFingerprints?: ReadonlyMap<string, string>
): {
  deleted: string[];
  errors: Array<{ path: string; error: Error }>;
  retained: Array<{ path: string; reason: 'locked' | 'fingerprint_mismatch' | 'not_a_draft' | 'unverified' }>;
} {
  const scopedPaths = draftPaths ? [...new Set(draftPaths)].sort() : null;
  const drafts = scopedPaths ?? getDrafts(vaultPath);
  const deleted: string[] = [];
  const errors: Array<{ path: string; error: Error }> = [];
  const retained: Array<{ path: string; reason: 'locked' | 'fingerprint_mismatch' | 'not_a_draft' | 'unverified' }> = [];

  for (const draftPath of drafts) {
    const expectedFingerprint = expectedFingerprints?.get(draftPath);
    if (expectedFingerprints && expectedFingerprint === undefined) {
      // A listed path with no scanned fingerprint cannot be verified, so it is not
      // deleted — and it is reported, so "cleanup left it" never looks like "cleanup
      // succeeded" to the caller.
      retained.push({ path: draftPath, reason: 'unverified' });
      continue;
    }
    let content: string;
    try {
      content = fs.readFileSync(draftPath, 'utf8');
    } catch (err: unknown) {
      // A listed draft that is already gone is the goal state, not a failure: a
      // concurrent run — or the session that owned it — removed it between the
      // caller's scan and this cleanup. `deleteSessionNote` already reports an
      // absent target as deleted; this applies the same rule one step earlier.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        deleted.push(draftPath);
      } else {
        errors.push({ path: draftPath, error: err as Error });
      }
      continue;
    }
    try {
      const parsedDraft = parseFrontmatter(content);
      const { frontmatter } = parsedDraft;
      if (parsedDraft.error !== undefined) {
        // A checkpoint that became unparseable between the scan and this cleanup is a
        // cleanup failure, not a retention: the documented outcome is the partial-
        // failure channel ("manual cleanup may be needed"), not a notice that calls a
        // damaged file "no longer a checkpoint".
        errors.push({ path: draftPath, error: new Error(parsedDraft.error) });
        continue;
      }
      // A listed path must still be a checkpoint of this topic. The historical
      // re-scan got that guard from `getDrafts`' `DRAFT-S-*.md` filter, which an
      // allow-list bypasses; without it a caller could name a completed session
      // note and have it unlinked. A draft written without a `status` key stays
      // eligible — the filename is what identifies a checkpoint there — but a note
      // that says it is completed never is.
      const isDraftFile = path.basename(draftPath).startsWith('DRAFT-S-') && draftPath.endsWith('.md');
      if (!frontmatter || frontmatter.topic_id !== topicId || !isDraftFile || frontmatter.status === 'completed') {
        retained.push({ path: draftPath, reason: 'not_a_draft' });
        continue;
      }
      let skipReason: 'locked' | 'fingerprint_mismatch' | null = null;
      const removed = deleteSessionNote(vaultPath, draftPath, expectedFingerprint, (reason) => {
        skipReason = reason;
      });
      if (removed) {
        deleted.push(draftPath);
      } else {
        retained.push({ path: draftPath, reason: skipReason ?? 'locked' });
      }
    } catch (err: unknown) {
      errors.push({ path: draftPath, error: err as Error });
    }
  }

  return { deleted, errors, retained };
}

/**
 * Safely unlinks a completed session note or draft checkpoint file within `.palee/sessions/`.
 *
 * @param vaultPath - Vault root path
 * @param targetPath - Path to the session note or draft file
 * @param expectedFingerprint - Optional fingerprint of the complete note the caller consumed
 * @param onSkip - Optional callback invoked with the skip reason when unlink is skipped
 * @returns `true` when the target is gone (unlinked here, or already absent),
 *   `false` when another live process holds its lock or its content no longer
 *   matches `expectedFingerprint`
 * @remarks Validates that the target path does not escape `.palee/sessions/` — before
 * the lock is taken and again after it, so a directory component swapped while the
 * acquisition parked the thread cannot redirect the unlink.
 * The unlink runs under the target's lock — the same one `atomicWrite` on this file
 * takes — so it cannot pull the file out from under a concurrent writer mid-rename
 * (#565 P3-02). A live lock is not an error: like `clearActiveSession`, the unlink
 * is skipped and the target left for whoever holds it, reported to the caller as
 * not-deleted rather than thrown.
 * @example
 * ```typescript
 * if (!deleteSessionNote('/vault', '/vault/.palee/sessions/DRAFT-S-1.md')) {
 *   console.warn('Draft was left in place; ask the caller’s reason channel why.');
 * }
 * ```
 */
function deleteSessionNote(
  vaultPath: string,
  targetPath: string,
  expectedFingerprint?: string,
  onSkip?: (reason: 'locked' | 'fingerprint_mismatch') => void
): boolean {
  const sessionsDir = getSessionsDir(vaultPath);
  const resolvedSessions = fs.realpathSync(sessionsDir);
  let resolvedTarget: string;
  if (fs.existsSync(targetPath)) {
    resolvedTarget = fs.realpathSync(targetPath);
  } else {
    const parentDir = path.dirname(targetPath);
    const resolvedParent = fs.existsSync(parentDir) ? fs.realpathSync(parentDir) : path.resolve(parentDir);
    resolvedTarget = path.join(resolvedParent, path.basename(targetPath));
  }

  // Boundary check: ensure target is within .palee/sessions/. This is the storage
  // layer's own predicate, so the unlink guard, `atomicWrite` and the lock key answer
  // "is this the same note?" identically — a hand-rolled prefix test disagreed with
  // them on Windows, where it refused a legitimately in-vault path whose spelling
  // differs in case.
  if (!isWithinVault(resolvedSessions, resolvedTarget)) {
    throw new Error(`Security error: Cannot delete session file outside sessions directory: ${targetPath}`);
  }

  // The unlink takes the target's lock: a concurrent `atomicWrite` on this same
  // file holds it across its temp-write and rename, and an unguarded unlink raced
  // that rename — surfacing EPERM/EBUSY on Windows or deleting the file the writer
  // was about to replace. Contentions yield like `clearActiveSession`/`resetHotMemory`:
  // a live writer re-creating the target is exactly when deleting it is wrong.
  const lock = new Lock(vaultPath, resolvedTarget);
  let lockAcquired = false;
  try {
    try {
      lock.acquireSync();
      lockAcquired = true;
    } catch (err: unknown) {
      if (!isConflictError(err)) throw err;
      if ((err as { repairNeeded?: boolean }).repairNeeded === true) {
        // The lock tree, not a writer, is the problem: an invalid directory, an
        // unremovable entry, or residue that will not clear. There is no holder to
        // yield to, so calling this "another process is writing" would be false and
        // would hide a lock directory that needs repair — propagate it with its own
        // diagnostic instead of a skip.
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`Lock repair needed: ${detail}`, { cause: err });
      }
      onSkip?.('locked');
      return false;
    }
    try {
      // Re-assert containment now that the lock is held. Acquiring can park the
      // thread (stale-lock recovery waits), and a directory component swapped for a
      // junction during that window would make the unlink follow the link out of the
      // sessions directory even though the pre-lock guard certified the old path.
      // `atomicWrite` closes the same check-then-use seam the same way.
      let reResolved: string;
      try {
        reResolved = fs.realpathSync(resolvedTarget);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        return true; // Vanished while we waited: the goal state holds.
      }
      if (reResolved !== resolvedTarget || !isWithinVault(fs.realpathSync(sessionsDir), reResolved)) {
        throw new Error(`Security error: Cannot delete session file outside sessions directory: ${targetPath}`);
      }
      // The lock serializes writers; the fingerprint protects a refresh that
      // finished before we acquired it, including changes to the note's identity.
      if (
        expectedFingerprint !== undefined &&
        computeFingerprint(fs.readFileSync(resolvedTarget, 'utf8')) !== expectedFingerprint
      ) {
        onSkip?.('fingerprint_mismatch');
        return false;
      }
      fs.unlinkSync(resolvedTarget);
      return true;
    } catch (err: unknown) {
      const e = err as { code?: string };
      if (e.code !== 'ENOENT') throw err;
      return true;
    }
  } finally {
    if (lockAcquired) {
      lock.release();
    }
  }
}

export {
  generateSessionId,
  generateDraftId,
  truncateWords,
  countWords,
  formatDateOnly,
  readHotMemory,
  resolveActiveTopic,
  writeSessionNote,
  updateHotMemory,
  resetHotMemory,
  regenerateIndex,
  rebuildHotAndIndex,
  readActiveSession,
  writeActiveSession,
  clearActiveSession,
  writeDraftCheckpoint,
  getDrafts,
  getTopicDrafts,
  getConsumedDraftPaths,
  hasCompletedSession,
  deleteTopicDrafts,
  deleteSessionNote,
  recoverDraft,
  formatCheckpointMarker,
  MAX_HOT_WORDS,
};
