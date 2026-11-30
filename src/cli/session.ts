import readline from 'readline';
import { loadConfig } from './config';
import { isJsonOutput, emitError } from './onboarding';
import { resolveVaultTarget, vaultTargetFields } from './vault-echo';
import { sanitizeForDisplay, sanitizeMultilineForDisplay } from './display-safety';
import { ExitCode, exitCodeFor } from './exit-codes';
/**
 * Session Command Handler
 * Manages learning sessions and session memory
 */

import fs from 'fs';
import path from 'path';
import {
  loadTopics,
  getDrafts,
  getTopicDrafts,
  deleteTopicDrafts,
  resetHotMemory,
  rebuildHotAndIndex,
  updateHotMemory,
  readHotMemory,
  resolveActiveTopic,
  writeSessionNote,
  writeDraftCheckpoint,
  generateSessionId,
  generateDraftId,
  recoverDraft,
  readActiveSession,
  writeActiveSession,
  clearActiveSession,
  getConsumedDraftPaths,
  computeFingerprint,
  hasCompletedSession,
  formatCheckpointMarker,
} from '../storage';
import type { LoadedTopic } from '../storage';
import { resolveTopicQuery } from './topic-query';
import { DraftRecoveryAction, SessionOptions } from '../types';

/**
 * The outcome of deciding which topic a session action belongs to.
 *
 * @remarks
 * `not-found` and `ambiguous` are separate kinds because the learner needs a
 * different remedy for each: a typo is retyped, while a substring that several
 * topics share has to be narrowed to one of the listed candidates.
 */
export type SessionTopicOutcome =
  | { kind: 'topic'; topicId: string }
  | { kind: 'none' }
  | { kind: 'not-found'; query: string }
  | { kind: 'ambiguous'; query: string; candidates: LoadedTopic[] };

/** The two outcomes that are a refused `--topic` argument rather than a decision. */
type SessionTopicFailure = Extract<SessionTopicOutcome, { kind: 'not-found' | 'ambiguous' }>;

/**
 * Narrows a {@link SessionTopicOutcome} to the two kinds that must stop the action.
 *
 * @param outcome - The resolution to classify
 * @returns `true` when the argument named no topic or several of them
 */
function isSessionTopicFailure(outcome: SessionTopicOutcome): outcome is SessionTopicFailure {
  return outcome.kind === 'not-found' || outcome.kind === 'ambiguous';
}

/**
 * Resolves the active topic identifier for a study session, against the vault.
 *
 * @param vaultPath - Absolute path to Obsidian vault root
 * @param explicitTopic - Optional topic query passed explicitly via `--topic`
 * @returns The full resolution: a topic ID, or the reason the argument could not
 * be turned into one
 * @remarks
 * An explicit `--topic` is resolved the same way `review` and `assess` resolve
 * their topic argument — through {@link resolveTopicQuery} — so the session is
 * recorded against the topic's canonical `palee_id` and a query naming nothing
 * (or several things) is refused instead of being written out verbatim (#302).
 * A query matching one topic exactly also matches a title, so
 * `session start --topic "Recursion"` records whatever ID that title resolves to.
 *
 * When `--topic` is omitted, the fallback stays hot memory's `active_topic` and is
 * *not* re-resolved: `hot.md` is canonical, and refusing to end a session because
 * the note was deleted or renamed since the session started would destroy real
 * work. That fallback is only reachable through a value the learner was allowed to
 * store, which is exactly what the explicit path above now guarantees.
 * @example
 * ```typescript
 * const outcome = resolveSessionTopicResolution('/vault', 'topic-linear-algebra');
 * if (outcome.kind === 'topic') console.log(outcome.topicId);
 * ```
 */
function resolveSessionTopicResolution(
  vaultPath: string,
  explicitTopic?: string,
  options: { tolerateActiveTopic?: boolean } = {}
): SessionTopicOutcome {
  const trimmed = typeof explicitTopic === 'string' ? explicitTopic.trim() : '';
  if (trimmed.length > 0) {
    if (trimmed.toLowerCase() === '(none)') return { kind: 'none' };
    const resolution = resolveTopicQuery(loadTopics(vaultPath), trimmed);
    if (resolution.kind === 'none') {
      // #313: an explicit `--topic` that names the in-flight session's stored
      // `active_topic` is tolerated for end/draft even when the note was
      // deleted or renamed since the session started. Refusing would discard
      // recorded work for the exact reason the omit path trusts `hot.md`
      // verbatim — and the match is only against a value the learner was
      // already allowed to store, so it cannot resurrect a phantom `start`.
      if (options.tolerateActiveTopic) {
        try {
          const active = resolveActiveTopic(readHotMemory(vaultPath));
          if (active && active === trimmed) return { kind: 'topic', topicId: active };
        } catch {
          // fall through to not-found
        }
      }
      return { kind: 'not-found', query: trimmed };
    }
    if (resolution.kind === 'ambiguous') {
      return { kind: 'ambiguous', query: trimmed, candidates: resolution.candidates };
    }
    return { kind: 'topic', topicId: resolution.topic.palee_id };
  }

  // Check .palee/hot.md for active_topic; read/parse failures mean no active topic
  try {
    const active = resolveActiveTopic(readHotMemory(vaultPath));
    return active ? { kind: 'topic', topicId: active } : { kind: 'none' };
  } catch {
    return { kind: 'none' };
  }
}

/**
 * Resolves the active topic identifier for a study session.
 *
 * @param vaultPath - Absolute path to Obsidian vault root
 * @param explicitTopic - Optional topic query passed explicitly via `--topic`
 * @returns The resolved topic ID, or `null` if none
 * @remarks Convenience wrapper over {@link resolveSessionTopicResolution} for
 * callers that only need the ID; use that function when the reason a `null` came
 * back has to be reported (a phantom `--topic` and a missing `active_topic` are
 * both `null` here but exit with different messages).
 * @example
 * ```typescript
 * const topic = resolveSessionTopic('/vault', 'topic-linear-algebra');
 * ```
 */
export function resolveSessionTopic(vaultPath: string, explicitTopic?: string): string | null {
  const outcome = resolveSessionTopicResolution(vaultPath, explicitTopic);
  return outcome.kind === 'topic' ? outcome.topicId : null;
}

/**
 * Reports a `--topic` argument that could not be resolved to one topic.
 *
 * @param outcome - The failed {@link SessionTopicOutcome}
 * @param jsonMode - Whether to emit the machine-readable form
 * @returns `true`; the caller returns after calling this
 * @remarks
 * Sets {@link ExitCode.Usage} (2) — a wrong or ambiguous argument is usage, not a
 * crash, and the same class `review`/`assess` already exit 2 for. Wording matches
 * `review` so the identical string produces the identical complaint whichever
 * command the learner typed it into; in JSON mode the same sentence travels in the
 * `error` field, as `progress --json` does.
 * @example
 * ```typescript
 * if (isSessionTopicFailure(outcome)) {
 *   reportUnresolvedSessionTopic(outcome, false);
 *   return;
 * }
 * ```
 */
function reportUnresolvedSessionTopic(outcome: SessionTopicFailure, jsonMode: boolean): true {
  if (outcome.kind === 'ambiguous') {
    const matches = outcome.candidates.map((c) => c.palee_id);
    if (jsonMode) {
      console.error(JSON.stringify({
        error: `Multiple topics match: ${outcome.query}`,
        matches,
      }));
    } else {
      console.error(`Error: Multiple topics match "${outcome.query}":`);
      for (const candidate of outcome.candidates) {
        console.error(`  - ${sanitizeForDisplay(candidate.palee_id)}: ${sanitizeForDisplay(candidate.title)}`);
      }
      console.error('Please provide a more specific query.');
    }
    process.exitCode = ExitCode.Usage;
    return true;
  }

  if (jsonMode) {
    console.error(JSON.stringify({ error: `No topic found matching "${outcome.query}"` }));
  } else {
    console.error(`Error: No topic found matching "${outcome.query}"`);
  }
  process.exitCode = ExitCode.Usage;
  return true;
}

/**
 * Reports a `session end` that found no active session to record.
 *
 * @param jsonMode - Whether to emit the machine-readable form
 * @remarks
 * #442 (bug 2 / UX): an `end` with no active session must refuse rather than mint a
 * phantom `S-*` note, and the complaint must name the real condition. A wrong or
 * unresolvable `--topic` is still a Usage error (2) — the same class
 * {@link reportUnresolvedSessionTopic} exits for — but "no active session" is a
 * different remedy (start one) than "no such topic" (fix the argument).
 */
function reportNoActiveSession(jsonMode: boolean): void {
  if (jsonMode) {
    console.error(JSON.stringify({ error: 'no active session' }));
  } else {
    console.error('Error: no active session. Run "palee session start" before "palee session end".');
  }
  process.exitCode = ExitCode.Usage;
}

/**
 * Whether a start may reuse the active marker's session ID.
 *
 * @param vaultPath - Absolute path to Obsidian vault root
 * @param sessionId - Session ID carried by the active-session marker
 * @returns `true` only when the ID's session note proves it is not completed
 * @remarks
 * {@link hasCompletedSession} rethrows every read failure except ENOENT so `session end`
 * never mistakes an unreadable note for an unrecorded one. A start has nothing to protect,
 * but it also has no proof: an unreadable note at the marker's ID could be a completed
 * session whose reuse would revive the silent-loss collision #565 fixed, so an unreadable
 * ID is treated as spent and the start mints a fresh one instead of failing.
 */
function markerIdReusable(vaultPath: string, sessionId: string): boolean {
  try {
    return !hasCompletedSession(vaultPath, sessionId);
  } catch {
    // The marker's note cannot be read, so reuse is unprovable.
    return false;
  }
}

/**
 * CLI command handler for managing learning session lifecycle and working memory.
 *
 * @param action - Session action: `'start'`, `'end'`, `'draft'`, or `'list'`
 * @param options - Session command options (topic, interactive, json)
 * @returns Promise resolving when session action completes
 * @remarks Sets `process.exitCode = 2` on validation/argument error, `4` on OCC conflict, or `5` on runtime error.
 * Under `--json` each action answers exactly one document on stdout — `started`,
 * `drafts_pending`, `drafted`, `recorded`, `already_recorded`, or the `list` shape —
 * and refusals carry `{error}` on stderr. Per-line notices (`✓ Consumed draft …`)
 * travel inside the document instead of above it, so a caller never parses a stdout
 * that starts with prose. With `--interactive` the recovery banner and menu are
 * conversation, so they go to stderr and stdout still carries the one document.
 * @example
 * ```typescript
 * await sessionCommand('start', { topic: 'topic-1', interactive: false });
 * ```
 */
async function sessionCommand(action: string, options: SessionOptions = {}): Promise<void> {
  try {
    const config = loadConfig();
    const jsonMode = isJsonOutput(options);
    // A heads-up is not a response. In human mode these still print on stderr
    // exactly as before; in machine mode they travel inside the document, so a
    // caller that merged the two streams still parses one JSON value.
    const warnings: string[] = [];
    const warn = (text: string): void => {
      if (jsonMode) warnings.push(text);
      else console.warn(text);
    };
    // `list` only reads, so it gets no echo. A write names its vault: as a line in
    // human mode, as payload fields in JSON mode, where a bare line above the
    // object would break the callers that parse stdout (#311).
    const target = resolveVaultTarget(config, { json: jsonMode, echo: action !== 'list' });
    if (!target) return;
    const vaultPath = target.vaultPath;

    if (action === 'start') {
      const drafts = getDrafts(vaultPath);
      // A draft that a completed session already records as consumed is resolved
      // evidence — but only for the revision it actually recorded, so the scanned
      // fingerprint is compared (the records form), never the path-only form: cleanup
      // retains a draft whose bytes changed, and treating that as consumed would skip
      // a checkpoint the learner still has to resolve. An unreadable draft proves
      // nothing and stays unconfirmed.
      const draftRecords: Array<{ path: string; fingerprint: string }> = [];
      const unverifiableDrafts: string[] = [];
      for (const draftPath of drafts) {
        try {
          draftRecords.push({
            path: draftPath,
            fingerprint: computeFingerprint(fs.readFileSync(draftPath, 'utf8')),
          });
        } catch {
          unverifiableDrafts.push(draftPath);
        }
      }
      const consumedDraftPaths = getConsumedDraftPaths(vaultPath, draftRecords);
      const unconfirmedDraftCount = drafts.filter(
        (draftPath) => unverifiableDrafts.includes(draftPath) || !consumedDraftPaths.has(draftPath)
      ).length;
      // The interactive menu still lists every draft, so a retained one can be
      // retired there; only the non-interactive refusal is gated on "nothing left to
      // confirm", so a completed session's leftover checkpoint cannot strand a start.
      const draftsRequireAttention =
        drafts.length > 0 && (options.interactive === true || unconfirmedDraftCount > 0);

      if (draftsRequireAttention) {
        if (jsonMode && !options.interactive) {
          console.log(JSON.stringify({
            status: 'drafts_pending',
            draft_count: drafts.length,
            drafts: drafts.map((d) => path.basename(d)),
            ...vaultTargetFields(target),
            message: 'Unconfirmed draft checkpoints detected. Run with --interactive to resolve.',
          }));
          process.exitCode = ExitCode.Usage;
          return;
        }

        // The menu is a conversation, not a response: under --json it belongs on
        // stderr so stdout still carries exactly one document when the run ends.
        const note = jsonMode ? console.error : console.log;
        note(`Found ${drafts.length} unconfirmed draft session(s):`);
        for (const draftPath of drafts) {
          note(`  • ${path.basename(draftPath)}`);
        }

        if (!options.interactive) {
          console.log();
          console.log('Unconfirmed draft checkpoint detected.');
          console.log('Run "palee session start --interactive" to resolve.');
          process.exitCode = ExitCode.Usage;
          return;
        }

        
        const rl = readline.createInterface({
          input: process.stdin,
          output: jsonMode ? process.stderr : process.stdout,
        });
        // readline stops calling question callbacks once stdin closes, so a
        // prompt outstanding at that moment would never settle and the run
        // would end silently with exit code 0 and the drafts unresolved.
        let inputExhausted = false;
        rl.once('close', () => {
          inputExhausted = true;
        });
        /**
         * Prompts the user with a question string via readline and returns the trimmed response.
         *
         * @param q - Prompt query string
         * @returns Promise resolving to user input text, or `null` when stdin closed before an answer
         * @remarks Wraps readline question in a promise.
         * @example
         * ```typescript
         * const ans = await question('Proceed? ');
         * ```
         */
        function question(q: string): Promise<string | null> {
          return new Promise<string | null>((resolve) => {
            if (inputExhausted) {
              resolve(null);
              return;
            }
            const onClosed = (): void => resolve(null);
            rl.once('close', onClosed);
            rl.question(q, (answer) => {
              rl.off('close', onClosed);
              resolve(answer);
            });
          });
        }

        const unresolvedDrafts: string[] = [];
        let lockSkipped = false;
        let fingerprintSkipped = false;
        let stdinInterrupted = false;
        try {
          for (const draftPath of drafts) {
            const draftName = path.basename(draftPath);
            if (inputExhausted) {
              unresolvedDrafts.push(draftName);
              stdinInterrupted = true;
              continue;
            }
            note(`\nDraft: ${draftName}`);
            let recoveryAction: DraftRecoveryAction | null = null;
            while (!recoveryAction) {
              const answer = await question('[R]esume  [S]ave as session  [D]iscard  [I]gnore: ');
              if (answer === null) break;
              const trimmed = answer.trim().toLowerCase();
              if (trimmed === 'r') recoveryAction = 'resume';
              else if (trimmed === 's') recoveryAction = 'save';
              else if (trimmed === 'd') recoveryAction = 'discard';
              else if (trimmed === 'i') recoveryAction = 'ignore';
            }
            if (!recoveryAction) {
              unresolvedDrafts.push(draftName);
              stdinInterrupted = true;
              continue;
            }
            let skipReason: 'locked' | 'fingerprint_mismatch' | null = null;
            const resolved = await recoverDraft(vaultPath, draftPath, recoveryAction, (reason) => {
              skipReason = reason;
            });
            if (!resolved) {
              // A discard or save whose unlink was skipped (either because the
              // target lock is held by a live writer or because the draft changed
              // after `save` read its snapshot) leaves the draft in place: it
              // stays unresolved for this run, because starting a session on top
              // of it would contradict the choice just made.
              unresolvedDrafts.push(draftName);
              if (skipReason === 'fingerprint_mismatch') {
                fingerprintSkipped = true;
              } else if (skipReason === 'locked') {
                lockSkipped = true;
              }
            }
          }
        } finally {
          // Close the prompt even when a recovery action throws — an unclosed
          // readline interface holds stdin and leaves the terminal waiting.
          rl.close();
        }

        if (unresolvedDrafts.length > 0) {
          // An unanswered menu is the condition the non-interactive path above
          // already refuses with exit 2: the checkpoints are neither resolved
          // nor discarded, so no session may start on top of them. A discard
          // or save skipped by a held target lock or a concurrent draft update
          // lands here for the same reason — the draft was kept on disk, not resolved.
          const reasons: string[] = [];
          if (lockSkipped) reasons.push('a locked draft was left for its holder');
          if (fingerprintSkipped) reasons.push('a draft changed during save and was kept on disk');
          if (stdinInterrupted) reasons.push('stdin closed');
          const why = `Draft recovery was not completed${reasons.length > 0 ? ` (${reasons.join('; ')})` : ''}.`;
          if (jsonMode) {
            console.error(JSON.stringify({
              error: why,
              unresolved_drafts: unresolvedDrafts,
              remedy: 'Run "palee session start --interactive" at a terminal to resolve them.',
            }));
          } else {
            console.error(why);
            console.error('Unresolved draft checkpoint(s):');
            for (const name of unresolvedDrafts) {
              console.error(`  • ${name}`);
            }
            console.error('Run "palee session start --interactive" at a terminal to resolve them.');
          }
          process.exitCode = ExitCode.Usage;
          return;
        }
      }

      // #302: an explicit `--topic` is resolved against the vault before anything is
      // written, so a phantom ID cannot even leave the derived views pointing at it.
      // Without the flag there is nothing to validate yet: the hot-memory fallback
      // stays where it is below, so the `hot.md` read order that
      // `test/session-hot-reads.test.ts` characterizes is untouched.
      const explicitOutcome =
        options.topic && options.topic.trim().length > 0
          ? resolveSessionTopicResolution(vaultPath, options.topic)
          : null;
      if (explicitOutcome && isSessionTopicFailure(explicitOutcome)) {
        reportUnresolvedSessionTopic(explicitOutcome, jsonMode);
        return;
      }

      // Check / rebuild hot memory
      const hotPath = path.join(vaultPath, '.palee', 'hot.md');
      if (!fs.existsSync(hotPath)) {
        // stdout carries exactly one JSON document in machine mode, so the notice
        // that precedes it has no place there.
        if (!jsonMode) console.log('Building working memory (hot.md)...');
        await rebuildHotAndIndex(vaultPath);
      }

      let hotRead = readHotMemory(vaultPath);
      let { frontmatter, body } = hotRead;

      if (hotRead.state === 'corrupt' || hotRead.state === 'schema-invalid') {
        warn('Corrupt hot memory detected. Rebuilding...');
        await resetHotMemory(vaultPath);
        await rebuildHotAndIndex(vaultPath);
        hotRead = readHotMemory(vaultPath);
        frontmatter = hotRead.frontmatter;
        body = hotRead.body;
      }

      // hot.md was verified present (or just rebuilt) above; `missing` here means it
      // was removed in that window. The pre-refactor code hit this via an unguarded
      // readFileSync and failed with exit 5 — preserve that outcome instead of
      // reporting a successful start against a vanished working memory.
      if (hotRead.state === 'missing') {
        throw new Error('.palee/hot.md disappeared during session start');
      }

      const existingActive = frontmatter && typeof frontmatter.active_topic === 'string'
        ? frontmatter.active_topic.trim()
        : '';
      const existingStarted = frontmatter && typeof frontmatter.started_at === 'string'
        ? frontmatter.started_at.trim()
        : '';

      const resolvedTopic = explicitOutcome
        ? explicitOutcome.kind === 'topic'
          ? explicitOutcome.topicId
          : null
        : resolveSessionTopic(vaultPath, options.topic);

      // #546: with no --topic and no active topic in hot.md there is nothing to open
      // a session for. The old flow fell through to the success banner and exit 0
      // while the write gate below skipped everything, so the follow-up `end` found
      // no session. Refuse instead — a start that writes nothing is not a start.
      if (!resolvedTopic) {
        emitError('No topic to start. Specify --topic <topic-id>.', options);
        process.exitCode = ExitCode.Usage;
        return;
      }

      // #442 (UX): a second `session start` silently re-adopted the active session
      // context — both runs printed "Session Started" and exited 0, so an in-progress
      // session was easy to clobber. Warn, and name which: the same topic is continued,
      // a different one replaces the active topic. The start still proceeds and the exit
      // code is unchanged — this is a heads-up, not a refusal.
      if (
        existingActive.length > 0 && existingActive.toLowerCase() !== '(none)' && existingStarted.length > 0
      ) {
        const sameTopic = resolvedTopic === existingActive;
        warn(
          `⚠ Warning: a session is already active for ${sanitizeForDisplay(existingActive)} (started ${existingStarted}). ` +
            (sameTopic
              ? 'Starting again continues it.'
              : `Starting "${sanitizeForDisplay(resolvedTopic)}" will replace that active topic; run "palee session end" first to keep the two separate.`)
        );
      }

      const nowIso = new Date().toISOString();
      const nowTime = new Date(nowIso).getTime();
      if (resolvedTopic) {
        let startedAtToPersist = nowIso;
        const activeTopic = frontmatter && typeof frontmatter.active_topic === 'string' ? frontmatter.active_topic.trim() : '';
        const rawStarted = frontmatter && typeof frontmatter.started_at === 'string' ? frontmatter.started_at.trim() : '';
        const parsedStart = rawStarted && !Number.isNaN(new Date(rawStarted).getTime()) ? new Date(rawStarted).getTime() : 0;

        // If already active on the same topic and not in future (with 60s skew tolerance), preserve started_at
        if (activeTopic === resolvedTopic && parsedStart > 0 && parsedStart <= nowTime + 60000) {
          startedAtToPersist = new Date(Math.min(parsedStart, nowTime)).toISOString();
        }

        const activeSession = readActiveSession(vaultPath);
        await updateHotMemory(
          vaultPath,
          (frontmatter?.last_session as string) || null,
          resolvedTopic,
          body || '',
          startedAtToPersist
        );
        const refreshed = readHotMemory(vaultPath);
        if (refreshed.state === 'missing') {
          // hot.md existed for the write above; missing immediately after means an
          // external removal in that window. The pre-refactor code hit this via an
          // unguarded readFileSync (exit 5) — preserve that outcome.
          throw new Error('.palee/hot.md disappeared after session start write');
        }
        await writeActiveSession(vaultPath, {
          session_id: (activeSession?.topic_id === resolvedTopic && markerIdReusable(vaultPath, activeSession.session_id))
            ? activeSession.session_id
            : generateSessionId(),
          topic_id: resolvedTopic,
          started_at: startedAtToPersist,
        });
        frontmatter = refreshed.frontmatter;
        body = refreshed.body;
      }

      if (jsonMode) {
        // The same facts the banner prints, as one document: a caller that asked
        // for JSON gets the started state, not a paragraph.
        console.log(JSON.stringify({
          status: 'started',
          active_topic: frontmatter?.active_topic ?? null,
          last_session: frontmatter?.last_session ?? null,
          updated_at: frontmatter?.updated_at ?? null,
          ai_provider_configured: Boolean(config.aiProvider),
          working_memory: body.trim(),
          warnings,
          ...vaultTargetFields(target),
        }));
        return;
      }

      console.log('=== PALEE Session Started ===\n');
      if (!config.aiProvider) {
        console.log('No AI provider configured.\n');
      }
      if (frontmatter) {
        console.log(`Active Topic: ${sanitizeForDisplay(String(frontmatter.active_topic || '(none)'))}`);
        console.log(`Last Session: ${sanitizeForDisplay(String(frontmatter.last_session || '(none)'))}`);
        console.log(`Last Updated: ${sanitizeForDisplay(String(frontmatter.updated_at || '(none)'))}`);
        console.log();
      }

      console.log('Working Memory (hot.md):');
      console.log('─────────────────────────────────────────────────────────────');
      console.log(sanitizeMultilineForDisplay(body.trim()));
      console.log('─────────────────────────────────────────────────────────────');
      return;
    }

    if (action === 'draft') {
      const topicOutcome = resolveSessionTopicResolution(vaultPath, options.topic, { tolerateActiveTopic: true });
      if (isSessionTopicFailure(topicOutcome)) {
        reportUnresolvedSessionTopic(topicOutcome, jsonMode);
        return;
      }
      const topicId = topicOutcome.kind === 'topic' ? topicOutcome.topicId : null;
      if (!topicId) {
        emitError('Topic required. Specify --topic <topic-id> or start a session on an active topic.', options);
        process.exitCode = ExitCode.Usage;
        return;
      }

      let draftStart = new Date().toISOString();
      try {
        const hot = readHotMemory(vaultPath);
        const fm = hot.frontmatter;
        if (
          fm &&
          fm.active_topic === topicId &&
          typeof fm.started_at === 'string' &&
          fm.started_at.trim().length > 0 &&
          !Number.isNaN(new Date(fm.started_at).getTime())
        ) {
          const parsedCandidate = new Date(fm.started_at.trim()).getTime();
          const nowMs = Date.now();
          if ((nowMs - parsedCandidate) <= 24 * 60 * 60 * 1000 && parsedCandidate <= nowMs) {
            draftStart = fm.started_at.trim();
          }
        }
      } catch {
        // ignore read error
      }

      const draftId = generateDraftId();
      const draftPath = await writeDraftCheckpoint(
        vaultPath,
        draftId,
        {
          topic_id: topicId,
          started_at: draftStart,
        },
        `Draft learning notes for ${topicId}.`
      );

      const draftRelPath = path.relative(vaultPath, draftPath);
      if (jsonMode) {
        console.log(JSON.stringify({
          status: 'drafted',
          draft_id: draftId,
          topic_id: topicId,
          started_at: draftStart,
          draft_path: draftRelPath,
          ...vaultTargetFields(target),
        }));
        return;
      }

      console.log(`✓ Draft checkpoint created: ${draftId}`);
      console.log(`  Path: ${draftRelPath}`);
      return;
    }

    if (action === 'end') {
      const topicOutcome = resolveSessionTopicResolution(vaultPath, options.topic, { tolerateActiveTopic: true });
      if (isSessionTopicFailure(topicOutcome)) {
        reportUnresolvedSessionTopic(topicOutcome, jsonMode);
        return;
      }
      const topicId = topicOutcome.kind === 'topic' ? topicOutcome.topicId : null;
      if (!topicId) {
        // #442 (bug 2 / UX): no --topic and no active topic in hot memory means there
        // is no session in progress. The old "Topic required" wording pushed the
        // learner to add --topic to a phantom end; name the real condition instead.
        reportNoActiveSession(jsonMode);
        return;
      }

      const nowIso = new Date().toISOString();
      const nowTime = new Date(nowIso).getTime();
      const activeSession = readActiveSession(vaultPath);
      if (activeSession?.topic_id === topicId && hasCompletedSession(vaultPath, activeSession.session_id)) {
        await rebuildHotAndIndex(vaultPath);
        const rebuiltHot = readHotMemory(vaultPath);
        const rebuiltFrontmatter = rebuiltHot.frontmatter;
        const rebuiltActiveTopic = rebuiltFrontmatter && typeof rebuiltFrontmatter.active_topic === 'string'
          ? rebuiltFrontmatter.active_topic.trim()
          : '';
        if (rebuiltActiveTopic === topicId) {
          const lastSessionId = typeof rebuiltFrontmatter?.last_session === 'string'
            ? rebuiltFrontmatter.last_session
            : null;
          const startedAt = typeof rebuiltFrontmatter?.started_at === 'string'
            ? rebuiltFrontmatter.started_at
            : null;
          await updateHotMemory(vaultPath, lastSessionId, null, rebuiltHot.body || '', startedAt);
        }
        await clearActiveSession(vaultPath);
        const sessionPath = path.join(vaultPath, '.palee', 'sessions', `${activeSession.session_id}.md`);
        if (jsonMode) {
          console.log(JSON.stringify({
            status: 'already_recorded',
            session_id: activeSession.session_id,
            topic_id: topicId,
            session_path: path.relative(vaultPath, sessionPath),
            ...vaultTargetFields(target),
            message: `Session already recorded: ${activeSession.session_id}`,
          }));
        } else {
          console.log(`✓ Session already recorded: ${activeSession.session_id}`);
          console.log(`  Path: ${path.relative(vaultPath, sessionPath)}`);
          console.log('✓ Working memory (hot.md) and index (index.md) updated.');
        }
        return;
      }

      // 3-tier timestamp recovery algorithm
      // Tier 1: Check draft checkpoints for earliest started_at
      const topicDrafts = getTopicDrafts(vaultPath, topicId);
      const consumedDrafts = getConsumedDraftPaths(vaultPath, topicDrafts);
      const matchingDrafts = topicDrafts.filter((d) => {
        if (consumedDrafts.has(d.path) || !d.started_at) return false;
        const t = new Date(d.started_at).getTime();
        return !Number.isNaN(t) && t <= nowTime + 60000;
      });
      // A draft recorded as consumed by a completed session normally means that
      // session already ended — ending again would re-record it, so refuse
      // (#442 bug 2). But a draft whose cleanup was skipped because its target
      // lock was held (#565 P3-02) stays on disk past its own marker and can be
      // resolved interactively into a genuinely new session; while the
      // active-session marker names this topic, that new session is real and
      // must be allowed to end — consuming the draft into its own note.
      const unconsumedDrafts = topicDrafts.filter((draft) => !consumedDrafts.has(draft.path));
      // A consumed checkpoint alone is evidence of an already-ended session, but
      // a newer unconsumed checkpoint is evidence of a new draft-only session.
      if (consumedDrafts.size > 0 && unconsumedDrafts.length === 0 && activeSession?.topic_id !== topicId) {
        reportNoActiveSession(jsonMode);
        return;
      }
      let startedAt: string | null = null;
      if (matchingDrafts.length > 0) {
        matchingDrafts.sort((a, b) => new Date(a.started_at).getTime() - new Date(b.started_at).getTime());
        // Stale draft tolerance: clamp to no earlier than 24h before now (matches draft-write path)
        const minStart = nowTime - 24 * 60 * 60 * 1000;
        const earliestDraft = matchingDrafts[0];
        if (earliestDraft === undefined) {
          // Unreachable: the `matchingDrafts.length > 0` check above
          // guarantees an element.
          throw new Error('Internal error: expected at least one matching draft.');
        }
        const draftStart = Math.max(new Date(earliestDraft.started_at).getTime(), minStart);
        startedAt = new Date(Math.min(draftStart, nowTime)).toISOString();
      }

      // Tier 2: Check active hot memory. Also establishes active-session evidence: a
      // session is active on `topicId` when hot.md names it as the active topic, even
      // if its `started_at` is unreadable (future, wrong-typed, or corrupt) — that case
      // falls back to an instantaneous start below rather than being refused.
      let hotActiveSameTopic = false;
      if (!startedAt) {
        try {
          const hot = readHotMemory(vaultPath);
          const fm = hot.frontmatter;
          const activeTopic = fm && typeof fm.active_topic === 'string' ? fm.active_topic.trim() : '';
          const legacyHotActive = !activeSession && activeTopic.length > 0 && activeTopic === topicId;
          hotActiveSameTopic = activeSession?.topic_id === topicId || legacyHotActive;
          const rawStarted = activeSession?.topic_id === topicId
            ? activeSession.started_at
            : legacyHotActive && fm && typeof fm.started_at === 'string' ? fm.started_at.trim() : '';
          const parsedStart = rawStarted && !Number.isNaN(new Date(rawStarted).getTime()) ? new Date(rawStarted).getTime() : 0;
          if (hotActiveSameTopic && parsedStart > 0 && parsedStart <= nowTime + 60000) {
            // Stale hot-memory tolerance: clamp to no earlier than 24h before now (matches Tier-1 draft clamp)
            const minStart = nowTime - 24 * 60 * 60 * 1000;
            startedAt = new Date(Math.max(Math.min(parsedStart, nowTime), minStart)).toISOString();
          }
        } catch {
          // ignore parse error
        }
      }

      // #442 (bug 2): an `end` with no active session must refuse rather than mint a
      // phantom `S-*` note (started_at == ended_at) on every repeated call. Active
      // session evidence is a topic draft (Tier 1 — its presence alone counts) or hot.md
      // naming this topic active (Tier 2). When neither holds there is no session in
      // progress, so refuse. When active but no usable start was found, fall back to an
      // instantaneous start. The active signal is cleared after a successful end (below)
      // so a second `end` fails this check too.
      const endedAt = nowIso;
      if (!startedAt || Number.isNaN(new Date(startedAt).getTime())) {
        if (topicDrafts.length === 0 && !hotActiveSameTopic) {
          reportNoActiveSession(jsonMode);
          return;
        }
        // An active session is genuinely ending but carried no usable `started_at`
        // (draft timestamp corrupt/future, or hot timestamp unreadable): instantaneous.
        startedAt = endedAt;
      }

      // Calculate actual elapsed duration
      const startMs = new Date(startedAt).getTime();
      const endMs = new Date(endedAt).getTime();
      const durationMs = endMs >= startMs ? endMs - startMs : 0;
      const durationMinutes = Number.isFinite(durationMs) ? Math.round(durationMs / 60000) : 0;

      const sessionId = activeSession?.topic_id === topicId
        ? activeSession.session_id
        : generateSessionId();

      const consumedDraftMarkers = topicDrafts
        .map((draft) => formatCheckpointMarker(path.basename(draft.path), draft.fingerprint))
        .join('\n');
      const sessionPath = await writeSessionNote(vaultPath, {
        session_id: sessionId,
        topic_id: topicId,
        started_at: startedAt,
        ended_at: endedAt,
        duration_minutes: durationMinutes,
      }, `Completed learning session for ${topicId}.\nDuration: ${durationMinutes} min.${consumedDraftMarkers ? `\n${consumedDraftMarkers}` : ''}`);

      // Clean up exactly the drafts this session consumed: the checkpoints recorded
      // in the note above are the same set `topicDrafts` held at scan time, so the
      // explicit list keeps cleanup session-scoped (#565 P3-02) — a same-topic draft
      // created after that scan (a concurrent `session draft`) was never consumed by
      // this session and must survive for the session that holds it. Re-scanning the
      // directory at delete time would destroy it.
      const cleanupResult = deleteTopicDrafts(
        vaultPath,
        topicId,
        topicDrafts.map((draft) => draft.path),
        new Map(topicDrafts.map((draft) => [draft.path, draft.fingerprint]))
      );

      // #442 (bug 3): deleting draft checkpoints silently looked like data loss. Report
      // each consumed draft so the draft -> session transition is explicit. In machine
      // mode the list travels inside the session document instead — a line per draft
      // above it would leave a caller parsing a truncated JSON body.
      const consumedDraftNames = cleanupResult.deleted.map((p) => path.basename(p));
      if (!jsonMode) {
        for (const name of consumedDraftNames) {
          console.log(`✓ Consumed draft ${name}`);
        }
      }

      if (cleanupResult.errors.length > 0) {
        warn(`⚠ Warning: Failed to clean up ${cleanupResult.errors.length} draft(s) — manual cleanup may be needed.`);
        // Name each one: the summary says how many, never which. The diagnostic comes
        // from the failure itself (a parser message, an fs code, or the lock repair
        // text), and both halves are sanitized because a draft filename and an error
        // message can carry terminal control sequences.
        for (const entry of cleanupResult.errors) {
          const failedName = sanitizeForDisplay(path.basename(entry.path));
          const diagnostic = sanitizeMultilineForDisplay(entry.error.message);
          warn(`⚠ Draft ${failedName} could not be cleaned up: ${diagnostic}`);
        }
        process.exitCode = ExitCode.PartialImport;
      }

      // A listed draft that is neither deleted nor errored was skipped, and the
      // storage helper reports which reason applies: its target lock is held by a
      // live writer, its bytes changed after this session scanned it, or it is no
      // longer a checkpoint of this topic. Naming the wrong cause would be worse
      // than saying nothing — a learner told "locked" would go hunting for a process
      // that does not exist. All three are notices, not failures: the session itself
      // is recorded, so the exit code is untouched and a later pass can retire it.
      for (const entry of cleanupResult.retained) {
        // A draft filename comes from the vault, so it is sanitized before it reaches
        // a terminal — the same guard every other learner-facing string uses.
        const name = sanitizeForDisplay(path.basename(entry.path));
        if (entry.reason === 'locked') {
          warn(`⚠ Draft ${name} is locked by another process and was left in place.`);
        } else if (entry.reason === 'fingerprint_mismatch') {
          warn(`⚠ Draft ${name} changed after this session recorded it and was left in place.`);
        } else if (entry.reason === 'unverified') {
          warn(`⚠ Draft ${name} could not be verified against this session's scan and was left in place.`);
        } else {
          warn(`⚠ Draft ${name} is no longer a checkpoint of this topic and was left in place.`);
        }
      }

      // Regenerate derived views
      await rebuildHotAndIndex(vaultPath);
      if (activeSession?.topic_id === topicId) {
        await clearActiveSession(vaultPath);
      }

      // #442 (bug 2): mark the session ended. `rebuildHotAndIndex` re-derives
      // `active_topic` from the newest completed session, so after this end it names
      // the topic just recorded — clear it to null so the next `session end` does not
      // find this topic active and mint a phantom. Clear ONLY when the rebuilt
      // `active_topic` is the topic we ended; if the rebuild surfaced a different topic
      // as newest, leave that marker intact rather than clobber another topic's state.
      // `started_at` is preserved so hot.md still agrees with the recorded session
      // (#329). A failed clear leaves hot.md stale (the resurrect risk returns), so it
      // is surfaced, not swallowed; the session itself is already on disk, so this only
      // escalates the exit code.
      try {
        const postRebuild = readHotMemory(vaultPath);
        const postActive = postRebuild.frontmatter && typeof postRebuild.frontmatter.active_topic === 'string'
          ? postRebuild.frontmatter.active_topic.trim()
          : '';
        const preservedStart = postRebuild.frontmatter && typeof postRebuild.frontmatter.started_at === 'string'
          ? postRebuild.frontmatter.started_at
          : null;
        const clearActive = postActive === topicId;
        await updateHotMemory(
          vaultPath, sessionId, clearActive ? null : (postActive || null), postRebuild.body || '', preservedStart
        );
      } catch (e: unknown) {
        warn(
          `Session ${sessionId} was recorded, but hot.md's active-session marker could not ` +
            `be cleared (${(e as Error).message}). Run palee session start to reset working memory.`
        );
        const code = exitCodeFor(e);
        process.exitCode = code === ExitCode.Conflict ? ExitCode.Conflict : ExitCode.PartialImport;
      }

      if (jsonMode) {
        console.log(JSON.stringify({
          status: 'recorded',
          session_id: sessionId,
          topic_id: topicId,
          started_at: startedAt,
          ended_at: endedAt,
          duration_minutes: durationMinutes,
          session_path: path.relative(vaultPath, sessionPath),
          consumed_drafts: consumedDraftNames,
          draft_cleanup_failures: cleanupResult.errors.length,
          warnings,
          ...vaultTargetFields(target),
        }));
        return;
      }

      console.log(`✓ Session recorded: ${sessionId}`);
      console.log(`  Path: ${path.relative(vaultPath, sessionPath)}`);
      console.log('✓ Working memory (hot.md) and index (index.md) updated.');
      return;
    }

    if (action === 'list') {
      const sessionsDir = path.join(vaultPath, '.palee', 'sessions');
      if (!fs.existsSync(sessionsDir)) {
        if (jsonMode) {
          console.log(JSON.stringify({
            confirmed: [],
            drafts: [],
            total_confirmed: 0,
            total_drafts: 0,
          }));
          return;
        }
        console.log('No session records found.');
        return;
      }

      const files = fs.readdirSync(sessionsDir);
      const confirmed = files.filter(f => f.startsWith('S-') && f.endsWith('.md')).sort().reverse();
      const drafts = files.filter(f => f.startsWith('DRAFT-S-') && f.endsWith('.md')).sort().reverse();

      if (jsonMode) {
        console.log(JSON.stringify({
          confirmed,
          drafts,
          total_confirmed: confirmed.length,
          total_drafts: drafts.length,
        }));
        return;
      }

      console.log('=== PALEE Sessions ===\n');
      console.log(`Confirmed Sessions: ${confirmed.length}`);
      for (const file of confirmed.slice(0, 10)) {
        console.log(`  • ${file}`);
      }
      if (confirmed.length > 10) {
        console.log(`  ... and ${confirmed.length - 10} more`);
      }

      if (drafts.length > 0) {
        console.log(`\nActive Drafts: ${drafts.length}`);
        for (const file of drafts) {
          console.log(`  • ${file}`);
        }
      }

      return;
    }

    const validActions = ['start', 'end', 'draft', 'list'];
    if (jsonMode) {
      console.error(JSON.stringify({ error: `Unknown session action: '${action}'`, valid_actions: validActions }));
    } else {
      console.error(`Error: Unknown session action: '${action}'`);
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

export { sessionCommand };
export default sessionCommand;
