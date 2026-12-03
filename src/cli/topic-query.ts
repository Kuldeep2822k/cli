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
 * Reads a `--topic` value as the query the learner meant, or `undefined` when
 * they named nothing.
 *
 * @param value - The parsed `--topic` value: `undefined` when the flag was not
 * passed, and possibly `''` or whitespace when a shell expansion produced
 * nothing
 * @returns The trimmed query, or `undefined` when there is nothing to resolve
 *
 * @remarks
 * #548 A20: an empty `--topic ""` meant three different things. `progress`
 * treated it as the flag being absent, `session` guarded it explicitly, and
 * `review`/`assess` passed it straight to {@link resolveTopicQuery}, where
 * `includes('')` matches every topic — an ambiguity error on a multi-topic
 * vault and, on a single-topic vault, a review recorded against a topic the
 * learner never named. One rule now: an empty or whitespace-only value names
 * nothing. A command whose `--topic` is optional treats it as absent; a command
 * that requires a query refuses with exit `2` before it reads the vault.
 *
 * @example
 * ```typescript
 * const query = normalizeTopicOption(options.topic);
 * const resolution = query === undefined ? null : resolveTopicQuery(loaded, query);
 * ```
 */
function normalizeTopicOption(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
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
  const exact = loaded.filter((t) => t.palee_id === query);
  const candidates =
    exact.length > 0
      ? exact
      : loaded.filter(
          (t) =>
            t.palee_id.includes(query) ||
            t.title.toLowerCase().includes(query.toLowerCase())
        );

  if (candidates.length > 1) return { kind: 'ambiguous', candidates };
  // `noUncheckedIndexedAccess` types `candidates[0]` as possibly-undefined; the
  // length guard keeps this equivalent for every reachable state.
  const single = candidates.length === 1 ? candidates[0] : undefined;
  if (single !== undefined) return { kind: 'single', topic: single };

  // #313: `next`, `plan` and `adopt` print a topic's vault path, so the learner has
  // been handed an identifier the tool then refused. Only reached when no id or
  // title matched anything at all — an existing id/title match is never shadowed by
  // a path reading, and an exact path is unique by construction (`walkVault` visits a
  // physical note once), so this can only name the one note that is there.
  // #442 deliberately did NOT widen this to a loose basename or an extension-less
  // path: `#313` requires `one.md`/`w/one` to stay refused for a note at `w/one.md`
  // (a bare fragment turns every lookup into a candidate hunt, and a shared stem is
  // ambiguous). The CLI prints the full path, so `01-python-basics.md` already resolves.
  const wanted = normalizeTopicPath(query);
  const byPath = loaded.filter((t) => normalizeTopicPath(t.path) === wanted);
  if (byPath.length === 0) return { kind: 'none' };
  if (byPath.length > 1) return { kind: 'ambiguous', candidates: byPath };
  const found = byPath[0];
  if (found === undefined) {
    // Unreachable: the empty and multi-match cases return above.
    return { kind: 'none' };
  }
  return { kind: 'single', topic: found };
}

export { normalizeTopicOption, resolveTopicQuery };
export type { TopicQueryResolution };
