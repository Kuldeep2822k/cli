import type { TopicMetadata } from '../storage';

/**
 * The outcome of resolving one user-supplied topic query against a loaded vault.
 *
 * @remarks Deliberately free of console output and exit codes: each command owns
 * its own wording and JSON shape, and `assess`, `review` and `progress` differ in
 * both. Only the *choice* of topic is shared. Generic over the loaded shape so a
 * metadata-only caller (`progress`, P3-06) resolves `TopicMetadata` while the
 * body-reading callers (`assess`, `review`) keep resolving `LoadedTopic` — the
 * resolution logic never touches a note body either way.
 */
type TopicQueryResolution<T extends TopicMetadata = TopicMetadata> =
  | { kind: 'single'; topic: T }
  | { kind: 'ambiguous'; candidates: T[] }
  | { kind: 'none' };

/**
 * Normalizes a vault-relative note path for the exact-path comparison below.
 *
 * @param value - A `TopicMetadata.path`, or a learner-supplied query
 * @returns The value with `\` folded to `/`, a leading `./` dropped, and on
 * win32 lowercased
 *
 * @remarks
 * `TopicMetadata.path` is already POSIX-separated (`relativeVaultPath` rewrites
 * every separator), so only the query side normally needs folding — a learner on
 * Windows who copies `Path: w\one.md` out of `session` output gets the same topic
 * as one typing `w/one.md`. Case is folded on win32 only, because only there is
 * the lookup itself case-insensitive; on POSIX `W/One.md` is a different file and
 * must not resolve to `w/one.md`.
 */
function normalizeTopicPath(value: string): string {
  const slashed = value.replace(/\\/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

/**
 * Resolves a topic query — a `palee_id`, a title substring, or the exact vault
 * path the CLI itself printed for a topic — to the topic the learner meant.
 *
 * @param loaded - Topics from `loadTopics` or `loadTopicMetadata`, in load order.
 * @param query - The raw user argument.
 * @returns The single match, every candidate when more than one matches and none
 * is exact, or `none` when nothing matches.
 *
 * @example
 * ```typescript
 * const r = resolveTopicQuery(loadTopics(vaultPath), 'T-math');
 * if (r.kind === 'single') console.log(r.topic.title);
 * ```
 */
function resolveTopicQuery<T extends TopicMetadata>(
  loaded: T[],
  query: string
): TopicQueryResolution<T> {
  // An exact id wins outright: `T-math` is the learner naming a topic, and a
  // neighbour called `T-math-2` matching it by substring must not turn a
  // specific request into an ambiguity error that writes nothing — nor, under
  // the first-match-wins resolution `progress` used to do, silently report on
  // the wrong topic.
  const exactId = loaded.filter((t) => t.palee_id === query);
  // INV-27's second rung: an exact title (case-insensitive, because a learner
  // typing a displayed title should not have to match its capitalisation) beats
  // a longer title that merely contains it. Without this rung `Git` and
  // `Git Rebase` resolved to an ambiguity error even though one title is exact.
  const exactTitle = loaded.filter((t) => t.title.toLowerCase() === query.toLowerCase());
  const candidates =
    exactId.length > 0
      ? exactId
      : exactTitle.length > 0
        ? exactTitle
        : loaded.filter(
            (t) =>
              t.palee_id.toLowerCase().includes(query.toLowerCase()) ||
              t.title.toLowerCase().includes(query.toLowerCase())
          );

  if (candidates.length > 1) return { kind: 'ambiguous', candidates };
  // `noUncheckedIndexedAccess` types `candidates[0]` as possibly-undefined; the
  // length guard keeps this equivalent for every reachable state.
  const single = candidates.length === 1 ? candidates[0] : undefined;
  if (single !== undefined) return { kind: 'single', topic: single };

  // #313: `next`, `plan` and `adopt` print a topic's vault path, so the learner has
  // been handed an identifier the tool then refused. This stays the last resort:
  // an existing id, exact title or substring match is never shadowed by a path
  // reading, so adding it cannot move an existing resolution. An exact path is
  // unique by construction (`walkVault` visits a physical note once).
  // #442 deliberately did NOT widen this to a loose basename or an extension-less
  // path: `#313` requires `one.md`/`w/one` to stay refused for a note at `w/one.md`.
  const wanted = normalizeTopicPath(query);
  const byPath = loaded.filter((t) => normalizeTopicPath(t.path) === wanted);
  if (byPath.length === 0) return { kind: 'none' };
  if (byPath.length > 1) return { kind: 'ambiguous', candidates: byPath };
  const found = byPath[0];
  if (found === undefined) return { kind: 'none' };
  return { kind: 'single', topic: found };
}

export { resolveTopicQuery };
export type { TopicQueryResolution };
