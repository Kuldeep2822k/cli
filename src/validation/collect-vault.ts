/**
 * Vault Collection for Validation (#25)
 *
 * @remarks
 * Builds the fully collected {@link ValidationContext} for the rule
 * framework in a single-read snapshot: every file is read exactly once by
 * `scanNotes`, and the same bytes feed both the per-file parse outcomes and
 * the normalized topic loading (via `loadTopics({ contents })`). The scan's
 * own frontmatter parse is shared with the loader
 * (`loadTopics({ parsedFrontmatter })`, P3-07), so each snapshot note's
 * YAML is parsed once, not twice. A note edited concurrently with
 * validation therefore cannot make parse warnings and graph rules observe
 * different versions of the vault.
 *
 * Collection never throws on malformed notes: parse outcomes are preserved
 * per file so rules can report them as warnings while the rest of the vault
 * is still validated.
 */

import { loadTopics } from '../storage/loader';
import { scanNotes } from '../storage/scanner';
import { FileCache } from '../storage/cache';
import { loadSessions, readSessionIndex, readHotMemoryForValidation, type MemoryReadError } from '../storage/sessions';
import type { HotMemoryRead } from '../storage/memory';
import type { LoadedTopic } from '../storage/loader';
import type { ValidationContext } from './types';

/**
 * Options for {@link collectVault}.
 */
export interface CollectVaultOptions {
  /** Pre-scanned array of absolute file paths (avoids duplicate vault walks) */
  files?: string[];
  /**
   * Topic cache for non-injected reads; defaults to a fresh cache.
   *
   * @remarks Snapshot-injected files never touch this cache.
   */
  cache?: FileCache<LoadedTopic>;
}

/**
 * Collects the full vault state a validation run needs.
 *
 * @remarks
 * Single read pass: `scanNotes` reads each file once and captures its raw
 * content; those bytes are threaded into `loadTopics` so parse outcomes and
 * topics come from one snapshot of the vault. Malformed files never abort
 * collection — the invariant is one bad note = one warning, never a dead
 * scan.
 *
 * @param vaultPath - Absolute path to the Obsidian vault root
 * @param options - Collection options (`files`, `cache`)
 * @returns Fully collected {@link ValidationContext}
 *
 * @example
 * ```typescript
 * const context = collectVault(vaultPath);
 * const issues = runRules(context, rules);
 * ```
 */
function collectVault(
  vaultPath: string,
  options: CollectVaultOptions = {}
): ValidationContext {
  // Single-read snapshot: scanNotes captures raw content per file; the same
  // bytes feed parse outcomes and topic normalization (no second read, no
  // cache revalidation that could observe a different version mid-scan).
  const notes = scanNotes(vaultPath, {
    // `ScanNotesOptions.files` does not admit an explicit `undefined` under
    // `exactOptionalPropertyTypes`, so the key is omitted (not
    // undefined-valued) when the caller passed no file list.
    ...(options.files === undefined ? {} : { files: options.files }),
    includeContent: true,
  });
  // Every scanned path is retained for reporting (file_count must reflect
  // the whole vault, including unreadable files).
  const files = notes.map((note) => note.absolutePath);
  // The topic loader only sees readable files: a read-failure path has no
  // snapshot bytes, so letting it through would let the loader fall back
  // to cache/disk and admit bytes the scanner never observed. The
  // readIncomplete flag + read-failure rule carry the exclusion signal.
  const readableFiles: string[] = [];
  const contents = new Map<string, string>();
  // P3-07: the scan's own frontmatter parse travels with the bytes, so the
  // loader does not YAML-parse the same snapshot a second time. Notes
  // carrying a parse diagnostic are deliberately left out: the loader then
  // parses those bytes itself and keeps the exact verdict a fresh parse
  // produces — including the unclosed-fence heuristic's override, which
  // nulls `note.frontmatter` while the loader's parse of the same bytes
  // may still resolve a `palee_id` (a flagged note must not vanish from
  // the graph just because it is also reported).
  const parsedFrontmatter = new Map<string, Record<string, unknown> | null>();
  for (const note of notes) {
    if (note.content !== undefined) {
      readableFiles.push(note.absolutePath);
      contents.set(note.absolutePath, note.content);
      if (note.parseError === undefined) {
        parsedFrontmatter.set(note.absolutePath, note.frontmatter);
      }
    }
  }

  const topics = loadTopics(vaultPath, {
    files: readableFiles,
    contents,
    parsedFrontmatter,
    cache: options.cache ?? new FileCache<LoadedTopic>(),
  });

  // Memory subsystem snapshot (#41/#42/#44): sessions, the derived
  // index, and hot memory are read in the same collection pass so a
  // concurrent `session end` cannot make rules observe mismatched
  // halves of the memory subsystem. All three tolerate absence — a
  // fresh vault has an empty memory subsystem and every memory rule
  // must pass on it. Component-level read failures (sessions dir not
  // enumerable, index/hot unreadable) land in memoryReadErrors —
  // the read-failure rule reports them.
  const memoryReadErrors: MemoryReadError[] = [];
  // Read order matters under a concurrent `session end`: the confirmed
  // note is written BEFORE the index is regenerated. Reading the index
  // FIRST closes the interleaving window — every index ref observed at
  // t1 implies its session note already existed on disk, and the
  // sessions read at t2 > t1 must see it (CodeRabbit). The reverse
  // order could observe a regenerated index referencing a note the
  // earlier sessions read missed → false unknown-session warning.
  const sessionIndex = readSessionIndex(vaultPath, memoryReadErrors);
  const sessions = loadSessions(vaultPath, memoryReadErrors);
  // Hot memory is a tolerant read with its own state contract (#130)
  // — only a non-ENOENT filesystem failure throws, which becomes a
  // component read error here instead of aborting the whole scan.
  let hotMemory: HotMemoryRead;
  try {
    hotMemory = readHotMemoryForValidation(vaultPath);
  } catch (err: unknown) {
    hotMemory = { state: 'missing', frontmatter: null, body: '' };
    memoryReadErrors.push({
      path: '.palee/hot.md',
      readError: err instanceof Error ? err.message : String(err),
    });
  }

  return {
    vaultPath,
    files,
    topics,
    notes,
    sessions,
    sessionIndex,
    hotMemory,
    memoryReadErrors,
    readIncomplete:
      notes.some((note) => note.readError !== undefined) ||
      // An unreadable session note means the index/unknown-topic
      // rules see an incomplete session set — same provisional-scan
      // caveat as unreadable topic notes.
      sessions.some((session) => session.readError !== undefined) ||
      memoryReadErrors.length > 0,
  };
}

export { collectVault, recollectAfterRepairs };
export default collectVault;

/**
 * What a `--fix` pass changed, as the report re-validation needs it.
 *
 * @remarks
 * Absolute paths rather than contents: the report describes the vault as it is
 * after the pass, so the collector re-reads exactly these notes — the same bytes
 * a full second collection would have read, without re-reading the notes the
 * pass did not touch.
 */
export interface RepairRecollection {
  /** Absolute paths of the notes the repair pass wrote */
  writtenFiles: readonly string[];
  /** Whether the pass regenerated `.palee/hot.md` and `.palee/index.md` */
  derivedViewsRebuilt: boolean;
}

/**
 * Rebuilds the validation context for the post-repair report.
 *
 * @param context - The snapshot the findings and repairs came from
 * @param recollection - What the repair pass wrote (see {@link RepairRecollection})
 * @returns A context reflecting the post-repair state
 *
 * @remarks
 * WS7-003: `validate --fix` used to call {@link collectVault} a second time,
 * re-reading and re-parsing the entire vault after repairing one note (206 reads
 * for 102 unique paths on a 100-note vault). The first snapshot is still valid
 * for every note the pass did not write, so only those notes are re-read, and the
 * derived views are re-read only when the pass rebuilt them. The guarantee that
 * the report sees post-write bytes for every changed file is unchanged: each
 * written path is re-read here, and a file that is no longer readable is carried
 * as a read failure exactly as a fresh collection would report it.
 *
 * Two deliberate leftovers of the old second pass go with it: a note that was
 * unreadable during collection is re-read too (it may have been transiently
 * locked, and today's second pass could clear that warning), and `readIncomplete`
 * is recomputed from the merged snapshot rather than inherited.
 */
function recollectAfterRepairs(
  context: ValidationContext,
  recollection: RepairRecollection
): ValidationContext {
  const reread = new Set<string>(recollection.writtenFiles);
  for (const note of context.notes) {
    if (note.readError !== undefined) reread.add(note.absolutePath);
  }

  let notes = context.notes;
  let topics = context.topics;

  if (reread.size > 0) {
    // `scanNotes` re-reads each listed file once and keeps its per-file parse
    // verdict, so a note that vanished mid-repair becomes a `readError` entry
    // rather than a silently stale topic.
    const scanned = scanNotes(context.vaultPath, { files: [...reread], includeContent: true });
    const scannedByPath = new Map(scanned.map((note) => [note.absolutePath, note]));
    notes = context.notes.map((note) => scannedByPath.get(note.absolutePath) ?? note);

    // Reload the topics for the same files from the scanned bytes: the loader's
    // normalization (ids, clamped scores, dependencies) must not be re-implemented
    // here, and snapshot injection means no second read.
    const readableFiles: string[] = [];
    const contents = new Map<string, string>();
    const parsedFrontmatter = new Map<string, Record<string, unknown> | null>();
    for (const note of scanned) {
      if (note.content === undefined) continue;
      readableFiles.push(note.absolutePath);
      contents.set(note.absolutePath, note.content);
      if (note.parseError === undefined) {
        parsedFrontmatter.set(note.absolutePath, note.frontmatter);
      }
    }
    const reloaded = loadTopics(context.vaultPath, {
      files: readableFiles,
      contents,
      parsedFrontmatter,
      cache: new FileCache<LoadedTopic>(),
    });
    const reloadedByPath = new Map(reloaded.map((topic) => [topic.filePath, topic]));
    // A written note that no longer loads as a topic is dropped rather than kept
    // with its pre-repair metadata; a path that still loads replaces the stale
    // entry in place, preserving the collector's deterministic order.
    topics = context.topics
      .map((topic) => reloadedByPath.get(topic.filePath) ?? (reread.has(topic.filePath) ? null : topic))
      .filter((topic): topic is LoadedTopic => topic !== null);
    // A note that was unreadable in the first snapshot and is readable now was
    // never in `context.topics`, so the map/filter above cannot reintroduce it.
    // Append those recovered topics in the collector's deterministic scan order.
    const presentPaths = new Set(topics.map((topic) => topic.filePath));
    for (const recovered of reloaded) {
      if (!presentPaths.has(recovered.filePath)) {
        topics.push(recovered);
        presentPaths.add(recovered.filePath);
      }
    }
  }

  let sessionIndex = context.sessionIndex;
  let hotMemory = context.hotMemory;
  let memoryReadErrors = context.memoryReadErrors;

  if (recollection.derivedViewsRebuilt) {
    // The rebuild refuses an incomplete snapshot (`readIncomplete`), so there can
    // be no session-note or component read failure to preserve here: both derived
    // views are simply the files the pass has just written.
    memoryReadErrors = [];
    sessionIndex = readSessionIndex(context.vaultPath, memoryReadErrors);
    try {
      hotMemory = readHotMemoryForValidation(context.vaultPath);
    } catch (err: unknown) {
      hotMemory = { state: 'missing', frontmatter: null, body: '' };
      memoryReadErrors.push({
        path: '.palee/hot.md',
        readError: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const readIncomplete =
    notes.some((note) => note.readError !== undefined) ||
    context.sessions.some((session) => session.readError !== undefined) ||
    memoryReadErrors.length > 0;

  return {
    ...context,
    notes,
    topics,
    sessionIndex,
    hotMemory,
    memoryReadErrors,
    readIncomplete,
  };
}

