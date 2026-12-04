import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  buildVaultNoteIndex,
  resolveWikilinkTarget,
  resolveWikilinkRoadmap,
  canonicalizeVaultRoot,
  isWithinVault,
  AmbiguousWikilinkError,
  UnresolvedWikilinkError,
  type WikilinkRoadmapSection,
  type CanonicalVaultRoot,
} from '../src/storage/wikilink';
import { parseWikilink, extractWikilinks } from '../src/engine/auto-chain';
import { relativeVaultPath, foldNoteKey } from '../src/storage/vault-walker';

/** Parses a wikilink string, asserting it is well-formed, and returns it. */
function link(text: string) {
  const parsed = parseWikilink(text);
  assert.ok(parsed, `expected a valid wikilink: ${text}`);
  return parsed;
}

describe('Wikilink Resolution (Issue #73, INV-48)', () => {
  let vaultPath: string;
  let outsidePath: string;

  /**
   * Builds a `..`-escaping wikilink target for `<name>` in {@link outsidePath}
   * — a file that really exists outside the vault. The path is relative to the
   * vault root and POSIX-separated (how `resolveWikilinkTarget` interprets a
   * target), derived from realpaths so the fixture holds on symlinked temp
   * roots (macOS `/var` vs `/private/var`) as well as on Windows.
   */
  function escapingTarget(name: string): string {
    const fromVault = path
      .relative(fs.realpathSync(vaultPath), fs.realpathSync(outsidePath))
      .split(path.sep)
      .join('/');
    return `${fromVault}/${name}`;
  }

  before(() => {
    vaultPath = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-wikilink-'));
    fs.mkdirSync(path.join(vaultPath, 'MODULES', '01-foundations'), { recursive: true });
    fs.mkdirSync(path.join(vaultPath, 'MODULES', '02-linux'), { recursive: true });
    fs.writeFileSync(
      path.join(vaultPath, 'MODULES', '01-foundations', '01-systems.md'),
      '---\ntitle: Systems Thinking\n---\n# Systems Thinking\n'
    );
    fs.writeFileSync(
      path.join(vaultPath, 'MODULES', '02-linux', '01-processes.md'),
      '# Linux Processes\n'
    );
    // Two notes sharing a basename -> ambiguity fixture
    fs.writeFileSync(path.join(vaultPath, 'MODULES', '01-foundations', 'dup.md'), '# Dup A\n');
    fs.writeFileSync(path.join(vaultPath, 'MODULES', '02-linux', 'dup.md'), '# Dup B\n');
    // Exact-case tiebreak fixture: same lowercase basename, different case
    fs.writeFileSync(path.join(vaultPath, 'Case.md'), '# Case upper\n');
    fs.writeFileSync(path.join(vaultPath, 'MODULES', 'case.md'), '# case lower\n');
    // Non-Markdown asset: real bytes on disk, must never be a resolution target
    fs.mkdirSync(path.join(vaultPath, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(vaultPath, 'assets', 'diagram.png'), 'PNGDATA');
    // Dot-namespace note: invisible everywhere else in the CLI
    fs.mkdirSync(path.join(vaultPath, '.trash'), { recursive: true });
    fs.writeFileSync(path.join(vaultPath, '.trash', 'deleted-note.md'), '# Deleted\n');
    // A real file *outside* the vault sharing a basename with an in-vault note,
    // so a failed escape check is observable as a hijack to the wrong file.
    // Lives in a sibling temp dir (not `vaultPath/..`, which is the OS temp
    // dir) so the `after()` hook removes it too.
    outsidePath = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-wikilink-outside-'));
    fs.writeFileSync(path.join(outsidePath, 'outside-note.md'), '# Outside\n');
    fs.writeFileSync(path.join(vaultPath, 'outside-note.md'), '# In-vault namesake\n');
    // A note whose basename collides with the *unsafe* targets below, so a
    // missing guard is observable as a hijack onto this specific file.
    fs.writeFileSync(path.join(vaultPath, 'MODULES', 'note.md'), '# In-vault note\n');
  });

  after(() => {
    fs.rmSync(vaultPath, { recursive: true, force: true });
    fs.rmSync(outsidePath, { recursive: true, force: true });
  });

  describe('buildVaultNoteIndex', () => {
    it('indexes every note by lowercased basename', () => {
      const index = buildVaultNoteIndex(vaultPath);
      assert.ok((index.get('01-systems') ?? []).length === 1);
      assert.ok((index.get('dup') ?? []).length === 2);
      assert.strictEqual(index.get('missing'), undefined);
    });
  });

  describe('resolveWikilinkTarget', () => {
    it('holds identity isWithinVault for the canonical vault root', () => {
      const canonical = fs.realpathSync(vaultPath);
      assert.ok(isWithinVault(canonical, canonical));
    });

    it('resolves an exact vault-relative path with or without .md', () => {
      const index = buildVaultNoteIndex(vaultPath);
      const withExt = resolveWikilinkTarget(
        vaultPath,
        link('[[MODULES/01-foundations/01-systems.md]]'),
        index
      );
      assert.strictEqual(withExt.relativePath, 'MODULES/01-foundations/01-systems.md');

      const withoutExt = resolveWikilinkTarget(
        vaultPath,
        link('[[MODULES/02-linux/01-processes]]'),
        index
      );
      assert.strictEqual(withoutExt.relativePath, 'MODULES/02-linux/01-processes.md');
    });

    it('resolves a unique basename case-insensitively', () => {
      const index = buildVaultNoteIndex(vaultPath);
      const resolved = resolveWikilinkTarget(vaultPath, link('[[01-PROCESSES]]'), index);
      assert.strictEqual(resolved.relativePath, 'MODULES/02-linux/01-processes.md');
    });

    it('prefers an exact-case match when several notes share a lowercase basename', () => {
      const index = buildVaultNoteIndex(vaultPath);
      const resolved = resolveWikilinkTarget(vaultPath, link('[[Case]]'), index);
      assert.strictEqual(resolved.relativePath, 'Case.md');
    });

    it('throws AmbiguousWikilinkError listing every candidate', () => {
      const index = buildVaultNoteIndex(vaultPath);
      assert.throws(
        () => resolveWikilinkTarget(vaultPath, link('[[dup]]'), index),
        (err: unknown) => {
          assert.ok(err instanceof AmbiguousWikilinkError);
          assert.deepStrictEqual(err.candidates, [
            'MODULES/01-foundations/dup.md',
            'MODULES/02-linux/dup.md',
          ]);
          return true;
        }
      );
    });

    it('throws UnresolvedWikilinkError for unknown targets', () => {
      const index = buildVaultNoteIndex(vaultPath);
      assert.throws(
        () => resolveWikilinkTarget(vaultPath, link('[[no-such-note]]'), index),
        (err: unknown) => {
          assert.ok(err instanceof UnresolvedWikilinkError);
          assert.strictEqual((err as UnresolvedWikilinkError).link, 'no-such-note');
          // A plain miss keeps the original wording — the target really has no
          // matching note — and must not claim the target was uninspectable.
          assert.match((err as UnresolvedWikilinkError).message, /no matching note in the vault/);
          assert.doesNotMatch((err as UnresolvedWikilinkError).message, /could not be inspected/);
          return true;
        }
      );
    });

    it('rejects vault-escape targets', () => {
      const index = buildVaultNoteIndex(vaultPath);
      // The fixture is real: the target exists *outside* the vault, so this
      // link genuinely reaches the containment check instead of merely
      // missing on `existsSync` (which is what made the original version of
      // this test pass vacuously).
      const escaping = escapingTarget('outside-note');
      assert.ok(fs.existsSync(path.join(outsidePath, 'outside-note.md')));
      assert.ok(escaping.startsWith('../'), 'target must escape the vault root');
      assert.throws(
        () => resolveWikilinkTarget(vaultPath, link(`[[${escaping}]]`), index),
        (err: unknown) => {
          assert.ok(err instanceof UnresolvedWikilinkError);
          assert.strictEqual((err as UnresolvedWikilinkError).link, escaping);
          return true;
        }
      );
      // The bare `..` form (nothing of that name exists at all) still rejects.
      assert.throws(
        () => resolveWikilinkTarget(vaultPath, link('[[../outside]]'), index),
        (err: unknown) => err instanceof UnresolvedWikilinkError
      );
    });

    it('rejects a non-markdown target that exists on disk', () => {
      const index = buildVaultNoteIndex(vaultPath);
      assert.throws(
        () => resolveWikilinkTarget(vaultPath, link('[[assets/diagram.png]]'), index),
        (err: unknown) => {
          assert.ok(err instanceof UnresolvedWikilinkError);
          assert.strictEqual((err as UnresolvedWikilinkError).link, 'assets/diagram.png');
          return true;
        }
      );
    });

    it('rejects an embedded asset (`![[...]]`) extracted from a note body', () => {
      const index = buildVaultNoteIndex(vaultPath);
      const [embedded] = extractWikilinks('- ![[assets/diagram.png]]');
      assert.ok(embedded, 'the embed is parsed as a wikilink');
      assert.strictEqual(embedded.target, 'assets/diagram.png');
      assert.throws(
        () => resolveWikilinkTarget(vaultPath, embedded, index),
        (err: unknown) => err instanceof UnresolvedWikilinkError
      );
    });

    it('rejects a dot-namespace target (.trash/...)', () => {
      const index = buildVaultNoteIndex(vaultPath);
      assert.throws(
        () => resolveWikilinkTarget(vaultPath, link('[[.trash/deleted-note]]'), index),
        (err: unknown) => {
          assert.ok(err instanceof UnresolvedWikilinkError);
          assert.strictEqual((err as UnresolvedWikilinkError).link, '.trash/deleted-note');
          return true;
        }
      );
    });

    it('rejects backslash-separated targets on every platform', () => {
      const index = buildVaultNoteIndex(vaultPath);
      // Wikilink targets are `/`-separated only (see `targetBaseName`). On
      // Windows `path.resolve` treats `\` as a separator, so without an
      // explicit reject this exact-path form resolves the note on Windows and
      // throws on POSIX. The backslash spelling of a note that really exists is
      // what makes this test non-vacuous: it must NOT resolve anywhere.
      const target = 'MODULES\\01-foundations\\01-systems';
      assert.ok(
        fs.existsSync(path.join(vaultPath, 'MODULES', '01-foundations', '01-systems.md')),
        'the slash-separated namesake exists on disk'
      );
      assert.throws(
        () => resolveWikilinkTarget(vaultPath, link(`[[${target}]]`), index),
        (err: unknown) => {
          assert.ok(err instanceof UnresolvedWikilinkError);
          assert.strictEqual((err as UnresolvedWikilinkError).link, target);
          return true;
        }
      );
    });

    it('fails closed on a vault escape instead of hijacking the basename match', () => {
      const index = buildVaultNoteIndex(vaultPath);
      // The hijack route is live: the namesake exists in the vault and the
      // basename lookup would happily return it.
      const namesake = resolveWikilinkTarget(vaultPath, link('[[outside-note]]'), index);
      assert.strictEqual(namesake.relativePath, 'outside-note.md');
      // …so an escaping path naming the same basename must throw, not return it.
      const target = escapingTarget('outside-note');
      assert.throws(
        () => resolveWikilinkTarget(vaultPath, link(`[[${target}]]`), index),
        (err: unknown) => {
          assert.ok(err instanceof UnresolvedWikilinkError);
          assert.strictEqual((err as UnresolvedWikilinkError).link, target);
          return true;
        }
      );
    });

    /**
     * Asserts the basename-hijack route is live before relying on it: `note.md`
     * is indexed exactly once, so a target that slips past the guards resolves
     * it instead of failing. Without this precondition the unsafe-target tests
     * below would pass vacuously via "no match at all".
     */
    function assertHijackRouteIsLive(index: Map<string, string[]>): void {
      const hits = index.get('note') ?? [];
      assert.strictEqual(hits.length, 1, 'the colliding basename must be indexed once');
      const [hit] = hits;
      assert.ok(hit !== undefined);
      assert.ok(hit.endsWith('note.md'));
    }

    it('fails closed on an escaping target that does not exist on disk', () => {
      const index = buildVaultNoteIndex(vaultPath);
      assertHijackRouteIsLive(index);
      // Neither path exists, so the pre-fix resolver skipped its guards
      // entirely (they ran only inside the `existsSync` branch) and fell
      // through to the basename lookup, returning `MODULES/note.md`.
      for (const target of ['../../outside/note', '../../missing/note']) {
        assert.ok(!fs.existsSync(path.join(vaultPath, `${target}.md`)), 'target is absent');
        assert.throws(
          () => resolveWikilinkTarget(vaultPath, link(`[[${target}]]`), index),
          (err: unknown) => {
            assert.ok(err instanceof UnresolvedWikilinkError);
            assert.strictEqual((err as UnresolvedWikilinkError).link, target);
            return true;
          },
          `expected [[${target}]] to fail closed`
        );
      }
    });

    it('fails closed on an invisible-namespace target that does not exist on disk', () => {
      const index = buildVaultNoteIndex(vaultPath);
      assertHijackRouteIsLive(index);
      // `.trash/` and `node_modules/` are invisible everywhere else in the CLI;
      // a link must not resurrect them, whether or not the file is there.
      for (const target of ['.trash/note', 'node_modules/note']) {
        assert.ok(!fs.existsSync(path.join(vaultPath, `${target}.md`)), 'target is absent');
        assert.throws(
          () => resolveWikilinkTarget(vaultPath, link(`[[${target}]]`), index),
          (err: unknown) => {
            assert.ok(err instanceof UnresolvedWikilinkError);
            assert.strictEqual((err as UnresolvedWikilinkError).link, target);
            return true;
          },
          `expected [[${target}]] to fail closed`
        );
      }
    });

    it('rejects a path target naming an existing non-Markdown file instead of hijacking a namesake note', () => {
      // The hijack route must be live: a visible note whose basename minus
      // `.md` collides with the asset filename is exactly what the basename
      // lookup would return. Without it this test passes vacuously (no hit).
      const namesakeDir = path.join(vaultPath, 'other');
      const namesake = path.join(namesakeDir, 'diagram.png.md');
      fs.mkdirSync(namesakeDir, { recursive: true });
      fs.writeFileSync(namesake, '# Unrelated note\n');
      try {
        const index = buildVaultNoteIndex(vaultPath);
        // `relativeVaultPath`, not `path.relative`: the index holds walked
        // (canonical) paths, so on a symlinked temp root (macOS `/var` vs
        // `/private/var`) the lexical form escapes the vault. POSIX literal:
        // `relativeVaultPath` always returns `/`-separated paths.
        assert.deepStrictEqual(
          (index.get('diagram.png') ?? []).map((p) => relativeVaultPath(vaultPath, p)),
          ['other/diagram.png.md']
        );
        assert.throws(
          () => resolveWikilinkTarget(vaultPath, link('[[assets/diagram.png]]'), index),
          (err: unknown) => {
            assert.ok(err instanceof UnresolvedWikilinkError);
            assert.strictEqual((err as UnresolvedWikilinkError).link, 'assets/diagram.png');
            return true;
          }
        );
      } finally {
        fs.rmSync(namesakeDir, { recursive: true, force: true });
      }
    });

    it('treats a target the probe reports gone as absent, not as a raw ENOENT (#548 A26)', () => {
      // The resolver asked `existsSync(p) && statSync(p).isFile()`: two syscalls
      // with a window between them. An asset deleted inside that window escaped
      // as the node error from `statSync` instead of the class every caller
      // handles, so a roadmap line surfaced "Error: ENOENT: ..." rather than an
      // unresolvable-link finding. Absence must be an answer.
      const namesakeDir = path.join(vaultPath, 'other');
      const namesake = path.join(namesakeDir, 'diagram.png.md');
      fs.mkdirSync(namesakeDir, { recursive: true });
      fs.writeFileSync(namesake, '# Unrelated note\n');

      const originalStatSync = fs.statSync;
      const assetSuffix = path.join('assets', 'diagram.png');
      (fs as { statSync: typeof fs.statSync }).statSync = ((p: fs.PathLike, ...rest: unknown[]) => {
        if (typeof p === 'string' && p.endsWith(assetSuffix)) {
          const enoent = new Error(`ENOENT: no such file or directory, stat '${p}'`) as NodeJS.ErrnoException;
          enoent.code = 'ENOENT';
          throw enoent;
        }
        return (originalStatSync as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.statSync;

      try {
        const index = buildVaultNoteIndex(vaultPath);
        assert.ok(fs.existsSync(path.join(vaultPath, assetSuffix)), 'precondition: the asset is on disk');
        // With the probe answering "absent", `assets/diagram.png` is just a
        // missing exact target, so resolution continues to the basename hit.
        assert.deepStrictEqual(
          resolveWikilinkTarget(vaultPath, link('[[assets/diagram.png]]'), index).relativePath,
          'other/diagram.png.md'
        );
      } finally {
        (fs as { statSync: typeof fs.statSync }).statSync = originalStatSync;
        fs.rmSync(namesakeDir, { recursive: true, force: true });
      }
    });

    it('refuses a target whose probe fails for any reason other than absence (#548 A26)', () => {
      // The other half of a single-syscall probe: an entry this resolver cannot
      // inspect must never be treated as a usable note, because falling through
      // would hand the target to the basename lookup and resolve a namesake the
      // user never named.
      const originalStatSync = fs.statSync;
      const assetSuffix = path.join('assets', 'diagram.png');
      (fs as { statSync: typeof fs.statSync }).statSync = ((p: fs.PathLike, ...rest: unknown[]) => {
        if (typeof p === 'string' && p.endsWith(assetSuffix)) {
          const eacces = new Error(`EACCES: permission denied, stat '${p}'`) as NodeJS.ErrnoException;
          eacces.code = 'EACCES';
          throw eacces;
        }
        return (originalStatSync as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.statSync;

      try {
        const index = buildVaultNoteIndex(vaultPath);
        assert.throws(
          () => resolveWikilinkTarget(vaultPath, link('[[assets/diagram.png]]'), index),
          (err: unknown) => {
            assert.ok(err instanceof UnresolvedWikilinkError);
            assert.strictEqual((err as UnresolvedWikilinkError).link, 'assets/diagram.png');
            // The target exists but cannot be inspected: saying it has "no
            // matching note in the vault" would be false.
            assert.match((err as UnresolvedWikilinkError).message, /could not be inspected/);
            assert.doesNotMatch((err as UnresolvedWikilinkError).message, /no matching note in the vault/);
            return true;
          },
          'an uninspectable target must fail closed instead of hijacking a namesake'
        );
      } finally {
        (fs as { statSync: typeof fs.statSync }).statSync = originalStatSync;
      }
    });

    it('fails closed when a symlinked ancestor escapes the vault', (t) => {
      // `vault/link -> outsidePath`, and `outsidePath` has no `note.md`, so the
      // exact candidate is missing and the resolver used to fall through to the
      // basename lookup and return the in-vault `MODULES/note.md` — a note the
      // link never named.
      const linkDir = path.join(vaultPath, 'link');
      try {
        fs.symlinkSync(outsidePath, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        t.skip('symlink creation is not permitted on this platform');
        return;
      }
      try {
        const index = buildVaultNoteIndex(vaultPath);
        assertHijackRouteIsLive(index);
        assert.throws(
          () => resolveWikilinkTarget(vaultPath, link('[[link/note]]'), index),
          (err: unknown) => {
            assert.ok(err instanceof UnresolvedWikilinkError);
            assert.strictEqual((err as UnresolvedWikilinkError).link, 'link/note');
            return true;
          }
        );
      } finally {
        fs.rmSync(linkDir, { recursive: true, force: true });
      }
    });

    it('fails closed when the exact candidate is a directory, not a note', () => {
      // `dirnote/note.md` is a *directory*, so the exact branch's `isFile()`
      // fails and the pre-fix resolver fell through to the basename lookup,
      // which returned the unrelated in-vault `MODULES/note.md`.
      const dirCandidate = path.join(vaultPath, 'dirnote', 'note.md');
      fs.mkdirSync(dirCandidate, { recursive: true });
      try {
        const index = buildVaultNoteIndex(vaultPath);
        assertHijackRouteIsLive(index);
        assert.throws(
          () => resolveWikilinkTarget(vaultPath, link('[[dirnote/note]]'), index),
          (err: unknown) => {
            assert.ok(err instanceof UnresolvedWikilinkError);
            assert.strictEqual((err as UnresolvedWikilinkError).link, 'dirnote/note');
            return true;
          }
        );
      } finally {
        fs.rmSync(path.join(vaultPath, 'dirnote'), { recursive: true, force: true });
      }
    });

    it('fails closed when the exact candidate is a dangling symlink', (t) => {
      // The symlink is named `dangling.md` and points nowhere, so `existsSync`
      // is false and the pre-fix resolver fell through to the basename lookup,
      // which returned the unrelated `MODULES/dangling.md`.
      const dangling = path.join(vaultPath, 'dangling.md');
      const namesake = path.join(vaultPath, 'MODULES', 'dangling.md');
      fs.writeFileSync(namesake, '# Unrelated dangling namesake\n');
      try {
        fs.symlinkSync(path.join(vaultPath, 'nowhere-at-all.md'), dangling, 'file');
      } catch {
        fs.rmSync(namesake, { force: true });
        t.skip('file symlink creation is not permitted on this platform');
        return;
      }
      try {
        const index = buildVaultNoteIndex(vaultPath);
        // `followSymlinks` is false, so only the real namesake is indexed —
        // exactly one hit, i.e. the hijack route is live.
        assert.strictEqual((index.get('dangling') ?? []).length, 1);
        assert.throws(
          () => resolveWikilinkTarget(vaultPath, link('[[dangling]]'), index),
          (err: unknown) => {
            assert.ok(err instanceof UnresolvedWikilinkError);
            assert.strictEqual((err as UnresolvedWikilinkError).link, 'dangling');
            return true;
          }
        );
      } finally {
        fs.rmSync(dangling, { force: true });
        fs.rmSync(namesake, { force: true });
      }
    });

    it('fails closed when a path component is a regular file', () => {
      // `blocker.md` is a regular file, so `blocker.md/note.md` raises ENOTDIR;
      // the pre-fix ancestor walk treated that as "missing" and fell through to
      // the basename lookup, returning the unrelated `MODULES/note.md`.
      const blocker = path.join(vaultPath, 'blocker.md');
      fs.writeFileSync(blocker, '# Blocker file\n');
      try {
        const index = buildVaultNoteIndex(vaultPath);
        assertHijackRouteIsLive(index);
        assert.throws(
          () => resolveWikilinkTarget(vaultPath, link('[[blocker.md/note]]'), index),
          (err: unknown) => {
            assert.ok(err instanceof UnresolvedWikilinkError);
            assert.strictEqual((err as UnresolvedWikilinkError).link, 'blocker.md/note');
            return true;
          }
        );
      } finally {
        fs.rmSync(blocker, { force: true });
      }
    });

    // APFS stores an accented filename decomposed (`cafe` + U+0301) while a link
    // typed for it arrives composed. `toLowerCase()` alone leaves those two
    // unequal, so the note resolved to nothing at all: an accented subtree
    // chained to no predecessor, in a vault whose notes the file browser opens
    // side by side.
    it('resolves a composed link to a note stored with a decomposed name', () => {
      // Built from code points so the two spellings are fixed by the source, not by
      // however this file happens to be encoded: `cafe\u0301` is `e` plus a
      // combining acute (NFD), `caf\u00e9` is the precomposed character (NFC).
      const NFD_ACUTE = String.fromCharCode(0x0301); // combining acute: NFD spells `e` + this
      const NFC_ACUTE = String.fromCharCode(0x00e9); // precomposed `é`: what a keyboard produces
      const note = path.join(vaultPath, 'cafe' + NFD_ACUTE + '.md');
      fs.writeFileSync(note, '# Cafe\n');
      try {
        const index = buildVaultNoteIndex(vaultPath);
        const resolved = resolveWikilinkTarget(
          vaultPath,
          link('[[' + 'caf' + NFC_ACUTE + ']]'),
          index
        );
        assert.strictEqual(
          fs.realpathSync(resolved.absolutePath),
          fs.realpathSync(note),
          'the two spellings have to meet at one note'
        );
      } finally {
        fs.rmSync(note, { force: true });
      }
    });

    // The test above only bites on a normalization-insensitive volume, so on
    // Linux and Windows the fold inside `withWalkedCasing` is never exercised:
    // the exact-match branch is skipped and the basename fallback returns the
    // walked path directly. This fixture forces the same divergence wherever it
    // runs — the resolved path arrives composed, the walker's index holds the
    // decomposed spelling — so a compare that folds case alone fails here too.
    it('returns the walked spelling when only its normalization differs', () => {
      const NFD_ACUTE = String.fromCharCode(0x0301);
      const NFC_ACUTE = String.fromCharCode(0x00e9);
      // Joined onto the realpath'd root rather than realpath'd per file: the
      // two spellings have to stay two distinct strings, and the resolver does
      // the same thing internally.
      const root = fs.realpathSync(vaultPath);
      const decomposed = path.join(root, 'cafe' + NFD_ACUTE + '.md');
      const composed = path.join(root, 'caf' + NFC_ACUTE + '.md');
      fs.writeFileSync(decomposed, '# Cafe\n');
      fs.writeFileSync(composed, '# Cafe\n');
      try {
        assert.notStrictEqual(decomposed, composed, 'fixture needs two distinct spellings');
        const index = new Map([[foldNoteKey('cafe' + NFD_ACUTE), [decomposed]]]);
        const resolved = resolveWikilinkTarget(
          vaultPath,
          link('[[' + 'caf' + NFC_ACUTE + ']]'),
          index
        );
        assert.strictEqual(
          resolved.absolutePath,
          decomposed,
          'the caller keys notes by the walked string, so the typed spelling is a second identity for one note'
        );
      } finally {
        fs.rmSync(decomposed, { force: true });
        fs.rmSync(composed, { force: true });
      }
    });
  });

  describe('resolveWikilinkRoadmap', () => {
    it('chains each section and mints IDs for unadopted notes', () => {
      const sections: WikilinkRoadmapSection[] = [
        {
          track: 'Foundations',
          links: [link('[[MODULES/01-foundations/01-systems]]'), link('[[01-processes]]')],
        },
        { track: 'Extra', links: [link('[[Case]]')] },
      ];
      const roadmap = resolveWikilinkRoadmap(vaultPath, sections);
      assert.strictEqual(roadmap.topics.length, 3);

      const [first, second, third] = roadmap.topics;
      assert.ok(first !== undefined && second !== undefined && third !== undefined);
      assert.strictEqual(first.path, 'MODULES/01-foundations/01-systems.md');
      assert.strictEqual(first.title, 'Systems Thinking');
      assert.deepStrictEqual(first.depends_on, []);
      assert.ok(/^T-/.test(first.id), 'unadopted note gets a minted T- id');

      assert.strictEqual(second.path, 'MODULES/02-linux/01-processes.md');
      assert.deepStrictEqual(second.depends_on, [first.id]);

      // New section starts a fresh chain
      assert.deepStrictEqual(third.depends_on, []);
      assert.strictEqual(third.order, 2);
    });

    it('reuses palee_id for already-adopted notes', () => {
      const adopted = path.join(vaultPath, 'adopted.md');
      fs.writeFileSync(
        adopted,
        '---\npalee_id: T-existing-1\npalee_schema: 1\ntitle: Adopted Note\ndepends_on: []\n---\n# Adopted\n'
      );
      const roadmap = resolveWikilinkRoadmap(vaultPath, [
        { track: '', links: [link('[[adopted]]')] },
      ]);
      const [adoptedTopic] = roadmap.topics;
      assert.ok(adoptedTopic !== undefined);
      assert.strictEqual(adoptedTopic.id, 'T-existing-1');
      assert.strictEqual(adoptedTopic.title, 'Adopted Note');
      fs.rmSync(adopted);
    });

    // The walker matched `.md` case-sensitively while `isResolvableNotePath`
    // folded case, so `Setup.MD` was a note no scan listed yet a target the
    // resolver accepted: the adoption minted an id for a path `loadTopics` could
    // not see, and the note kept two identities from then on.
    it('reuses the declared id of a note whose extension is not lowercase', () => {
      const upper = path.join(vaultPath, 'Upper Case.MD');
      fs.writeFileSync(
        upper,
        '---\npalee_id: T-upper-1\npalee_schema: 1\ntitle: Upper\ndepends_on: []\n---\n# Upper\n'
      );
      try {
        const roadmap = resolveWikilinkRoadmap(vaultPath, [
          { track: '', links: [link('[[upper case]]')] },
        ]);
        const [upperTopic] = roadmap.topics;
        assert.ok(upperTopic !== undefined);
        assert.strictEqual(upperTopic.id, 'T-upper-1', 'the note keeps the id it carries');
        assert.strictEqual(upperTopic.path, 'Upper Case.MD');
      } finally {
        fs.rmSync(upper, { force: true });
      }
    });

    // `loadTopics` requires a string `palee_id` on purpose (B7), so a note whose
    // id YAML read as a number — or whose frontmatter will not parse at all — is
    // absent from the adopted lookup while still declaring an identity on disk.
    // Minting there handed back a fresh `T-…` for the learner's own note: the
    // adoption silently renamed the topic and orphaned every edge that named it.
    // Resolution stays fail-closed instead (INV-48).
    it('refuses to mint an id over a note whose palee_id is not a string', () => {
      const numeric = path.join(vaultPath, 'numeric-id.md');
      fs.writeFileSync(
        numeric,
        '---\npalee_id: 20240115\npalee_schema: 1\ntitle: Numeric\ndepends_on: []\n---\n# Numeric\n'
      );
      try {
        assert.throws(
          () =>
            resolveWikilinkRoadmap(vaultPath, [
              { track: '', links: [link('[[numeric-id]]')] },
            ]),
          /numeric-id\.md declares a palee_id that is not a usable topic ID \(20240115\)/
        );
      } finally {
        fs.rmSync(numeric, { force: true });
      }
    });

    it('refuses to mint an id over a note whose frontmatter will not parse', () => {
      const broken = path.join(vaultPath, 'broken-id.md');
      fs.writeFileSync(
        broken,
        '---\npalee_id: T-broken\ndepends_on: [unclosed\ntitle: Broken\n---\n# Broken\n'
      );
      try {
        assert.throws(
          () =>
            resolveWikilinkRoadmap(vaultPath, [
              { track: '', links: [link('[[broken-id]]')] },
            ]),
          /broken-id\.md has malformed frontmatter/
        );
      } finally {
        fs.rmSync(broken, { force: true });
      }
    });

    it('names the roadmap target whose bytes cannot be opened', (t) => {
      // This was the one unguarded `readFileSync` in the function: an EACCES
      // escaped as the OS error alone, so the command died without naming which
      // roadmap target it could not read.
      const note = path.join(vaultPath, 'unreadable.md');
      fs.writeFileSync(note, '# Unreadable\n');
      try {
        fs.chmodSync(note, 0o000);
        try {
          fs.readFileSync(note, 'utf8');
          t.skip('this platform and user can read a 0o000 file, so no EACCES is reachable');
          return;
        } catch {
          // The read is genuinely blocked; the wrapper's message is what follows.
        }
        assert.throws(
          () =>
            resolveWikilinkRoadmap(vaultPath, [
              { track: '', links: [link('[[unreadable]]')] },
            ]),
          /Cannot read roadmap target unreadable\.md/
        );
      } finally {
        fs.chmodSync(note, 0o644);
        fs.rmSync(note, { force: true });
      }
    });

    it('refuses to load a roadmap target over the note read cap', () => {
      // #565 P1-10: `resolveWikilinkRoadmap` pre-reads a target that `loadTopics` did not
      // surface (an unadopted note, or one whose id the loader could not use). Nothing
      // capped that read, so a link to a multi-megabyte document was loaded whole before
      // the roadmap writer's own cap could refuse it.
      const huge = path.join(vaultPath, 'huge.md');
      fs.writeFileSync(huge, `# Huge\n\n${'x'.repeat(513 * 1024)}\n`, 'utf8');
      try {
        assert.throws(
          () =>
            resolveWikilinkRoadmap(vaultPath, [
              { track: '', links: [link('[[huge]]')] },
            ]),
          /Cannot read roadmap target huge\.md: Oversized source: \d+ bytes exceeds/
        );
      } finally {
        fs.rmSync(huge, { force: true });
      }
    });

    it('refuses to mint an id over a note whose palee_id is an empty list', () => {
      // `String([])` is the empty string, so a value-check written as
      // `String(declared).trim() === ''` read this as "no id declared" and minted
      // one — the same silent rename the branch above exists to refuse.
      const listy = path.join(vaultPath, 'list-id.md');
      fs.writeFileSync(listy, '---\npalee_id: []\npalee_schema: 1\ntitle: List\n---\n# List\n');
      try {
        assert.throws(
          () =>
            resolveWikilinkRoadmap(vaultPath, [
              { track: '', links: [link('[[list-id]]')] },
            ]),
          /list-id\.md declares a palee_id that is not a usable topic ID \(\[\]\)/
        );
      } finally {
        fs.rmSync(listy, { force: true });
      }
    });

    // `fs.realpathSync` performs no case conversion on a case-insensitive
    // volume, so `[[adopted]]` written in another casing resolved to the *same
    // file* under a different string. Every caller keys notes by that string,
    // so the lookup missed: the importer minted a fresh `palee_id` and wrote it
    // over the learner's existing one, and the same note could enter a chain
    // twice. Meaningful only where the volume folds case.
    describe('on a case-insensitive volume', () => {
      const adoptedMixed = (): string => path.join(vaultPath, 'Adopted Mixed.md');
      const caseInsensitiveVolume = (): boolean => {
        fs.writeFileSync(adoptedMixed(), '---\npalee_id: T-mixed-1\n---\n# Mixed\n');
        const folds = fs.existsSync(path.join(vaultPath, 'adopted mixed.md'));
        fs.rmSync(adoptedMixed(), { force: true });
        return folds;
      };

      it('reuses the palee_id of a note written in another casing', (t) => {
        if (!caseInsensitiveVolume()) {
          t.skip('the filesystem distinguishes case, so no divergence is possible');
          return;
        }
        fs.writeFileSync(
          adoptedMixed(),
          '---\npalee_id: T-mixed-1\npalee_schema: 1\ntitle: Mixed\ndepends_on: []\n---\n# Mixed\n'
        );
        try {
          const roadmap = resolveWikilinkRoadmap(vaultPath, [
            { track: '', links: [link('[[adopted mixed]]')] },
          ]);
          const [mixedTopic] = roadmap.topics;
          assert.ok(mixedTopic !== undefined);
          assert.strictEqual(
            mixedTopic.id,
            'T-mixed-1',
            'a differently-cased link must not re-mint an adopted note\'s id'
          );
          assert.strictEqual(mixedTopic.path, 'Adopted Mixed.md');
        } finally {
          fs.rmSync(adoptedMixed(), { force: true });
        }
      });

      it('detects one note listed under two casings as a duplicate', (t) => {
        if (!caseInsensitiveVolume()) {
          t.skip('the filesystem distinguishes case, so the two spellings are two notes');
          return;
        }
        fs.writeFileSync(adoptedMixed(), '# Mixed\n');
        try {
          assert.throws(
            () =>
              resolveWikilinkRoadmap(vaultPath, [
                {
                  track: '',
                  links: [link('[[adopted mixed]]'), link('[[Adopted Mixed]]')],
                },
              ]),
            /Duplicate wikilink target/
          );
        } finally {
          fs.rmSync(adoptedMixed(), { force: true });
        }
      });
    });

    it('rejects a note listed twice (it would depend on itself)', () => {      assert.throws(
        () =>
          resolveWikilinkRoadmap(vaultPath, [
            {
              track: '',
              links: [link('[[Case]]'), link('[[Case|Same Note]]')],
            },
          ]),
        /Duplicate wikilink target/
      );
    });
  });

  describe('vault root canonicalization (#373)', () => {
    type Realpath = typeof fs.realpathSync;

    // The fixture vault may live under a symlinked temp root (macOS /var ->
    // /private/var). Passing the canonical root keeps every path comparison
    // exact on all platforms, and keeps relativeVaultPath on its fast path.
    function canonicalFixtureVault(): CanonicalVaultRoot {
      return canonicalizeVaultRoot(vaultPath);
    }

    /** Counts realpathSync calls that canonicalize the vault root itself. */
    function countVaultRootCanonicalizations(canonicalVault: string, fn: () => void): number {
      const realRealpath = fs.realpathSync;
      let count = 0;
      const fsAny = fs as unknown as { realpathSync: Realpath };
      fsAny.realpathSync = ((p: fs.PathLike, ...rest: unknown[]): string => {
        if (typeof p === 'string' && path.resolve(p) === canonicalVault) count++;
        return (realRealpath as (...args: unknown[]) => string)(p, ...rest);
      }) as Realpath;
      try {
        fn();
      } finally {
        fsAny.realpathSync = realRealpath;
      }
      return count;
    }

    it('canonicalizes the vault root once no matter how many links a roadmap resolves', () => {
      const canonicalVault = canonicalFixtureVault();
      const twoLinks: WikilinkRoadmapSection[] = [
        {
          track: '',
          links: [link('[[MODULES/01-foundations/01-systems]]'), link('[[01-processes]]')],
        },
      ];
      const sixLinks: WikilinkRoadmapSection[] = [
        {
          track: '',
          links: [
            link('[[MODULES/01-foundations/01-systems]]'),
            link('[[01-processes]]'),
            link('[[Case]]'),
            link('[[MODULES/case.md]]'),
            link('[[note]]'),
            link('[[outside-note]]'),
          ],
        },
      ];
      const two = countVaultRootCanonicalizations(canonicalVault, () =>
        resolveWikilinkRoadmap(canonicalVault, twoLinks)
      );
      const six = countVaultRootCanonicalizations(canonicalVault, () =>
        resolveWikilinkRoadmap(canonicalVault, sixLinks)
      );
      assert.strictEqual(
        six,
        two,
        `6 links must not canonicalize the vault root more often than 2 links (got ${six} vs ${two})`
      );
      assert.ok(two >= 1, 'the roadmap path must canonicalize the vault root at least once (guards against a process-wide memo that drops it to 0 and makes the equality vacuous)');
    });

    it('never calls realpathSync for the vault root when resolvedVaultPath is passed', () => {
      const realRealpath = fs.realpathSync;
      const canonicalVault = canonicalFixtureVault();
      // Built before the patch: walkVault canonicalizes the root once itself.
      const index = buildVaultNoteIndex(canonicalVault);
      const fsAny = fs as unknown as { realpathSync: Realpath };
      fsAny.realpathSync = ((p: fs.PathLike, ...rest: unknown[]): string => {
        if (typeof p === 'string' && path.resolve(p) === canonicalVault) {
          throw new Error('realpathSync must not be called for the vault root here');
        }
        return (realRealpath as (...args: unknown[]) => string)(p, ...rest);
      }) as Realpath;
      try {
        const resolved = resolveWikilinkTarget(
          canonicalVault,
          link('[[MODULES/01-foundations/01-systems]]'),
          index,
          canonicalVault
        );
        assert.strictEqual(resolved.relativePath, 'MODULES/01-foundations/01-systems.md');
      } finally {
        fsAny.realpathSync = realRealpath;
      }
    });
  });
});
