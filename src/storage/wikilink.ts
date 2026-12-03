/**
 * Wikilink Resolution — Obsidian `[[...]]` Target Lookup (Issue #73)
 *
 * @remarks
 * Resolves wikilink targets parsed by `src/engine/auto-chain.ts` against the
 * vault. Used by the wikilink roadmap format (`palee roadmap --from
 * roadmap.md` with `## Track` sections of `[[...]]` bullet lists).
 *
 * Resolution is fail-closed: an ambiguous link (several notes share the
 * basename) throws {@link AmbiguousWikilinkError} listing every candidate,
 * and an unresolvable link throws {@link UnresolvedWikilinkError} — the CLI
 * converts both to exit code 3 and writes nothing. A link that escapes the
 * vault, or that names a path the rest of the CLI cannot see (non-Markdown,
 * `.trash`/other dot-namespaces, `node_modules`), is rejected with
 * {@link UnresolvedWikilinkError} rather than skipped: it never falls through
 * to a lookalike note. Anchors (`#heading`, `#^block`) and `.md` suffixes are
 * stripped before resolution; matching folds case and normalizes Unicode to NFC,
 * with an exact-case tiebreak.
 */

import fs from 'fs';
import path from 'path';
import { walkVault, relativeVaultPath, isResolvableNotePath, stemOfNote, foldNoteKey } from './vault-walker';
import { generateTopicId } from '../engine/topic-id';
import type { ParsedWikilink } from '../engine/auto-chain';
import type { WikilinkRoadmapSection } from './roadmap-parser';
import { loadTopics } from './loader';
import { parseFrontmatter } from './frontmatter';
import { resolveNoteTitle } from './note-title';
import { noteExceedsReadCap, oversizedNoteDiagnostic } from './source-cap';
import type { RoadmapFile, RoadmapTopic } from '../types';

/**
 * A section is declared once, in `src/storage/roadmap-parser.ts` — the module
 * that produces it. Re-exported here so a caller that resolves a roadmap needs
 * no second import; `./roadmap-parser` remains the only declaration.
 */
export type { WikilinkRoadmapSection };

/** Thrown when a wikilink matches more than one vault note. */
export class AmbiguousWikilinkError extends Error {
  /** The link target as written (anchor/`.md` already stripped) */
  readonly link: string;
  /** Vault-relative paths of every candidate, sorted */
  readonly candidates: string[];

  /**
   * @param link - The link target as written (anchor/`.md` already stripped)
   * @param candidates - Vault-relative paths of every matching note, sorted
   */
  constructor(link: string, candidates: string[]) {
    super(
      `Ambiguous wikilink [[${link}]]: matches ${candidates.length} notes: ${candidates.join(', ')}`
    );
    this.name = 'AmbiguousWikilinkError';
    this.link = link;
    this.candidates = [...candidates];
  }
}

/** Thrown when a wikilink matches no vault note. */
export class UnresolvedWikilinkError extends Error {
  /** The link target as written (anchor/`.md` already stripped) */
  readonly link: string;

  /**
   * @param link - The link target as written (anchor/`.md` already stripped)
   * @param reason - Why the link did not resolve, appended to the message.
   * Defaults to the ordinary miss so every caller that passes only `link`
   * keeps exactly the message it has always produced.
   */
  constructor(link: string, reason: string = 'no matching note in the vault') {
    super(`Unresolved wikilink [[${link}]]: ${reason}`);
    this.name = 'UnresolvedWikilinkError';
    this.link = link;
  }
}

/** A wikilink resolved to a concrete vault note. */
export interface ResolvedWikilink {
  /** Canonical absolute path of the note */
  absolutePath: string;
  /** POSIX path relative to the vault root */
  relativePath: string;
}

/**
 * Builds a case- and Unicode-folded basename index of every Markdown note in the vault.
 *
 * @param vaultPath - Absolute path to the vault root
 * @returns Map from folded basename (without `.md`) to absolute paths
 */
export function buildVaultNoteIndex(vaultPath: string): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const absolutePath of walkVault(vaultPath)) {
    const key = foldNoteKey(path.basename(absolutePath));
    const list = index.get(key);
    if (list) {
      list.push(absolutePath);
    } else {
      index.set(key, [absolutePath]);
    }
  }
  return index;
}

/**
 * Whether an absolute path stays inside the vault root, after both are
 * canonicalized. The single containment guard for the code paths that resolve a
 * path against the vault: wikilink resolution and `palee roadmap`'s topic-path
 * validation (#73), and — via `src/storage/containment.ts` — the `atomicWrite`
 * destination check and the lock tree (#264).
 *
 * @param resolvedVault - Canonical absolute vault root (`fs.realpathSync`ed)
 * @param absolutePath - Canonical absolute candidate path
 * @returns `false` when the relative hop leaves the root through `..` or lands
 * on another drive/root
 */
export function isWithinVault(resolvedVault: string, absolutePath: string): boolean {
  const rel = path.relative(resolvedVault, absolutePath);
  return (
    !path.isAbsolute(rel) &&
    rel !== '..' &&
    !rel.startsWith('..' + path.sep) &&
    !rel.split(path.sep).includes('..')
  );
}

/**
 * Basename of a wikilink target, split on `/` only.
 *
 * Deliberately not `path.basename`: on Windows that also splits on `\`, so a
 * target like `[[notes\01-a]]` would stop failing closed and start matching the
 * vault note named `01-a` — a different note from the one the user wrote.
 */
function targetBaseName(target: string): string {
  const idx = target.lastIndexOf('/');
  return idx >= 0 ? target.slice(idx + 1) : target;
}

/**
 * Re-spells a resolved note path with the exact spelling `walkVault` reported.
 *
 * @param canonical - Absolute path from `fs.realpathSync` on the written target
 * @param index - Note index from {@link buildVaultNoteIndex}, i.e. walkVault output
 * @returns The walker's spelling when the note appears in it exactly once,
 * otherwise `canonical` unchanged
 *
 * @remarks
 * Needed because `fs.realpathSync` performs **no case conversion** on a
 * case-insensitive volume, so `[[Notes/mynote]]` against a stored
 * `Notes/MyNote.md` yields the user's spelling while `loadTopics` and
 * {@link buildVaultNoteIndex} key everything by the disk spelling. Callers
 * compare those strings as identity, so the divergence re-mints a `palee_id`
 * for an already-adopted note (overwriting the existing one) and lets the same
 * note enter a chain twice under two spellings.
 *
 * The walker's own index is the cheapest single source of that spelling: no
 * extra filesystem call, and it is by construction the same `realpathSync`ed
 * root the walk started from — which `fs.realpathSync.native` is not guaranteed
 * to be. Case twins (`Case.md` beside `case.md`, which a case-sensitive volume
 * allows) fold to one key, and there nothing is guessed.
 *
 * The comparison folds the way {@link foldNoteKey} folds, not case alone. On a
 * normalization-insensitive volume the stored `cafe\u0301.md` opens for a
 * composed `caf\u00e9` link and `realpathSync` echoes the composed spelling
 * back, so the walker's entry and the resolved path differ by normalization
 * rather than casing: a case-only compare finds no match there and returns the
 * typed spelling, which is the divergence this function exists to remove.
 */
function withWalkedCasing(canonical: string, index: Map<string, string[]>): string {
  const listed = index.get(foldNoteKey(path.basename(canonical)));
  if (!listed) {
    return canonical;
  }
  const folded = foldNoteKey(canonical);
  const matches = listed.filter((p) => foldNoteKey(p) === folded);
  // `length === 1` was checked, so a match exists; the fallback keeps the type
  // honest rather than asserting it, and `canonical` is this function's own
  // "no better casing" answer.
  return matches.length === 1 ? (matches[0] ?? canonical) : canonical;
}

declare const CanonicalVaultRootBrand: unique symbol;

/**
 * A branded string representing a canonical vault root path verified by
 * `fs.realpathSync`. Using this type ensures callers cannot pass unvalidated
 * paths into resolution containment checks.
 */
export type CanonicalVaultRoot = string & { readonly [CanonicalVaultRootBrand]: typeof CanonicalVaultRootBrand };

/**
 * Produces a {@link CanonicalVaultRoot} token by canonicalizing the vault path
 * via `fs.realpathSync`. Passing this pre-computed root to {@link resolveWikilinkTarget}
 * avoids repeated `realpathSync` syscalls when resolving many links.
 */
export function canonicalizeVaultRoot(vaultPath: string): CanonicalVaultRoot {
  return fs.realpathSync(vaultPath) as CanonicalVaultRoot;
}

/**
 * Whether a regular file sits at `absolute` — the resolver's "is this target a
 * note file?" question, asked in one syscall.
 *
 * @param absolute - Absolute path to probe, already contained by the vault
 * @param target - The link target as written, carried into the refusal
 * @returns `true` only when `absolute` is an existing regular file
 * @throws {UnresolvedWikilinkError} When the probe fails for any reason other
 * than absence; the refusal says the target could not be inspected, because
 * claiming it does not exist would be false
 *
 * @remarks
 * This replaces the two `existsSync(p) && statSync(p).isFile()` sites, which
 * were two syscalls with a window between them: a note deleted in that window
 * made `statSync` throw a raw `ENOENT` out of the resolver instead of the
 * {@link UnresolvedWikilinkError} every caller handles (#548 A26).
 *
 * Absence is an answer: `false`, so the target keeps falling through the
 * resolution order exactly as it did when the file was never there. Every other
 * failure is a refusal, not a fall-through — an entry this resolver cannot
 * inspect must never be treated as a usable note, because falling through would
 * hand the target to the basename lookup and resolve a note the user never
 * named.
 */
function isRegularFile(absolute: string, target: string): boolean {
  try {
    return fs.statSync(absolute).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return false;
    }
    throw new UnresolvedWikilinkError(target, 'the target could not be inspected');
  }
}

/**
 * Resolves one parsed wikilink to a vault note.
 *
 * @param vaultPath - Absolute path to the vault root
 * @param link - Parsed wikilink (anchor/`.md` already stripped)
 * @param index - Note index from {@link buildVaultNoteIndex}
 * @param resolvedVaultPath - Canonical vault root (`fs.realpathSync`ed). When
 * omitted, the vault root is canonicalized here; callers resolving many links
 * ({@link resolveWikilinkRoadmap}) pass it pre-computed so the canonicalization
 * happens once per roadmap. When present it MUST be a {@link CanonicalVaultRoot}
 * produced by {@link canonicalizeVaultRoot} — never `fs.realpathSync.native` and
 * never `path.resolve` — because the containment checks key on that canonical
 * form; a mismatched value would silently widen or narrow the vault boundary.
 * @returns Canonical absolute path and vault-relative POSIX path
 * @throws {@link AmbiguousWikilinkError} when several notes match
 * @throws {@link UnresolvedWikilinkError} when no note matches
 *
 * @remarks
 * Targets containing a backslash are rejected outright: Wikilink targets are
 * `/`-separated only, and rejecting keeps behaviour identical across platforms
 * (Windows `path.resolve` would otherwise treat `\` as a separator).
 * Resolution order: (1) exact vault-relative path match — the `.md` suffix is
 * added when absent, and the target must stay inside the vault *and* name a
 * visible Markdown note. Both checks run before any filesystem access, so an
 * unsafe target fails closed here whether or not the file exists, and can never
 * reach step 2; a target whose exact candidate is not a usable note file also
 * fails closed before step 2 — when it names an existing non-Markdown file, a
 * directory, a dangling symlink, a path with a regular-file component, or a
 * symlinked ancestor that leaves the vault. The basename fallback must never
 * rescue a target the exact match rejected; (2) unique basename match,
 * case-insensitive, with an exact-case hit winning ties. Both branches return
 * the path in the casing {@link walkVault} reported, because callers key
 * already-adopted notes and duplicate-target detection by that string.
 */
export function resolveWikilinkTarget(
  vaultPath: string,
  link: ParsedWikilink,
  index: Map<string, string[]>,
  resolvedVaultPath?: CanonicalVaultRoot
): ResolvedWikilink {
  // Hoisted by resolveWikilinkRoadmap for bulk resolution; direct callers get
  // the same value computed here. realpathSync is deterministic per input, so
  // hoisting changes no behaviour.
  const resolvedVault = resolvedVaultPath ?? canonicalizeVaultRoot(vaultPath);
  const target = link.target;

  // Wikilink targets are `/`-separated only (see {@link targetBaseName}). An
  // explicit reject is required, not just an absent feature: on Windows
  // `path.resolve` treats `\` as a separator, so `[[MODULES\01-a]]` would
  // otherwise resolve the exact note on Windows and throw on POSIX.
  if (target.includes('\\')) {
    throw new UnresolvedWikilinkError(target);
  }

  // 1. Exact vault-relative path match.
  //
  // Only the `.md` form is a candidate — the bare target is deliberately NOT
  // one. Whatever this function returns is read as UTF-8 and has YAML
  // frontmatter written back into it by the roadmap importer, so matching a
  // non-Markdown file (`![[assets/diagram.png]]` resolves to a PNG) destroys
  // that file irrecoverably. Hidden invariant: a wikilink may only ever touch
  // a visible Markdown note.
  // A single candidate, never a list: the target as written when it already
  // ends in `.md`, the target plus `.md` otherwise.
  const candidate = target.toLowerCase().endsWith('.md') ? target : `${target}.md`;
  const absoluteCandidate = path.resolve(resolvedVault, candidate);

  // Both guards run *before* any filesystem access, and the ordering is
  // load-bearing. If they ran only on a candidate that exists, an unsafe target
  // that happens to be missing (`[[../missing/note]]`) would fall through to
  // the basename lookup below and resolve an unrelated in-vault `note.md` — a
  // note the user never named, whose frontmatter the importer then rewrites.
  if (!isWithinVault(resolvedVault, absoluteCandidate)) {
    // Fail closed. Falling through to the basename lookup would silently
    // rewrite a *different* note — one the user never named — just because
    // it shares a basename with the escaping path.
    throw new UnresolvedWikilinkError(target);
  }
  const lexicalRelative = path
    .relative(resolvedVault, absoluteCandidate)
    .split(path.sep)
    .join('/');
  if (!isResolvableNotePath(lexicalRelative)) {
    // Dot-namespaces (`.trash/…`), `node_modules` and non-Markdown files are
    // invisible everywhere else in the CLI; a link must not resurrect them.
    throw new UnresolvedWikilinkError(target);
  }

  if (isRegularFile(absoluteCandidate, target)) {
    const canonical = withWalkedCasing(fs.realpathSync(absoluteCandidate), index);
    // Re-checked on the canonical path: a symlink can point back out of the
    // vault, or into an invisible namespace, even when its lexical form is clean.
    if (!isWithinVault(resolvedVault, canonical)) {
      throw new UnresolvedWikilinkError(target);
    }
    const relativePath = relativeVaultPath(vaultPath, canonical);
    if (!isResolvableNotePath(relativePath)) {
      throw new UnresolvedWikilinkError(target);
    }
    return { absolutePath: canonical, relativePath };
  }

  // 1b. Fail closed before the basename fallback. These guards fire when the
  // exact candidate is not a usable note file; without them step 2 resolves an
  // unrelated in-vault note the user never named — the same hijack class the
  // guards above close for escaping and invisible paths.
  const bareAbsolute = path.resolve(resolvedVault, target);
  if (isRegularFile(bareAbsolute, target)) {
    // The target as written names a real file that is not a Markdown note
    // (`[[assets/diagram.png]]`). A basename namesake such as
    // `other/diagram.png.md` is a different file; resolving it would rewrite
    // the wrong note's frontmatter.
    throw new UnresolvedWikilinkError(target);
  }
  // Deepest existing path component, validated with `lstatSync` rather than
  // `existsSync`: a component can exist and still be unusable, and reading it
  // as merely "missing" would hand the target to the basename lookup. Rejected
  // here — the candidate itself is a directory or other non-note entry, a
  // component is a regular file (ENOTDIR below it), or a symlink dangles or
  // leaves the vault. A `realpathSync` failure is deliberately NOT treated as a
  // missing ancestor, or a dangling symlink would slip through to the fallback.
  let ancestor = absoluteCandidate;
  while (ancestor !== resolvedVault && ancestor !== path.dirname(ancestor)) {
    let entry: fs.Stats;
    try {
      entry = fs.lstatSync(ancestor);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        // Unreadable component (permissions and the like): fail closed.
        throw new UnresolvedWikilinkError(target);
      }
      ancestor = path.dirname(ancestor);
      continue;
    }
    if (entry.isSymbolicLink()) {
      let canonical: string;
      try {
        canonical = fs.realpathSync(ancestor);
      } catch {
        throw new UnresolvedWikilinkError(target);
      }
      // A symlink at the candidate is never a note — the exact-match branch
      // above already returned when one resolved to a note — and a symlinked
      // ancestor must stay inside the vault (`vault/link -> outside` with
      // `[[link/note]]` missing inside it must not resolve the in-vault
      // `note.md`).
      if (ancestor === absoluteCandidate || !isWithinVault(resolvedVault, canonical)) {
        throw new UnresolvedWikilinkError(target);
      }
    } else if (ancestor === absoluteCandidate || !entry.isDirectory()) {
      throw new UnresolvedWikilinkError(target);
    }
    break;
  }
  // The found ancestor is already the canonical vault root when the walk
  // reached it: realpathSync would be the identity there, so skip the syscall
  // (#373 — this runs once per link on basename-only targets).
  if (ancestor !== resolvedVault && !isWithinVault(resolvedVault, fs.realpathSync(ancestor))) {
    throw new UnresolvedWikilinkError(target);
  }

  // 2. Basename match (case- and Unicode-folded); an exact-case hit wins ties
  const key = foldNoteKey(targetBaseName(target));
  const hits = index.get(key) ?? [];
  if (hits.length === 1) {
    // `length === 1` was checked, so a hit exists; the guard keeps the type
    // honest rather than asserting it, and an absent hit is unresolvable.
    const hit = hits[0];
    if (hit === undefined) throw new UnresolvedWikilinkError(target);
    return { absolutePath: hit, relativePath: relativeVaultPath(vaultPath, hit) };
  }
  if (hits.length > 1) {
    const wanted = stemOfNote(targetBaseName(target)).normalize('NFC');
    const exactCase = hits.filter((h) => stemOfNote(path.basename(h)).normalize('NFC') === wanted);
    if (exactCase.length === 1) {
      // `length === 1` was checked, so a hit exists; the guard keeps the type
      // honest rather than asserting it, and an absent hit is unresolvable.
      const winner = exactCase[0];
      if (winner === undefined) throw new UnresolvedWikilinkError(target);
      return {
        absolutePath: winner,
        relativePath: relativeVaultPath(vaultPath, winner),
      };
    }
    const candidates = hits.map((h) => relativeVaultPath(vaultPath, h)).sort();
    throw new AmbiguousWikilinkError(target, candidates);
  }

  // 3. No match
  throw new UnresolvedWikilinkError(target);
}

/**
 * Resolves wikilink roadmap sections into a {@link RoadmapFile} with chained
 * `depends_on`.
 *
 * @param vaultPath - Absolute path to the vault root
 * @param sections - Ordered wikilink sections from the roadmap parser
 * @returns Roadmap topics with minted-or-reused IDs and chained dependencies
 * @throws {@link AmbiguousWikilinkError} / {@link UnresolvedWikilinkError}
 * @throws `Error` when the same note appears twice (it would depend on itself)
 *
 * @remarks
 * Each section becomes one chain: topic N's `depends_on` is `[topic N−1's
 * id]` (the section head gets an explicit `[]`, which replaces any
 * hand-written deps per the #139 "populated replaces" rule). An already
 * adopted note keeps its `palee_id` and title; an unadopted note gets a
 * minted ID and a title resolved from its content. `order` is assigned
 * sequentially for stable display; the chain is final at resolution time and
 * `roadmap --auto-chain` does not re-chain wikilink output (INV-47).
 */
export function resolveWikilinkRoadmap(
  vaultPath: string,
  sections: WikilinkRoadmapSection[]
): RoadmapFile {
  const index = buildVaultNoteIndex(vaultPath);
  // Canonicalize once: resolveWikilinkTarget would otherwise realpathSync the
  // vault root for every link in every section (#373).
  const resolvedVault = canonicalizeVaultRoot(vaultPath);
  const existingByPath = new Map<string, { id: string; title: string }>();
  for (const topic of loadTopics(vaultPath)) {
    existingByPath.set(topic.filePath, { id: topic.id, title: topic.title });
  }

  const topics: RoadmapTopic[] = [];
  const seenPaths = new Set<string>();
  let order = 0;

  for (const section of sections) {
    let previousId: string | null = null;
    for (const link of section.links) {
      const resolved = resolveWikilinkTarget(vaultPath, link, index, resolvedVault);
      if (seenPaths.has(resolved.absolutePath)) {
        throw new Error(
          `Duplicate wikilink target in roadmap: [[${link.target}]] resolves to ${resolved.relativePath} more than once`
        );
      }
      seenPaths.add(resolved.absolutePath);

      const existing = existingByPath.get(resolved.absolutePath);
      let id: string;
      let title: string;
      if (existing) {
        id = existing.id;
        title = existing.title;
      } else {
        let content: string;
        try {
          // #565 P1-10: the roadmap write path caps every note it reads; this pre-read is
          // the one it would reach first, so a link to an over-cap document must not be
          // loaded whole. The existing wrapper below already turns any refusal here into
          // the same `Cannot read roadmap target` error the command surfaces.
          const { size } = fs.statSync(resolved.absolutePath);
          if (noteExceedsReadCap(size)) {
            throw new Error(oversizedNoteDiagnostic(size));
          }
          content = fs.readFileSync(resolved.absolutePath, 'utf8');
        } catch (err: unknown) {
          const e = err as Error;
          throw new Error(`Cannot read roadmap target ${resolved.relativePath}: ${e.message}`, {
            cause: err,
          });
        }
        const { frontmatter, error: frontmatterError } = parseFrontmatter(content);
        // An adopted note is missing from `existingByPath` whenever `loadTopics`
        // could not use its `palee_id` — a numeric id (B7), or a path the walker
        // spells differently. The identity is still on disk, so the read path
        // here has to honour it: minting a fresh id over the note rewrote its
        // name and orphaned every edge that used the old one. A block that will
        // not parse is refused rather than guessed at, keeping INV-48 fail-closed.
        if (frontmatterError !== undefined) {
          throw new Error(
            `Roadmap target ${resolved.relativePath} has malformed frontmatter (${frontmatterError}); ` +
              'its topic ID cannot be read. Repair the note before linking to it.'
          );
        }
        const declaredId = frontmatter?.palee_id;
        // A blank *string* declares nothing, so minting is correct. An empty list
        // or map is a declared value that happens to be unusable: `String([])` is
        // the empty string, and folding it into the mint branch would hand the
        // same silent rename the rest of this block exists to refuse.
        if (
          declaredId === undefined
          || declaredId === null
          || (typeof declaredId === 'string' && declaredId.trim() === '')
        ) {
          id = generateTopicId();
        } else if (typeof declaredId === 'string') {
          id = declaredId.trim();
        } else {
          throw new Error(
            `Roadmap target ${resolved.relativePath} declares a palee_id that is not a usable topic ID ` +
              `(${JSON.stringify(declaredId)}); correct the note before linking to it. ` +
              'A new ID would orphan every edge that names the current one.'
          );
        }
        title = resolveNoteTitle(content, resolved.absolutePath);
      }

      topics.push({
        id,
        title,
        path: resolved.relativePath,
        depends_on: previousId ? [previousId] : [],
        chained: true,
        order: order++,
      });
      previousId = id;
    }
  }

  return { topics };
}
