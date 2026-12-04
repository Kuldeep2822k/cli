/**
 * PALEE Core Type Definitions
 *
 * @remarks
 * Contains all shared domain models, schema definitions, CLI configuration types,
 * storage structures, and validation interfaces across the PALEE ecosystem.
 */

// ─── Assessment & Review ──────────────────────────────────────────────

/**
 * Four-pillar pedagogical assessment breakdown for a topic.
 *
 * @remarks
 * Reserved for the Phase-2 AI module assessment schema (`docs/08-2-future-ai-module-and-phase-2-design.md`).
 * Not the runtime shape: CLI/storage read and write **flat frontmatter keys**, normalized by `loadTopics`
 * (`src/storage/loader.ts`). Do not delete; do not use as the runtime contract.
 *
 * Each pillar is evaluated on a scale of `0.0` (uninitiated) to `1.0` (fully mastered).
 */
export interface Assessment {
  /** Conceptual understanding score (20% weight, 0.0 - 1.0) */
  conceptual: number;
  /** Practical application score (20% weight, 0.0 - 1.0) */
  practical: number;
  /** Debugging / troubleshooting skill score (20% weight, 0.0 - 1.0) */
  debug: number;
  /** Feynman articulation score (40% weight, 0.0 - 1.0, double weighted) */
  feynman: number;
  /** ISO 8601 timestamp of when the assessment was last updated, or null if unassessed */
  assessed_at: string | null;
}

/**
 * SuperMemo SM-2 spaced repetition state for scheduling topic reviews.
 *
 * @remarks
 * Reserved for the Phase-2 AI module assessment schema (`docs/08-2-future-ai-module-and-phase-2-design.md`).
 * Not the runtime shape: CLI/storage read and write **flat frontmatter keys**, normalized by `loadTopics`
 * (`src/storage/loader.ts`). Do not delete; do not use as the runtime contract.
 *
 * Tracks repetition intervals, ease factors, lapses, and due dates.
 *
 * @see {@link https://www.supermemo.com/en/archives1990-2015/english/ol/sm2} SuperMemo-2 Algorithm
 */
export interface Review {
  /** Current review interval in days (>= 1) */
  interval_days: number;
  /** Number of consecutive successful review repetitions (>= 0) */
  repetition: number;
  /** Easiness factor determining interval scaling (minimum 1.3, initial 2.5) */
  ease_factor: number;
  /** Cumulative count of failed reviews after previously mastering the item */
  lapses: number;
  /** Quality rating submitted during the last review session (0 - 5), or null */
  last_quality: number | null;
  /** ISO 8601 timestamp of the last completed review, or null */
  last_reviewed_at: string | null;
  /** ISO 8601 or date-only string when the topic is next due for review, or null */
  due_at: string | null;
}

/**
 * Canonical topic difficulty levels.
 */
export type Difficulty = 'beginner' | 'intermediate' | 'advanced';

/**
 * Normalizes any raw difficulty input (string, number, or variant) into a canonical {@link Difficulty} value.
 *
 * @remarks
 * Normalization rules:
 * - String inputs: trimmed and lowercased (`'beginner'`, `'intermediate'`, `'advanced'`).
 * - Numeric inputs: `1` -> `'beginner'`, `2..3` -> `'intermediate'`, `4..5` -> `'advanced'`.
 * - Numeric strings: parsed to integers and mapped according to numeric rules.
 * - Fallback / invalid: defaults to `'intermediate'`.
 *
 * @example
 * ```typescript
 * normalizeDifficulty('BEGINNER'); // 'beginner'
 * normalizeDifficulty(1);          // 'beginner'
 * normalizeDifficulty('4');        // 'advanced'
 * normalizeDifficulty(undefined);  // 'intermediate'
 * ```
 *
 * @param raw - Raw difficulty value from YAML frontmatter or CLI arguments
 * @returns Canonical difficulty string: `'beginner'`, `'intermediate'`, or `'advanced'`
 */
export function normalizeDifficulty(raw: unknown): Difficulty {
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s === 'beginner' || s === 'intermediate' || s === 'advanced') {
      return s;
    }
    const num = Number.parseInt(s, 10);
    if (!Number.isNaN(num)) {
      if (num <= 1) return 'beginner';
      if (num <= 3) return 'intermediate';
      return 'advanced';
    }
  } else if (typeof raw === 'number' && !Number.isNaN(raw)) {
    if (raw <= 1) return 'beginner';
    if (raw <= 3) return 'intermediate';
    return 'advanced';
  }
  return 'intermediate';
}

/**
 * Full schema representation of a PALEE topic note.
 *
 * @remarks
 * Reserved for the Phase-2 AI module assessment schema (`docs/08-2-future-ai-module-and-phase-2-design.md`).
 * Not the runtime shape: CLI/storage read and write **flat frontmatter keys**, normalized by `loadTopics`
 * (`src/storage/loader.ts`). Do not delete; do not use as the runtime contract.
 */
export interface Topic {
  /** PALEE frontmatter schema version */
  palee_schema: number;
  /** Unique topic identifier within the vault */
  palee_id: string;
  /** Human-readable title or subject name */
  topic: string;
  /** Optional curriculum track or category grouping */
  track?: string;
  /** Learning status lifecycle state */
  status: 'not_started' | 'learning' | 'paused' | 'archived';
  /** Difficulty categorization */
  difficulty: Difficulty;
  /** Array of parent topic IDs required before this topic is ready */
  dependencies?: string[];
  /** Alias for `dependencies` matching topic graph terminology */
  depends_on?: string[];
  /** Four-pillar assessment breakdown */
  assessment: Assessment;
  /** Spaced repetition review metadata */
  review: Review;
}

/**
 * Aggregate progress statistics across all topics in a vault.
 *
 * @remarks
 * Reserved for the machine-readable progress JSON contract (`planning/palee_cli_spec.md`);
 * runtime progress output is built inline in `src/cli/progress.ts`. Do not delete.
 */
export interface Progress {
  /** Count of non-archived active topics */
  active_topic_count: number;
  /** Count of archived topics */
  archived_topic_count?: number;
  /** Global weighted mastery percentage across all topics (0.0 - 1.0), or null */
  global_mastery: number | null;
  /** High-level mastery health status */
  mastery_status: 'no_data' | 'learning' | 'mastered';
}

/** Base fields shared across all session states */
export interface BaseSession {
  /** Schema version identifier */
  palee_schema: number;
  /** Unique session ID (`S-YYYYMMDDTHHMMSS-XXXX` or `DRAFT-S-*`) */
  session_id: string;
  /** ID of the topic studied in this session */
  topic_id: string;
  /** ISO 8601 start timestamp */
  started_at: string;
}

/**
 * Completed learning session with a recorded end timestamp.
 *
 * @remarks
 * Reserved for the Phase-2 AI session flow; the discriminated-union shape is pinned by
 * `test/types-difficulty.test.ts`. Runtime session records are `SessionRecord`/`CompletedSessionRecord`
 * (in this file, `src/types.ts`). Do not delete.
 */
export interface CompletedSession extends BaseSession {
  /** Finalized session status */
  status: 'completed';
  /** ISO 8601 end timestamp when session was finished */
  ended_at: string;
}

/**
 * In-progress draft session without an end timestamp.
 *
 * @remarks
 * Reserved for the Phase-2 AI session flow; the discriminated-union shape is pinned by
 * `test/types-difficulty.test.ts`. Runtime session records are `SessionRecord`/`DraftSessionRecord`
 * (in this file, `src/types.ts`). Do not delete.
 */
export interface DraftSession extends BaseSession {
  /** Draft session status */
  status: 'draft';
  /** End timestamp is null for in-progress draft checkpoints */
  ended_at: null;
}

/**
 * Learning session state snapshot (discriminated union by status).
 *
 * @remarks
 * Reserved for the Phase-2 AI session flow; the discriminated-union shape is pinned by
 * `test/types-difficulty.test.ts`. Runtime session records are `SessionRecord`
 * (in this file, `src/types.ts`). Do not delete.
 */
export type Session = CompletedSession | DraftSession;

// ─── Memory & Sessions ───────────────────────────────────────────────

/**
 * Hot working memory state stored in `.palee/hot.md`.
 *
 * @remarks
 * Maintains quick-lookup context for the latest active topic and recent study notes.
 * Readers must treat `started_at` as nullable: current writers always emit it,
 * but legacy files may omit it, and consumers tolerate its absence. Unknown
 * additional keys are ignored, never rejected.
 */
export interface HotMemoryData {
  /** Schema version */
  palee_schema: number;
  /** Fixed identifier (`H-active`) */
  memory_id: string;
  /** ID of the most recent confirmed session, or null */
  last_session: string | null;
  /** ID of the topic currently active in working memory, or null */
  active_topic: string | null;
  /** ISO 8601 timestamp when active session started, or null */
  started_at?: string | null;
  /** Date formatted as YYYY-MM-DD when hot memory was last regenerated */
  updated_at: string;
}

/** Persisted state for the session currently in progress, if any. */
export interface ActiveSessionData {
  palee_schema: number;
  session_id: string;
  topic_id: string;
  started_at: string;
  updated_at: string;
}

/** Base stored session file frontmatter record */
export interface BaseSessionRecord {
  /** PALEE session schema version */
  palee_schema: number;
  /** Unique session identifier */
  session_id: string;
  /** Topic ID studied */
  topic_id: string;
  /** ISO 8601 timestamp when session started */
  started_at: string;
}

/** Completed session file frontmatter record */
export interface CompletedSessionRecord extends BaseSessionRecord {
  /** Completion status */
  status: 'completed';
  /** ISO 8601 timestamp when session ended */
  ended_at: string;
  /** Total elapsed duration of the completed session in minutes */
  duration_minutes?: number;
}

/** In-progress draft session file frontmatter record */
export interface DraftSessionRecord extends BaseSessionRecord {
  /** Draft status */
  status: 'draft';
  /** End timestamp is null for in-progress drafts */
  ended_at: null;
}

/**
 * Stored session file frontmatter record (discriminated union by status).
 */
export type SessionRecord = CompletedSessionRecord | DraftSessionRecord;

/**
 * User action choices when recovering or processing an unfinished draft session.
 */
export type DraftRecoveryAction = 'resume' | 'save' | 'discard' | 'ignore';

/**
 * Normalizes a raw `assessed_at` value into a canonical ISO 8601 string or null.
 *
 * @remarks
 * - String values are returned verbatim if non-empty (assumed already ISO 8601).
 * - Finite numeric values are treated as epoch-milliseconds and converted via
 *   `new Date(value).toISOString()`.
 * - Empty strings, non-finite numbers, and any other type yield `null`.
 *
 * This implements the #179 contract: `assessed_at` must always be stored as an
 * ISO 8601 string so downstream consumers (progress, validation rules) need no
 * additional coercion.
 *
 * @param raw - Raw frontmatter value
 * @returns ISO 8601 string or null
 *
 * @example
 * ```typescript
 * normalizeAssessedAt('2026-08-30T10:00:00Z'); // '2026-08-30T10:00:00Z'
 * normalizeAssessedAt(1771075200000);          // '2026-02-14T...Z'
 * normalizeAssessedAt(null);                    // null
 * ```
 */
export function normalizeAssessedAt(raw: unknown): string | null {
  if (typeof raw === 'string') {
    return raw.trim() ? raw : null;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    const date = new Date(raw);
    // Reject out-of-range finite numbers: new Date() produces an invalid
    // time value (NaN) for timestamps beyond ±8.64e15 ms, which would
    // throw on toISOString(). Finite fractional epochs are clipped to
    // millisecond precision by Date but still valid — keep those.
    const time = date.getTime();
    if (!Number.isFinite(time)) return null;
    return date.toISOString();
  }
  return null;
}

// ─── Config ─────────────────────────────────────────────────────────

/**
 * Options for the `palee migrate` command
 */
export interface MigrateOptions {
  /** Automatically migrate and fix schema-less notes to schema v1 */
  fix?: boolean;
  /**
   * Rewrite `depends_on_source: numbered` to `tie` on notes whose only stored
   * prerequisite is a same-rank sibling in the same directory.
   *
   * @remarks Edges written before the `tie` label existed recorded an
   * alphabetical tiebreak as a numbering decision, and a `numbered` edge gates.
   * This changes the label only — never `depends_on` — so the note stops being
   * held off the ready list by a filename collation. Notes with **no**
   * `depends_on_source` key at all are not in this population; see
   * {@link MigrateOptions.includeUnlabeledTies}.
   */
  relabelTies?: boolean;
  /**
   * Extend the `--relabel-ties` scan to notes that carry no `depends_on_source`
   * key at all — the shape the auto-chain left behind before that label existed
   * (#266) — and report that population on a preview run.
   *
   * @remarks Opt-in by design. An absent label is the fail-closed spelling for
   * "the learner typed this list", and it is byte-identical to what a chain edge
   * looks like, so nothing on disk separates the two: only the user knows the
   * vault was adopted. Opening the route on upgrade would rewrite frontmatter
   * nobody asked to touch, so a bare `--relabel-ties` keeps its pre-#266 meaning
   * exactly. Even opted in, a note is demoted only when the planner itself could
   * have written the edge — one prerequisite, pointing backward, same directory,
   * equal rank, no same-rank sibling still between the pair, no legacy
   * `dependencies` alias, and both notes inside the plan — and `depends_on` is
   * never edited.
   */
  includeUnlabeledTies?: boolean;
  /**
   * Report what the pass would touch and write nothing, even alongside
   * `--relabel-ties`.
   *
   * @remarks `palee migrate` with no flag already only reports; this exists so a
   * caller that always passes `--relabel-ties` can be made safe without editing
   * the command.
   */
  dryRun?: boolean;
}

/**
 * Per-user configuration, read from `$PALEE_CONFIG_DIR/config.json` when that
 * override is set and otherwise from the platform default —
 * `%LOCALAPPDATA%\palee\config.json` on Windows, `~/.config/palee/config.json`
 * elsewhere. Neither default is machine-wide: both sit under the current user's
 * profile, so two accounts on one machine keep separate vaults and credentials.
 * Resolution lives in `getConfigPath()`.
 */
export interface PaleeConfig {
  /** Absolute path to the active Obsidian vault */
  vaultPath?: string;
  /** AI backend provider (e.g., 'gemini', 'openai') */
  aiProvider?: string;
  /** Specific LLM model identifier */
  model?: string;
  /** OpenAI-compatible endpoint of the configured provider (e.g., `https://opencode.ai/zen/v1`) */
  baseUrl?: string;
  /**
   * Whether the first-run privacy notice has been acknowledged (#636 AC#7).
   *
   * @remarks
   * Preflight sends a real request, so the notice must be shown *before* it, not
   * after. This flag and {@link PaleeConfig.aiPrivacyNoticeOrigin} are the single
   * source of that state: no feature may add its own notice field or ordering rule.
   */
  aiPrivacyNoticeSeen?: boolean;
  /** The endpoint origin the notice was acknowledged for, so a new provider re-prompts. */
  aiPrivacyNoticeOrigin?: string;
  /**
   * Provider credential, stored as plaintext at rest in the config file, which is
   * written `0600` and whose value `palee config show` never prints.
   */
  apiKey?: string;
}

// ─── Lock ───────────────────────────────────────────────────────────

/**
 * Mutex lock file payload stored within `.palee/locks/<hash>.lockdir/<lock_id>.json`.
 *
 * @remarks
 * Used for cross-process synchronization and race-condition prevention across POSIX and Windows.
 */
export interface LockData {
  /** Unique lock acquisition identifier (`L-YYYYMMDDTHHMMSS-XXXX`) */
  lock_id: string;
  /** Absolute target file path being protected */
  target: string;
  /** OS Process ID holding the lock */
  pid: number;
  /** Host machine hostname */
  hostname: string;
  /** ISO 8601 acquisition timestamp */
  created_at: string;
}

// ─── Cache ──────────────────────────────────────────────────────────

/**
 * Internal cache entry for parsed file representations.
 *
 * @typeParam T - Type of cached payload data
 */
export interface CacheEntry<T = unknown> {
  /** Modification time (epoch ms) */
  mtime: number;
  /** File size in bytes */
  size: number;
  /** SHA-256 content digest */
  fingerprint: string;
  /** Cached parsed data payload */
  data: T;
  /** Timestamp (epoch ms) when cache validity was last verified */
  lastVerified: number;
}

// ─── Frontmatter ────────────────────────────────────────────────────

/**
 * Result of parsing YAML frontmatter from a Markdown document.
 */
export interface FrontmatterResult {
  /** Parsed YAML key-value dictionary, or null if no frontmatter / malformed */
  frontmatter: Record<string, unknown> | null;
  /** Markdown document body with frontmatter stripped */
  body: string;
  /** Raw YAML string content between `---` delimiters, or null */
  raw: string | null;
  /**
   * Parsed YAML Concrete Syntax Tree document object.
   *
   * @deprecated Produced by `parseFrontmatter` but read by no caller in this
   * repository, and not part of the parser's contract — the parsed
   * `frontmatter` mapping is. It stays for now only because removing a field
   * from a re-exported interface is a breaking change for library consumers,
   * so the removal is scheduled rather than slipped into a cleanup (#548 A36):
   * do not start reading it, and expect it to disappear in the next major.
   */
  doc?: unknown;
  /** Error message if parsing failed */
  error?: string;
}

/** Options for traversing the vault filesystem */
export interface WalkOptions {
  /** Whether to traverse symbolic links (default: false) */
  followSymlinks?: boolean;
  /** Optional custom directory names to exclude from traversal */
  excludeDirs?: string[];
}

/**
 * Per-file frontmatter parse outcome used by the validation framework (#25).
 *
 * @remarks
 * One entry per scanned Markdown file. A file with malformed YAML keeps
 * `frontmatter: null` plus the parser message, so a bad note can be reported
 * as a validation warning instead of aborting the whole vault scan.
 */
export interface ScannedNote {
  /** Absolute path of the scanned Markdown file */
  absolutePath: string;
  /** Relative POSIX path from the vault root */
  relativePath: string;
  /**
   * Parsed frontmatter dictionary, or `null` when absent or malformed.
   *
   * @remarks Caveat: YAML that parses to a non-object (a scalar, list, or
   * comment-only block) still populates this field — callers must treat it
   * as `unknown`, not assume a plain object shape.
   */
  frontmatter: Record<string, unknown> | null;
  /** Parser error message when the YAML could not be parsed */
  parseError?: string;
  /**
   * Read error message when the file could not be read at all
   * (deleted mid-scan, locked by a concurrent writer).
   *
   * @remarks The note is retained so rules can warn that validation ran on
   * an incomplete snapshot; `frontmatter` is `null` and `content` absent.
   */
  readError?: string;
  /**
   * Raw file content, populated only when the caller passes
   * `includeContent: true` to {@link scanNotes} and the read succeeded.
   *
   * @remarks Lets collectors build a single-read snapshot: parse outcomes
   * and derived topic loading can share one set of bytes per file.
   */
  content?: string;
}

// ─── Validation ─────────────────────────────────────────────────────

/**
 * A dangling prerequisite reference emitted by `findMissingDependencies`.
 *
 * @remarks Discriminated member (`type: 'missing_dependency'`): `topic` and
 * `missing` are required because the only producer always knows both — the
 * referencing topic and the absent prerequisite ID.
 */
export interface MissingDependencyValidationError {
  type: 'missing_dependency';
  /** Topic identifier where the issue was detected */
  topic: string;
  /** Missing dependent topic ID */
  missing: string;
  /** Descriptive explanation of the validation failure */
  message?: string;
}

/**
 * A circular dependency emitted by `validateDependencyGraph`.
 *
 * @remarks Discriminated member (`type: 'cycle'`): `path` is required because
 * the only producer always reports the canonicalized cycle sequence.
 */
export interface CycleValidationError {
  type: 'cycle';
  /** Cycle path sequence */
  path: string[];
  /** Descriptive explanation of the validation failure */
  message?: string;
}

/**
 * Specific issue encountered during dependency graph validation.
 *
 * @remarks
 * A discriminated union keyed on `type`, so a producer cannot emit a
 * `missing_dependency` without naming the missing ID or a `cycle` without a
 * path and still type-check. Only the two variants the engine actually emits
 * are modelled. The `duplicate_id` label is intentionally absent here: no
 * producer constructs it — `palee validate` derives that wire label from the
 * `no-duplicate-topic-id` rule's own `files` detail (the `ValidationIssue`
 * path in `validation/format.ts`), not from this engine type. Its former
 * `id`/`files` fields were dead as a producer path and are dropped.
 */
export type ValidationError =
  | MissingDependencyValidationError
  | CycleValidationError;

/**
 * Outcome of validating the complete topic graph.
 */
export interface ValidationResult {
  /** True if no validation errors were found */
  valid: boolean;
  /** List of detected validation errors */
  errors: ValidationError[];
}

// ─── Dependency Graph ───────────────────────────────────────────────

/**
 * Which tier authored a note's `depends_on` (persisted as `depends_on_source`).
 *
 * @remarks
 * `numbered` edges come from the note's own numeric prefix, `toc` edges from a
 * listing document's enumeration order, and `declared` edges from the links in
 * the note's own `## Prerequisites` section — a wikilink or a markdown link, the
 * one form whose referent is not a guess. `tie` edges
 * join two notes carrying the *same* number or phase, where the tree declined to
 * order them and the filename collation did.
 *
 * Enumeration position is not a prerequisite claim, so `toc` and `tie` are
 * advisory: their edges still take part in cycle detection and ranking, they
 * just never gate. `numbered` and `declared` both gate, because each records an
 * order someone wrote down on purpose.
 */
export type DependsOnSource = 'numbered' | 'toc' | 'declared' | 'tie';

/** Sources that order or rank but never gate a note. */
const ADVISORY_DEPENDS_ON_SOURCES: readonly DependsOnSource[] = ['toc', 'tie'];

/**
 * Whether a provenance label marks its edges as advisory rather than gating.
 *
 * @param source - The parsed label, or `undefined` for a note with none
 * @returns `true` only for an explicit advisory source
 *
 * @remarks
 * Fail-closed by construction: `undefined` and every unlisted source gate, so a
 * typo or a label an older build invented can only ever keep a gate in place,
 * never relax one.
 */
export function isAdvisoryDependsOnSource(source: DependsOnSource | undefined): boolean {
  return source !== undefined && ADVISORY_DEPENDS_ON_SOURCES.includes(source);
}

/**
 * Normalizes a raw `depends_on_source` frontmatter value.
 *
 * @param raw - Frontmatter value of unknown shape
 * @returns The recognized source, or `undefined` when the value is absent or unrecognized
 *
 * @remarks
 * Fail-closed on purpose: an unrecognized label yields `undefined`, which means
 * "learner-authored, do gate" — the pre-existing behaviour. A typo must not
 * silently demote hand-written prerequisites to advisory.
 */
export function normalizeDependsOnSource(raw: unknown): DependsOnSource | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().toLowerCase();
  return s === 'numbered' || s === 'toc' || s === 'declared' || s === 'tie' ? s : undefined;
}

/**
 * In-memory topic node representation for dependency graph analysis and scheduling.
 */
export interface TopicNode {
  /** Unique PALEE topic identifier */
  palee_id: string;
  /** Alternative alias for `palee_id` */
  id?: string;
  /** Note title or subject name */
  title?: string;
  /** Relative path within the vault */
  path?: string;
  /** Difficulty categorization */
  difficulty?: Difficulty;
  /**
   * List of prerequisite topic IDs
   *
   * @remarks The legacy `dependencies` alias is intentionally NOT part of this
   * type: engine functions (`getTopicDependencies` and everything downstream)
   * read the canonical `depends_on` field only (see #140). Storage-layer
   * parsing still tolerates the alias on disk (`normalizeDependencies`), but
   * programmatic callers of the engine barrel must pass `depends_on`.
   */
  depends_on?: string[];
  /** Legacy alias forbidden on TopicNode (#140: rejected at construction time) */
  dependencies?: never;
  /**
   * Which tier authored `depends_on` (frontmatter `depends_on_source`).
   *
   * @remarks Absent means the learner authored it (or a numbered-tier chain
   * wrote it) and the edges gate. `'toc'` means the edges came from a listing
   * document's order, so `areDependenciesSatisfied` treats them as advisory.
   * Anything other than a known literal parses to absent.
   */
  depends_on_source?: DependsOnSource;
  /** Computed overall mastery score (0.0 - 1.0) */
  topic_mastery: number;

  /** Learning status */
  status?: string;
  /** Conceptual assessment score */
  conceptual?: number;
  /** Practical assessment score */
  practical?: number;
  /** Debugging assessment score */
  debug?: number;
  /** Feynman assessment score */
  feynman?: number;
  /** SM-2 ease factor */
  ease_factor?: number;
  /** SM-2 interval in days */
  interval_days?: number;
  /** SM-2 repetition count */
  repetition?: number;
  /** SM-2 lapse counter */
  lapses?: number;
  /** Quality rating from previous review */
  last_quality?: number | null;
  /** Last assessment timestamp — ISO 8601 string or null */
  assessed_at?: string | null;
  /** Last review timestamp */
  last_reviewed_at?: string | null;
  /** Due date for next review */
  due_at?: string | Date | null;
  /**
   * Extra frontmatter keys not covered by the enumerated fields above.
   *
   * @remarks Replaces the former `[key: string]: unknown` catch-all index
   * signature. Removing the signature means typos on the *known* fields (e.g.
   * `node.feyman` for `feynman`) now fail to compile instead of resolving to
   * `unknown`. Arbitrary untyped reads move one level down into `extra` — a
   * deliberate hole, but the enumerated SM-2/assessment fields are now guarded.
   */
  extra?: Record<string, unknown>;
}

// ─── CLI Options ────────────────────────────────────────────────────

/**
 * Command-line options for `palee adopt`.
 */
export interface AdoptOptions {
  /** Override default difficulty */
  difficulty?: Difficulty;
  /** Comma-separated list of prerequisite topic IDs */
  dependsOn?: string;
  /** Adopt all discovered unmanaged Markdown notes */
  all?: boolean;
  /** Glob pattern(s) or file paths to include */
  include?: string;
  /** Glob pattern(s) to exclude from adoption */
  exclude?: string;
  /** Tag filter to match in note frontmatter */
  tag?: string;
  /** Preview adoption changes without modifying files */
  dryRun?: boolean;
  /** Show verbose diagnostic details */
  verbose?: boolean;
  /** Skip interactive confirmation prompts */
  yes?: boolean;
  /**
   * Auto-wire `depends_on` from the numbered tree, extended by the TOC tier
   * (#73, PAL-205-C). A plain boolean: it takes no value, because an
   * optional-value flag would swallow the following positional path. The tier
   * is requested separately through {@link AdoptOptions#chainTier}. Batch mode
   * only; conflicts with `dependsOn`.
   */
  autoChain?: boolean;
  /**
   * Which order signal `--auto-chain` may consume: `strict` (numbered tree
   * only) or `full` (numbered tree plus author enumeration). Optional; absent,
   * `--auto-chain` runs the `strict` tier. Validated by the CLI — anything else
   * is a usage error — and meaningless without `--auto-chain`.
   */
  chainTier?: string;
  /**
   * Reverse an adoption instead of performing one (#299): strip only the
   * PALEE-owned frontmatter keys from the notes this scope selects, leaving
   * every other key, comment and byte of the body untouched. Selecting the
   * notes is the same scan `adopt` already runs, so `all`, `include`, `exclude`,
   * `tag`, `dryRun`, `verbose` and `yes` all carry over; `difficulty`,
   * `dependsOn`, `autoChain` and `chainTier` describe what to write and are
   * refused with this flag.
   */
  undo?: boolean;
  /**
   * With {@link AdoptOptions#undo}: also remove the note's `title` key.
   *
   * Adoption writes `title`, but the key is not on the PALEE-owned list and a note
   * that already carried one keeps it, so reversal cannot tell an authored title
   * from a minted one and leaves it by default. `migrate --relabel-ties`
   * establishes the same rule for an unlabeled `depends_on`: only the user can say
   * whether a key was adopted or typed by hand, so this opt-in is how that
   * judgement is handed back to them rather than guessed at. Meaningless without
   * `undo`, and refused with `undo` absent.
   */
  dropTitle?: boolean;
}

/**
 * Command-line options for `palee next`.
 */
export interface NextOptions {
  /** List all ready topics instead of just the single highest priority topic */
  all?: boolean;
  /** Output results as JSON */
  json?: boolean;
}

/**
 * Command-line options for `palee plan`.
 */
export interface PlanOptions {
  /** Output topological study plan as JSON */
  json?: boolean;
}

/**
 * Command-line options for `palee review`.
 */
export interface ReviewOptions {
  /**
   * Record the review even when the note's stored `due_at` is still in the
   * future (#301), without printing the early-review warning. The review is
   * recorded and exits `0` either way; the flag only silences the notice.
   */
  force?: boolean;
}

/**
 * Command-line options for `palee dashboard`.
 */
export interface DashboardOptions {
  /** Output dashboard metrics as JSON */
  json?: boolean;
}

/**
 * Command-line options for `palee progress`.
 */
export interface ProgressOptions {
  /** Specific topic query to inspect */
  topic?: string;
  /** Output progress metrics as JSON */
  json?: boolean;
}

/**
 * Command-line options for `palee validate`.
 */
export interface ValidateOptions {
  /** Attempt automatic repairs where possible */
  fix?: boolean;
  /** Output validation report as JSON */
  json?: boolean;
  /**
   * Escalate warnings to a non-zero exit code.
   *
   * @remarks
   * Without `--strict`, warnings never gate the exit code (adopted severity
   * policy, #25). With `--strict`, a warnings-only vault exits `3` like an
   * errors vault — the same zero-tolerance stance other linters express
   * through `--max-warnings 0`-style flags.
   */
  strict?: boolean;
}

/**
 * Command-line options for `palee session`.
 */
export interface SessionOptions {
  /** Enable interactive prompt mode */
  interactive?: boolean;
  /** Target topic ID for the session */
  topic?: string;
  /** Output session details as JSON */
  json?: boolean;
}

/**
 * Command-line options for `palee roadmap`.
 */
export interface RoadmapOptions {
  /** Path to external roadmap YAML or Markdown definition */
  from?: string;
  /** Automatically approve adoption without confirmation */
  yes?: boolean;
  /**
   * Chain roadmap topics by their `order` field (#73): each topic depends on
   * the previous one. Topics without `order` keep file order, appended after
   * ordered ones. An explicit non-empty `depends_on` wins over the chain.
   */
  autoChain?: boolean;
  /**
   * Print the full per-note import plan — ids, target paths, resolved
   * `depends_on`, and which notes would be created — and write nothing (#309).
   * The plan is printed after the same pre-write validation that gates a real
   * import; a plan the validator rejects still exits `3`.
   */
  dryRun?: boolean;
}

/**
 * Command-line options for `palee assess`.
 *
 * @remarks Each pillar is optional on its own, but at least one must be given:
 * an assessment carrying no scores would write a timestamp and change nothing.
 */
export interface AssessOptions {
  /** Conceptual understanding score (0.0 - 1.0) */
  conceptual?: string;
  /** Practical application score (0.0 - 1.0) */
  practical?: string;
  /** Debugging & troubleshooting score (0.0 - 1.0) */
  debug?: string;
  /** Feynman articulation score (0.0 - 1.0) */
  feynman?: string;
  /**
   * Record an assessment that lowers `topic_mastery` and so re-hides dependent
   * notes (#269), without printing the notice that names them. The assessment
   * is recorded and exits `0` either way; the flag only silences the notice —
   * the same shape `palee review --force` set for an early review (#301).
   */
  force?: boolean;
  /**
   * Run every check a real assessment runs — vault, topic resolution, the
   * stored pillar values, and the re-read and fingerprint compare that can
   * still raise `ECONFLICT` — then report the mastery transition and what it
   * would do to dependent notes. Acquires no lock and writes no file, so a
   * preview exits `0` where the same call recorded would have modified the note.
   */
  dryRun?: boolean;
}

/**
 * Command-line options for `palee update`.
 */
export interface UpdateOptions {
  /** Report the current and latest published versions and the exact npm command; install nothing */
  dryRun?: boolean;
}

// ─── Roadmap YAML ───────────────────────────────────────────────────

/**
 * Single topic entry parsed from a curriculum roadmap file.
 */
export interface RoadmapTopic {
  /** Target topic ID */
  id: string;
  /** Descriptive title */
  title: string;
  /** Target file path relative to vault */
  path: string;
  /** Assigned difficulty */
  difficulty?: Difficulty;
  /** List of prerequisite topic IDs */
  depends_on?: string[];
  /** True when this topic's `depends_on` is final and must not be re-chained (#73) */
  chained?: boolean;
  /** Optional sequence ordering */
  order?: number;
}

/**
 * Structured roadmap file content.
 */
export interface RoadmapFile {
  /** List of topics defined in the roadmap */
  topics: RoadmapTopic[];
}

/**
 * Effective frontmatter values a roadmap import writes for ONE topic.
 *
 * @remarks
 * SINGLE SOURCE OF TRUTH for both roadmap passes (#139): the validation pass
 * and the `doImport` writeback pass must both consume `resolveTopicUpdates()`
 * in `src/cli/roadmap.ts` — never re-derive a field at the call site. Any new
 * field added to the roadmap import path must be added to that helper (and this
 * interface), not to one pass only.
 *
 * Frontmatter pass-through fields are typed `unknown` because they mirror raw
 * on-disk frontmatter values verbatim (same `??` fallback semantics the
 * writeback has always used); validation checks constrain them before
 * writeback runs.
 *
 * The four pillar scores are optional: `undefined` means the note carries no
 * assessment data and the key must not be written. Minting them at `0.0` would
 * erase the distinction `valid-topic-mastery` (#37) depends on — it skips a
 * topic whose pillars are all absent, and compares stored mastery against
 * computed `0` once any pillar key exists (#191).
 */
export interface ResolvedTopicUpdates {
  /** Target topic ID (`palee_id`) from the roadmap */
  palee_id: string;
  /** Schema version preserved from the note at the target path (default 1) */
  palee_schema: unknown;
  /** Roadmap-declared title */
  title: string;
  /** Effective difficulty: roadmap value, else on-disk value, else 'intermediate' */
  difficulty: unknown;
  /** Effective prerequisites: explicit `[]` clears, omitted preserves the existing topic's, populated replaces */
  depends_on: string[];
  /** Preserved topic mastery from the note at the target path (default 0.0) */
  topic_mastery: unknown;
  /** Preserved assessment timestamp (default null) */
  assessed_at: unknown;
  /** Preserved conceptual score; omitted when the note carries no assessment data (#191) */
  conceptual?: unknown;
  /** Preserved practical score; omitted when the note carries no assessment data (#191) */
  practical?: unknown;
  /** Preserved debug score; omitted when the note carries no assessment data (#191) */
  debug?: unknown;
  /** Preserved feynman score; omitted when the note carries no assessment data (#191) */
  feynman?: unknown;
  /** Preserved SM-2 ease factor (default 2.5) */
  ease_factor: unknown;
  /** Preserved SM-2 interval in days (default 1) */
  interval_days: unknown;
  /** Preserved SM-2 repetition count (default 0) */
  repetition: unknown;
  /** Preserved SM-2 lapse counter (default 0) */
  lapses: unknown;
  /** Preserved last review quality (default null) */
  last_quality: unknown;
  /** Preserved last review date (default null) */
  last_reviewed_at: unknown;
  /** Preserved next-review due date (default null) */
  due_at: unknown;
}

// ─── Node Error (for catch blocks) ──────────────────────────────────

/**
 * Extension of standard Error containing optional Node.js error code (e.g. `'ENOENT'`, `'ECONFLICT'`).
 */
export interface NodeError extends Error {
  /** System error code */
  code?: string;
}
