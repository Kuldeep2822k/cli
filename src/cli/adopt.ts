/**
 * Adopt Command Handler
 * Adopts existing notes as PALEE topics (single-file or batch mode)
 */

import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { loadConfig } from './config';
import { resolveVaultTarget } from './vault-echo';
import { sanitizeForDisplay, sanitizePathForDisplay } from './display-safety';
import { ExitCode, exitCodeFor } from './exit-codes';
import {
  parseFrontmatter,
  updateFrontmatter,
  computeFingerprint,
  atomicWrite,
  walkVault,
  relativeVaultPath,
  validatePattern,
  loadTopics,
  deriveTocEnumeration,
  countWords,
} from '../storage';
import { foldIdentity } from '../storage/vault-walker';
// P3-11 (#565): the --include/--exclude/--tag decision is one predicate beside the
// matchers it folds, so the adoption scan and `adopt --undo`'s scan cannot drift.
import { batchScopeExclusion, tallyPatterns, type PatternTally } from '../storage/pattern-matcher';
import { noteExceedsReadCap, noteContentExceedsReadCap, oversizedNoteDiagnostic, oversizedWriteDiagnostic, MAX_NOTE_SOURCE_BYTES } from '../storage/source-cap';
import { resolveTopicMastery, carriedPillarScores } from '../engine/mastery';
import { buildTopicScaffold } from '../engine/topic-scaffold';
import { generateTopicId, isValidTopicId } from '../engine/topic-id';
import { planAutoChainWithHygiene } from '../engine/auto-chain';
import {
  classifyNoteForChain,
  INVALID_PALEE_ID_REPAIR,
  isValidPaleeId,
  README_CLASS_STEMS,
  stemOf,
  type Tier0SkipReason,
} from '../engine/tier0-hygiene';
import {
  composeTieredChain,
  parseAutoChainTier,
  type AutoChainTier,
  type DependsOnSource,
  type TieredChainPlan,
} from '../engine/toc-chain';
import { detectCyclesBounded } from '../engine/dependency';
import {
  extractDeclaredPrerequisites,
  resolveDeclaredPrerequisites,
  type DeclaredPrereqRef,
} from '../engine/prereq-text';
import { AdoptOptions, Difficulty, normalizeDifficulty, normalizeAssessedAt, type TopicNode } from '../types';
import { formatDiagnosticValue } from '../diagnostic-value';

import { resolveNoteTitle } from '../storage/note-title';
import { normalizeDependencies } from '../storage/dependencies';
import adoptUndoCommand from './adopt-undo';

/**
 * Minimum body words for a README/SUMMARY note to be read as lesson content
 * rather than as navigation.
 *
 * @remarks
 * Some curricula put the lesson itself in `README.md` — every module of
 * `microsoft/Web-Dev-For-Beginners` is ~3800 words of prose in that file. A
 * name-only skip dropped all of them from a plain `--all` while `--auto-chain`
 * adopted them, so the default batch silently lost the curriculum (#545). Below
 * the threshold a README is still a title and a link list and is skipped as
 * before; at or above it the body is the lesson and is adopted. The count is a
 * heuristic, which is why a skip stays counted in the `Skipped (meta)` report and
 * `--include` still names any path deliberately.
 */
const README_LESSON_MIN_WORDS = 200;

/**
 * Prompts user for interactive confirmation via CLI stdin.
 *
 * @param message - Confirmation prompt question displayed to user
 * @returns Promise resolving to `true` if user answered 'y' or 'yes', otherwise `false`
 *
 * @remarks
 * Creates a standard readline interface on `process.stdin` and `process.stdout`.
 * EOF — Ctrl+D on a TTY whose input ends — closes that interface without invoking
 * the question callback, so the close handler settles the promise as a "No" — an
 * aborted run declines instead of hanging, and `rl.close()` inside the callback
 * cannot report a second answer.
 *
 * @example
 * ```typescript
 * const confirmed = await promptConfirmation('Proceed with adoption? (y/N): ');
 * ```
 */
async function promptConfirmation(message: string): Promise<boolean> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    let answered = false;
    rl.once('close', () => {
      if (answered) return;
      answered = true;
      process.stdout.write('\n');
      resolve(false);
    });
    rl.question(message, (answer) => {
      answered = true;
      rl.close();
      const normalized = answer.trim().toLowerCase();
      resolve(normalized === 'y' || normalized === 'yes');
    });
  });
}

interface StagedNote {
  absolutePath: string;
  relativePath: string;
  content: string;
  fingerprint: string;
  /** Pre-minted topic ID, assigned when --auto-chain plans the dependency graph up front */
  topicId?: string;
}

interface RollbackRecord {
  absolutePath: string;
  relativePath: string;
  originalContent: string;
  /**
   * Fingerprint of the content this process wrote while adopting, i.e. what the note
   * should hold right now. Reverting is an overwrite of that, so it is the value the
   * restore is verified against (#334).
   */
  writtenFingerprint: string;
}

/**
 * Rolls back a partially-completed batch adoption by restoring each journaled
 * note to its original content, in reverse journal order.
 *
 * @param vaultPath - Absolute path to the vault root
 * @param journal - Rollback journal of successfully-written notes from the current batch
 * @returns Promise resolving when all restoration attempts complete
 *
 * @remarks
 * Restoration is best-effort: a failed revert logs the error and continues with
 * the remaining journal entries so as much of the batch as possible is undone.
 *
 * @example
 * ```typescript
 * await rollbackBatch('/vault', journal);
 * ```
 */
async function rollbackBatch(vaultPath: string, journal: RollbackRecord[]): Promise<void> {
  if (journal.length === 0) return;

  console.error('\nRolling back adopted notes...');
  for (const item of [...journal].reverse()) {
    try {
      // #334: this restore used to be the one unguarded vault write in the CLI — three
      // arguments, so `expectedFingerprint` defaulted to null and nothing could tell
      // that the note had been adopted, reverted, or rewritten by a process that took
      // the lock over while this one was stalled. The revert now states its expectation:
      // the note exists, and it must still hold exactly what our adoption wrote.
      await atomicWrite(
        vaultPath,
        item.absolutePath,
        item.originalContent,
        item.writtenFingerprint,
        { expectExists: true }
      );
    } catch (err: unknown) {
      const e = err as Error;
      console.error(`  Failed to revert ${sanitizeForDisplay(item.relativePath)}: ${sanitizeForDisplay(e.message)}`);
    }
  }
}

/**
 * True when a note opens a frontmatter block and never closes it.
 *
 * @param content - The note's text
 * @returns `true` for a leading `---` line with no closing delimiter anywhere
 *
 * @remarks
 * `parseFrontmatter` reports this shape as "no frontmatter" and no error, because
 * the same bytes can be an ordinary Markdown thematic break — and a *closed*
 * block holding a scalar stays exactly that, adoptable. An unterminated opener
 * is different: any `palee_id` written under it is invisible to the parser, so
 * adopting the note would prepend a fresh block with a minted id and strand the
 * learner's own in the body, which is the identity loss adoption exists to avoid.
 * Both delimiters are matched exactly, as the parser matches them: its opener
 * regex wants `---` at the start of the file and its closer wants `---` at the
 * start of a line, so a padded `--- ` opener is no frontmatter at all (adoptable)
 * while an indented ` ---` closes nothing (refused). A trim here would disagree
 * with the parser in both directions, and the disagreeing direction is the one
 * that strands an identity.
 */
function hasUnclosedFrontmatterOpener(content: string): boolean {
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') {
    return false;
  }
  return !lines.slice(1).includes('---');
}

/** Renders a vault-relative path as a single-line diagnostic value. */
export function formatDiagnosticPath(relativePath: string): string {
  return JSON.stringify(relativePath);
}

/**
 * CLI command handler for adopting existing Markdown notes as PALEE topics.
 *
 * @param targetPath - Optional relative or absolute path to note file or directory
 * @param options - CLI flags for filtering, difficulty, dry-run, and batch confirmation
 * @returns Promise resolving when adoption process finishes
 *
 * @remarks
 * Supports single-file adoption and batch directory adoption. In batch mode:
 * - Scans vault using `walkVault`.
 * - Applies `--include`, `--exclude`, and `--tag` filters.
 * - Displays adoption preview and asks for confirmation (unless `--yes` is specified).
 * - Executes two-phase adoption with optimistic concurrency control and rollback journal.
 * - Measures each supplied filter pattern against the scanned scope and warns when one
 *   matched no file at all (#312).
 * Single-file mode takes no filter: an explicit path plus `--include`, `--exclude` or
 * `--tag` is a contradiction, and exits `2` rather than adopting the excluded note (#303).
 *
 * @example
 * ```typescript
 * await adoptCommand('notes/quantum.md', { difficulty: 'advanced' });
 * ```
 */
async function adoptCommand(targetPath?: string, options: AdoptOptions = {}): Promise<void> {
  try {
    const config = loadConfig();
    // Names the vault before the first note is touched: with PALEE_CONFIG_DIR
    // unset this run silently acts on the per-user default config's vault (#311).
    // `json: false` keeps PALEE_JSON from switching this human-only command's
    // vault refusal to JSON above prose results.
    const target = resolveVaultTarget(config, { json: false });
    if (!target) return;
    const vaultPath = target.vaultPath;

    const resolvedVault = fs.realpathSync(vaultPath);

    // Validate difficulty if provided
    let difficulty: Difficulty = 'intermediate';
    if (options.difficulty !== undefined) {
      const rawInput = String(options.difficulty).trim().toLowerCase();
      const validInputs = ['beginner', 'intermediate', 'advanced', '1', '2', '3', '4', '5'];
      if (!validInputs.includes(rawInput)) {
        console.error('Error: Invalid difficulty. Must be one of: beginner, intermediate, advanced');
        process.exitCode = ExitCode.Usage;
        return;
      }
      difficulty = normalizeDifficulty(options.difficulty);
    }

    // Validate include/exclude pattern syntax early
    if (options.include) {
      try {
        validatePattern(options.include);
      } catch (err: unknown) {
        const e = err as Error;
        console.error(`Error: ${e.message}`);
        process.exitCode = ExitCode.Usage;
        return;
      }
    }
    if (options.exclude) {
      try {
        validatePattern(options.exclude);
      } catch (err: unknown) {
        const e = err as Error;
        console.error(`Error: ${e.message}`);
        process.exitCode = ExitCode.Usage;
        return;
      }
    }

    // --auto-chain is batch-only and synthesizes depends_on itself
    if (options.autoChain && options.dependsOn) {
      console.error('Error: --auto-chain is batch-only and conflicts with --depends-on');
      process.exitCode = ExitCode.Usage;
      return;
    }

    // C4 (PAL-205-C): the tier is a separate option, not an optional value on
    // `--auto-chain`. An optional-value flag swallows the following positional,
    // so `adopt --auto-chain MODULES` would have read `MODULES` as a tier and
    // exited 2 having adopted nothing — a regression of a form this command has
    // always accepted. A bare `--auto-chain` chains the numbered tree only;
    // enumeration order needs `--chain-tier full`. Anything outside the two
    // tiers is a usage error, never a silent default back to chaining.
    let autoChainTier: AutoChainTier | null = null;
    if (options.autoChain) {
      autoChainTier = options.chainTier === undefined ? 'strict' : parseAutoChainTier(options.chainTier);
      if (autoChainTier === null) {
        console.error('Error: --chain-tier expects one of: strict, full');
        process.exitCode = ExitCode.Usage;
        return;
      }
    } else if (options.chainTier !== undefined) {
      console.error('Error: --chain-tier requires --auto-chain');
      process.exitCode = ExitCode.Usage;
      return;
    }

    // ─────────────────────────────────────────────────────────────────
    // Mode Detection: Single File vs Batch
    // ─────────────────────────────────────────────────────────────────
    const isExplicitSingleFile =
      !options.all &&
      Boolean(targetPath) &&
      fs.existsSync(path.resolve(vaultPath, targetPath!)) &&
      fs.statSync(path.resolve(vaultPath, targetPath!)).isFile() &&
      // Case-folded like the walker: `palee adopt "Setup.MD"` used to fall out of
      // single-file mode into the batch branch, which then refused it for not
      // being a directory.
      targetPath!.toLowerCase().endsWith('.md');

    if (isExplicitSingleFile) {
      // Single-file adoption mode
      if (options.autoChain) {
        console.error('Error: --auto-chain is batch-only; it cannot be used with a single note path');
        process.exitCode = ExitCode.Usage;
        return;
      }
      // #303 — `--include`, `--exclude` and `--tag` select notes out of a directory
      // walk, and single-file mode has no walk: the learner already named the one
      // note. Validating their syntax upstream and then dropping them meant
      // `palee adopt "a/fresh.md" --exclude 'a/*.md'` exited 0 having adopted
      // exactly the note the flag excluded. An explicit path plus a filter is a
      // contradiction, and silently writing is the one outcome the user cannot
      // detect after the fact — so refuse, naming the flag and the mode. (The
      // absence of a Tier-0 hygiene pass here is a separate, deliberate choice;
      // see the note in the batch scan loop below.)
      for (const filterFlag of ['include', 'exclude', 'tag'] as const) {
        if (options[filterFlag] === undefined) continue;
        console.error(
          `Error: --${filterFlag} does not apply when a single path is given; it filters batch adoption — drop it, or pass a directory / use --all`
        );
        process.exitCode = ExitCode.Usage;
        return;
      }
      const absolutePath = path.resolve(vaultPath, targetPath!);
      const realPath = fs.realpathSync(absolutePath);

      if (!realPath.startsWith(resolvedVault + path.sep) && realPath !== resolvedVault) {
        console.error(`Error: Path escapes vault: ${sanitizePathForDisplay(targetPath)}`);
        process.exitCode = ExitCode.Usage;
        return;
      }

      // #565 P1-10: a note this large is declined by every reading command forever, so
      // adopting it would mint an identity onto a file `palee plan` can never surface.
      // Stat before the read rather than measuring the string: the cap exists to bound
      // the read, not the parse.
      const { size: sourceSize } = fs.statSync(absolutePath);
      if (noteExceedsReadCap(sourceSize)) {
        console.error(`Error: ${sanitizePathForDisplay(targetPath)} ${oversizedNoteDiagnostic(sourceSize)}; nothing was adopted.`);
        process.exitCode = ExitCode.Usage;
        return;
      }

      const content = fs.readFileSync(absolutePath, 'utf8');
      const { frontmatter, error: frontmatterError } = parseFrontmatter(content);

      // Refuse to write over a note whose frontmatter cannot be read: both
      // malformations can carry a `palee_id` the parser never reached, and
      // `updateFrontmatter` would either throw mid-batch or prepend a minted id
      // over the learner's own.
      if (frontmatterError !== undefined) {
        console.error(`Error: ${sanitizePathForDisplay(targetPath)} has malformed frontmatter (${sanitizeForDisplay(frontmatterError)}); nothing was adopted.`);
        process.exitCode = ExitCode.Usage;
        return;
      }
      if (hasUnclosedFrontmatterOpener(content)) {
        console.error(`Error: ${sanitizePathForDisplay(targetPath)} opens a frontmatter block but never closes it; nothing was adopted.`);
        process.exitCode = ExitCode.Usage;
        return;
      }

      // P3-13 (#565): the judgment is the shared predicate, the same one
      // `loadTopics` applies — a present non-string (`palee_id: 12345`) is NOT
      // an adopted topic, so calling it "already adopted" contradicted every
      // read command, which sees an unadopted note. PALEE also never rewrites
      // such a value — its authorship cannot be established, the same rule
      // `--undo` applies — so adoption refuses and names the one repair path.
      //
      // Presence, not truthiness: `palee_id: 0` and `palee_id: ""` are present
      // values PALEE does not own, and a bare truthy gate used to fall through
      // to a fresh adoption that overwrote them with a minted id — the exact
      // disagreement with `--undo` this fix removes. Only `undefined`/`null`
      // (no key, or an empty YAML value) means "not adopted yet".
      const existingPaleeId = frontmatter?.palee_id;
      if (existingPaleeId !== undefined && existingPaleeId !== null) {
        if (!isValidPaleeId(existingPaleeId)) {
          console.error(
            `Error: ${sanitizePathForDisplay(targetPath)} has a palee_id that is not a usable string (${sanitizeForDisplay(formatDiagnosticValue(existingPaleeId))}); nothing was adopted.`
          );
          console.error(`  → ${INVALID_PALEE_ID_REPAIR}`);
          process.exitCode = ExitCode.Usage;
          return;
        }
        console.error(`Error: Note already adopted as topic ${sanitizeForDisplay(existingPaleeId)}`);
        process.exitCode = ExitCode.Usage;
        return;
      }

      const flagDeps = options.dependsOn
        ? options.dependsOn.split(',').map((s) => s.trim()).filter(Boolean)
        : [];

      // #442 (bug 7): a `--depends-on` id that names no adopted topic is a dangling
      // edge — it corrupts the dependency graph, and `validate` only warns on a
      // missing dependency (exit 0), so the learner found out only when a dependent
      // vanished from `palee plan`. Warn (do not refuse) so adoption still proceeds,
      // but the graph damage is visible at the moment it is created.
      if (flagDeps.length > 0) {
        const knownIds = new Set(loadTopics(vaultPath).map((t) => t.id));
        // A malformed id can never match a topic — it must be corrected. A well-formed
        // id that just is not adopted yet is a genuine forward reference that resolves
        // later. Say the right thing about each rather than lumping them under one hint.
        const malformed = flagDeps.filter((id) => !isValidTopicId(id));
        const unresolved = flagDeps.filter((id) => isValidTopicId(id) && !knownIds.has(id));
        if (malformed.length > 0) {
          console.warn(
            `⚠ Warning: --depends-on names ${malformed.length} malformed id(s) that can match no topic ` +
              `(expected T- plus lowercase kebab-case, e.g. T-git-rebase): ${malformed.join(', ')}. ` +
              'Correct them, or the edge is permanently dangling.'
          );
        }
        if (unresolved.length > 0) {
          console.warn(
            `⚠ Warning: --depends-on names ${unresolved.length} id(s) that match no adopted topic: ` +
              `${unresolved.join(', ')} — these edges will dangle until those topics exist.`
          );
        }
      }

      // #258 — a note adopted for the first time that already carries a
      // non-empty `depends_on` is stating its own prerequisites, and adoption is
      // documented as strictly non-destructive (docs/02-1) with "explicit
      // non-empty `depends_on` always wins" (docs/03-2). Reading only the flag
      // here wrote `depends_on: []` straight over that gate. `--depends-on` still
      // outranks the note: passing it in the same invocation *is* the learner
      // overriding what the frontmatter said. The list goes through the storage
      // normalizer rather than being copied verbatim so what is stored is the
      // form `loadTopics` reads back (a comma string and a flow sequence name
      // the same edges), and in the author's own order.
      const frontmatterDeps = normalizeDependencies(frontmatter?.depends_on);
      const dependsOn = flagDeps.length > 0 ? flagDeps : frontmatterDeps;

      const topicId = generateTopicId();
      const title = resolveNoteTitle(content, absolutePath, frontmatter);

      const topicMastery = resolveTopicMastery({
        conceptual: frontmatter?.conceptual,
        practical: frontmatter?.practical,
        debug: frontmatter?.debug,
        feynman: frontmatter?.feynman,
        existing: frontmatter?.topic_mastery,
        precedence: 'existing-first',
      });

      // `--difficulty` decides; without it the note's own value stands. Adoption
      // once stamped every new topic `intermediate`, overwriting a hand-authored
      // `beginner` and never reading back what the learner wrote.
      const effectiveDifficulty =
        options.difficulty === undefined ? normalizeDifficulty(frontmatter?.difficulty) : difficulty;
      const pillars = carriedPillarScores(frontmatter);

      const paleeData: Record<string, unknown> = {
        palee_id: topicId,
        palee_schema: 1,
        title,
        difficulty: effectiveDifficulty,
        depends_on: dependsOn,
        topic_mastery: topicMastery,
        assessed_at: normalizeAssessedAt(frontmatter?.assessed_at),
        ...pillars,
        // The never-reviewed SM-2 scaffold, from the engine's one builder (P3-10) —
        // spread at this position so the written key order is unchanged.
        ...buildTopicScaffold(),
      };

      // `declared` is the label that already means "the learner wrote this list"
      // (the `## Prerequisites` path in batch mode uses it), and unlike
      // `toc`/`tie` it gates — which is the point: a hand-written prerequisite
      // has to keep holding the note off the ready list, just as it did before
      // adoption. Nothing is labelled when the note stated no dependencies, or
      // when the flag overrode them, so those cases stay exactly as today.
      if (flagDeps.length === 0 && frontmatterDeps.length > 0) {
        paleeData.depends_on_source = 'declared';
      }

      if (options.dryRun) {
        console.log(`Dry run: would adopt ${sanitizePathForDisplay(targetPath)} as a new topic`);
        console.log(`  Title: ${sanitizeForDisplay(title)}`);
        console.log(`  Difficulty: ${effectiveDifficulty}`);
        if (dependsOn.length > 0) {
          console.log(`  Dependencies: ${sanitizeForDisplay(dependsOn.join(', '))}`);
        }
        console.log('\nDry-run complete. No files were modified.');
        return;
      }

      const updatedContent = updateFrontmatter(content, paleeData);
      const fingerprint = computeFingerprint(content);

      // #565 P1-10 review: the source was under the cap, but the managed keys are about
      // to be added to it. Writing a result no reader will load would report success and
      // then hide the topic forever, so refuse before the write.
      if (noteContentExceedsReadCap(updatedContent)) {
        const writtenBytes = Buffer.byteLength(updatedContent, 'utf8');
        console.error(`Error: ${sanitizePathForDisplay(targetPath)} ${oversizedWriteDiagnostic(writtenBytes)}; nothing was adopted.`);
        process.exitCode = ExitCode.Usage;
        return;
      }

      await atomicWrite(vaultPath, absolutePath, updatedContent, fingerprint);

      console.log(`✓ Adopted as topic ${topicId}`);
      console.log(`  Title: ${sanitizeForDisplay(title)}`);
      console.log(`  Path: ${sanitizePathForDisplay(targetPath)}`);
      console.log(`  Difficulty: ${effectiveDifficulty}`);
      if (dependsOn.length > 0) {
        console.log(`  Dependencies: ${sanitizeForDisplay(dependsOn.join(', '))}`);
      }

      return;
    }

    // ─────────────────────────────────────────────────────────────────
    // Batch Adoption Mode
    // ─────────────────────────────────────────────────────────────────
    if (!targetPath && !options.all) {
      console.error('Error: Specify a note path, a directory, or use --all to adopt notes across the vault.');
      process.exitCode = ExitCode.Usage;
      return;
    }

    let scanRoot = vaultPath;
    if (targetPath) {
      const candidatePath = path.resolve(vaultPath, targetPath);
      if (!fs.existsSync(candidatePath)) {
        console.error(`Error: Target directory not found: ${sanitizePathForDisplay(targetPath)}`);
        process.exitCode = ExitCode.Usage;
        return;
      }
      const realCandidate = fs.realpathSync(candidatePath);
      if (!realCandidate.startsWith(resolvedVault + path.sep) && realCandidate !== resolvedVault) {
        console.error(`Error: Path escapes vault: ${sanitizePathForDisplay(targetPath)}`);
        process.exitCode = ExitCode.Usage;
        return;
      }
      const candidateStat = fs.statSync(candidatePath);
      if (!candidateStat.isDirectory()) {
        // A file lands in batch mode whenever it fails to qualify for single-file
        // mode — a non-markdown name, or any note passed with `--all`. Naming the
        // mistake the user actually made beats naming a directory they never typed:
        // with `--all` the fault is the file-vs-directory mismatch regardless of
        // extension; without it, a file only reaches here by not being `.md`.
        if (candidateStat.isFile()) {
          if (options.all) {
            console.error(
              `Error: ${sanitizePathForDisplay(targetPath)} is a file, but --all adopts every note under a directory — pass a directory, or drop --all to adopt a single .md note`
            );
          } else {
            console.error(
              `Error: Not a markdown note: ${sanitizePathForDisplay(targetPath)} — pass a .md file or a directory to adopt`
            );
          }
          process.exitCode = ExitCode.Usage;
          return;
        }
        console.error(`Error: Expected directory path for batch adoption: ${sanitizePathForDisplay(targetPath)}`);
        process.exitCode = ExitCode.Usage;
        return;
      }
      scanRoot = candidatePath;
    }

    // Scan vault markdown files
    const allFiles = walkVault(scanRoot);

    if (allFiles.length === 0) {
      console.log('No markdown files found to adopt.');
      return;
    }

    const toAdopt: StagedNote[] = [];
    const alreadyAdopted: string[] = [];
    /**
     * The already-adopted notes that passed `--include`/`--exclude`/`--tag`, and
     * therefore the only ones the chain planner may see. Reported separately
     * from {@link alreadyAdopted} because that list is the scan's accounting of
     * the scope, while this one is a set of write-plan participants: a note the
     * user excluded must not become a `depends_on` entry written to a new note.
     */
    const plannableAdopted: string[] = [];
    const skippedByPattern: string[] = [];
    const skippedByTag: string[] = [];
    /**
     * #312 — every vault-relative path the scan looked at, which is the scope a
     * supplied `--include`/`--exclude` pattern is measured against. The aggregate
     * `Excluded (Pattern)` count alone cannot tell "the filter worked and there was
     * nothing to filter" from "this pattern names no file here", so the per-pattern
     * tallies below are computed over this list.
     */
    const scannedPaths: string[] = [];
    /** B6 - notes Tier-0 hygiene kept out of a batch adoption, by reason */
    const skippedByHygiene = new Map<Tier0SkipReason, string[]>();
    /** B7 — notes whose `palee_id` is present but unusable, so they are neither chained nor adopted */
    const skippedInvalidId: string[] = [];
    /** Notes whose frontmatter block will not parse, and why: neither adopted nor rewritten */
    const skippedUnreadable = new Map<string, string>();
    /**
     * #565 P1-10 — notes over the read ceiling, and their diagnostic. Kept apart from
     * `skippedUnreadable` because the remedy differs: a malformed block is the learner's
     * to repair, an oversized file is not a note at all, and the shared label promises
     * "frontmatter will not parse" — which would be false here.
     */
    const skippedOversized = new Map<string, string>();
    /**
     * Raw parsed `palee_id` per already-adopted path, handed to the planner so it
     * re-derives B7 itself. P3-13: the scan pre-filters, so only ids the shared
     * predicate accepts travel — the planner's re-derivation stays as the
     * defense-in-depth any other caller of the API inherits.
     */
    const adoptedPaleeId = new Map<string, unknown>();
    /**
     * #258 — the non-empty `depends_on` each candidate note already carries in its
     * own frontmatter, i.e. the prerequisites the learner stated directly rather
     * than in the `## Prerequisites` prose the planner otherwise reads. Collected
     * during the scan because that is where the note is parsed once, and only for
     * an `--auto-chain` batch, which is the pass that synthesizes an edge over it.
     */
    const handAuthoredDeps = new Map<string, string[]>();
    /** Dependency declarations captured during the scan for the Phase-1 drift check. */
    const scanDependencyDeclarations = new Map<
      string,
      { dependsOn: string[]; prerequisites: DeclaredPrereqRef[] }
    >();

    const recordHygieneSkip = (reason: Tier0SkipReason, relPath: string): void => {
      const list = skippedByHygiene.get(reason);
      if (list) {
        list.push(relPath);
      } else {
        skippedByHygiene.set(reason, [relPath]);
      }
    };

    for (const filePath of allFiles) {
      const relPath = relativeVaultPath(vaultPath, filePath);
      // #312 — the denominator for per-pattern accounting: every file in the scanned
      // scope. A filter is a statement about *paths*, so a note the scan later drops
      // for an unreadable frontmatter or an unusable `palee_id` is still a file the
      // pattern could name, and a pattern that reached one of them is not dead.
      scannedPaths.push(relPath);
      // #565 P1-10: the read commands decline a note over the cap and will keep doing so,
      // so a batch must not adopt one. It joins the oversized bucket the summary reports
      // by name — the note is refused and the rest of the batch proceeds.
      const { size: sourceSize } = fs.statSync(filePath);
      if (noteExceedsReadCap(sourceSize)) {
        skippedOversized.set(relPath, oversizedNoteDiagnostic(sourceSize));
        continue;
      }
      const content = fs.readFileSync(filePath, 'utf8');
      const { frontmatter, body, error: frontmatterError } = parseFrontmatter(content);

      // A note whose frontmatter will not parse may still declare a `palee_id`
      // the parser never reached, so adopting it would mint an identity over the
      // learner's own and orphan every edge that named it. Such a note is
      // unwritable anyway — `updateFrontmatter` throws on it — and that throw
      // used to abort the whole batch with no filename in the message. INV-11
      // keeps a malformed note out of the scan's conclusions instead: name it,
      // skip it, adopt the rest.
      if (frontmatterError !== undefined) {
        skippedUnreadable.set(relPath, frontmatterError);
        continue;
      }

      // The other way to hide a declared id from the parser: an opener with no
      // closing fence yields no frontmatter and no error, so the note entered the
      // batch and the commit prepended a fresh block with a minted id, stranding
      // the learner's own in the body.
      if (hasUnclosedFrontmatterOpener(content)) {
        skippedUnreadable.set(relPath, 'the frontmatter block is never closed');
        continue;
      }

      // Check if already adopted. Presence decides the branch, not truthiness:
      // a falsy value (`palee_id: 0`, `palee_id: ""`) is a value PALEE does not
      // own, and a bare truthy gate let it fall through to a fresh adoption that
      // overwrote it — while `--undo` judged the same value unusable and left it
      // alone. Only `undefined`/`null` means "not adopted yet".
      const existingPaleeId = frontmatter?.palee_id;
      if (existingPaleeId !== undefined && existingPaleeId !== null) {
        // B7 (P3-13) — a present-but-unusable `palee_id` (e.g. `palee_id: 12345`,
        // which YAML parses as a number) is invisible to `loadTopics`, which
        // requires a non-empty string. The skip once ran only under `--auto-chain`,
        // so a plain batch counted such a note as "Already Adopted" — a verdict
        // the loader contradicts — and handed it to the planner as a bridge note
        // that resolved to no id, an unsatisfiable predecessor. Every batch now
        // judges the id with the shared predicate: skipped with a counted reason,
        // never rewritten (the learner's frontmatter is left alone) and never
        // chained, with the one repair path reported alongside the count.
        if (!isValidPaleeId(existingPaleeId)) {
          skippedInvalidId.push(relPath);
          continue;
        }
        alreadyAdopted.push(relPath);
        adoptedPaleeId.set(relPath, existingPaleeId);
        // The scan's filters govern the plan, not just the writes. An adopted
        // note that the user excluded still reaches the planner through
        // `planPaths` below, so the next new lesson is given a `depends_on` edge
        // pointing at the very note `--exclude` was written to drop — and that
        // edge is persisted. Same for `--include` and `--tag`.
        if (batchScopeExclusion(relPath, frontmatter?.tags, options) === null) {
          plannableAdopted.push(relPath);
        }
        continue;
      }

      // Batch scope — --include, --exclude and --tag decided by the one shared
      // predicate (P3-11 of #565), routed into the same counters the separate
      // checks kept: an include miss or an exclude hit is a pattern exclusion,
      // a tag miss is a tag exclusion. The predicate's fixed order keeps a note
      // failing several filters in the bucket the first failing filter claimed.
      const scopeExclusion = batchScopeExclusion(relPath, frontmatter?.tags, options);
      if (scopeExclusion === 'include' || scopeExclusion === 'exclude') {
        skippedByPattern.push(relPath);
        continue;
      }
      if (scopeExclusion === 'tag') {
        skippedByTag.push(relPath);
        continue;
      }

      // B1-B4 - repo meta, translation copies and templates are out of every
      // batch adoption, not just an --auto-chain batch (#298): they must not
      // become topics, and under a chain they must not be able to gate a real
      // lesson. These filters are always on for a scan, so an explicit
      // `--include` narrows the candidate set but does not re-admit a note
      // hygiene excludes; a learner who really wants one of those adopts it
      // directly in single-file mode, which has no batch hygiene pass.
      const decision = classifyNoteForChain(relPath);
      if (decision.cls === 'excluded') {
        recordHygieneSkip(decision.reason, relPath);
        continue;
      }

      // #442 (UX) / #545: a plain batch scan also skips README/SUMMARY navigation
      // docs. "Navigation" is decided by the body, not the filename alone: a
      // curriculum whose lesson body *is* the README had every lesson dropped by a
      // name-only rule, so a README carrying a lesson-sized body is adopted here.
      // The body is already parsed from the read above, so the check costs no extra
      // I/O — and it is the body, not the raw file: frontmatter is metadata, and
      // counting it let a heavily-tagged navigation page clear the threshold. Still
      // deliberately narrower than the classifier: under --auto-chain a
      // README/SUMMARY is curriculum backbone and is adopted, and an explicit
      // --include is a deliberate path pick. Repo-meta names are already excluded by
      // the classifier above.
      if (!options.autoChain && !options.include) {
        const stem = stemOf(relPath.slice(relPath.lastIndexOf('/') + 1));
        if (
          stem.length > 0 &&
          README_CLASS_STEMS.includes(stem) &&
          countWords(body) < README_LESSON_MIN_WORDS
        ) {
          recordHygieneSkip('repo-meta', relPath);
          continue;
        }
      }

      if (options.autoChain) {
        // Read where the frontmatter is already parsed, and only after every
        // filter above has been applied: a note this batch will not write must
        // not contribute an edge to the report either, so the list of surviving
        // candidates is the whole input.
        const ownDeps = normalizeDependencies(frontmatter?.depends_on);
        scanDependencyDeclarations.set(relPath, {
          dependsOn: ownDeps,
          prerequisites: extractDeclaredPrerequisites(content),
        });
        if (ownDeps.length > 0) {
          handAuthoredDeps.set(relPath, ownDeps);
        }
      }

      toAdopt.push({
        absolutePath: filePath,
        relativePath: relPath,
        content,
        fingerprint: computeFingerprint(content),
      });
    }

    // ─────────────────────────────────────────────────────────────────
    // Auto-chain planning (#73, INV-46)
    // ─────────────────────────────────────────────────────────────────
    // When --auto-chain is set, derive each note's depends_on predecessor
    // from numbered directory/file prefixes BEFORE the dry-run/confirmation
    // gate, so the planned graph is cycle-checked with zero writes and the
    // dry-run prints the exact edge plan. The plan spans every note in the
    // scanned scope — including notes already adopted there — so the chain
    // bridges over an adopted note instead of restarting; already-adopted
    // notes only ever appear as predecessors, never as write targets.
    let chainPlan: TieredChainPlan | null = null;
    /** Note → tier that authored its planned edge (C5 `depends_on_source`) */
    const chainSourceOf: Map<string, DependsOnSource> = new Map();
    /** C4 honest refusal: the scope carries no numbering and no chainable enumeration */
    let chainRefused = false;
    /** Set when the selected tier declines to read an enumeration that does exist */
    let tocLinksDeclined = false;
    /** Notes whose own text declares their prerequisites, replacing the inferred edge */
    const declaredDeps = new Map<string, { id: string; path: string }[]>();
    /** Declared names that matched no single note — counted, never fatal */
    let declaredSkippedCount = 0;
    const chainDependsOn = new Map<string, string[]>();
    // Dry-run preview must show exactly what the commit will write, so the plan
    // is recorded here at graph-build time rather than re-derived from
    // `chainPlan.predecessorOf`, which also spans already-adopted notes.
    /** Edges the commit writes, in chain order: new note -> the predecessor it depends on */
    const chainWritePlan: { path: string; dependsOnPath: string | null }[] = [];
    /** In-scope already-adopted notes the chain bridges over; listed, never written */
    const chainBridgedPaths: string[] = [];
    if (options.autoChain && toAdopt.length > 0) {
      // Existing topics are loaded once: they supply the canonical ids for the
      // in-scope already-adopted notes the chain bridges over, and are merged
      // into the graph below for cycle checking.
      const existingTopics = loadTopics(vaultPath);

      // Mint IDs up front: the planned graph is keyed by palee_id. Only notes
      // being adopted get a fresh id — an adopted note keeps the id it already
      // has on disk.
      const idByPath = new Map<string, string>();
      const toAdoptPaths = new Set<string>();
      const planPaths = new Set<string>();
      for (const note of toAdopt) {
        note.topicId = generateTopicId();
        idByPath.set(note.relativePath, note.topicId);
        toAdoptPaths.add(note.relativePath);
        planPaths.add(note.relativePath);
      }

      // Planner input is the whole curriculum being laid, not just the rows
      // being inserted: notes already adopted inside the scanned scope join the
      // plan so the first new note after them chains onto them.
      for (const relPath of plannableAdopted) {
        planPaths.add(relPath.replace(/\\/g, '/'));
      }
      for (const topic of existingTopics) {
        const rel = topic.path.replace(/\\/g, '/');
        if (planPaths.has(rel) && !toAdoptPaths.has(rel)) {
          idByPath.set(rel, topic.id);
        }
      }

      /**
       * palee_id -> vault-relative path over the *whole* vault, not just this
       * plan: the reverse of `idByPath` cannot resolve the ids a note names by
       * hand, since those may point outside the scanned scope. Used to print a
       * preserved hand-written edge as a path, the way a chain edge is printed.
       */
      const pathOfId = new Map<string, string>();
      for (const topic of existingTopics) {
        pathOfId.set(topic.id, topic.path.replace(/\\/g, '/'));
      }
      for (const [rel, id] of idByPath) {
        pathOfId.set(id, rel);
      }

      // WS6 — a note's own links outrank any inference about it. The name index
      // holds only the notes this batch may point at: the ones being adopted,
      // whose ids were just minted, and the already-adopted notes inside the
      // scanned scope. Deliberately *not* every topic in the vault — a note the
      // learner excluded with `--exclude`, `--include` or `--tag` must not become
      // a new `depends_on` entry because another note linked to it, which is the
      // same guarantee the chain itself already honours.
      type PrereqTarget = { id: string; path: string };
      const prereqByPath = new Map<string, PrereqTarget[]>();
      const prereqByBase = new Map<string, PrereqTarget[]>();
      const addIndexed = (index: Map<string, PrereqTarget[]>, key: string, target: PrereqTarget): void => {
        if (key.length === 0) return;
        const list = index.get(key);
        if (list) {
          if (!list.some((t) => t.id === target.id)) list.push(target);
        } else {
          index.set(key, [target]);
        }
      };
      const addPrereqTarget = (rawPath: string, id: string): void => {
        // These two maps are keyed by note identity, so they fold the way the
        // walker keys everything else — case *and* Unicode. Case alone was enough
        // until #281 taught the rest of the pipeline that APFS stores `cafe` +
        // U+0301 where a link arrives composed: the spelled key then matches no
        // walked path, and a prerequisite that really exists is dropped as
        // `missing`. #289 fixed the same half-fold in `withWalkedCasing`.
        const relPath = foldIdentity(rawPath.replace(/\\/g, '/')).replace(/\.md$/, '');
        if (relPath.length === 0) return;
        const target: PrereqTarget = { id, path: rawPath.replace(/\\/g, '/') };
        addIndexed(prereqByPath, relPath, target);
        addIndexed(prereqByBase, relPath.slice(relPath.lastIndexOf('/') + 1), target);
      };
      for (const [relPath, id] of idByPath) addPrereqTarget(relPath, id);

      /**
       * Folds a markdown link destination against the directory of the note
       * holding it, the way a renderer would. `[home](x1/README.md)` inside
       * `m/03-c.md` names `m/x1/README.md`; keeping only its basename would
       * throw away the directory that made the target unique and turn a precise
       * link into an ambiguous name.
       */
      const foldLinkDestination = (destination: string, noteDir: string): string | null => {
        let raw = foldIdentity(destination.trim().replace(/\\/g, '/'));
        if (raw.length === 0) return null;
        if (raw.endsWith('/')) raw += 'readme';
        const withoutSuffix = raw.replace(/\.md$/, '');
        const joined = withoutSuffix.startsWith('/')
          ? withoutSuffix.slice(1)
          : path.posix.join(noteDir, withoutSuffix);
        const folded = path.posix.normalize(joined);
        if (folded === '' || folded === '.' || folded.startsWith('..')) return null;
        return folded;
      };

      for (const note of toAdopt) {
        const refs = extractDeclaredPrerequisites(note.content);
        if (refs.length === 0) continue;
        const selfPath = note.relativePath.replace(/\\/g, '/');
        const noteDir = selfPath.includes('/') ? selfPath.slice(0, selfPath.lastIndexOf('/')) : '';
        const { resolved, skipped } = resolveDeclaredPrerequisites(refs, (ref) => {
          const key = foldIdentity(ref.name.trim().replace(/\\/g, '/')).replace(/\.md$/, '');
          if (key.length === 0) return [];
          let candidates: PrereqTarget[] | undefined;
          if (ref.form === 'mdlink') {
            const folded = foldLinkDestination(ref.name, noteDir);
            candidates = folded === null ? undefined : prereqByPath.get(folded);
          } else {
            // A qualified wikilink is a vault path and gets no basename fallback;
            // a bare one is a note name and gets no path match. Guessing between
            // the two is how an unrelated `README` inherits someone's prerequisite.
            candidates = key.includes('/') ? prereqByPath.get(key) : prereqByBase.get(key);
          }
          return (candidates ?? []).filter((t) => t.path !== selfPath);
        });
        declaredSkippedCount += skipped.length;
        if (resolved.length === 0) continue;
        declaredDeps.set(selfPath, resolved.map((r) => r.target));
      }

      // The planner re-derives B7 from the ids the scan already parsed rather
      // than trusting the scan's pre-filter: the two then cannot disagree about
      // what is allowed to gate, and any other caller of this API inherits the
      // same rule.
      const hygienePlan = planAutoChainWithHygiene(
        [...planPaths],
        (relPath) => adoptedPaleeId.get(relPath)
      );
      // TOC tier (PAL-205-C): the repo's own README/SUMMARY enumeration orders
      // what the numbered tree does not cover; under C2 numbering dominance,
      // numbered-tree paths keep their numbering edges no matter what a
      // README lists.
      // Enumerate the repo's own TOC once; `strict` simply refuses to consume
      // it, but the honest-refusal message must know whether a TOC signal
      // exists before claiming that none does.
      const tocEnumeration = deriveTocEnumeration(vaultPath, planPaths);
      const tiered = composeTieredChain({
        tier: autoChainTier ?? 'strict',
        numbered: hygienePlan,
        // Passed whole under every tier: the strict tier consumes none of it but
        // still has to report whether the full tier could have, which is what the
        // refusal advice is keyed to.
        tocPaths: tocEnumeration.documentOrder,
      });
      chainPlan = tiered;
      chainSourceOf.clear();
      for (const [p, s] of tiered.sourceOf) chainSourceOf.set(p, s);
      // C4 honest refusal + the C-defect-1 message fix: the claim is about what
      // this tier could chain, not about whether a README exists. Enumerating a
      // note the plan then refuses to chain is a refusal too — printing
      // `enabled … 0 edge(s) written` for it told the learner chaining had
      // worked. A singleton enumeration keeps its justified numbered edge
      // (compose no longer nulls heads over justified preds), so the written
      // counts still cannot fire this branch on a README that does have links.
      chainRefused =
        !tiered.hasNumberedLayout &&
        tiered.tocEdgeCount === 0 &&
        tiered.numberedEdgeCount === 0 &&
        declaredDeps.size === 0 &&
        // #258 — a hand-written `depends_on` is as much an order signal as a
        // `## Prerequisites` line, and the plan does write its edge, so claiming
        // "no chainable order signal" over it would print `0 edges` on a run
        // that gates a note on an edge the learner authored. Same reason
        // `declaredDeps` is already in this conjunction (#225).
        handAuthoredDeps.size === 0;
      // Distinct from "nothing to chain": under `strict` the enumeration may hold
      // links the selected tier simply does not read, and naming the tier is the
      // useful advice. Keyed on the enumeration's *presence* it lies in the other
      // case — a README linking only to notes no tier will order (a `solution/`
      // subtree, a translation copy) would send the learner to
      // `--chain-tier full`, which refuses there for the same reason, costing them
      // the roadmap pointer that does apply. `tocCandidateCount` is what full
      // tier could have ordered, so the advice is only offered when it leads
      // somewhere — and "somewhere" needs more than one note, since a lone
      // candidate is the chain head and `toc` would write no edge either.
      tocLinksDeclined = autoChainTier === 'strict' && tiered.tocCandidateCount > 1;
      // B6 — the warning carries numbers and concrete paths: it is the stop
      // sign telling the learner this vault needs `--exclude`. The count and the
      // examples both come from the set the warning describes, which the coarse
      // `hasUnnumbered` flag is not: `leafPaths` holds numbered notes under
      // phase subtrees and omits unnumbered backbone notes such as `README.md`,
      // so counting it printed "0 of 2 planned notes are not numbered lessons"
      // for a run that had just fallen back to alphabetical order — and the flag
      // itself fires on any plan containing a module README.
      const alphabetical = chainPlan.alphabeticalNotes;
      const ties = chainPlan.alphabeticalTieNotes;
      const affected: string[] = [];
      if (alphabetical.length > 0) {
        affected.push(
          `${alphabetical.length} of ${chainPlan.orderedPaths.length} planned notes have no number or phase in their name and chain in alphabetical order`
        );
      }
      if (ties.length > 0) {
        affected.push(
          `${ties.length} of ${chainPlan.orderedPaths.length} planned notes are placed after the note before them by their filename alone, so nothing in the numbering ordered them`
        );
      }
      if (chainPlan.directoryOrderAlphabetical) {
        affected.push(
          'some directories carry no numeric prefix, so the order between them is alphabetical'
        );
      }
      if (affected.length > 0) {
        console.log(`⚠ Warning: ${affected.join('; ')}.`);
        for (const example of [...alphabetical, ...ties].slice(0, 3)) {
          console.log(`    e.g. ${example}`);
        }
      }

      // The enumeration also declines whole documents, and that has to be said
      // too: a learner whose README was skipped would otherwise be told the
      // vault carries no order signal when the tier in fact refused to read one.
      // Reported only where a tier reads TOC documents — `strict` never does, so
      // a bound it never exercised is not its news.
      const oversizedToc =
        autoChainTier === 'full'
          ? tocEnumeration.skipped.filter((s) => s.reason === 'oversized')
          : [];
      if (oversizedToc.length > 0) {
        console.log(
          `⚠ Warning: ${oversizedToc.length} README/SUMMARY document(s) were too large to enumerate, ` +
            'so no chain edge was read from them.'
        );
        for (const example of oversizedToc.slice(0, 3)) {
          console.log(`    e.g. ${example.tocFile}`);
        }
      }

      const plannedGraph = new Map<string, TopicNode>();
      for (const relPath of chainPlan.orderedPaths) {
        const id = idByPath.get(relPath);
        if (!id) {
          continue;
        }
        if (!toAdoptPaths.has(relPath)) {
          // An already-adopted note is never rewritten, so it gets no
          // chainDependsOn entry and its planned node keeps the depends_on it
          // has on disk (merged in below) rather than the chain-derived one.
          // It is still part of the chain, so the preview lists it separately.
          chainBridgedPaths.push(relPath);
          continue;
        }
        const declared = declaredDeps.get(relPath);
        const handAuthored = handAuthoredDeps.get(relPath);
        const predecessorPath = chainPlan.predecessorOf.get(relPath) ?? null;
        const predecessorId = predecessorPath ? idByPath.get(predecessorPath) : undefined;
        const dependsOn: string[] = [];
        if (declared) {
          // The declared list replaces the inferred edge rather than joining it.
          // One `depends_on_source` label covers a note's whole list, so keeping
          // an inferred `toc` edge beside a declared one would quietly promote an
          // enumeration guess into a gate — the exact defect PAL-205 exists to
          // contain. A note that states its prerequisites has no need of a guess.
          dependsOn.push(...declared.map((t) => t.id));
          chainSourceOf.set(relPath, 'declared');
          for (const target of declared) {
            chainWritePlan.push({ path: relPath, dependsOnPath: target.path });
          }
        } else if (handAuthored) {
          // #258 — the note already names its own gates in its frontmatter, so
          // there is nothing for the planner to infer: writing the alphabetical
          // predecessor here *replaced* that list and stamped it `numbered`, and
          // a `numbered` edge gates, so the learner was held off the ready list by
          // a filename collation they never chose. Same replace-don't-merge rule
          // and same `declared` label as the prose branch above, because that is
          // what this is — the note's own claim. Its edges are then counted under
          // `Declared:`, not among the ones this tier authored.
          dependsOn.push(...handAuthored);
          chainSourceOf.set(relPath, 'declared');
          for (const depId of handAuthored) {
            // `dependsOnPath: null` would preview this note as a chain head whose
            // `depends_on` stays empty, which is false, and would drop the edge
            // from the `Declared:` count. An id resolving to no note prints as
            // itself: the edge really is dangling, and `palee validate` is where
            // that gets reported.
            chainWritePlan.push({ path: relPath, dependsOnPath: pathOfId.get(depId) ?? depId });
          }
        } else if (predecessorId) {
          dependsOn.push(predecessorId);
          chainWritePlan.push({ path: relPath, dependsOnPath: predecessorPath });
        } else {
          if (predecessorPath) {
            console.log(
              `⚠ Warning: chain predecessor ${predecessorPath} has no resolvable topic id; ` +
                `${relPath} keeps an empty depends_on.`
            );
          }
          chainWritePlan.push({ path: relPath, dependsOnPath: null });
        }
        chainDependsOn.set(relPath, dependsOn);
        plannedGraph.set(id, { palee_id: id, depends_on: dependsOn, topic_mastery: 0 });
      }

      // Merge existing vault topics so a pre-existing cycle blocks the
      // commit instead of being silently extended.
      for (const topic of existingTopics) {
        if (!plannedGraph.has(topic.id)) {
          // `exactOptionalPropertyTypes` rejects explicit `undefined` for
          // `depends_on`; the cycle detector reads a missing key the same as
          // `undefined` (`?? []`), so only set it when present.
          plannedGraph.set(topic.id, {
            palee_id: topic.id,
            ...(topic.depends_on !== undefined ? { depends_on: topic.depends_on } : {}),
            topic_mastery: 0,
          });
        }
      }

      const { cycles, truncated } = detectCyclesBounded(plannedGraph);
      if (cycles.length > 0 || truncated) {
        // Cycles are reported by vault-relative path, not just opaque
        // `T-...` ids: the check merges the whole vault, so a cycle the learner
        // authored months ago in a 300-note vault would otherwise be greppable
        // only by id. The id stays in the line for cross-referencing
        // `palee validate` output, and is all that is available for a topic
        // outside the scanned scope.
        const pathById = new Map<string, string>();
        for (const [relPath, id] of idByPath) {
          pathById.set(id, relPath);
        }
        const label = (id: string): string => {
          const rel = pathById.get(id);
          return rel ? `${rel} (${id})` : id;
        };
        console.error('Error: auto-chain dependency graph contains cycles; no notes were adopted.');
        for (const cycle of cycles) {
          console.error(`  • ${cycle.map(label).join(' → ')}`);
        }
        // Every edge `--auto-chain` adds here points strictly backward in the
        // plan's total order, onto an id that either belongs to an already
        // adopted note or was minted moments ago from `crypto.randomBytes` — so
        // no pre-existing `depends_on` can name it. A chain edge therefore
        // cannot close a cycle, and any loop reported below predates this run.
        // (Contrast `roadmap --auto-chain`, where a synthesized edge CAN close a
        // cycle against authored deps; that path labels its own edges.)
        const declaredIds = new Set(
          [...declaredDeps.keys()].map((p) => idByPath.get(p)).filter(Boolean)
        );
        const involvesDeclared = cycles.some((c) => c.some((id) => declaredIds.has(id)));
        if (cycles.length > 0 && involvesDeclared) {
          console.error("  A cycle includes edges declared in the notes' own prerequisite text.");
        } else if (cycles.length > 0) {
          console.error('  These edges are pre-existing vault dependencies, not chain-synthesized ones.');
        }
        if (truncated) {
          console.error('  • … cycle enumeration truncated at 1000; more cycles may exist');
        }
        console.error('  Fix the cycle, then re-run: `palee validate` reports the offending edges.');
        process.exitCode = ExitCode.Validation;
        return;
      }

      // Adopt in chain order so verbose/dry-run output reads head-to-tail.
      const orderIndex = new Map(chainPlan.orderedPaths.map((p, i) => [p, i]));
      toAdopt.sort(
        (a, b) => (orderIndex.get(a.relativePath) ?? 0) - (orderIndex.get(b.relativePath) ?? 0)
      );
    }

    /**
     * Builds the exact text adoption writes for one note, and the `depends_on` it
     * carries.
     *
     * @param note - The scanned candidate this write is for
     * @param content - The note's text: the scanned bytes for the preview, the
     *   pre-write re-read for the commit
     * @param frontmatter - That text's parsed frontmatter
     * @param topicId - The id this write stores
     * @param droppedIds - Ids to omit from the planned list, for a projection
     *   deciding whether a note it has already dropped still fits
     * @returns The rendered note and the dependency list it was rendered with
     *
     * @remarks
     * One composer for the preview and the commit (#565 P1-10 review). The size it
     * produces is what decides whether the note is written at all, so a preview
     * measuring its own spelling of the same frontmatter would promise edges the
     * commit then severs.
     *
     * `droppedIds` lets the projection measure a note against a plan it has pruned
     * without mutating that plan first, so the verdict it reaches is taken from the
     * bytes {@link severPlannedBatchEdges} will actually land. It is scoped to the
     * planned branch for the same reason the severing is: a note with no plan entry
     * keeps its own frontmatter list, which no drop of this run's touches.
     */
    function composeAdoptedNote(
      note: (typeof toAdopt)[number],
      content: string,
      frontmatter: Record<string, unknown> | null,
      topicId: string,
      droppedIds?: ReadonlySet<string>
    ): { updatedContent: string; plannedDeps: string[] } {
      const title = resolveNoteTitle(content, note.absolutePath, frontmatter);

      const topicMastery = resolveTopicMastery({
        conceptual: frontmatter?.conceptual,
        practical: frontmatter?.practical,
        debug: frontmatter?.debug,
        feynman: frontmatter?.feynman,
        existing: frontmatter?.topic_mastery,
        precedence: 'existing-first',
      });

      // Same rule as single-file adoption: `--difficulty` overrides, absence
      // preserves what the note's own frontmatter declares.
      const effectiveDifficulty =
        options.difficulty === undefined ? normalizeDifficulty(frontmatter?.difficulty) : difficulty;

      // #258 — `depends_on` a note already states is not adoption's to clear. The
      // planned edge wins when the chain authored one for this note; otherwise the
      // note's own list is what gets written back. Under a plain `adopt --all` the
      // plan is empty for every note, so this is what stops that invocation — the
      // commonest one — from flattening a hand-written gate to `[]`. A note the
      // planner visited keeps the ids the planner chose for it, which for a
      // hand-authored note are the same ids (see `handAuthoredDeps`).
      //
      // `chainDependsOn` carries an entry for every note the planner visited, even
      // when it planned nothing for it, so *presence* is what tells "no plan" from
      // "a plan that selects nothing". The distinction is load-bearing once the
      // result-cap projection severs a planned edge: an emptied list is a decision
      // this run made and the plan it printed shows, so falling back to the note's
      // own frontmatter here would write a gate that was just removed.
      const ownDeps = normalizeDependencies(frontmatter?.depends_on);
      const hasPlan = chainDependsOn.has(note.relativePath);
      const chainDeps = chainDependsOn.get(note.relativePath) ?? [];
      const preservedOwnDeps = !hasPlan && ownDeps.length > 0;
      let plannedDeps = preservedOwnDeps ? ownDeps : chainDeps;
      if (!preservedOwnDeps && droppedIds !== undefined && droppedIds.size > 0) {
        plannedDeps = plannedDeps.filter((id) => !droppedIds.has(id));
      }
      const paleeData: Record<string, unknown> = {
        palee_id: topicId,
        palee_schema: 1,
        title,
        difficulty: effectiveDifficulty,
        depends_on: plannedDeps,
        topic_mastery: topicMastery,
        assessed_at: normalizeAssessedAt(frontmatter?.assessed_at),
        ...carriedPillarScores(frontmatter),
        // The never-reviewed SM-2 scaffold, from the engine's one builder (P3-10) —
        // spread at this position so the written key order is unchanged.
        ...buildTopicScaffold(),
      };

      // C5 (PAL-205-C): additive provenance label. Only notes whose chain
      // edge was actually written carry it; old PALEE builds parse the file
      // unchanged (unknown frontmatter keys are preserved, never rejected),
      // and gating behavior is untouched by this field.
      if (plannedDeps.length > 0) {
        const edgeSource = chainSourceOf.get(note.relativePath);
        if (edgeSource) {
          paleeData.depends_on_source = edgeSource;
        } else if (preservedOwnDeps) {
          // Same label the prose branch uses for a list the author wrote, so both
          // adopt paths describe a preserved hand-written gate the same way rather
          // than one labelling it and the other leaving it absent.
          paleeData.depends_on_source = 'declared';
        }
      }

      return { updatedContent: updateFrontmatter(content, paleeData), plannedDeps };
    }

    /** Reports notes dropped for crossing the read cap, by path and reason. */
    function printOversizedResults(list: Array<{ relativePath: string; reason: string }>): void {
      if (list.length === 0) return;
      console.error(
        `Skipped ${list.length} note(s) that would have crossed the ${MAX_NOTE_SOURCE_BYTES} byte read cap:`
      );
      for (const { relativePath, reason } of list.slice(0, 5)) {
        console.error(`  • ${formatDiagnosticPath(relativePath)} (${sanitizeForDisplay(reason)})`);
      }
      if (list.length > 5) {
        console.error(`  • … and ${list.length - 5} more`);
      }
    }

    /** Reports planned edges removed because the note they named is not written. */
    function printSeveredEdges(list: Array<{ relativePath: string; droppedPath: string }>): void {
      if (list.length === 0) return;
      console.error(
        `  ${list.length} planned dependency edge(s) named a skipped note and were removed:`
      );
      for (const { relativePath, droppedPath } of list.slice(0, 5)) {
        console.error(`  • ${formatDiagnosticPath(relativePath)} → ${formatDiagnosticPath(droppedPath)}`);
      }
      if (list.length > 5) {
        console.error(`  • … and ${list.length - 5} more`);
      }
    }

    /**
     * Removes every planned edge that names a note this run will not write.
     *
     * @param dropped - Each skipped id, mapped to the note it was minted for
     * @returns The edges removed, as `survivor → skipped note`
     *
     * @remarks
     * An edge to a note that is never written is an edge the plan promised and the
     * vault will not get: the dependent note would be written with a `depends_on`
     * pointing at nothing and drop out of `palee plan` with only a `validate`
     * warning to say why. Both the id map the write reads (`chainDependsOn`) and the
     * path plan the preview prints (`chainWritePlan`) are rewritten, so the plan a
     * learner approves is the plan that lands. The skipped note's own entry leaves
     * the plan too — it is not an unchained note, it is not being adopted.
     */
    function severPlannedBatchEdges(
      dropped: ReadonlyMap<string, string>
    ): { relativePath: string; droppedPath: string }[] {
      const severed: { relativePath: string; droppedPath: string }[] = [];
      if (dropped.size === 0) return severed;
      const droppedPaths = new Set(dropped.values());
      for (const [relativePath, deps] of chainDependsOn) {
        const kept = deps.filter((id) => !dropped.has(id));
        if (kept.length === deps.length) continue;
        for (const id of deps) {
          if (dropped.has(id)) {
            severed.push({ relativePath, droppedPath: dropped.get(id) ?? id });
          }
        }
        chainDependsOn.set(relativePath, kept);
      }
      const planned = chainWritePlan.filter((edge) => !droppedPaths.has(edge.path));
      // Notes that keep at least one edge whose target this run still writes.
      const surviving = new Set(
        planned
          .filter((edge) => edge.dependsOnPath !== null && !droppedPaths.has(edge.dependsOnPath))
          .map((edge) => edge.path)
      );
      const keptPlan: { path: string; dependsOnPath: string | null }[] = [];
      const headPlanned = new Set<string>();
      for (const edge of planned) {
        if (edge.dependsOnPath === null || !droppedPaths.has(edge.dependsOnPath)) {
          // A real head claims the slot too. Unreachable with today's builders,
          // which give a note one shape or the other, but it keeps "one head entry
          // per note" the pruner's own guarantee rather than a consequence of how
          // the plan was assembled upstream.
          if (edge.dependsOnPath === null) headPlanned.add(edge.path);
          keptPlan.push(edge);
          continue;
        }
        // A note may plan several edges — its own declared prerequisites or its
        // hand-written gates. Severing one of them leaves the others, and a note
        // with a surviving edge is not a chain head: converting the severed entry
        // printed that note twice in the preview, once of them a head whose
        // `depends_on` "stays empty", and made `Unchained:` count a note the plan
        // does gate. The entry goes. Only a note whose last planned edge went
        // becomes the head the write will hand it — and once, however many of its
        // edges went.
        if (surviving.has(edge.path) || headPlanned.has(edge.path)) continue;
        headPlanned.add(edge.path);
        keptPlan.push({ path: edge.path, dependsOnPath: null });
      }
      chainWritePlan.splice(0, chainWritePlan.length, ...keptPlan);
      return severed;
    }

    // ─────────────────────────────────────────────────────────────────
    // Projected result-cap drops (#565 P1-10 review)
    // ─────────────────────────────────────────────────────────────────
    // The scan bounded the source bytes, not the result. Which notes cross the
    // ceiling once their managed keys are added is decided here, from the scanned
    // bytes, *before* the plan is printed and confirmed — otherwise the dry-run and
    // the confirmation screen promise a gate that the write drops, and a learner
    // approves edges that never land. Phase 1 re-checks the same verdict against the
    // pre-write re-read; a note that only changed since then is dropped there and
    // reported on the same banner.

    /**
     * Measures every candidate against the plan the notes in `dropped` imply.
     *
     * @param dropped - Ids this projection has decided not to write, as minted here
     * @returns Each candidate that still crosses the cap, keyed by its minted id and
     *   carrying the note it was minted for and the size it measured
     *
     * @remarks
     * A planned edge to a note that lands in `dropped` is severed before the write,
     * so a dependent's committed content is one `- T-…` line shorter than the same
     * note measured whole. Deciding it from that pre-pruning size refused a note the
     * pruned plan can after all write, and named a byte count that would never have
     * landed. Filtering `dropped` out here is the removal
     * {@link severPlannedBatchEdges} makes on the surviving plan, applied before the
     * severing rather than after it.
     *
     * A dropped note is re-measured too, not only the notes that depended on it: a
     * pair of neighbours each inside the ceiling by one edge's width crosses it only
     * because of the other, so pruning one can bring the other back under.
     */
    function projectDropsAgainst(
      dropped: ReadonlySet<string>
    ): Map<string, { relativePath: string; byteLength: number }> {
      const found = new Map<string, { relativePath: string; byteLength: number }>();
      for (const note of toAdopt) {
        // One id per note, minted here rather than in Phase 1, so the preview and the
        // write measure the same frontmatter. `--auto-chain` already minted it.
        const topicId = note.topicId ?? generateTopicId();
        note.topicId = topicId;
        const { frontmatter: scannedFrontmatter, error } = parseFrontmatter(note.content);
        // The scan already moved an unparseable block to its own bucket, which names
        // the note; deciding it here would take that away from it.
        if (error) continue;
        let updatedContent: string;
        try {
          ({ updatedContent } = composeAdoptedNote(note, note.content, scannedFrontmatter, topicId, dropped));
        } catch {
          // A block `updateFrontmatter` refuses is the pre-write re-read's to refuse.
          continue;
        }
        if (!noteContentExceedsReadCap(updatedContent)) continue;
        found.set(topicId, {
          relativePath: note.relativePath,
          byteLength: Buffer.byteLength(updatedContent, 'utf8'),
        });
      }
      return found;
    }

    // The skip set settled to a fixed point. Each note's verdict depends only on
    // which of *its* prerequisites are in the set, and a plan that reached here is
    // acyclic — the pre-write cycle gate refuses the rest — so a note's verdict stops
    // changing once the notes behind it have, which takes at most as many passes as
    // the chain is deep. The bound below is that depth, not a retry allowance: a plan
    // that arrived cyclic some other way would otherwise spin here forever.
    let projectedDropped = projectDropsAgainst(new Set());
    for (let pass = 0; pass < toAdopt.length && projectedDropped.size > 0; pass += 1) {
      const next = projectDropsAgainst(new Set(projectedDropped.keys()));
      const settled =
        next.size === projectedDropped.size && [...next.keys()].every((id) => projectedDropped.has(id));
      projectedDropped = next;
      if (settled) break;
    }

    const projectedOversized: Array<{ relativePath: string; reason: string }> = [];
    const projectedOversizedPaths = new Set<string>();
    /** Each projected id, mapped to the note it was minted for, for the severing */
    const projectedDropPaths = new Map<string, string>();
    for (const [id, { relativePath, byteLength }] of projectedDropped) {
      projectedOversized.push({ relativePath, reason: oversizedWriteDiagnostic(byteLength) });
      projectedOversizedPaths.add(relativePath);
      projectedDropPaths.set(id, relativePath);
    }
    const projectedSevered = severPlannedBatchEdges(projectedDropPaths);
    // #565 P1-10 review: the preview, the verbose list, the empty-batch check and the
    // confirmation count all read `toAdopt`, and a projected note is one Phase 1 will
    // not write. Leaving it in promised a note that never lands — and when every
    // candidate projected out, the run still asked the learner to confirm an empty
    // batch. They are removed from the batch here, and named by `printOversizedResults`
    // below, so the skip is disclosed rather than hidden.
    for (let i = toAdopt.length - 1; i >= 0; i -= 1) {
      const note = toAdopt[i];
      if (note !== undefined && projectedOversizedPaths.has(note.relativePath)) toAdopt.splice(i, 1);
    }

    // #312 — measure each supplied pattern against the whole scanned scope before
    // reporting on it. `matchesPattern` OR-folds, so the run could only ever print
    // one aggregate number; this keeps the accounting per pattern, in the order the
    // learner listed them, so a pattern that named no file at all can be named back.
    const filterTallies: { flag: string; tallies: PatternTally[] }[] = [
      {
        flag: '--include',
        tallies: options.include ? tallyPatterns(scannedPaths, options.include) : [],
      },
      {
        flag: '--exclude',
        tallies: options.exclude ? tallyPatterns(scannedPaths, options.exclude) : [],
      },
    ];

    // Display summary preview
    const scanLabel = targetPath ? sanitizePathForDisplay(targetPath.replace(/\\/g, '/')) : '(Entire Vault)';
    console.log('=== PALEE Batch Adoption ===');
    console.log(`Scope:            ${scanLabel}`);
    console.log(`Total Scanned:    ${allFiles.length} files`);
    console.log(`Ready to Adopt:   ${toAdopt.length} notes`);
    console.log(`Already Adopted:  ${alreadyAdopted.length} notes`);
    if (options.include || options.exclude) {
      console.log(`Excluded (Pattern): ${skippedByPattern.length} notes`);
    }
    if (options.tag) {
      console.log(`Excluded (Tag):     ${skippedByTag.length} notes`);
    }
    // #312 — `Excluded (Pattern): 0` reads the same whether the filter worked on an
    // empty inbox or the pattern can never match a file here, and only the second
    // one is a mistake the learner has to fix. Name the pattern, and name the rule
    // that usually causes it: a pattern carrying `/` is anchored at the vault root,
    // so `a/*.md` addressed a path this scope does not hold.
    for (const { flag, tallies } of filterTallies) {
      for (const tally of tallies) {
        if (tally.matches > 0) continue;
        console.log(`⚠ Warning: ${flag} '${tally.pattern}' matched no file in this scope; check the pattern.`);
        console.log(
          tally.pattern.includes('/')
            ? '    It contains `/`, so it is matched against the whole vault-relative path from the root, not against a filename — see `palee adopt --help`.'
            : '    It has no `/`, so it matches a filename in any directory — check its spelling and wildcards.'
        );
      }
    }
    if (skippedUnreadable.size > 0) {
      console.log(
        `Unreadable:         ${skippedUnreadable.size} notes (frontmatter will not parse; not adopted, not rewritten)`
      );
    }
    if (skippedOversized.size > 0) {
      console.log(
        `Oversized:          ${skippedOversized.size} notes (over the ${MAX_NOTE_SOURCE_BYTES} byte read cap; not adopted, not rewritten)`
      );
    }
    // Without `--difficulty` each note keeps the difficulty its own frontmatter
    // declares, so one number here would over-claim the run.
    console.log(
      options.difficulty === undefined
        ? 'Difficulty:         per note (its own value, default intermediate)'
        : `Difficulty:         ${difficulty}`
    );
    // INV-11 makes a malformed note a warning, not a stopped scan — and a count
    // alone is not a warning the learner can act on. Each skipped note is named
    // with the YAML that rejected it.
    for (const [relPath, reason] of skippedUnreadable) {
      console.error(`Skipped ${sanitizeForDisplay(relPath)}: frontmatter will not parse (${sanitizeForDisplay(reason)})`);
    }
    for (const [relPath, reason] of skippedOversized) {
      console.error(`Skipped ${sanitizeForDisplay(relPath)}: ${sanitizeForDisplay(reason)}`);
    }
    // Reported before the plan and the confirmation gate, so what is approved is
    // what is written.
    printOversizedResults(projectedOversized);
    printSeveredEdges(projectedSevered);
    if (options.autoChain) {
      if (chainRefused) {
        // C4 honest refusal: nothing in scope was chainable under this tier —
        // exit 0 with zero edges instead of inventing alphabetical
        // prerequisites. Phrased about what the plan could chain rather than
        // about whether a README exists, because a listing document whose every
        // link resolves to a note this tier will not order is the same refusal.
        console.log(
          tocLinksDeclined
            ? 'Auto-chain:       0 edges (no numbered layout; --chain-tier strict does not read a README enumeration) — try --chain-tier full'
            : 'Auto-chain:       0 edges (no numbered layout, no chainable order signal) — consider palee roadmap'
        );
      } else {
        // Count the edges this run actually writes, by the tier that authored
        // them. The previous wording promised `toAdopt.length` notes "chained by
        // prefix order", which was wrong three ways at once: under `toc` and
        // `full` some edges come from the README enumeration, a chain head
        // receives no edge at all, and an already-adopted note bridged over is
        // never rewritten.
        const writtenEdges = chainWritePlan.filter((e) => e.dependsOnPath !== null);
        const declaredWritten = writtenEdges.filter((e) => chainSourceOf.get(e.path) === 'declared').length;
        const tocWritten = writtenEdges.filter((e) => chainSourceOf.get(e.path) === 'toc').length;
        const tieWritten = writtenEdges.filter((e) => chainSourceOf.get(e.path) === 'tie').length;
        // The fourth bucket PAL-205 asked for. A planned note with no predecessor is
        // the one the tier ordered but could not gate, and without its own count the
        // line below read as "N edge(s) written" implying N notes chained — the exact
        // over-claim this block was rewritten to stop.
        const unchainedNotes = chainWritePlan.filter((e) => e.dependsOnPath === null).length;
        console.log(
          `Auto-chain:       enabled (${autoChainTier ?? 'strict'} tier — ` +
            `${writtenEdges.length} edge(s) written: ${writtenEdges.length - tocWritten - declaredWritten - tieWritten} numbered, ` +
            `${tocWritten} toc${tieWritten > 0 ? `, ${tieWritten} tie (advisory)` : ''})`
        );
        if (declaredWritten > 0 || declaredSkippedCount > 0) {
          // Its own line rather than a third bucket in the tier count above,
          // because a declared edge *replaces* the inferred one: the tier numbers
          // say what the plan could chain, this says what the notes themselves
          // said. The skip count rides along — a name that matched nothing, or
          // matched two notes, cost its own edge and nothing else, and silence
          // there would read as a complete list.
          console.log(
            `Declared:         ${declaredWritten} edge(s) from the notes' own prerequisite text` +
              (declaredSkippedCount > 0
                ? ` (${declaredSkippedCount} name(s) resolved to no single note)`
                : '')
          );
        }
        if (unchainedNotes > 0) {
          console.log(
            `Unchained:        ${unchainedNotes} note(s) the chain gave no predecessor, so their ` +
              '`depends_on` stays empty and nothing gates them'
          );
        }
      }
    }

    // B6 - per-rule hygiene report for every batch adoption, printed on the
    // dry-run and the confirmation screen so what is reviewed is what is
    // written. It is printed even when nothing survived filtering: silently
    // discarding the learner's notes is the failure mode this report exists to
    // remove, so an empty batch must still account for every skipped file.
    // Auto-chain additionally accounts for the notes the planner excluded among
    // already-adopted paths and reports backbone/leaf/phase counts; a plain
    // batch prints only the per-rule skip counts. P3-13: the invalid-`palee_id`
    // count and its repair path are part of every batch's block, not an
    // `--auto-chain` extra.
    if (
        skippedByHygiene.size > 0 ||
        skippedInvalidId.length > 0 ||
        (options.autoChain && chainPlan !== null)
      ) {
        const excludedFromPlan = chainPlan ? chainPlan.excluded : new Map<string, Tier0SkipReason>();
        const countFor = (reason: Tier0SkipReason): number => {
          const scanList = skippedByHygiene.get(reason);
          let count = scanList ? scanList.length : 0;
          for (const r of excludedFromPlan.values()) {
            if (r === reason) count += 1;
          }
          return count;
        };
        const excludedTotal =
          countFor('repo-meta') + countFor('translation') + countFor('template');
        console.log('Tier-0 hygiene:');
        if (options.autoChain) {
          if (chainPlan) {
            console.log(`  Backbone:       ${chainPlan.counts.backbone} notes (may gate the chain)`);
            console.log(`  Leaves:         ${chainPlan.counts.leaf} notes (attached, never gate)`);
          } else {
            console.log('  Backbone:       0 notes (may gate the chain)');
            console.log('  Leaves:         0 notes (attached, never gate)');
          }
        }
        console.log(`  Skipped (meta): ${countFor('repo-meta')} notes`);
        console.log(`  Skipped (translations): ${countFor('translation')} notes`);
        console.log(`  Skipped (template): ${countFor('template')} notes`);
        if (options.autoChain) {
          console.log(
            `  Phase subtrees: ${chainPlan ? chainPlan.counts.byReason['phase-subtree'] : 0} notes collapsed to leaves`
          );
        }
        // P3-13: counted in every batch, not only under --auto-chain — the
        // plain batch used to file these notes under "Already Adopted" instead.
        if (skippedInvalidId.length > 0) {
          console.log(
            `  Invalid palee_id: ${skippedInvalidId.length} notes (not adopted, not chained)`
          );
          console.log(`  → ${INVALID_PALEE_ID_REPAIR}`);
        }
        console.log(`  Excluded total: ${excludedTotal} notes`);
        if (options.autoChain && !chainPlan && excludedTotal + skippedInvalidId.length > 0) {
          console.log(
            '  → Nothing left to chain. Tier-0 hygiene is always on; to keep one of ' +
              'these notes anyway, adopt it directly: palee adopt "<path>"'
          );
        } else if (!options.autoChain && excludedTotal > 0) {
          console.log(
            '  Not adopted. To keep one anyway, adopt it directly: palee adopt "<path>"'
          );
        }
    }

    if (options.verbose) {
      if (toAdopt.length > 0) {
        console.log('\nNotes to adopt:');
        toAdopt.forEach((n) => console.log(`  + ${sanitizeForDisplay(n.relativePath)}`));
      }
      if (alreadyAdopted.length > 0) {
        console.log('\nAlready adopted:');
        alreadyAdopted.forEach((f) => console.log(`  = ${sanitizeForDisplay(f)}`));
      }
      if (skippedByPattern.length > 0) {
        console.log('\nSkipped by pattern filter:');
        skippedByPattern.forEach((f) => console.log(`  - ${sanitizeForDisplay(f)}`));
      }
      // #312 — the per-pattern numbers behind the aggregate count above, so a run
      // can be audited pattern by pattern rather than guessed at from one total.
      if (filterTallies.some((filter) => filter.tallies.length > 0)) {
        console.log('\nPattern filter accounting:');
        for (const { flag, tallies } of filterTallies) {
          for (const tally of tallies) {
            console.log(`  ${flag} '${sanitizeForDisplay(tally.pattern)}': ${tally.matches} of ${scannedPaths.length} files`);
          }
        }
      }
      if (skippedByTag.length > 0) {
        console.log('\nSkipped by tag filter:');
        skippedByTag.forEach((f) => console.log(`  ~ ${sanitizeForDisplay(f)}`));
      }
      if (skippedUnreadable.size > 0) {
        console.log('\nSkipped: frontmatter will not parse (not adopted, not rewritten):');
        for (const relPath of skippedUnreadable.keys()) {
          console.log(`  ? ${sanitizeForDisplay(relPath)}`);
        }
      }
      if (skippedOversized.size > 0) {
        console.log(`\nSkipped: over the ${MAX_NOTE_SOURCE_BYTES} byte read cap (not adopted):`);
        for (const relPath of skippedOversized.keys()) {
          console.log(`  ? ${sanitizeForDisplay(relPath)}`);
        }
      }
      for (const [reason, list] of skippedByHygiene) {
        console.log(`\nSkipped by Tier-0 hygiene (${reason}):`);
        list.forEach((f) => console.log(`  ! ${sanitizeForDisplay(f)}`));
      }
      if (options.autoChain && chainPlan && chainPlan.excluded.size > 0) {
        console.log('\nExcluded from the chain by Tier-0 hygiene:');
        for (const [relPath, reason] of chainPlan.excluded) {
          console.log(`  ! ${sanitizeForDisplay(relPath)} (${sanitizeForDisplay(reason)})`);
        }
      }
      // P3-13: listed in every batch, not only under --auto-chain.
      if (skippedInvalidId.length > 0) {
        console.log('\nSkipped: palee_id is not a usable string (B7):');
        skippedInvalidId.forEach((f) => console.log(`  ! ${sanitizeForDisplay(f)}`));
      }
    }

    if (options.dryRun) {
      if (chainPlan) {
        // The preview is the write plan, so it can be diffed against what the
        // commit actually does. `chainPlan.predecessorOf` spans the whole
        // scanned scope — including already-adopted notes the commit never
        // touches — so printing it showed edges that would never be applied.
        const edgeCount = chainWritePlan.filter((edge) => edge.dependsOnPath !== null).length;
        console.log(`\nPlanned dependency chain (${edgeCount} edges to write):`);
        for (const edge of chainWritePlan) {
          if (edge.dependsOnPath) {
            console.log(`  • ${sanitizeForDisplay(edge.path)} depends on ${sanitizeForDisplay(edge.dependsOnPath)}`);
          } else {
            console.log(`  • ${sanitizeForDisplay(edge.path)} (chain head)`);
          }
        }
        if (chainBridgedPaths.length > 0) {
          console.log('\nBridged over (already adopted; used as predecessors, never rewritten):');
          for (const relPath of chainBridgedPaths) {
            console.log(`  = ${sanitizeForDisplay(relPath)}`);
          }
        }
      }
      console.log('\nDry-run complete. No files were modified.');
      return;
    }

    if (toAdopt.length === 0) {
      console.log('\nNo new notes matched the criteria to adopt.');
      return;
    }

    // Confirmation gate
    if (!options.yes) {
      if (!process.stdin.isTTY) {
        console.error('Error: Non-interactive environment. Use -y or --yes to confirm batch adoption.');
        process.exitCode = ExitCode.Usage;
        return;
      }

      console.log(`\nThis will initialize PALEE tracking for ${toAdopt.length} notes.`);
      const confirmed = await promptConfirmation('Proceed with adoption? (y/N): ');
      if (!confirmed) {
        console.log('Aborted.');
        return;
      }
    }

    // ─────────────────────────────────────────────────────────────────
    // Phase 1: Preflight & Preparation
    // ─────────────────────────────────────────────────────────────────
    interface PreparedBatchItem {
      absolutePath: string;
      relativePath: string;
      originalContent: string;
      fingerprint: string;
      updatedContent: string;
      /** The `depends_on` list this write carries, before any dropped note is severed */
      plannedDeps: string[];
    }

    const preparedBatch: PreparedBatchItem[] = [];
    /**
     * #565 P1-10 review — notes whose managed keys would push the file past the read
     * cap. They are dropped here rather than written, because a note no reader will load
     * is worse than a note that was not adopted: the topic would vanish silently.
     */
    const oversizedResults: Array<{ relativePath: string; reason: string }> = [];
    /**
     * Ids minted for notes this run drops. A planned edge naming one of them is an
     * edge the plan promised and the vault will not get, so the survivors carrying
     * it are re-rendered without it.
     */
    const droppedIds = new Set<string>();
    /** The note each dropped id was minted for, so the severed edge can name both sides */
    const droppedPathById = new Map<string, string>();
    /**
     * Notes whose identity moved after the scan. The scan only stages notes with
     * no `palee_id` of their own (frontmatter check above), so a truthy id on the
     * Phase-1 re-read is another process's adoption landing inside the TOCTOU
     * window. The OCC fingerprint is computed from these same bytes, so the write
     * would succeed and silently clobber that identity — exactly the scan-keyed
     * rename ADR-0015 forbids. An unclosed opener is the same loss with the id
     * hidden from the parser (the shape the scan's own guard refuses), so fresh
     * bytes in that shape refuse here too.
     */
    const driftedDuringRun: Array<{ relativePath: string; reason: string }> = [];
    for (const note of toAdopt) {
      // #565 P1-10: the scan refused oversized notes; this re-read is the same write path
      // one step later, so a note that grew past the cap joins the drift list — refused,
      // named, and the whole batch aborts before a single write (exit 4), exactly like the
      // identity and opener drifts it is listed beside.
      const { size: sourceSize } = fs.statSync(note.absolutePath);
      if (noteExceedsReadCap(sourceSize)) {
        driftedDuringRun.push({ relativePath: note.relativePath, reason: oversizedNoteDiagnostic(sourceSize) });
        continue;
      }
      // Re-read fresh content to minimize TOCTOU window
      const freshContent = fs.readFileSync(note.absolutePath, 'utf8');
      const freshFingerprint = computeFingerprint(freshContent);
      const { frontmatter } = parseFrontmatter(freshContent);

      // P3-13 review (#565): presence, not truthiness — the scan's B7 rule and
      // `--undo` both treat 0, false, and "" as values PALEE does not own, and
      // this re-read judges them the same way. A bare truthy gate let them
      // through to `composeAdoptedNote`, which minted a replacement id over the
      // editor's value and stored the edited bytes' fingerprint as the write
      // baseline, so no OCC conflict could catch it.
      const existingPaleeId = frontmatter?.palee_id;
      if (existingPaleeId !== undefined && existingPaleeId !== null) {
        // Any present id, of any YAML type: the scan's B7 rule treats a
        // non-string id as identity too, and neither is this command's to overwrite.
        driftedDuringRun.push({ relativePath: note.relativePath, reason: 'a palee_id is now declared' });
        continue;
      }
      if (hasUnclosedFrontmatterOpener(freshContent)) {
        driftedDuringRun.push({
          relativePath: note.relativePath,
          reason: 'the frontmatter opener is unclosed',
        });
        continue;
      }
      if (options.autoChain) {
        const scannedDeclarations = scanDependencyDeclarations.get(note.relativePath);
        const freshDeclarations = {
          dependsOn: normalizeDependencies(frontmatter?.depends_on),
          prerequisites: extractDeclaredPrerequisites(freshContent),
        };
        if (
          scannedDeclarations === undefined ||
          JSON.stringify(freshDeclarations) !== JSON.stringify(scannedDeclarations)
        ) {
          driftedDuringRun.push({
            relativePath: note.relativePath,
            reason: 'a dependency declaration changed',
          });
          continue;
        }
      }

      const topicId = note.topicId ?? generateTopicId();
      const { updatedContent, plannedDeps } = composeAdoptedNote(
        note,
        freshContent,
        frontmatter,
        topicId
      );
      // #565 P1-10 review: the scan bounded the source bytes, not the result. A note
      // within a few hundred bytes of the cap crosses it once its PALEE keys are added,
      // so it is dropped here — never written — and reported by name below. The plan
      // printed above was severed for the projected drops; this branch is the re-check
      // against the bytes actually read.
      if (noteContentExceedsReadCap(updatedContent)) {
        oversizedResults.push({
          relativePath: note.relativePath,
          reason: oversizedWriteDiagnostic(Buffer.byteLength(updatedContent, 'utf8')),
        });
        droppedIds.add(topicId);
        droppedPathById.set(topicId, note.relativePath);
        continue;
      }
      preparedBatch.push({
        absolutePath: note.absolutePath,
        relativePath: note.relativePath,
        originalContent: freshContent,
        fingerprint: freshFingerprint,
        updatedContent,
        plannedDeps,
      });
    }

    // A planned edge naming a note this run will not write is an edge the plan
    // promised and the vault will not get: the dependent note would be written with
    // a `depends_on` pointing at nothing and drop out of `palee plan` with only a
    // `validate` warning to say why. Strip those ids from every survivor and
    // re-render, so what is written is the plan minus the notes that could not be.
    // Filtered here rather than in the loop because a declared prerequisite may name
    // a note prepared after it — a running "dropped so far" set would miss that edge.
    const severedEdges: { relativePath: string; droppedPath: string }[] = [];
    if (droppedIds.size > 0) {
      for (const item of preparedBatch) {
        const kept = item.plannedDeps.filter((id) => !droppedIds.has(id));
        if (kept.length === item.plannedDeps.length) continue;
        for (const id of item.plannedDeps) {
          if (droppedIds.has(id)) {
            severedEdges.push({
              relativePath: item.relativePath,
              droppedPath: droppedPathById.get(id) ?? id,
            });
          }
        }
        item.plannedDeps = kept;
        // Re-rendering the note updateFrontmatter already produced is the same
        // parse/set/stringify pass that made it, and the list can only shrink here,
        // so the cap verdict above still holds. An emptied list drops its provenance
        // label too — `depends_on_source` only ever describes edges that exist.
        item.updatedContent = updateFrontmatter(
          item.updatedContent,
          { depends_on: kept },
          kept.length === 0 ? ['depends_on_source'] : []
        );
      }
    }

    printOversizedResults(oversizedResults);
    printSeveredEdges(severedEdges);

    if (driftedDuringRun.length > 0) {
      // Refused before a single write, mirroring `adopt --undo`'s drift refusal:
      // the plan was built for notes with no identity, and these were rewritten
      // under it. Preserving a found id instead would strand every planned
      // `depends_on` edge that names the id this run had minted for the note.
      console.error(
        `Error: OCC conflict: ${driftedDuringRun.length} note(s) were modified while this run was ` +
          'planning; nothing was adopted.'
      );
      for (const { relativePath, reason } of driftedDuringRun.slice(0, 5)) {
        console.error(`  • ${formatDiagnosticPath(relativePath)} (${sanitizeForDisplay(reason)})`);
      }
      if (driftedDuringRun.length > 5) {
        console.error(`  • … and ${driftedDuringRun.length - 5} more`);
      }
      console.error('  Re-run to plan against the current bytes.');
      // A note that merely grew past the read cap reaches this same refusal. The banner
      // above talks about modification because that is the common case; the per-note
      // reason is what names the oversized one.
      process.exitCode = ExitCode.Conflict;
      return;
    }

    // ─────────────────────────────────────────────────────────────────
    // Phase 2: Execution with Rollback Journal
    // ─────────────────────────────────────────────────────────────────
    const journal: RollbackRecord[] = [];
    try {
      for (const item of preparedBatch) {
        await atomicWrite(vaultPath, item.absolutePath, item.updatedContent, item.fingerprint);
        journal.push({
          absolutePath: item.absolutePath,
          relativePath: item.relativePath,
          originalContent: item.originalContent,
          writtenFingerprint: computeFingerprint(item.updatedContent),
        });
      }

      console.log(`\n✓ Successfully adopted ${journal.length} notes into PALEE.`);
      if (options.autoChain) {
        // Counted from what was written, not from the plan: a note dropped for
        // crossing the cap never carried its edges, and the survivors carry the
        // severed remainder.
        const preparedPaths = new Set(preparedBatch.map((item) => item.relativePath));
        let edges = 0;
        for (const [relativePath, deps] of chainDependsOn) {
          if (!preparedPaths.has(relativePath)) continue;
          edges += deps.filter((id) => !droppedIds.has(id)).length;
        }
        console.log(`  Auto-chained: ${edges} dependency edges wired across ${journal.length} notes.`);
      }
      return;
    } catch (writeErr: unknown) {
      const err = writeErr as Error;
      console.error(`\nBatch adoption write error: ${err.message}`);
      await rollbackBatch(vaultPath, journal);
      process.exitCode = exitCodeFor(writeErr);
      return;
    }
  } catch (e: unknown) {
    const err = e as Error;
    console.error(`Error: ${err.message}`);
    process.exitCode = exitCodeFor(e);
    return;
  }
}

/**
 * The handler `palee adopt` is registered with.
 *
 * `--undo` (#299) is a mode of this command rather than a command of its own —
 * `test/docs-command-matrix.test.ts` pins the documented exit-code table to one
 * row per registered command — so the registered entry point dispatches on the
 * flag and the reversal itself lives in `./adopt-undo`. Keeping the branch here,
 * at the export, leaves the adoption path above untouched.
 */
async function adoptEntry(targetPath?: string, options: AdoptOptions = {}): Promise<void> {
  if (options.undo) {
    await adoptUndoCommand(targetPath, options);
    return;
  }
  if (options.dropTitle !== undefined) {
    // The same refusal `--chain-tier` without `--auto-chain` gets: a qualifier for
    // one mode must not be accepted by the other, where it would be silently inert.
    console.error('Error: --drop-title requires --undo; adoption never removes a key');
    process.exitCode = ExitCode.Usage;
    return;
  }
  await adoptCommand(targetPath, options);
}

export default adoptEntry;
