/**
 * Pattern & Tag Matcher
 *
 * @remarks
 * Provides glob pattern compilation, path filtering, frontmatter tag extraction,
 * and hierarchical tag matching for CLI filters (`--include`, `--exclude`, `--tag`),
 * plus the batch-scope decision that folds the three into one exclusion verdict.
 */

import path from 'path';
import { foldIdentity } from './vault-walker';

/**
 * Compiles a glob wildcard pattern into a RegExp solely for validation.
 *
 * @remarks
 * Supported glob constructs:
 * - `*`: Matches any characters within a single path segment (excludes `/`).
 * - `**`: Matches across directory boundaries.
 * - `**\/` prefix: Matches root-level files and nested directory trees (e.g. `**\/*.md` matches `root.md` and `a/b/c.md`).
 * - `\/**\/` infix: Matches zero or more intermediate directories (e.g. `a/**\/b.md`).
 * - `\/**` suffix: Matches directory descendants and directory itself (e.g. `MODULES/**`).
 * - `?`: Matches a single character except `/`.
 * - `[0-9]`, `[a-z]`, `[abc]`: Character sets and ranges.
 * - `[!0-9]` or `[^0-9]`: Negated character classes.
 *
 * @param glob - Raw glob pattern string
 * @returns Compiled RegExp with case-insensitive flag (`i`)
 * Validation only: the compiled expression exists so {@link validatePattern}
 * can check that a pattern compiles — it is not a matcher. Patterns with
 * separated `**` bands (e.g. `a/**\/a/**\/b.md`) compile to a regex that can
 * backtrack super-linearly, so do not call `.test()` on the result; use
 * {@link matchPathGlob} or {@link matchesPattern} for matching instead.
 */
export function globValidationRegex(glob: string): RegExp {
  let trimmed = glob.trim().replace(/\\/g, '/');
  if (!trimmed) {
    return /^$/i;
  }

  // Collapse redundant adjacent `**/` or `**` segments to prevent catastrophic backtracking (ReDoS)
  trimmed = trimmed.replace(/(?:\*\*\/)+/g, '**/');

  let regexStr = '';
  let inGroup = false;

  for (let i = 0; i < trimmed.length; i++) {
    // `i` is in bounds, so this exists; the guard keeps the type honest
    // rather than asserting it.
    const char = trimmed[i];
    if (char === undefined) continue;
    const next = trimmed[i + 1];
    const next2 = trimmed[i + 2];

    // Handle character classes `[...]`
    if (char === '[' && !inGroup) {
      const closeIdx = trimmed.indexOf(']', i + 1);
      if (closeIdx !== -1) {
        inGroup = true;
        regexStr += '[';
        // Translate glob negation `[!...]` to regex negation `[^...]`
        if (next === '!') {
          regexStr += '^';
          i++; // skip '!'
        }
        continue;
      } else {
        // Unclosed '[', escape safely to avoid SyntaxError
        regexStr += '\\[';
        continue;
      }
    }

    if (char === ']' && inGroup) {
      inGroup = false;
      regexStr += ']';
      continue;
    }

    // Inside character class: treat *, ?, +, ., etc. as literals
    if (inGroup) {
      if (char === '\\') {
        regexStr += '\\\\';
      } else if (char === '/' || char === '^' || char === '$') {
        regexStr += `\\${char}`;
      } else {
        regexStr += char;
      }
      continue;
    }

    // Handle `**/` at start of pattern (e.g. `**/*.md`)
    if (i === 0 && char === '*' && next === '*' && next2 === '/') {
      regexStr += '(?:.*/)?';
      i += 2; // skip '*', '*' and '/'
      continue;
    }

    // Handle `/**/` in middle of pattern (e.g. `dir/**/file.md`)
    if (char === '/' && next === '*' && next2 === '*' && trimmed[i + 3] === '/') {
      regexStr += '/(?:.*/)?';
      i += 3; // skip '/', '*', '*' and '/'
      continue;
    }

    // Handle `/**` at end of pattern (e.g. `dir/**`)
    if (char === '/' && next === '*' && next2 === '*' && i + 3 === trimmed.length) {
      regexStr += '(?:/.*)?';
      i += 2; // skip '/', '*' and '*'
      continue;
    }

    // Handle standalone `**`
    if (char === '*' && next === '*') {
      regexStr += '.*';
      i++; // skip next '*'
      continue;
    }

    // Handle single `*` (matches non-slash characters)
    if (char === '*') {
      regexStr += '[^/]*';
      continue;
    }

    // Handle single `?` (matches non-slash character)
    if (char === '?') {
      regexStr += '[^/]';
      continue;
    }

    // Escape regex special characters
    if (['.', '+', '^', '$', '(', ')', '{', '}', '|', '\\'].includes(char)) {
      regexStr += `\\${char}`;
    } else {
      regexStr += char;
    }
  }

  return new RegExp(`^${regexStr}$`, 'i');
}

/**
 * Compiles a single path-segment wildcard pattern into a RegExp.
 *
 * @remarks
 * Separated from matching so callers that evaluate the same segment pattern
 * repeatedly (e.g. the DP cells in {@link matchPathGlob}) can compile once and
 * reuse the result rather than rebuilding an identical RegExp per comparison.
 * The returned RegExp carries no stateful flags (`g`/`y`), so it is safe to
 * `.test()` repeatedly.
 *
 * @param pattern - Segment pattern (e.g. `*.md`, `[a-z]*`, `?`)
 * @returns Compiled anchored, case-insensitive RegExp
 */
function compileSegment(pattern: string): RegExp {
  let regStr = '';
  let inGroup = false;
  for (let i = 0; i < pattern.length; i++) {
    // `i` is in bounds, so this exists; the guard keeps the type honest
    // rather than asserting it.
    const c = pattern[i];
    if (c === undefined) continue;
    if (c === '[' && !inGroup) {
      const close = pattern.indexOf(']', i + 1);
      if (close !== -1) {
        inGroup = true;
        regStr += '[';
        if (pattern[i + 1] === '!') {
          regStr += '^';
          i++;
        }
        continue;
      } else {
        // Unclosed '[', escape as literal to avoid SyntaxError
        regStr += '\\[';
        continue;
      }
    }
    if (c === ']' && inGroup) {
      inGroup = false;
      regStr += ']';
      continue;
    }
    if (inGroup) {
      if (c === '\\') regStr += '\\\\';
      else if (['/', '^', '$'].includes(c)) regStr += `\\${c}`;
      else regStr += c;
      continue;
    }
    if (c === '*') regStr += '.*';
    else if (c === '?') regStr += '.';
    else if (['.', '+', '^', '$', '(', ')', '{', '}', '|', '\\'].includes(c)) regStr += `\\${c}`;
    else regStr += c;
  }
  return new RegExp(`^${regStr}$`, 'i');
}

/**
 * Evaluates whether a single path segment matches a segment wildcard pattern.
 *
 * @param pattern - Segment pattern (e.g. `*.md`, `[a-z]*`, `?`)
 * @param str - Path segment string
 * @returns `true` if segment matches
 */
function matchSegmentWildcard(pattern: string, str: string): boolean {
  if (pattern === str || pattern === '*') return true;
  return compileSegment(pattern).test(str);
}

/**
 * Matches a glob pattern against a target path using linear dynamic programming.
 *
 * @remarks
 * Immune to exponential catastrophic backtracking (ReDoS) across multi-band `**\/` globs.
 *
 * The target is trimmed for the segment walk but **not** for the single-filename arm.
 * A note's filename may begin or end with whitespace — `walkVault` hands such a name
 * back verbatim and nothing in the contract forbids it — so trimming it before the
 * filename comparison makes that name unreachable: `normalizePattern` already trimmed
 * the pattern, which leaves a `?` wildcard as the only spelling that can consume the
 * space, and it can only do so against the name as the volume spelled it (#659).
 *
 * @param glob - Normalized glob pattern string
 * @param target - Target path string; its filename's edge whitespace is significant
 * @returns `true` if path matches glob
 */
export function matchPathGlob(glob: string, target: string): boolean {
  const gNorm = glob.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  // Separator-normalized but untrimmed: the filename keeps the whitespace the volume
  // gave it. `tNorm` drops it, which is right for segment comparison — a padded segment
  // would otherwise stop matching the anchored pattern a caller wrote — and wrong for
  // the filename, which no other arm can express.
  const tRaw = target.replace(/\\/g, '/').replace(/^\.\//, '');
  const tNorm = tRaw.trim();

  if (!gNorm) return !tNorm;

  // Single-filename glob matching (no '/'). Both spellings of the basename are tried:
  // the trimmed one, because the segment walk below only ever matches a
  // pattern-without-`/` against a root-level file and would otherwise lose
  // `notes/note.md ` to `*.md`; and the raw one, because a name whose edge whitespace
  // is significant is reachable no other way (#659).
  if (!gNorm.includes('/')) {
    const trimmedBasename = tNorm.split('/').pop() || tNorm;
    // `path.posix.basename` rather than a `split('/').pop()`: a path spelled `a/`
    // has the basename `a`, and that is how the caller's own basename was derived
    // when this arm lived in `patternHitsFile`.
    const rawBasename = path.posix.basename(tRaw) || trimmedBasename;
    if (
      matchSegmentWildcard(gNorm, trimmedBasename) ||
      (rawBasename !== trimmedBasename && matchSegmentWildcard(gNorm, rawBasename))
    ) {
      return true;
    }
  }

  const gParts = gNorm.split('/').filter(Boolean);
  const tParts = tNorm.split('/').filter(Boolean);

  // Precompile each distinct glob segment once (`**` has no RegExp) and reuse
  // across every DP cell, instead of recompiling an identical RegExp per cell.
  const compiledParts: (RegExp | null)[] = gParts.map((seg) =>
    seg === '**' ? null : compileSegment(seg),
  );

  const dp: boolean[][] = Array.from({ length: gParts.length + 1 }, () => Array(tParts.length + 1).fill(false));
  // The table is built with `gParts.length + 1` rows, so the first row exists;
  // the guard keeps the type honest rather than asserting it.
  const firstRow = dp[0];
  if (firstRow !== undefined) {
    firstRow[0] = true;
  }

  for (let i = 1; i <= gParts.length; i++) {
    // Rows `i - 1` and `i` are in bounds by construction; the guard keeps the
    // type honest rather than asserting it.
    const row = dp[i];
    const prevRow = dp[i - 1];
    if (row === undefined || prevRow === undefined) continue;
    if (gParts[i - 1] === '**') {
      row[0] = prevRow[0] ?? false;
      for (let j = 1; j <= tParts.length; j++) {
        row[j] = (prevRow[j] ?? false) || (row[j - 1] ?? false);
      }
    } else {
      row[0] = false;
      const seg = gParts[i - 1];
      // Safe: only '**' segments compile to null, and this branch excludes '**'.
      const re = compiledParts[i - 1] as RegExp;
      for (let j = 1; j <= tParts.length; j++) {
        // `j - 1` is in bounds, so this exists; the guard keeps the type
        // honest rather than asserting it.
        const t = tParts[j - 1];
        if (t === undefined) continue;
        // Mirrors matchSegmentWildcard's fast-paths (literal and `*`) using the
        // precompiled RegExp: `seg === t` is the literal match and the compiled
        // RegExp subsumes the `*` case.
        row[j] = (prevRow[j - 1] ?? false) && (seg === t || re.test(t));
      }
    }
  }

  // The table holds `gParts.length + 1` rows of `tParts.length + 1` cells, so
  // the final cell exists; the fallback keeps the type honest.
  const lastRow = dp[gParts.length];
  return lastRow?.[tParts.length] ?? false;
}

/**
 * Splits a pattern option into its individual patterns.
 *
 * @param patterns - Comma-separated string or array of glob patterns
 * @returns The pattern strings as supplied, without trimming or separator folding
 *
 * @remarks
 * A string takes the comma list (so `--exclude '*template*,*rubric*'` is two
 * patterns); an array is already a list and its entries keep their commas.
 */
function splitPatternList(patterns: string | string[]): string[] {
  return Array.isArray(patterns) ? patterns : patterns.split(',');
}

/**
 * Folds a supplied pattern into the form the matcher compares in.
 *
 * @param pattern - Raw pattern string
 * @returns Trimmed pattern with `\` turned into `/` and a leading `./` dropped
 */
function normalizePattern(pattern: string): string {
  return pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Tests one already-normalized pattern against one already-normalized path.
 *
 * @param trimmedPattern - Normalized pattern (non-empty)
 * @param normalizedPath - Normalized vault-relative path
 * @param basename - Basename of {@link normalizedPath}
 * @returns `true` if this single pattern selects the path
 *
 * @remarks
 * The dialect, in one place so the OR-fold in {@link matchesPattern} and the
 * per-pattern tally in {@link tallyPatterns} can never disagree about what a
 * pattern means:
 * - no `/` in the pattern: it matches the note's **filename in any directory**, and a
 *   segment it names at any depth (`café` reaches `notes/café/01.md`);
 * - any `/`: it is **anchored at the vault root** and must name the whole
 *   relative path, segment by segment (`a/*.md` never reaches `b/a/x.md`), while a
 *   literal directory still selects its subtree (`notes/café` reaches
 *   `notes/café/01.md`);
 * - matching ignores case, and `*` stops at a directory boundary while `**`
 *   crosses it.
 */
function patternHitsFile(trimmedPattern: string, normalizedPath: string, basename: string): boolean {
  // Linear DP glob match
  if (matchPathGlob(trimmedPattern, normalizedPath)) {
    return true;
  }

  // Segment & prefix matching for non-wildcard patterns (avoids false-positive substring collisions)
  if (!trimmedPattern.includes('*') && !trimmedPattern.includes('?')) {
    // A pattern is written by a person and a path comes off the volume, so the
    // two arrive in different Unicode normalizations on APFS — `notes/café`
    // excludes `notes/cafe` + U+0301 only if both sides fold the way the walked
    // keys do. Case alone was already folded; this folds the other half.
    const foldedPath = foldIdentity(normalizedPath);
    const foldedPattern = foldIdentity(trimmedPattern);
    const foldedBasename = foldIdentity(basename);
    // A `/` anchors the pattern at the vault root: it names one path and that path's
    // subtree. The any-depth arms below are the *filename-in-any-directory* half of the
    // dialect, so they must not run here — otherwise the literal `a/x.md` selects
    // `b/a/x.md`, which is the anchored rule the help text and the wildcard form both
    // already keep (#565 P1-09).
    const anchored = trimmedPattern.includes('/');

    if (
      foldedPath === foldedPattern ||
      foldedPath.startsWith(`${foldedPattern}/`) ||
      (!anchored &&
        (foldedBasename === foldedPattern ||
          foldedPath.endsWith(`/${foldedPattern}`) ||
          foldedPath.includes(`/${foldedPattern}/`)))
    ) {
      return true;
    }
  }

  return false;
}

/**
 * One supplied pattern and how much of the scope it actually reached.
 */
export interface PatternTally {
  /** Pattern as supplied, after {@link normalizePattern} */
  pattern: string;
  /** How many of the tallied paths this pattern matched; `0` means it named no file */
  matches: number;
}

/**
 * Counts, per supplied pattern, how many of the given paths that pattern matched.
 *
 * @param paths - Vault-relative paths of the scanned scope
 * @param patterns - Glob pattern or comma-separated/array pattern list
 * @returns One entry per distinct normalized pattern, in the order supplied
 *
 * @remarks
 * `matchesPattern` OR-folds its patterns, so a caller that printed only the
 * aggregate ("Excluded (Pattern): 0 notes") could not tell a filter that worked
 * and found nothing to exclude from a pattern that names no file in this scope at
 * all (#312). This keeps the accounting per pattern instead: duplicate patterns
 * collapse to one entry, an empty pattern list yields an empty result, and no
 * short-circuiting means every pattern is measured against every path.
 *
 * @example
 * ```typescript
 * tallyPatterns(['a/x.md'], 'a/*.md, *zz*');
 * // [{ pattern: 'a/*.md', matches: 1 }, { pattern: '*zz*', matches: 0 }]
 * ```
 */
export function tallyPatterns(paths: readonly string[], patterns: string | string[]): PatternTally[] {
  const tallies: PatternTally[] = [];
  const seen = new Set<string>();
  for (const raw of splitPatternList(patterns)) {
    const trimmed = normalizePattern(raw);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    tallies.push({ pattern: trimmed, matches: 0 });
  }

  const normalizedPaths = paths.map((filePath) => {
    const normalizedPath = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
    return { normalizedPath, basename: path.posix.basename(normalizedPath) };
  });

  for (const tally of tallies) {
    for (const { normalizedPath, basename } of normalizedPaths) {
      if (patternHitsFile(tally.pattern, normalizedPath, basename)) tally.matches += 1;
    }
  }

  return tallies;
}

/**
 * Evaluates whether a file path or its basename matches any provided glob patterns.
 *
 * @remarks
 * Patterns can be passed as an array of strings or a comma-separated string (e.g. `"*.md, notes/**"`).
 * Matching modes (see {@link patternHitsFile} for the whole dialect):
 * 1. Full relative path matching via linear DP matcher (ReDoS-immune). A pattern
 *    containing `/` is anchored at the vault root and has to name the whole path.
 * 2. Basename matching if pattern contains no `/` — then it reaches the same name
 *    in every directory.
 * 3. Exact segment and prefix matching for non-wildcard directory specifications.
 * Matching is case-insensitive.
 *
 * @param filePath - File path to test
 * @param patterns - Glob pattern or array of glob patterns
 * @returns `true` if matching at least one pattern, otherwise `false`
 *
 * @example
 * ```typescript
 * matchesPattern('src/utils/math.ts', '*.ts');             // true
 * matchesPattern('notes/cs/algo.md', 'notes/**, docs/**');  // true
 * matchesPattern('notes/cs/algo.md', 'cs/*.md');           // false — `/` anchors at the root
 * ```
 */
export function matchesPattern(filePath: string, patterns: string | string[]): boolean {
  const patternList = splitPatternList(patterns);

  if (patternList.length === 0) {
    return false;
  }

  // Normalize path separators and strip leading relative prefix
  const normalizedPath = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const basename = path.posix.basename(normalizedPath);

  for (const pattern of patternList) {
    const trimmedPattern = normalizePattern(pattern);
    if (!trimmedPattern) continue;

    if (patternHitsFile(trimmedPattern, normalizedPath, basename)) {
      return true;
    }
  }

  return false;
}

/**
 * Normalizes frontmatter tags from arbitrary input formats into a clean lowercase string array without `#` prefixes.
 *
 * @param rawTags - Raw tags value (array of strings, comma/space-delimited string, or null/undefined)
 * @returns Array of normalized tag strings
 *
 * @remarks
 * Strips leading '#' characters, trims whitespace, and converts all characters to lowercase.
 * Public barrel contract export pinned by tests; reserved for internal adopt/roadmap and future tag validation rules (#29+, #51).
 *
 * @example
 * ```typescript
 * extractTags(['#react', '#web/ui']); // ['react', 'web/ui']
 * extractTags('math, #algebra');       // ['math', 'algebra']
 * ```
 */
export function extractTags(rawTags: unknown): string[] {
  if (!rawTags) return [];

  /**
   * Normalizes an individual tag entry to lowercase without leading hashtags.
   *
   * @param t - Raw tag value
   * @returns Cleaned tag string
   * @remarks Strips leading '#' characters.
   * @example
   * ```typescript
   * normalize('#Math'); // 'math'
   * ```
   */
  function normalize(t: unknown): string {
    return String(t)
      .trim()
      .replace(/^#+/, '')
      .toLowerCase();
  }

  if (Array.isArray(rawTags)) {
    return rawTags
      .filter((t) => t != null)
      .map(normalize)
      .filter(Boolean);
  }

  if (typeof rawTags === 'string') {
    return rawTags
      .split(/[,\s]+/)
      .map(normalize)
      .filter(Boolean);
  }

  return [];
}

/**
 * Tests whether note frontmatter tags match any requested target tags, supporting hierarchical nested namespaces.
 *
 * @remarks
 * Hierarchical matching modes:
 * - **Exact match**: Target `"category/math"` matches note tag `"category/math"`.
 * - **Prefix match**: Target `"category"` matches note tag `"category/math"`.
 * - **Suffix match**: Target `"math"` matches note tag `"category/math"`.
 * - **Infix match**: Target `"security"` matches note tag `"domain/security/crypto"`.
 *
 * @param noteTags - Note's frontmatter tags field
 * @param targetTags - Filter target tag(s) as array or comma-separated string
 * @returns `true` if any note tag matches any target tag, otherwise `false`
 *
 * @example
 * ```typescript
 * matchesTags(['#domain/backend/auth'], 'auth'); // true
 * ```
 */
export function matchesTags(noteTags: unknown, targetTags: string | string[]): boolean {
  /**
   * Normalizes an individual target tag query string to lowercase without leading hashtags.
   *
   * @param t - Raw target tag string
   * @returns Cleaned tag string
   * @remarks Strips leading '#' characters.
   * @example
   * ```typescript
   * normalize('#Auth'); // 'auth'
   * ```
   */
  function normalize(t: string): string {
    return t.trim().replace(/^#+/, '').toLowerCase();
  }

  const targets = Array.isArray(targetTags)
    ? targetTags.map(normalize).filter(Boolean)
    : targetTags
        .split(',')
        .map(normalize)
        .filter(Boolean);

  if (targets.length === 0) {
    return false;
  }

  const tags = extractTags(noteTags);
  if (tags.length === 0) {
    return false;
  }

  for (const target of targets) {
    for (const tag of tags) {
      if (
        tag === target ||
        tag.startsWith(`${target}/`) ||
        tag.endsWith(`/${target}`) ||
        tag.includes(`/${target}/`)
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Which batch filter excluded a scanned note, or `null` when the note is in scope.
 */
export type BatchScopeExclusion = 'include' | 'exclude' | 'tag';

/**
 * The batch filter flags a scan applies, as the `AdoptOptions` of
 * `adopt`/`adopt-undo` carry them.
 */
export interface BatchScopeFilters {
  /** `--include`: when supplied, a path no include pattern selects is out of scope */
  include?: string | string[];
  /** `--exclude`: when supplied, a path an exclude pattern selects is out of scope */
  exclude?: string | string[];
  /** `--tag`: when supplied, a note whose tags match none of the targets is out of scope */
  tag?: string | string[];
}

/**
 * Decides whether the batch filters `--include`/`--exclude`/`--tag` exclude one
 * scanned note, and which of them did.
 *
 * @param filePath - Vault-relative path of the scanned note
 * @param noteTags - The note's frontmatter `tags` value, or `undefined` when the
 *   note carries no frontmatter — a `--tag` scan excludes it, as {@link matchesTags} rules
 * @param filters - The flags as supplied; an absent or empty flag never excludes
 * @returns `'include'` when an include list was supplied and selects nothing here,
 *   `'exclude'` when an exclude list selects the path, `'tag'` when a tag list was
 *   supplied and matches none of the note's tags, and `null` when the note is in scope
 *
 * @remarks
 * One predicate for every batch scan that applies the three filters (P3-11 of
 * audit issue #565): `adopt`'s scan uses `=== null` to decide which already-adopted
 * notes the chain planner may see, and both `adopt` and `adopt-undo` route the
 * non-null verdict into their own `Excluded (Pattern)` / `Excluded (Tag)` counters.
 * The decision order — include, then exclude, then tag — is load-bearing: it is the
 * order the separate checks applied, so a note failing several filters is counted in
 * the bucket the first failing filter has always claimed. The dialect itself (glob
 * anchoring, OR-folding, hierarchical tags) is {@link matchesPattern} and
 * {@link matchesTags}; this folds them, and does not re-derive it.
 *
 * @example
 * ```typescript
 * batchScopeExclusion('drafts/01.md', undefined, { tag: 'cs' }); // 'tag'
 * batchScopeExclusion('drafts/01.md', undefined, { exclude: '*draft*' }); // 'exclude'
 * batchScopeExclusion('MODULES/01.md', ['#cs'], { include: 'MODULES/*' }); // null
 * ```
 */
export function batchScopeExclusion(
  filePath: string,
  noteTags: unknown,
  filters: BatchScopeFilters
): BatchScopeExclusion | null {
  if (filters.include && !matchesPattern(filePath, filters.include)) {
    return 'include';
  }
  if (filters.exclude && matchesPattern(filePath, filters.exclude)) {
    return 'exclude';
  }
  if (filters.tag && !matchesTags(noteTags, filters.tag)) {
    return 'tag';
  }
  return null;
}

/**
 * Validates glob pattern strings and throws a descriptive Error if compilation fails.
 *
 * @param patterns - Pattern string or array of pattern strings to validate
 * @returns Void
 * @throws {Error} If regex compilation fails for any pattern
 *
 * @remarks
 * Compiles each pattern through `globValidationRegex` to ensure regex validity.
 * Unclosed character classes (e.g. `[`) are safely escaped as literals
 * by `globValidationRegex` and do not trigger validation errors.
 *
 * @example
 * ```typescript
 * validatePattern('notes/*.md');
 * ```
 */
export function validatePattern(patterns: string | string[]): void {
  const patternList = Array.isArray(patterns)
    ? patterns
    : patterns.split(',').map((p) => p.trim()).filter(Boolean);

  for (const pattern of patternList) {
    const trimmed = pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!trimmed) continue;
    try {
      globValidationRegex(trimmed);
    } catch (err: unknown) {
      const e = err as Error;
      throw new Error(`Invalid glob pattern "${pattern}": ${e.message}`, { cause: err });
    }
  }
}


