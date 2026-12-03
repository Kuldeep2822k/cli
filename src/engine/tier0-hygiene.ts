/**
 * Tier-0 Hygiene Predicates — Layout Classification (Issue PAL-205-B, INV-46)
 *
 * @remarks
 * Pure, fs-free classification of vault-relative note paths into the three
 * roles a note may play in batch adoption and an auto-chain plan:
 *
 * - `backbone` - joins the chained spine and may gate (be a `depends_on` of)
 *   other notes;
 * - `leaf` - part of the adoption scope but never gates the chain: it may keep
 *   a predecessor, nothing chains after it;
 * - `excluded` - never chained and never adopted by any batch; reported under
 *   a counted skip reason.
 *
 * Every batch adoption runs this pass, not only `--auto-chain` (#298): the
 * `excluded` verdict is a scope decision, while `backbone`/`leaf` only matter
 * to planning. Everything here takes `/`-separated path strings and plain
 * data: the engine layer stays fs-free (`AGENTS.md`), and these predicates are
 * the contract Work Order C (TOC tier) consumes after rebase - do not fork
 * these rules.
 *
 * Blocklists here are *data, not law*: the content audit itself hit a
 * hand-copied locale list that silently missed ja/pt/it, so every name-based
 * rule is paired with a structural signal (a `translations/` segment, a phase
 * directory) and the failure direction is always "demote to leaf", never
 * "chain as a lesson".
 */

import { compareStrings, PHASE_KEYWORDS } from './lesson-order';

/** Role a note may play in batch adoption or an auto-chain plan after Tier-0 hygiene. */
export type Tier0Class = 'backbone' | 'leaf' | 'excluded';

/** Counted skip reasons for notes hygiene removes from or demotes out of the chain. */
export type Tier0SkipReason =
  | 'repo-meta'
  | 'translation'
  | 'template'
  | 'phase-subtree'
  | 'invalid-palee-id';

/**
 * Decision returned by {@link classifyNoteForChain}.
 *
 * An `excluded` verdict always names its counted reason, so a caller that has
 * narrowed on `cls` reports the real cause instead of guessing a fallback for a
 * reason that cannot be absent.
 */
export type Tier0Decision =
  | { cls: 'backbone'; reason?: undefined }
  | { cls: 'leaf'; reason?: Tier0SkipReason }
  | { cls: 'excluded'; reason: Tier0SkipReason };

/**
 * B1 — repo-meta basenames excluded from chaining and batch adoption
 * (compared case-insensitively against the `.md` stem; `.md` files only).
 */
export const REPO_META_STEMS: readonly string[] = [
  'license',
  'licence',
  'contributing',
  'changelog',
  'authors',
  'backers',
  'code_of_conduct',
  'code-of-conduct',
  'security',
  'support',
  'faq',
  'help',
  'funding',
  'sponsor',
  'translations',
  '_404',
  'agents',
  'cname',
  'index',
  'home',
  'toc',
  'contents',
];

/** B4 — directory segments whose subtrees must never chain internally. */
export const PHASE_DIR_SEGMENTS: readonly string[] = [
  'solution',
  'solutions',
  'your-work',
  'start',
  'sketch',
  'answers',
];

/**
 * B5 — basename prefixes that mark a content doc (case-insensitive against the
 * `.md` stem, word boundary required: `lab-01` and `exam.md` qualify,
 * `labnotes` does not).
 */
export const CONTENT_DOC_PREFIXES: readonly string[] = [
  'deep-dive',
  'lab',
  'exam',
  'assignment',
  'quiz',
  'solution',
];

/** Basenames (stem, case-insensitive) that always denote a content document. */
export const README_CLASS_STEMS: readonly string[] = ['readme', 'summary'];

/**
 * Generic document names whose locale-suffixed variants are conventional
 * translations (`README.cn.md`, `CHANGELOG.fr.md`). Used as the *loose* arm of
 * the B2 matcher.
 */
export const GENERIC_DOC_STEMS: readonly string[] = [
  ...README_CLASS_STEMS,
  'index',
  'contents',
  'toc',
  'license',
  'licence',
  'contributing',
  'changelog',
  'authors',
  'backers',
  'support',
  'funding',
  'security',
  'faq',
];

/**
 * B2 — languages OSS curricula are actually translated into. Deliberately
 * includes `ja`, `pt`, `it` (the codes the audit's hand-copied list missed).
 * A name-based match is trusted only as far as its base doc name: a locale
 * suffix on a *generic* doc name (`README.ko-KR`, `CHANGELOG.fr`) is an
 * unambiguous translation copy and is excluded, while on any other name it is
 * a guess that only demotes the note to leaf. The structural `translations/`
 * segment stays the authoritative signal for translated lessons.
 */
export const TRANSLATION_LANG_CODES: readonly string[] = [
  'en', 'es', 'fr', 'de', 'it', 'pt', 'ja', 'ko', 'zh', 'ru', 'ar', 'hi', 'nl', 'pl',
  'tr', 'sv', 'no', 'da', 'fi', 'cs', 'sk', 'hu', 'ro', 'bg', 'el', 'he', 'th', 'vi',
  'id', 'ms', 'uk', 'fa', 'ur', 'bn', 'ta', 'te', 'mr', 'ga', 'lt', 'lv', 'et', 'hr',
  'sr', 'sl', 'mk', 'sq', 'az', 'ka', 'hy', 'ne', 'si', 'ml', 'kn', 'gu', 'pa', 'sw',
  'am', 'yo', 'xh', 'zu', 'af', 'is', 'gl', 'ca', 'eu', 'mt', 'cy',
];

/** B2 — region aliases accepted as a trailing locale where ISO-639 names no code. */
export const LOCALE_REGION_ALIASES: readonly string[] = ['cn', 'hk', 'mo', 'tw', 'sg'];

/**
 * B2 false-positive guard — tokens that collide with a language code a reader
 * may add to {@link TRANSLATION_LANG_CODES} but that overwhelmingly name a
 * programming language in a study vault. `js`, `ts` and `la` are absent from
 * that list today, so this arm changes nothing until one of them is added; it
 * is here so that adding `ja`-adjacent codes cannot silently demote
 * `guide-js.md` further. Note the guard only stops the note being read as a
 * translation: `guide-js.md` is still an unnumbered non-content sibling, so it
 * classifies as a `leaf`, not as a backbone lesson.
 */
export const LOCALE_CODE_COLLISIONS: readonly string[] = ['js', 'ts', 'la'];

/** Structural translation signal: a whole `translations/` or `translation/` segment. */
const TRANSLATION_DIR = /^translations?$/i;

/**
 * B3 — `template` / `templates` as a whole name token, never as a substring.
 *
 * @remarks
 * The substring form this replaced excluded real lessons: `03-cpp/02-templates.md`
 * is a C++ templates module and `04-jinja-templates/` a whole topic, yet both
 * named a template. A numeric prefix is an explicit order statement and exempts
 * the name, exactly as it does for the B2 locale arm, so a numbered note is
 * never dropped on its spelling.
 */
const TEMPLATE_TOKEN = /(^|[-_.\s])templates?($|[-_.\s])/;

/**
 * B3 — whether a stem or directory segment names a template rather than a lesson.
 *
 * @param name - Lowercased `.md` stem, or a lowercased directory segment
 * @returns True only for an unnumbered name carrying `template`/`templates` as
 * a whole token
 */
function isTemplateName(name: string): boolean {
  return parseStemNumber(name) === null && TEMPLATE_TOKEN.test(name);
}

/**
 * Splits a trailing locale suffix into its language and region/script parts.
 *
 * @remarks
 * Two anchoring details carry regressions:
 * - the base group is *lazy*, because a greedy `(.+)` re-parses
 *   `readme.ko-kr` as base `readme.ko` + language `kr` and silently stops
 *   matching a translation;
 * - the language group is capped at 3 letters, so a greedy base cannot hand a
 *   4-letter script tag to the language slot and mis-parse `README-zh-Hans`
 *   as base `readme-zh` + language `hans`.
 */
const LOCALE_SUFFIX = /^(.+?)[._-]([a-z]{2,3})(?:-([a-z]{2,4}))?$/i;

function inList(list: readonly string[], value: string): boolean {
  return list.includes(value);
}

/**
 * B2 — how much weight a trailing locale suffix carries: `'generic'` for a
 * locale-suffixed repo/doc name such as `README.ko-KR` or `CHANGELOG.fr`
 * (unambiguously a translation copy), `'other'` for any other name such as
 * `assignment.es`, and `null` when the stem carries no trustworthy locale.
 *
 * @remarks
 * Two arms, because the two situations differ in how much they can be trusted:
 *
 * 1. **Generic doc name** (`readme`, `changelog`, …): any well-formed locale
 *    suffix counts, including region aliases like `cn` that name a country,
 *    not an ISO-639 language. A copy of a repo-meta doc is never a lesson, so
 *    it is `excluded` rather than demoted (INV-46).
 * 2. **Anything else unnumbered**: only a listed translation language or region
 *    alias counts, and never a {@link LOCALE_CODE_COLLISIONS} token. A match
 *    here demotes the note to `leaf` (INV-46), it does not promote anything to
 *    the backbone — an unnumbered non-content sibling like `guide-js` is a
 *    `leaf` either way.
 *
 * A stem that parses as a numbered lesson is exempt from both arms: the number
 * is an explicit order statement, and translated lessons are caught by the
 * structural `translations/` segment instead. Without that exemption
 * `02-es.md` — the Elasticsearch lesson — read as Spanish.
 */
function localeSuffixKind(stem: string): 'generic' | 'other' | null {
  // A numeric prefix is the author stating a lesson order, which outranks a
  // name-based guess about language: `02-es.md` is the Elasticsearch lesson in
  // a search module, not a Spanish translation of lesson 2. Real translated
  // lessons sit under a structural `translations/` segment and are excluded by
  // that signal instead, which is why the name arm may stay this conservative.
  if (parseStemNumber(stem) !== null) {
    return null;
  }
  const match = LOCALE_SUFFIX.exec(stem);
  if (!match) {
    return null;
  }
  // Groups 1 and 2 are mandatory in the pattern above, so they are always
  // present on a match; the fallbacks keep the type honest.
  const base = (match[1] ?? '').toLowerCase();
  const primary = (match[2] ?? '').toLowerCase();
  if (inList(LOCALE_CODE_COLLISIONS, primary)) {
    return null;
  }
  if (inList(GENERIC_DOC_STEMS, base)) {
    return 'generic';
  }
  if (!/^[a-z]{2,3}$/.test(primary)) {
    return null;
  }
  // A region alias (`cn`, `tw`, …) names a locale just as an ISO-639 code does.
  // Requiring a trailing region before it counted made `assignment.cn.md` a
  // backbone lesson while `assignment.es.md` demoted to leaf — the same
  // document read two ways, with only one of them able to gate.
  if (inList(TRANSLATION_LANG_CODES, primary) || inList(LOCALE_REGION_ALIASES, primary)) {
    return 'other';
  }
  return null;
}

/** Case-insensitive `.md` stem of a basename; `''` for non-markdown names. */
export function stemOf(basename: string): string {
  if (!basename.toLowerCase().endsWith('.md')) {
    return '';
  }
  return basename.slice(0, -3).toLowerCase();
}

/** Names that assess a lesson, so they follow it rather than precede it. */
const ASSIGNMENT_LAST_PREFIXES = ['assignment', 'quiz', 'solution'] as const;

/** Rank a basename gets inside its own directory under {@link compareLessonOrderTier0}. */
interface LessonOrderRank {
  /** 0 README-class, 1 numeric, 2 phase, 3 other, 4 homework/solution last */
  rank: 0 | 1 | 2 | 3 | 4;
  /** Lesson number for a numeric prefix, `-1` otherwise */
  n: number;
  /** Index into `deep-dive → lab → exam` for a phase name, `-1` otherwise */
  phase: number;
}

/** Word-boundary keyword match: `lab-01`, `exam.md`, `lab notes` qualify; `labnotes` does not. */
function hasKeywordPrefix(name: string, kw: string): boolean {
  return (
    name === kw ||
    name.startsWith(kw + '-') ||
    name.startsWith(kw + '_') ||
    name.startsWith(kw + '.') ||
    name.startsWith(kw + ' ')
  );
}

/**
 * Stem the lesson-ordering rules read: the lowercased basename with a trailing
 * `.md` removed, any other extension kept.
 *
 * @remarks
 * Deliberately not {@link stemOf}. Empty stem is a *classification* verdict
 * ("a non-markdown file is not a note", #330), while ordering is a naming
 * question: the TOC tier re-sorts author-enumerated lists that can name an
 * extensionless `README` or a `.txt` lab, and those names still state where
 * they belong. Reading them through `stemOf` collapsed every rank to "other",
 * which the TOC tier fixed for its own copy and pins in
 * `test/engine-toc-chain.test.ts`; both callers now share this stem instead.
 */
function lessonStemOf(basename: string): string {
  const lower = basename.toLowerCase();
  return lower.endsWith('.md') ? lower.slice(0, -3) : lower;
}

/**
 * Ranks one basename inside its directory: README-class first, then numeric
 * lesson prefixes, then `deep-dive` / `lab` / `exam` in that order, then any
 * remaining name, with homework last so a lesson never depends on its own
 * assignment.
 *
 * @param basename - The note's filename, extension included
 * @returns The rank, plus the lesson number or phase index where the name states one
 */
export function tier0LessonRank(basename: string): LessonOrderRank {
  const stem = lessonStemOf(basename);
  if (inList(README_CLASS_STEMS, stem)) {
    return { rank: 0, n: -1, phase: -1 };
  }
  const number = parseStemNumber(stem);
  if (number !== null) {
    return { rank: 1, n: number, phase: -1 };
  }
  for (let i = 0; i < PHASE_KEYWORDS.length; i++) {
    // `i` is in bounds, so this exists; the guard keeps the type honest
    // rather than asserting it.
    const kw = PHASE_KEYWORDS[i];
    if (kw !== undefined && hasKeywordPrefix(stem, kw)) {
      return { rank: 2, n: -1, phase: i };
    }
  }
  for (const kw of ASSIGNMENT_LAST_PREFIXES) {
    if (hasKeywordPrefix(stem, kw)) {
      return { rank: 4, n: -1, phase: -1 };
    }
  }
  return { rank: 3, n: -1, phase: -1 };
}

/**
 * Tier-0 within-directory lesson order: README-class first, then numeric
 * prefixes, then the `deep-dive → lab → exam` phases, then remaining names
 * alphabetically, with `assignment|quiz|solution` deliberately last.
 *
 * @remarks
 * The shipped `compareLessonOrder` puts README and `assignment.md` in the same
 * rank and breaks the tie alphabetically, so `assignment.md` sorted **before**
 * `README.md` and every module lesson ended up depending on its own homework.
 * Homework, quizzes and solutions follow the lesson they assess, so they close
 * the directory instead of opening it.
 *
 * Two callers, one implementation: the hygiene planner re-sorts each directory
 * run with it, and the TOC tier (`./toc-chain`) re-sorts the groups the author
 * enumerated, so a README that listed a lab before its deep dive cannot produce
 * the reverse of the order the numbered tier states. `palee migrate
 * --relabel-ties` uses it plus {@link tiedByName} to confirm that a stored
 * predecessor is the note the planner would have placed *first*. The public
 * `compareLessonOrder` contract that Work Order A shipped against is unchanged.
 */
export function compareLessonOrderTier0(aBasename: string, bBasename: string): number {
  const ra = tier0LessonRank(aBasename);
  const rb = tier0LessonRank(bBasename);
  if (ra.rank !== rb.rank) {
    return ra.rank - rb.rank;
  }
  if (ra.rank === 1 && ra.n !== rb.n) {
    return ra.n - rb.n;
  }
  if (ra.rank === 2 && ra.phase !== rb.phase) {
    return ra.phase - rb.phase;
  }
  return compareStrings(aBasename, bBasename);
}

/**
 * True when two names in the same directory state the *same* order, so
 * {@link compareLessonOrderTier0} falls through to comparing them by filename.
 *
 * @remarks
 * Every rank is reported, because the fall-through happens for every rank: two
 * rank-4 notes (`assignment.md`, `quiz.md`) are placed by their filenames exactly
 * as `02-a.md` and `02-b.md` are. Narrowing to ranks 1 and 2 left the pairs that
 * look the least decided — a module's own coursework, or a `README` beside a
 * `SUMMARY` — carrying a `numbered` label and therefore gating, while the tie
 * warning that exists to surface them stayed silent.
 *
 * Exported because `palee migrate --relabel-ties` re-asks exactly this question
 * about edges written before the `tie` label existed. Restating the test inside
 * the migration is how the two would drift and a numbering decision that really
 * was made get demoted to advisory.
 */
export function tiedByName(aBasename: string, bBasename: string): boolean {
  const ra = tier0LessonRank(aBasename);
  const rb = tier0LessonRank(bBasename);
  if (ra.rank !== rb.rank) {
    return false;
  }
  if (ra.rank === 1 && ra.n !== rb.n) {
    return false;
  }
  if (ra.rank === 2 && ra.phase !== rb.phase) {
    return false;
  }
  return true;
}

/**
 * B7 — the `palee_id` type hole. The adopt scan once accepted any *truthy*
 * `palee_id` as "already adopted" while `loadTopics` requires a non-empty
 * string, so `palee_id: 12345` made an unsatisfiable chain predecessor that
 * silently blocked everything chaining after it.
 *
 * P3-13 (#565): this predicate is the *only* judgment. `loadTopics`
 * (`src/storage/loader.ts`), the adopt scans (single-file and batch) and
 * `adopt --undo` (`src/cli/adopt-undo.ts`) all route their "is this adopted"
 * test through it, so the four surfaces cannot disagree again about what a
 * present-but-unusable id means.
 */
export function isValidPaleeId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * The one repair path (P3-13 of #565) every adoption reporter of a
 * present-but-unusable `palee_id` prints — the batch scan's counted skip and
 * single-file adoption's refusal. PALEE never rewrites such a value (its
 * authorship cannot be established), so the repair is the learner's.
 *
 * @remarks
 * The two repairs end differently, so the sentence names both outcomes. Deleting
 * the key lets adoption mint an id and write the never-reviewed scaffold;
 * keeping a corrected non-empty id does not adopt anything — `adopt` then
 * refuses the note as already adopted (exit `2`), because a present, usable id
 * *is* what makes a note a topic for every read command.
 *
 * `adopt --undo` prints {@link INVALID_PALEE_ID_UNDO_REPAIR} instead: the
 * adoption repairs send the learner the wrong way when the command that met
 * the condition was the reversal.
 */
export const INVALID_PALEE_ID_REPAIR =
  'Repair: delete `palee_id` and re-run `palee adopt` to adopt the note and write its initial state; or keep a non-empty id — PALEE then treats the note as already adopted, so `adopt` refuses it.';

/**
 * The reversal-side repair path (P3-13 of #565) for `adopt --undo` meeting the
 * same present-but-unusable `palee_id`.
 *
 * @remarks
 * The adoption repair is a dead end here. Correcting the id to a value
 * adoption accepts makes `adopt` refuse the note as already adopted, and
 * deleting the key leaves `--undo` unable to select the note whose
 * PALEE-owned keys it was asked to strip. Naming the command that met the
 * condition — the reversal, on the same target — is the advice that works.
 */
export const INVALID_PALEE_ID_UNDO_REPAIR =
  'Repair: make `palee_id` a non-empty string, then re-run `palee adopt --undo` with the same target.';

/** True when any non-final path segment names a phase directory (B4). */
export function isPhaseSubtree(relPath: string): boolean {
  const segments = relPath.split('/');
  for (let i = 0; i < segments.length - 1; i++) {
    // `i` is in bounds by the loop condition; the fallback keeps the type honest.
    if (inList(PHASE_DIR_SEGMENTS, (segments[i] ?? '').toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * B5 — whether a basename denotes a content doc allowed on the backbone:
 * README-class, numeric-prefixed, or phase-prefixed. Ad-hoc unnumbered
 * siblings (`for-teachers.md`, `how-to-run.md`) are not content docs.
 *
 * @param basename - File basename including the `.md` extension
 * @returns `true` when the name may join the backbone
 */
export function isContentDocName(basename: string): boolean {
  const stem = stemOf(basename);
  if (stem.length === 0) {
    return false;
  }
  if (inList(README_CLASS_STEMS, stem)) {
    return true;
  }
  if (parseStemNumber(stem) !== null) {
    return true;
  }
  return CONTENT_DOC_PREFIXES.some(
    (kw) =>
      stem === kw ||
      stem.startsWith(kw + '-') ||
      stem.startsWith(kw + '_') ||
      stem.startsWith(kw + '.') ||
      stem.startsWith(kw + ' ')
  );
}

/**
 * Classifies one vault-relative note path for Tier-0 chaining (B1–B5, B7).
 *
 * @param relPath - Vault-relative POSIX path (`01-a/02-b.md`)
 * @param paleeId - Frontmatter `palee_id` value as parsed, when the scan has it.
 * A present-but-invalid value demotes the note to leaf: it is never rewritten
 * (adopted notes keep their frontmatter) and never gates the chain.
 * @returns The role and, for non-backbone notes, the counted skip reason
 *
 * @example
 * ```typescript
 * classifyNoteForChain('LICENSE.md');              // { cls: 'excluded', reason: 'repo-meta' }
 * classifyNoteForChain('translations/01-a.es.md'); // { cls: 'excluded', reason: 'translation' }
 * classifyNoteForChain('01-x/for-teachers.md');    // { cls: 'leaf' }
 * classifyNoteForChain('01-x/02-y.md');            // { cls: 'backbone' }
 * ```
 */
export function classifyNoteForChain(relPath: string, paleeId?: unknown): Tier0Decision {
  const normalized = relPath.replace(/\\/g, '/');
  const segments = normalized.split('/');
  const basename = segments[segments.length - 1] ?? '';
  const stem = stemOf(basename);

  const dirSegments = segments.slice(0, -1).map((s) => s.toLowerCase());
  if (dirSegments.some((s) => TRANSLATION_DIR.test(s))) {
    return { cls: 'excluded', reason: 'translation' };
  }
  if (stem.length === 0) {
    // A non-`.md` basename has no stem to rank, and the contract of this module is
    // "demote to leaf, never chain" — promoting it to the gating backbone would let a
    // file that can never be a lesson gate the lessons around it (#330).
    return { cls: 'leaf' };
  }
  if (inList(REPO_META_STEMS, stem)) {
    return { cls: 'excluded', reason: 'repo-meta' };
  }
  if (isTemplateName(stem) || dirSegments.some(isTemplateName)) {
    return { cls: 'excluded', reason: 'template' };
  }
  // A locale-suffixed repo/doc name is a translation copy of a file that is
  // itself repo-meta, so it is excluded with its siblings; a locale suffix on
  // any other name is only a name-based guess and demotes instead (B2).
  const localeKind = localeSuffixKind(stem);
  if (localeKind === 'generic') {
    return { cls: 'excluded', reason: 'translation' };
  }

  // B7 is checked after the exclusions on purpose: an unsatisfiable id must
  // keep a note off the backbone, but a repo-meta note with such an id is out
  // of scope entirely and must not be adopted either.
  if (paleeId !== undefined && !isValidPaleeId(paleeId)) {
    return { cls: 'leaf', reason: 'invalid-palee-id' };
  }

  if (isPhaseSubtree(normalized)) {
    return { cls: 'leaf', reason: 'phase-subtree' };
  }
  if (localeKind === 'other') {
    return { cls: 'leaf', reason: 'translation' };
  }
  if (isContentDocName(basename)) {
    return { cls: 'backbone' };
  }
  return { cls: 'leaf' };
}

/**
 * Numeric lesson number of a file stem, using the same separator-or-end and
 * 3-digit contract as `auto-chain.ts`'s exported `parseNumericPrefix`. Kept
 * local so this module has no import edge into `auto-chain.ts`; the engine
 * module remains the single public parser for the CLI.
 */
function parseStemNumber(stem: string): number | null {
  const match = /^(\d{1,3})(?:[-_.\s](.*)|$)/.exec(stem.trim());
  if (!match) {
    return null;
  }
  // Group 1 is mandatory in the pattern above; the fallback keeps the type honest.
  const n = parseInt(match[1] ?? '', 10);
  return Number.isSafeInteger(n) ? n : null;
}
